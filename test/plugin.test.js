import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

/**
 * The plugin imports `@deepseek-ai/schemastery` and `@deepseek-ai/dsh-tools`,
 * which DSH resolves from its own installation. A bare `node` run has no such
 * installation on the resolution path, so map those two specifiers onto the
 * real DSH packages before importing the plugin under test.
 */
const DSH_MODULES = 'file:///C:/Users/Administrator/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/'

registerHooks({
  resolve(specifier, context, nextResolve) {
    const mapping = {
      '@deepseek-ai/schemastery': `${DSH_MODULES}schemastery/lib/index.mjs`,
      '@deepseek-ai/dsh-tools': `${DSH_MODULES}dsh-tools/lib/index.js`,
    }
    const mapped = mapping[specifier]
    return nextResolve(mapped ?? specifier, context)
  },
})

const { apply, Config } = await import('../lib/index.js')

/**
 * Minimal in-memory stand-in for the `ctx.fs` port: enough of the contract for
 * the tools to read a source, stream it, read byte ranges, and write files with
 * version guards.
 */
class MemoryFs {
  constructor() {
    /** @type {Map<string, {content: Buffer, version: string}>} */
    this.files = new Map()
    this.writes = 0
  }

  /**
   * @param {string} path - absolute-ish key.
   * @param {string} content - file body.
   * @returns {void}
   */
  put(path, content) {
    this.files.set(path, { content: Buffer.from(content, 'utf8'), version: `v${this.writes += 1}` })
  }

  /**
   * @param {string} path - key.
   * @returns {{content: Buffer, version: string}|undefined} entry.
   */
  entry(path) {
    return this.files.get(path)
  }

  /**
   * @param {string} path - key.
   * @returns {string|undefined} decoded body.
   */
  text(path) {
    const found = this.files.get(path)
    return found === undefined ? undefined : found.content.toString('utf8')
  }

  /**
   * @param {string} path - requested path.
   * @returns {Promise<{displayPath: string, targetKey: string, path: string}>} target.
   */
  async resolve(path) {
    return { displayPath: path, targetKey: path, path }
  }

  /**
   * @param {any} target - resolved target.
   * @returns {Promise<{version: string, type: string, size: number}|undefined>} info.
   */
  async stat(target) {
    const found = this.files.get(target.path)
    return found === undefined ? undefined : { version: found.version, type: 'file', size: found.content.length }
  }

  /**
   * @param {any} target - resolved target.
   * @returns {Promise<string>} body.
   */
  async readText(target) {
    const found = this.files.get(target.path)
    if (found === undefined) throw new Error(`FS_NOT_FOUND: ${target.path}`)
    return found.content.toString('utf8')
  }

  /**
   * @param {any} target - resolved target.
   * @returns {Promise<AsyncIterable<string>>} chunks.
   */
  async streamText(target) {
    const found = this.files.get(target.path)
    if (found === undefined) throw new Error(`FS_NOT_FOUND: ${target.path}`)
    const text = found.content.toString('utf8')
    return (async function* pieces() {
      // Deliberately split mid-character and mid-line.
      for (let i = 0; i < text.length; i += 5) yield text.slice(i, i + 5)
    })()
  }

  /**
   * @param {any} target - resolved target.
   * @param {{offset: number, length: number}} range - byte window.
   * @returns {Promise<Uint8Array>} bytes.
   */
  async readByteRange(target, range) {
    const found = this.files.get(target.path)
    if (found === undefined) throw new Error(`FS_NOT_FOUND: ${target.path}`)
    return new Uint8Array(found.content.subarray(range.offset, range.offset + range.length))
  }

  /**
   * @param {any} target - resolved target.
   * @param {string} content - body.
   * @param {{kind: string, version?: string}} [expected] - write intent.
   * @returns {Promise<{operation: string, version: string}>} outcome.
   */
  async writeText(target, content, expected) {
    const found = this.files.get(target.path)
    if (expected?.kind === 'createIfAbsent' && found !== undefined) throw new Error(`FS_NOT_OBSERVED: ${target.path}`)
    if (expected?.kind === 'replaceIfVersion' && found?.version !== expected.version) {
      throw new Error(`FS_STALE_VERSION: ${target.path}`)
    }
    this.writes += 1
    const version = `v${this.writes}`
    this.files.set(target.path, { content: Buffer.from(content, 'utf8'), version })
    return { operation: found === undefined ? 'create' : 'update', version }
  }
}

