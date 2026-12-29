/**
 * Verify the plugin passes a session-scoped sandbox policy to `writeText`.
 *
 * The bug this guards against: `writeText` without a policy makes the fence
 * fall back to `ctx.sandboxPolicy.resolve()` with NO session, whose
 * `workspaceRoot` is the dsh process's start directory instead of the session
 * working directory, so a legitimate in-workspace write is denied.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

const DSH = 'file:///C:/Users/Administrator/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/'
registerHooks({
  resolve(specifier, context, nextResolve) {
    const mapping = {
      '@deepseek-ai/schemastery': `${DSH}schemastery/lib/index.mjs`,
      '@deepseek-ai/dsh-tools': `${DSH}dsh-tools/lib/index.js`,
    }
    return nextResolve(mapping[specifier] ?? specifier, context)
  },
})

const { apply, Config } = await import('../lib/index.js')

/** Records every write so the test can inspect the policy argument. */
class RecordingFs {
  constructor() { this.writes = []; this.files = new Map() }
  async resolve(path) { return { displayPath: path, targetKey: path, path } }
  async stat(target) {
    const found = this.files.get(target.path)
    return found === undefined ? undefined : { version: found.version, type: 'file', size: found.size }
  }
  async readText(target) { return this.files.get(target.path).text }
  async streamText(target) {
    const text = this.files.get(target.path).text
    return (async function* one() { yield text })()
  }
  async readByteRange(target, range) {
    const buffer = Buffer.from(this.files.get(target.path).text, 'utf8')
    return new Uint8Array(buffer.subarray(range.offset, range.offset + range.length))
  }
  async writeText(target, content, expected, signal, sandboxPolicy) {
    this.writes.push({ path: target.path, content, expected, sandboxPolicy })
    this.files.set(target.path, { text: content, version: `v${this.writes.length}`, size: content.length })
    return { operation: 'create', version: `v${this.writes.length}` }
  }
}

test('every writeText carries a session-scoped sandbox policy', async (t) => {
  const fs = new RecordingFs()
  fs.files.set('src.txt', { text: 'alpha\n\nbeta\n', version: 'v0', size: 12 })

  const originalFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: '译文\n' } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

  /** @type {Array<Record<string, unknown>>} */
  const resolveCalls = []
  const session = { id: 'session-1', header: { cwd: '/workspace' } }
  const sandboxPolicy = {
    resolve(request = {}) {
      resolveCalls.push(request)
      // Mirror the real service: the workspace root comes from the session cwd,
      // and falls back to the process cwd when no session is named.
      return {
        mode: 'workspace-write',
        workspaceRoot: request.session?.header.cwd ?? 'C:/process/cwd',
      }
    },
  }

  const tools = new Map()
  const ctx = {
    fs,
    get: (name) => (name === 'sandboxPolicy' ? sandboxPolicy : undefined),
    tools: { register: (definition) => tools.set(definition.name, definition) },
    workingDirectory: { ensure: async () => '/workspace' },
    systemPrompt: { section: () => () => {} },
  }
  await apply(ctx, Config({ chunkChars: 10, localModel: 'test-model' }))

  const exec = {
    callId: 'c1',
    signal: new AbortController().signal,
    agent: { session },
  }
  const run = async (name, args) => {
    const tool = tools.get(name)
    return tool.execute(args, exec)
  }

  const started = await run('translate_start', { source: 'src.txt', output: 'out.txt' })
  await run('translate_run', { jobId: started.jobId })

  assert.ok(fs.writes.length >= 2, 'state and output must both be written')
  for (const write of fs.writes) {
    assert.ok(write.sandboxPolicy !== undefined, `${write.path} must be fenced by an explicit policy`)
    assert.equal(
      write.sandboxPolicy.workspaceRoot,
      '/workspace',
      `${write.path} must be fenced by the SESSION workspace, not the process cwd`,
    )
  }
  assert.ok(
    resolveCalls.every((request) => request.session === session),
    'the policy must be resolved with the executing session',
  )
})

test('a missing policy service still works (no policy argument)', async () => {
  const fs = new RecordingFs()
  fs.files.set('src.txt', { text: 'alpha\n', version: 'v0', size: 6 })

  const tools = new Map()
  const ctx = {
    fs,
    get: () => undefined,
    tools: { register: (definition) => tools.set(definition.name, definition) },
    workingDirectory: { ensure: async () => '/workspace' },
    systemPrompt: { section: () => () => {} },
  }
  await apply(ctx, Config({ chunkChars: 10 }))
  const exec = { callId: 'c2', signal: new AbortController().signal, agent: { session: { header: { cwd: '/workspace' } } } }
  const started = await tools.get('translate_start').execute({ source: 'src.txt', output: 'out.txt' }, exec)
  assert.equal(started.resumed, false)
  assert.ok(fs.writes.length >= 1)
  assert.equal(fs.writes[0].sandboxPolicy, undefined)
})
