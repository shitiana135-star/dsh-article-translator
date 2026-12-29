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

test('registers three tools, a prompt section and resolves config', async () => {
  const fs = new MemoryFs()
  const ctx = makeContext(fs)
  await apply(ctx, Config({}))
  assert.deepEqual([...ctx.registered.keys()], ['translate_start', 'translate_next', 'translate_status'])
  assert.equal(ctx.sections.length, 1)
  assert.equal(ctx.sections[0].name, 'article-translator')
})

test('drives a whole translation and accumulates every chunk', async () => {
  const fs = new MemoryFs()
  const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1}. ${'word '.repeat(20).trim()}.`)
  const source = `${paragraphs.join('\n\n')}\n`
  fs.put('/src/article.txt', source)

  const ctx = makeContext(fs)
  await apply(ctx, Config({ chunkChars: 200 }))

  const started = await call(ctx, 'translate_start', { source: '/src/article.txt', output: '/out/article.zh.txt' })
  assert.equal(started.value.resumed, false)
  assert.equal(started.value.translated, 0)
  assert.ok(started.value.total > 1, 'the article must span several chunks')
  const jobId = started.value.jobId

  /** @type {string[]} */
  const translations = []
  for (let guard = 0; guard < 100; guard += 1) {
    const next = await call(ctx, 'translate_next', { jobId })
    if (next.value.mode === 'complete') break
    assert.equal(next.value.mode, 'chunk')
    assert.ok(next.value.sourceText.length > 0, 'a fetched chunk must carry source text')
    const translated = `[${next.value.index}] ${next.value.sourceText.trim().slice(0, 12)}`
    translations.push(translated)
    const saved = await call(ctx, 'translate_next', { jobId, index: next.value.index, translation: translated })
    assert.equal(saved.value.translated, translations.length)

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
  }

  assert.ok(translations.length > 1)
  assert.equal(translations.length, started.value.total)

  const status = await call(ctx, 'translate_status', { jobId })
  assert.equal(status.value.done, true)
  assert.equal(status.value.translated, started.value.total)
})

test('resumes an unfinished job without replanning', async () => {
  const fs = new MemoryFs()
  fs.put('/src/a.txt', 'one\ntwo\n\nthree\nfour\n')
  const ctx = makeContext(fs)
  await apply(ctx, Config({ chunkChars: 8 }))

  const first = await call(ctx, 'translate_start', { source: '/src/a.txt', output: '/out/a.txt' })
  const next = await call(ctx, 'translate_next', { jobId: first.value.jobId })
  await call(ctx, 'translate_next', { jobId: first.value.jobId, index: next.value.index, translation: 'X' })

  const again = await call(ctx, 'translate_start', { source: '/src/a.txt', output: '/out/a.txt' })
  assert.equal(again.value.resumed, true)
  assert.equal(again.value.translated, 1)
  assert.equal(again.value.total, first.value.total)

  // A fresh context (simulating compaction) still knows where it is.
  const resumed = await call(ctx, 'translate_next', { jobId: first.value.jobId })
  assert.equal(resumed.value.index, 2)
})

test('a failed save keeps earlier output intact', async () => {
  const fs = new MemoryFs()
  fs.put('/src/b.txt', 'alpha\n\nbeta\n')
  const ctx = makeContext(fs)
  // 9 raw characters including the paragraph break; keep the cap above it so
  // the first chunk still exercises a translation spanning two newlines.
  await apply(ctx, Config({ chunkChars: 10 }))

  const started = await call(ctx, 'translate_start', { source: '/src/b.txt', output: '/out/b.txt' })
  const jobId = started.value.jobId
  const next = await call(ctx, 'translate_next', { jobId })
  await call(ctx, 'translate_next', { jobId, index: next.value.index, translation: 'A' })

  await assert.rejects(
    () => call(ctx, 'translate_next', { jobId, index: next.value.index, translation: 'AGAIN' }),
    /already translated/,
  )
  // The first chunk spans a paragraph break, so its saved form ends with the
  // source's two newlines; the failed second save must not disturb that.
  assert.equal(fs.text('/out/b.txt'), 'A\n\n')
  const status = await call(ctx, 'translate_status', { jobId })
  assert.match(status.value.lastError, /already translated/)
  assert.equal(status.value.translated, 1)
})

test('translate_next rejects a half-specified save', async () => {
  const fs = new MemoryFs()
  fs.put('/src/c.txt', 'hello\n')
  const ctx = makeContext(fs)
  await apply(ctx, Config({ chunkChars: 8 }))
  const started = await call(ctx, 'translate_start', { source: '/src/c.txt', output: '/out/c.txt' })
  await assert.rejects(() => call(ctx, 'translate_next', { jobId: started.value.jobId, index: 1 }), /pass both/)
})

test('translate_next rejects source text copied into translation and allows a retry', async () => {
  const fs = new MemoryFs()
  fs.put('/src/copied.txt', 'Hello world.\n')
  const ctx = makeContext(fs)
  await apply(ctx, Config({ chunkChars: 2000, targetLanguage: '简体中文' }))
  const started = await call(ctx, 'translate_start', { source: '/src/copied.txt', output: '/out/copied.txt' })
  const jobId = started.value.jobId
  const next = await call(ctx, 'translate_next', { jobId })

  await assert.rejects(
    () => call(ctx, 'translate_next', { jobId, index: next.value.index, translation: next.value.sourceText }),
    /identical to the source text/,
  )
  assert.equal(fs.text('/out/copied.txt'), undefined, 'a copied source chunk must not reach the output')
  const failedState = JSON.parse(fs.text('.dsh-translate/copied.json'))
  assert.equal(failedState.chunks[0].status, 'pending')
  assert.equal(failedState.chunks[0].translation, null)
  assert.match(failedState.lastError.message, /identical to the source text/)

  const retry = await call(ctx, 'translate_next', { jobId })
  assert.equal(retry.value.index, next.value.index, 'the rejected chunk remains next')
  const saved = await call(ctx, 'translate_next', { jobId, index: retry.value.index, translation: '你好，世界。\n' })
  assert.equal(saved.value.done, true)
  assert.equal(fs.text('/out/copied.txt'), '你好，世界。\n')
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

test('targetLanguage and sourceLanguage come from the plugin settings', async () => {
  const fs = new MemoryFs()
  fs.put('/src/en.txt', 'Hello world.\n')
  const ctx = makeContext(fs)
  const config = Config({ chunkChars: 2000, sourceLanguage: 'English', targetLanguage: '日本語' })
  await apply(ctx, config)

  const started = await call(ctx, 'translate_start', { source: '/src/en.txt', output: '/out/ja.txt' })
  assert.equal(started.value.targetLanguage, '日本語')
  assert.equal(started.value.sourceLanguage, 'English')

  const next = await call(ctx, 'translate_next', { jobId: started.value.jobId })
  assert.match(next.text, /from English into 日本語/)

  // The language pair is recorded in state, so a fresh context still knows it.
  const status = await call(ctx, 'translate_status', { jobId: started.value.jobId })
  assert.equal(status.value.targetLanguage, '日本語')
  assert.equal(status.value.sourceLanguage, 'English')
})

test('a per-job language override beats the plugin setting and is remembered', async () => {
  const fs = new MemoryFs()
  fs.put('/src/en.txt', 'Hello world.\n')
  const ctx = makeContext(fs)
  const config = Config({ chunkChars: 2000, sourceLanguage: 'English', targetLanguage: '日本語' })
  await apply(ctx, config)

  const started = await call(ctx, 'translate_start', {
    source: '/src/en.txt',
    output: '/out/de.txt',
    targetLanguage: 'Deutsch',
  })
  assert.equal(started.value.targetLanguage, 'Deutsch')
  assert.equal(started.value.sourceLanguage, 'English', 'an unoverridden side keeps the setting')

  const next = await call(ctx, 'translate_next', { jobId: started.value.jobId })
  assert.match(next.text, /into Deutsch/)

  // Editing the plugin setting must not retarget a job already in flight.
  writeVolatile(config, 'targetLanguage', 'Français')
  const again = await call(ctx, 'translate_next', { jobId: started.value.jobId })
  assert.equal(again.value.targetLanguage, 'Deutsch')
})

test('an auto source language yields a detection instruction', async () => {
  const fs = new MemoryFs()
  fs.put('/src/mixed.txt', 'Hello world.\n')
  const ctx = makeContext(fs)
  await apply(ctx, Config({ chunkChars: 2000, targetLanguage: '简体中文' }))

  const started = await call(ctx, 'translate_start', { source: '/src/mixed.txt', output: '/out/mixed.zh.txt' })
  assert.equal(started.value.sourceLanguage, 'auto')
  const next = await call(ctx, 'translate_next', { jobId: started.value.jobId })
  assert.match(next.text, /Translate it into 简体中文/)
  assert.doesNotMatch(next.text, /from auto/)
})

test('multi-byte source keeps byte-exact chunk boundaries', async () => {
  const fs = new MemoryFs()
  const source = `${'这是第一段。'.repeat(30)}\n\n${'这是第二段。'.repeat(30)}\n`
  fs.put('/src/zh.txt', source)
  const ctx = makeContext(fs)
  await apply(ctx, Config({ chunkChars: 60 }))

  const started = await call(ctx, 'translate_start', { source: '/src/zh.txt', output: '/out/zh.txt' })
  const jobId = started.value.jobId
  /** @type {string[]} */
  const seen = []
  for (let guard = 0; guard < 100; guard += 1) {
    const next = await call(ctx, 'translate_next', { jobId })
    if (next.value.mode === 'complete') break
    seen.push(next.value.sourceText)
    await call(ctx, 'translate_next', { jobId, index: next.value.index, translation: `t${next.value.index}` })
  }
  // Reassembled chunks must reproduce the source byte for byte.
  assert.equal(seen.join(''), source)
})