/**
 * Build a fake plugin context that captures registered tools and prompt sections.
 * @param {MemoryFs} fs - filesystem stand-in.
 * @returns {any} context.
 */
function makeContext(fs) {
  /** @type {Map<string, any>} */
  const tools = new Map()
  const sections = []
  return {
    fs,
    tools: { register: (definition) => tools.set(definition.name, definition) },
    workingDirectory: { ensure: async () => '/' },
    systemPrompt: { section: (section) => { sections.push(section); return () => {} } },
    /** @type {Map<string, any>} */ registered: tools,
    /** @type {any[]} */ sections,
  }
}

/**
 * Invoke a registered tool the way the runtime does: validate arguments, run
 * `execute`, then render the result to text.
 * @param {any} ctx - fake context.
 * @param {string} name - tool name.
 * @param {Record<string, unknown>} args - arguments.
 * @returns {Promise<{value: any, text: string}>} raw value and rendered text.
 */
async function call(ctx, name, args) {
  const tool = ctx.registered.get(name)
  assert.ok(tool !== undefined, `tool ${name} must be registered`)
  const value = await tool.execute(args, { callId: 'test', name, arguments: args, signal: new AbortController().signal })
  const blocks = tool.output.render(args, value)
  return { value, text: blocks.map((block) => block.text).join('\n') }
}

/**
 * Replace `globalThis.fetch` with a fake local chat-completions endpoint for
 * one test. The handler receives the user message text and returns either the
 * translation string or a `Response` to simulate an HTTP failure.
 * @param {any} t - node:test context, used to restore the original fetch.
 * @param {(sourceText: string, payload: any, callNumber: number) => string|Response} handler - fake model.
 * @returns {Array<{url: string, payload: any, userText: string}>} recorded requests.
 */
