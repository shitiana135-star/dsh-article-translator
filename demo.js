/**
 * Runnable demo of the three translation tools.
 *
 * Drives the real plugin (`lib/index.js`) against the real filesystem, printing
 * the exact arguments each tool receives and the exact value it returns, so the
 * contract is visible rather than described.
 *
 *   node demo.js
 */
import { registerHooks } from 'node:module'
import { readFile, writeFile, stat, mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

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

const { apply, Config } = await import('./lib/index.js')

/** Real-filesystem stand-in for the `ctx.fs` port, rooted at this directory. */
class DiskFs {
  #root
  constructor(root) { this.#root = root }
  #path(target) { return join(this.#root, target.key) }

  async resolve(path) {
    return { displayPath: path, targetKey: path, key: path }
  }
  async stat(target) {
    try {
      const info = await stat(this.#path(target))
      return { version: `${info.size}:${info.mtimeMs}`, type: info.isFile() ? 'file' : 'directory', size: info.size }
    } catch {
      return undefined
    }
  }
  async readText(target) { return readFile(this.#path(target), 'utf8') }
  async streamText(target) {
    const text = await readFile(this.#path(target), 'utf8')
    return (async function* pieces() {
      for (let i = 0; i < text.length; i += 64) yield text.slice(i, i + 64)
    })()
  }
  async readByteRange(target, range) {
    const bytes = await readFile(this.#path(target))
    return new Uint8Array(bytes.subarray(range.offset, range.offset + range.length))
  }
  async writeText(target, content, expected) {
    const path = this.#path(target)
    const before = await this.stat(target)
    if (expected?.kind === 'createIfAbsent' && before !== undefined) throw new Error(`FS_NOT_OBSERVED: ${target.key}`)
    if (expected?.kind === 'replaceIfVersion' && before?.version !== expected.version) throw new Error(`FS_STALE_VERSION: ${target.key}`)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content, 'utf8')
    return { operation: before === undefined ? 'create' : 'update', version: `${content.length}` }
  }
}

const fs = new DiskFs(process.cwd())
const tools = new Map()
const ctx = {
  fs,
  tools: { register: (definition) => tools.set(definition.name, definition) },
  workingDirectory: { ensure: async () => process.cwd() },
  systemPrompt: { section: () => () => {} },
}
await apply(ctx, Config({ chunkChars: 150, stateDir: '.demo-state' }))

/** Call a tool exactly as the runtime does, printing input and output. */
async function call(name, args) {
  const tool = tools.get(name)
  const value = await tool.execute(args, { callId: 'demo', name, arguments: args, signal: new AbortController().signal })
  console.log(`\n>>> ${name}(${JSON.stringify(args)})`)
  console.log(JSON.stringify(value, null, 2))
  console.log('--- rendered to the model ---')
  console.log(tool.output.render(args, value).map((block) => block.text).join('\n'))
  return value
}

await rm('.demo-state', { recursive: true, force: true })
await rm('demo-output.txt', { force: true })
await writeFile('demo-source.txt', [
  'The old lighthouse stood at the edge of the cliff.',
  'Waves broke against the rocks below, patient and endless.',
  '',
  'For thirty years the keeper had climbed those stairs every night.',
  'He never once let the light go out.',
  '',
  'When the storm came, the village below went dark.',
  'But the beam kept turning, sweeping the water.',
  '',
].join('\n'), 'utf8')

// 1. Plan the job.
const started = await call('translate_start', {
  source: 'demo-source.txt',
  output: 'demo-output.txt',
  targetLanguage: '简体中文',
})
const jobId = started.jobId

// 2. Translate chunk by chunk.
for (let guard = 0; guard < 20; guard += 1) {
  const next = await call('translate_next', { jobId })
  if (next.mode === 'complete') break

  // A real model would translate here; the demo just tags the chunk so the
  // accumulated output stays readable.
  await call('translate_next', {
    jobId,
    index: next.index,
    translation: `【第 ${next.index} 块译文】\n${next.sourceText}`,
  })
}

// 3. Report.
await call('translate_status', { jobId })

console.log('\n=== demo-output.txt ===')
console.log(await readFile('demo-output.txt', 'utf8'))
console.log('=== demo-source.txt (unchanged) ===')
console.log(await readFile('demo-source.txt', 'utf8'))