function fakeLocalModel(t, handler) {
  const calls = []
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  globalThis.fetch = async (url, init) => {
    const payload = JSON.parse(init.body)
    const user = payload.messages.find((message) => message.role === 'user')
    const userText = user?.content ?? ''
    calls.push({ url, payload, userText })
    const outcome = handler(userText, payload, calls.length)
    if (outcome instanceof Response) return outcome
    return new Response(JSON.stringify({ choices: [{ message: { content: outcome } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return calls
}

test('registers three tools, a prompt section and resolves config', async () => {
  const fs = new MemoryFs()
  const ctx = makeContext(fs)
  await apply(ctx, Config({}))
  assert.deepEqual([...ctx.registered.keys()], ['translate_start', 'translate_run', 'translate_status'])
  assert.equal(ctx.sections.length, 1)
  assert.equal(ctx.sections[0].name, 'article-translator')
  assert.match(ctx.sections[0].text, /translate_run/)
  assert.doesNotMatch(ctx.sections[0].text, /translate_next/)
})

test('drives a whole translation and accumulates every chunk without leaking text', async (t) => {
  const fs = new MemoryFs()
  const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1}. ${'word '.repeat(20).trim()}.`)
  const source = `${paragraphs.join('\n\n')}\n`
  fs.put('/src/article.txt', source)

  const calls = fakeLocalModel(t, (src) => `【译】${src}`)

  const ctx = makeContext(fs)
  await apply(ctx, Config({ chunkChars: 200, localModel: 'qwen-test' }))

  const started = await call(ctx, 'translate_start', { source: '/src/article.txt', output: '/out/article.zh.txt' })
  assert.equal(started.value.resumed, false)
  assert.equal(started.value.translated, 0)
  assert.ok(started.value.total > 1, 'the article must span several chunks')
  const jobId = started.value.jobId

  let runs = 0
  for (let guard = 0; guard < 100; guard += 1) {
    const run = await call(ctx, 'translate_run', { jobId })
    runs += 1
    // Neither the raw value nor the rendered text may carry document content.
    for (const serialized of [JSON.stringify(run.value), run.text]) {
      assert.ok(!serialized.includes('Paragraph'), 'tool result must not leak source text')
      assert.ok(!serialized.includes('【译】'), 'tool result must not leak translated text')
    }
    assert.equal(run.value.processed, 1, 'default maxChunks is one chunk per call')
    assert.equal(run.value.translated, runs)

    // The output file must always equal the concatenation of everything saved
    // so far, never just the newest chunk. Each saved chunk is normalized to the
    // source chunk's trailing newline count, which the state records.
    const written = fs.text('/out/article.zh.txt')
    const state = JSON.parse(fs.text('.dsh-translate/article.zh.json'))
    const expected = state.chunks
      .filter((chunk) => chunk.status === 'done')
      .map((chunk) => chunk.translation)
      .join('')
    assert.equal(written, expected, 'output must accumulate, not overwrite')
    if (run.value.done) break
  }

  assert.equal(runs, started.value.total)
  assert.equal(calls.length, started.value.total)
  assert.equal(calls[0].url, 'http://127.0.0.1:11434/v1/chat/completions')
  assert.equal(calls[0].payload.model, 'qwen-test')

  const status = await call(ctx, 'translate_status', { jobId })
  assert.equal(status.value.done, true)
  assert.equal(status.value.translated, started.value.total)
})

test('resumes an unfinished job without replanning', async (t) => {
  const fs = new MemoryFs()
  fs.put('/src/a.txt', 'one\ntwo\n\nthree\nfour\n')
  const ctx = makeContext(fs)
  fakeLocalModel(t, (src) => `【译】${src}`)
  await apply(ctx, Config({ chunkChars: 8, localModel: 'qwen-test' }))

  const first = await call(ctx, 'translate_start', { source: '/src/a.txt', output: '/out/a.txt' })
  const run = await call(ctx, 'translate_run', { jobId: first.value.jobId })
  assert.equal(run.value.translated, 1)

  const again = await call(ctx, 'translate_start', { source: '/src/a.txt', output: '/out/a.txt' })
  assert.equal(again.value.resumed, true)
  assert.equal(again.value.translated, 1)
  assert.equal(again.value.total, first.value.total)

  // A fresh context (simulating compaction) still knows where it is.
  const status = await call(ctx, 'translate_status', { jobId: first.value.jobId })
  assert.match(status.value.statusLine, /next is chunk 2/)
})

test('a failed local call keeps earlier output intact and stays retryable', async (t) => {
  const fs = new MemoryFs()
  fs.put('/src/b.txt', 'alpha\n\nbeta\n')
  const ctx = makeContext(fs)
  let failSecond = true
  fakeLocalModel(t, (src, _payload, callNumber) => {
    if (callNumber === 2 && failSecond) return new Response('echo secret body alpha', { status: 500 })
    return src.startsWith('alpha') ? '甲' : '乙'
  })
  // 9 raw characters including the paragraph break; keep the cap above it so
  // the first chunk still exercises a translation spanning two newlines.
  await apply(ctx, Config({ chunkChars: 10, localModel: 'qwen-test' }))

  const started = await call(ctx, 'translate_start', { source: '/src/b.txt', output: '/out/b.txt' })
  const jobId = started.value.jobId
  const first = await call(ctx, 'translate_run', { jobId })
  assert.equal(first.value.translated, 1)
  // The first chunk spans a paragraph break, so its saved form ends with the
  // source's two newlines.
  assert.equal(fs.text('/out/b.txt'), '甲\n\n')

  await assert.rejects(
    () => call(ctx, 'translate_run', { jobId }),
    (error) => {
      assert.match(error.message, /HTTP 500/)
      assert.ok(!error.message.includes('secret'), 'HTTP error body must not leak')
      assert.ok(!error.message.includes('alpha'), 'HTTP error body must not leak source text')
      return true
    },
  )
  assert.equal(fs.text('/out/b.txt'), '甲\n\n', 'a failed chunk must not disturb earlier output')
  const status = await call(ctx, 'translate_status', { jobId })
  assert.match(status.value.lastError, /HTTP 500/)
  assert.ok(!status.value.lastError.includes('secret'))
  assert.equal(status.value.translated, 1)

  failSecond = false
  const retry = await call(ctx, 'translate_run', { jobId })
  assert.equal(retry.value.done, true)
  assert.equal(fs.text('/out/b.txt'), '甲\n\n乙\n')
})

test('maxChunks translates a bounded batch and rejects out-of-range values', async (t) => {
  const fs = new MemoryFs()
  const source = `${Array.from({ length: 6 }, (_, i) => `Line ${i + 1} ${'x'.repeat(30)}.`).join('\n\n')}\n`
  fs.put('/src/batch.txt', source)
  const calls = fakeLocalModel(t, (src) => `译:${src.length}`)
  const ctx = makeContext(fs)
  await apply(ctx, Config({ chunkChars: 60, localModel: 'qwen-test' }))

  const started = await call(ctx, 'translate_start', { source: '/src/batch.txt', output: '/out/batch.txt' })
  const jobId = started.value.jobId
  assert.ok(started.value.total > 2, 'the source must span several chunks')

  for (const bad of [0, -1, 1.5, 51]) {
    await assert.rejects(() => call(ctx, 'translate_run', { jobId, maxChunks: bad }), /maxChunks must be an integer between 1 and 50/)
  }
  assert.equal(calls.length, 0, 'invalid maxChunks must be rejected before any model call')

  const run = await call(ctx, 'translate_run', { jobId, maxChunks: 2 })
  assert.equal(run.value.processed, 2)
  assert.equal(run.value.translated, 2)
  assert.equal(run.value.done, false)
  assert.equal(calls.length, 2)
})

test('translate_run on a complete job reports complete without calling the model', async (t) => {
  const fs = new MemoryFs()
  fs.put('/src/c.txt', 'hello\n')
  const calls = fakeLocalModel(t, (src) => `译:${src}`)
  const ctx = makeContext(fs)
  const config = Config({ chunkChars: 8, localModel: 'qwen-test' })
  await apply(ctx, config)
  const started = await call(ctx, 'translate_start', { source: '/src/c.txt', output: '/out/c.txt' })
  const done = await call(ctx, 'translate_run', { jobId: started.value.jobId, maxChunks: 50 })
  assert.equal(done.value.done, true)
  assert.equal(done.value.mode, 'complete')

  writeVolatile(config, 'localModel', '')
  const again = await call(ctx, 'translate_run', { jobId: started.value.jobId })
  assert.equal(again.value.mode, 'complete')
  assert.equal(again.value.processed, 0)
  assert.equal(calls.length, 1, 'a complete job must not call the local model again')
})

test('a translation identical to the source chunk is rejected and remains retryable', async (t) => {
  const fs = new MemoryFs()
  fs.put('/src/copied.txt', 'Hello world.\n')
  const ctx = makeContext(fs)
  let copySource = true
  fakeLocalModel(t, (src) => (copySource ? src : '你好，世界。\n'))
  await apply(ctx, Config({ chunkChars: 2000, targetLanguage: '简体中文', localModel: 'qwen-test' }))
  const started = await call(ctx, 'translate_start', { source: '/src/copied.txt', output: '/out/copied.txt' })
  const jobId = started.value.jobId

  await assert.rejects(
    () => call(ctx, 'translate_run', { jobId }),
    /identical to the source chunk/,
  )
  assert.equal(fs.text('/out/copied.txt'), undefined, 'a copied source chunk must not reach the output')
  const failedState = JSON.parse(fs.text('.dsh-translate/copied.json'))
  assert.equal(failedState.chunks[0].status, 'pending')
  assert.equal(failedState.chunks[0].translation, null)
  assert.match(failedState.lastError.message, /identical to the source chunk/)

  copySource = false
  const saved = await call(ctx, 'translate_run', { jobId })
  assert.equal(saved.value.done, true)
  assert.equal(fs.text('/out/copied.txt'), '你好，世界。\n')
})

test('localEndpoint and localModel are validated before any model call', async (t) => {
  const fs = new MemoryFs()
  fs.put('/src/v.txt', 'hello\n')
  const calls = fakeLocalModel(t, () => '译')
  const ctx = makeContext(fs)
  const config = Config({ chunkChars: 2000, localModel: '' })
  await apply(ctx, config)
  const started = await call(ctx, 'translate_start', { source: '/src/v.txt', output: '/out/v.txt' })

  await assert.rejects(() => call(ctx, 'translate_run', { jobId: started.value.jobId }), /localModel is not configured/)
  assert.equal(calls.length, 0)

  writeVolatile(config, 'localModel', 'qwen-test')
  writeVolatile(config, 'localEndpoint', 'not a url')
  await assert.rejects(() => call(ctx, 'translate_run', { jobId: started.value.jobId }), /localEndpoint is not a valid URL/)

  writeVolatile(config, 'localEndpoint', 'ftp://127.0.0.1/v1')
  await assert.rejects(() => call(ctx, 'translate_run', { jobId: started.value.jobId }), /must be an http:\/\/ or https:\/\/ URL/)
  assert.equal(calls.length, 0, 'misconfigured endpoint must not trigger a request')

  writeVolatile(config, 'localEndpoint', 'http://127.0.0.1:11434/v1/')
  const saved = await call(ctx, 'translate_run', { jobId: started.value.jobId })
  assert.equal(saved.value.done, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:11434/v1/chat/completions', 'trailing slash on the endpoint is normalized')
})

test('translate_start rejects a missing source', async () => {
  const fs = new MemoryFs()
  const ctx = makeContext(fs)
  await apply(ctx, Config({}))
  await assert.rejects(
    () => call(ctx, 'translate_start', { source: '/src/none.txt', output: '/out/none.txt' }),
    /does not exist/,
  )
})

test('translate_status rejects an unknown job', async () => {
  const fs = new MemoryFs()
  const ctx = makeContext(fs)
  await apply(ctx, Config({}))
  await assert.rejects(() => call(ctx, 'translate_status', { jobId: 'nope' }), /call translate_start first/)
})

test('an invalid chunkChars is rejected rather than clamped', async () => {
  // The schema is the first gate: a bad value never reaches `apply` at all.
  assert.throws(() => Config({ chunkChars: 0 }), /chunkChars/)
  assert.throws(() => Config({ chunkChars: -5 }), /chunkChars/)
  assert.throws(() => Config({ chunkChars: 1.5 }), /chunkChars/)

  // A config that bypassed the schema (hand-written patch, direct call) is
  // still refused by `apply` instead of being silently clamped.
  const fs = new MemoryFs()
  const ctx = makeContext(fs)
  await assert.rejects(() => apply(ctx, { chunkChars: 0, stateDir: '.dsh-translate' }), /chunkChars must be a positive integer/)
  await assert.rejects(() => apply(ctx, { chunkChars: -5, stateDir: '.dsh-translate' }), /chunkChars must be a positive integer/)
})

/**
 * Simulate what the loader does when the Plugins page saves a volatile field:
 * the parsed config keeps its shape, and the referenced value is replaced in
 * place. `Config()` gives exactly the object the runtime hands `apply`.
 * @param {any} config - parsed plugin config.
 * @param {string} field - volatile field name.
 * @param {any} value - new value.
 * @returns {void}
 */
function writeVolatile(config, field, value) {
  const ref = config[field]
  assert.equal(typeof ref, 'object', `${field} must parse to a volatile reference`)
  ref[Symbol.for('cosmokit.volatile.write')](value)
}

test('chunkChars is read live, so a job started after an edit uses the new size', async () => {
  const fs = new MemoryFs()
  const source = `${Array.from({ length: 8 }, (_, i) => `Line ${i + 1} ${'x'.repeat(40)}.`).join('\n')}\n`
  fs.put('/src/live.txt', source)

  const ctx = makeContext(fs)
  const config = Config({ chunkChars: 40 })
  await apply(ctx, config)

  const wide = await call(ctx, 'translate_start', { source: '/src/live.txt', output: '/out/wide.txt', jobId: 'wide' })
  assert.equal(wide.value.chunkChars, 40)

  // The Plugins page saves a new chunk size while the plugin is running.
  writeVolatile(config, 'chunkChars', 400)
  const narrow = await call(ctx, 'translate_start', { source: '/src/live.txt', output: '/out/narrow.txt', jobId: 'narrow' })
  assert.equal(narrow.value.chunkChars, 400)
  assert.ok(narrow.value.total < wide.value.total, 'a larger chunk size must plan fewer chunks')

  // A running job keeps the size it was planned with.
  const resumed = await call(ctx, 'translate_start', { source: '/src/live.txt', output: '/out/wide.txt', jobId: 'wide' })
  assert.equal(resumed.value.resumed, true)
  assert.equal(resumed.value.chunkChars, 40)
})

test('an invalid live chunkChars is refused at call time', async () => {
  const fs = new MemoryFs()
  fs.put('/src/x.txt', 'hello\n')
  const ctx = makeContext(fs)
  const config = Config({})
  await apply(ctx, config)
  writeVolatile(config, 'chunkChars', 0)
  await assert.rejects(
    () => call(ctx, 'translate_start', { source: '/src/x.txt', output: '/out/x.txt' }),
    /chunkChars must be a positive integer/,
  )
})

test('targetLanguage and sourceLanguage come from the plugin settings and reach the local model', async (t) => {
  const fs = new MemoryFs()
  fs.put('/src/en.txt', 'Hello world.\n')
  const ctx = makeContext(fs)
  const calls = fakeLocalModel(t, (src) => `日本語:${src}`)
  const config = Config({ chunkChars: 2000, sourceLanguage: 'English', targetLanguage: '日本語', localModel: 'qwen-test' })
  await apply(ctx, config)

  const started = await call(ctx, 'translate_start', { source: '/src/en.txt', output: '/out/ja.txt' })
  assert.equal(started.value.targetLanguage, '日本語')
  assert.equal(started.value.sourceLanguage, 'English')

  await call(ctx, 'translate_run', { jobId: started.value.jobId })
  const system = calls[0].payload.messages.find((message) => message.role === 'system')
  assert.match(system.content, /from English into 日本語/)
  assert.equal(calls[0].userText, 'Hello world.\n')

  // The language pair is recorded in state, so a fresh context still knows it.
  const status = await call(ctx, 'translate_status', { jobId: started.value.jobId })
  assert.equal(status.value.targetLanguage, '日本語')
  assert.equal(status.value.sourceLanguage, 'English')
})

test('a per-job language override beats the plugin setting and is remembered', async (t) => {
  const fs = new MemoryFs()
  fs.put('/src/en.txt', 'Hello world.\n')
  const ctx = makeContext(fs)
  const calls = fakeLocalModel(t, (src) => `Deutsch:${src}`)
  const config = Config({ chunkChars: 8, sourceLanguage: 'English', targetLanguage: '日本語', localModel: 'qwen-a' })
  await apply(ctx, config)

  const started = await call(ctx, 'translate_start', {
    source: '/src/en.txt',
    output: '/out/de.txt',
    targetLanguage: 'Deutsch',
  })
  assert.equal(started.value.targetLanguage, 'Deutsch')
  assert.equal(started.value.sourceLanguage, 'English', 'an unoverridden side keeps the setting')

  await call(ctx, 'translate_run', { jobId: started.value.jobId })
  assert.match(calls[0].payload.messages[0].content, /from English into Deutsch/)
  assert.equal(calls[0].payload.model, 'qwen-a')

  // Editing the plugin settings must not retarget a job already in flight, but
  // the local endpoint/model pair is read live for the next run.
  writeVolatile(config, 'targetLanguage', 'Français')
  writeVolatile(config, 'localModel', 'qwen-b')
  await call(ctx, 'translate_run', { jobId: started.value.jobId })
  assert.match(calls[1].payload.messages[0].content, /into Deutsch/)
  assert.equal(calls[1].payload.model, 'qwen-b')
})

test('an auto source language yields a detection instruction', async (t) => {
  const fs = new MemoryFs()
  fs.put('/src/mixed.txt', 'Hello world.\n')
  const ctx = makeContext(fs)
  const calls = fakeLocalModel(t, (src) => `中文:${src}`)
  await apply(ctx, Config({ chunkChars: 2000, targetLanguage: '简体中文', localModel: 'qwen-test' }))

  const started = await call(ctx, 'translate_start', { source: '/src/mixed.txt', output: '/out/mixed.zh.txt' })
  assert.equal(started.value.sourceLanguage, 'auto')
  await call(ctx, 'translate_run', { jobId: started.value.jobId })
  const system = calls[0].payload.messages[0].content
  assert.match(system, /Translate it into 简体中文/)
  assert.doesNotMatch(system, /from auto/)
})

test('multi-byte source keeps byte-exact chunk boundaries', async (t) => {
  const fs = new MemoryFs()
  const source = `${'这是第一段。'.repeat(30)}\n\n${'这是第二段。'.repeat(30)}\n`
  fs.put('/src/zh.txt', source)
  const ctx = makeContext(fs)
  const calls = fakeLocalModel(t, (src) => `译:${src.length}`)
  await apply(ctx, Config({ chunkChars: 60, localModel: 'qwen-test' }))

  const started = await call(ctx, 'translate_start', { source: '/src/zh.txt', output: '/out/zh.txt' })
  const jobId = started.value.jobId
  for (let guard = 0; guard < 100; guard += 1) {
    const run = await call(ctx, 'translate_run', { jobId })
    if (run.value.done) break
  }
  // Reassembled chunks must reproduce the source byte for byte.
  assert.equal(calls.map((entry) => entry.userText).join(''), source)
})
