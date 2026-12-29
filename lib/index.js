/**
 * Chunked txt translation for DeepSeek Harness.
 *
 * Translation runs inside the plugin through a local model, and the
 * conversation model is only an orchestrator: it starts jobs, triggers runs
 * and reads progress metadata. Source and translated text never enter a tool
 * result, so a cloud-hosted conversation model cannot read the document.
 *
 * The failure modes this plugin exists to remove, and how it removes them:
 *
 * - "The model reads the whole file and blows its context." Neither model
 *   receives the whole file. The chunk plan is computed by streaming the file,
 *   and each chunk is sent to the local model alone.
 * - "The model forgets which line it reached." Progress is not in the model's
 *   head. It lives in a state file owned by the plugin; every call reports
 *   `chunk N of M` and the next pending chunk, so a fresh or compacted context
 *   resumes exactly where the previous one stopped.
 * - "Every write starts at line 1, so only the last chunk survives." The
 *   conversation model never writes the output file. `translate_run` records
 *   each chunk in the state and rewrites the output file from all finished
 *   chunks, so the result is the translated prefix and nothing can be
 *   clobbered out of order.
 * @module dsh-article-translator
 */

import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { buildPlan, readChunkText } from './chunk-plan.js'
import { translateChunkWithLocalModel } from './local-translator.js'
import {
  applyChunk,
  initialState,
  nextChunkIndex,
  normalizeJobId,
  parseState,
  progressOf,
  recordFailure,
  renderOutput,
  stateFileName,
} from './state.js'

export const name = 'article-translator'
export const inject = ['tools', 'fs', 'systemPrompt', 'workingDirectory']

/**
 * Plugin configuration.
 *
 * `chunkChars`, `sourceLanguage` and `targetLanguage` are volatile: the Plugins
 * page writes them into the running plugin without remounting it, so a job in
 * flight keeps its tools and a new job picks up the new values. `stateDir` is
 * ordinary config on purpose — moving a running job's state file mid-flight
 * would orphan it, so it only changes when the plugin restarts.
 */
export const Config = z.object({
  chunkChars: z.number().step(1).min(1)
    .description('Maximum number of source characters handed to the model per chunk, including line breaks.')
    .default(2000)
    .volatile(),
  sourceLanguage: z.string()
    .description('Language the source documents are written in, or "auto" to let the model detect it.')
    .default('auto')
    .volatile(),
  targetLanguage: z.string()
    .description('Language translations are written in.')
    .default('简体中文')
    .volatile(),
  localEndpoint: z.string()
    .description('Base URL of the local OpenAI-compatible chat completions endpoint, for example http://127.0.0.1:11434/v1.')
    .default('http://127.0.0.1:11434/v1')
    .volatile(),
  localModel: z.string()
    .description('Model name served by the local endpoint, for example qwen2.5:7b.')
    .default('')
    .volatile(),
  stateDir: z.string().description('Directory for job state files, relative to the session working directory.').default('.dsh-translate'),
})

/** Target language used when neither the config nor the call names one. */
export const DEFAULT_TARGET_LANGUAGE = '简体中文'

/** Source language used when neither the config nor the call names one. */
export const DEFAULT_SOURCE_LANGUAGE = 'auto'

/** Upper bound on how many chunks one `translate_run` call may process. */
export const MAX_RUN_CHUNKS = 50

/**
 * Read a config field that may be a live volatile reference.
 *
 * A volatile field parses to `{ get(), [cosmokit.volatile.write] }` and is
 * updated in place by the loader when the Plugins page saves, so the value has
 * to be read per call rather than captured once in `apply`.
 * @param {any} field - config field as parsed from the schema.
 * @returns {any} the current plain value.
 */
function currentValue(field) {
  if (field !== null && typeof field === 'object' && typeof field.get === 'function') return field.get()
  return field
}

/**
 * Read a language field, falling back to a default for a blank value.
 * @param {any} field - config field as parsed from the schema.
 * @param {string} fallback - value to use when the field is blank.
 * @returns {string} the language to name in the model instruction.
 */
function currentLanguage(field, fallback) {
  const value = currentValue(field)
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback
}

/**
 * Read and validate the chunk size.
 *
 * The schema already bounds the field, but a config written by hand or passed
 * by a test can still be wrong, and a silently clamped chunk size would make
 * the plan the model sees disagree with the one the operator asked for.
 * @param {{chunkChars: any}} config - resolved plugin configuration.
 * @returns {number} a positive integer chunk size.
 */
function currentChunkChars(config) {
  const value = currentValue(config.chunkChars)
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`chunkChars must be a positive integer, got ${JSON.stringify(value)}`)
  }
  return value
}

/**
 * Read and validate the local model settings.
 *
 * The endpoint must be an http(s) URL and the model name must be set before a
 * chunk can be sent; failing here (before any mutation) keeps the job intact
 * and tells the operator exactly which setting is missing.
 * @param {{localEndpoint: any, localModel: any}} config - resolved plugin configuration.
 * @returns {{endpoint: string, model: string}} normalized local model settings.
 */
function localModelSettings(config) {
  const endpoint = String(currentValue(config.localEndpoint) ?? '').trim().replace(/\/+$/, '')
  const model = String(currentValue(config.localModel) ?? '').trim()
  if (endpoint.length === 0) {
    throw new Error('localEndpoint is not configured; set the local model endpoint in Plugins → Article translator')
  }
  let url
  try {
    url = new URL(endpoint)
  } catch {
    throw new Error('localEndpoint is not a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('localEndpoint must be an http:// or https:// URL')
  }
  if (model.length === 0) {
    throw new Error('localModel is not configured; set the local model name in Plugins → Article translator')
  }
  return { endpoint, model }
}

/**
 * Resolve the session working directory and use it as the fs anchor, mirroring
 * what `dsh-tool-fs` does for its own path arguments.
 * @param {import('@deepseek-ai/dsh-tools').ToolsService} tools - unused, kept for symmetry.
 * @param {{ctx: any, exec: any}} scope - plugin context and tool execution.
 * @returns {Promise<{cwd?: string, signal?: AbortSignal}>} resolve options.
 */
async function sessionResolveOptions(ctx, exec) {
  const cwd = exec.agent === undefined
    ? undefined
    : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  return { ...(cwd !== undefined ? { cwd } : {}), signal: exec.signal }
}

/**
 * Resolve a model-supplied path against the session working directory.
 * @param {any} ctx - plugin context.
 * @param {any} exec - tool execution.
 * @param {string} path - model-supplied path.
 * @returns {Promise<{target: any, options: {cwd?: string, signal?: AbortSignal}}>} resolved target.
 */
async function resolvePath(ctx, exec, path) {
  const options = await sessionResolveOptions(ctx, exec)
  const target = await ctx.fs.resolve(path, options)
  return { target, options }
}

/**
 * Resolve the state file for a job id, creating the directory implicitly on write.
 * @param {any} ctx - plugin context.
 * @param {any} exec - tool execution.
 * @param {string} stateDir - configured state directory.
 * @param {string} jobId - normalized job id.
 * @returns {Promise<{target: any, options: {cwd?: string, signal?: AbortSignal}}>} resolved target.
 */
async function resolveStatePath(ctx, exec, stateDir, jobId) {
  const joined = stateDir.length === 0 ? stateFileName(jobId) : `${stateDir.replace(/[\\/]+$/, '')}/${stateFileName(jobId)}`
  return resolvePath(ctx, exec, joined)
}

/**
 * Read a job's state file.
 * @param {any} ctx - plugin context.
 * @param {any} exec - tool execution.
 * @param {{target: any, options: {cwd?: string, signal?: AbortSignal}}} statePath - resolved state target.
 * @param {string} jobId - job id, for error messages.
 * @returns {Promise<{state: Record<string, any>, version: any}>} state and its fs version.
 */
async function readState(ctx, exec, statePath, jobId) {
  const info = await ctx.fs.stat(statePath.target, exec.signal)
  if (info === undefined) {
    throw new Error(`no translation job ${JSON.stringify(jobId)}: call translate_start first`)
  }
  const raw = await ctx.fs.readText(statePath.target, exec.signal)
  return { state: parseState(raw, statePath.target.displayPath), version: info.version }
}

/**
 * Resolve the sandbox policy this call must be fenced by.
 *
 * Passing no policy makes the sandbox fall back to `ctx.sandboxPolicy.resolve()`
 * WITHOUT a session, whose `workspaceRoot` is the dsh process's start directory
 * rather than this session's working directory — so a legitimate write inside
 * the workspace is denied. Naming the session makes the fence agree with the
 * `cwd` we resolved paths against.
 * @param {any} ctx - plugin context.
 * @param {any} exec - tool execution.
 * @returns {any} the resolved policy, or undefined when no policy service is mounted.
 */
function sandboxPolicyFor(ctx, exec) {
  const service = ctx.get?.('sandboxPolicy')
  if (service === undefined) return undefined
  const session = exec.agent?.session
  return service.resolve(session === undefined ? {} : { session })
}

/**
 * Write a job's state file, guarding against a concurrent writer.
 * @param {any} ctx - plugin context.
 * @param {any} exec - tool execution.
 * @param {{target: any, options: {cwd?: string, signal?: AbortSignal}}} statePath - resolved state target.
 * @param {Record<string, any>} state - state to persist.
 * @param {any} expectedVersion - version read before mutating, or undefined to create.
 * @returns {Promise<string|undefined>} the version written, for the next guarded write.
 */
async function writeState(ctx, exec, statePath, state, expectedVersion) {
  const expected = expectedVersion === undefined
    ? { kind: 'createIfAbsent' }
    : { kind: 'replaceIfVersion', version: expectedVersion }
  state.updatedAt = new Date().toISOString()
  const result = await ctx.fs.writeText(
    statePath.target,
    `${JSON.stringify(state, null, 2)}\n`,
    expected,
    exec.signal,
    sandboxPolicyFor(ctx, exec),
  )
  if (result !== null && typeof result === 'object' && typeof result.version === 'string') return result.version
  const info = await ctx.fs.stat(statePath.target, exec.signal)
  return info?.version
}

/**
 * Write the translated output file from state.
 * @param {any} ctx - plugin context.
 * @param {any} exec - tool execution.
 * @param {string} outputPath - model-supplied output path.
 * @param {Record<string, any>} state - job state.
 * @returns {Promise<string>} the display path written.
 */
async function writeOutput(ctx, exec, outputPath, state) {
  const { target } = await resolvePath(ctx, exec, outputPath)
  const body = renderOutput(state)
  const info = await ctx.fs.stat(target, exec.signal)
  await ctx.fs.writeText(
    target,
    body,
    info === undefined ? { kind: 'createIfAbsent' } : { kind: 'replaceIfVersion', version: info.version },
    exec.signal,
    sandboxPolicyFor(ctx, exec),
  )
  return target.displayPath
}

/**
 * Build the short human-readable status line shared by every tool result.
 * @param {Record<string, any>} state - job state.
 * @returns {string} status summary.
 */
function statusLine(state) {
  const progress = progressOf(state)
  const next = nextChunkIndex(state)
  const tail = next === undefined
    ? 'all chunks are translated'
    : `next is chunk ${next} (lines ${state.chunks[next - 1].startLine}-${state.chunks[next - 1].endLine})`
  return `${state.jobId}: ${progress.done}/${progress.total} chunks translated, ${tail}`
}

/** Result shape shared by `translate_status`. */
const chunkResultSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    jobId: { type: 'string', required: true },
    done: { type: 'boolean', required: true, description: 'True when every chunk has been translated.' },
    translated: { type: 'integer', required: true },
    total: { type: 'integer', required: true },
    outputPath: { type: 'string', required: true },
    statusLine: { type: 'string', required: true },
    sourceLanguage: { type: 'string', required: true },
    targetLanguage: { type: 'string', required: true },
  },
}

/**
 * Register the translation tools.
 * @param {any} ctx - plugin context carrying `tools`, `fs` and `workingDirectory`.
 * @param {{chunkChars: any, sourceLanguage: any, targetLanguage: any, stateDir: string}} config - resolved plugin configuration.
 * @returns {Promise<void>} when registered.
 */
export async function apply(ctx, config) {
  // Validate the startup value instead of silently clamping it: a config that
  // says 150 must not quietly become 200, or the plan the model sees disagrees
  // with the one the operator wrote. Later edits are validated the same way on
  // every call, because the Plugins page writes volatile fields in place.
  currentChunkChars(config)
  // `stateDir` is ordinary config, so it is fixed for this mount; the volatile
  // fields are re-read per call.
  const stateDir = config.stateDir

  ctx.tools.register(defineTool({
    name: 'translate_start',
    description:
      'Start a chunked translation job for a txt file. The plugin streams the source, plans chunks and records them in a state file; '
      + 'the source is never loaded into this conversation. Call this once, then call translate_run repeatedly. '
      + 'Re-running with the same jobId on an unfinished job resumes it instead of replanning.',
    parameters: {
      source: { type: 'string', required: true, description: 'Path to the txt file to translate.' },
      output: { type: 'string', required: true, description: 'Path of the txt file to write the translation into.' },
      jobId: { type: 'string', description: 'Stable identifier for this job; defaults to the output file name without extension.' },
      targetLanguage: { type: 'string', description: 'Target language for this job, overriding the plugin setting. Defaults to the plugin\'s targetLanguage.' },
      sourceLanguage: { type: 'string', description: 'Source language for this job, overriding the plugin setting. Defaults to the plugin\'s sourceLanguage.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          jobId: { type: 'string', required: true },
          resumed: { type: 'boolean', required: true },
          translated: { type: 'integer', required: true },
          total: { type: 'integer', required: true },
          totalLines: { type: 'integer', required: true },
          chunkChars: { type: 'integer', required: true },
          sourceLanguage: { type: 'string', required: true },
          targetLanguage: { type: 'string', required: true },
          outputPath: { type: 'string', required: true },
          statusLine: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.resumed
          ? `Resumed job ${value.jobId} (${value.translated}/${value.total} chunks translated).\n${value.statusLine}\nOutput: ${value.outputPath}`
          : `Planned job ${value.jobId}: ${value.total} chunks over ${value.totalLines} lines, at most ${value.chunkChars} characters each, `
            + `${value.sourceLanguage === DEFAULT_SOURCE_LANGUAGE ? 'source language detected per chunk' : `from ${value.sourceLanguage}`} into ${value.targetLanguage}.\n`
            + `Output: ${value.outputPath}\nNow call translate_run with this jobId.`,
      }],
    },
    async execute(args, exec) {
      const jobId = normalizeJobId(args.jobId ?? defaultJobId(args.output))
      const statePath = await resolveStatePath(ctx, exec, stateDir, jobId)
      const existingInfo = await ctx.fs.stat(statePath.target, exec.signal)
      if (existingInfo !== undefined) {
        const existing = parseState(await ctx.fs.readText(statePath.target, exec.signal), statePath.target.displayPath)
        const progress = progressOf(existing)
        return {
          jobId,
          resumed: true,
          translated: progress.done,
          total: progress.total,
          totalLines: existing.totalLines,
          chunkChars: existing.chunkChars,
          sourceLanguage: existing.sourceLanguage ?? DEFAULT_SOURCE_LANGUAGE,
          targetLanguage: existing.targetLanguage,
          outputPath: existing.outputPath,
          statusLine: statusLine(existing),
        }
      }

      const { target: sourceTarget } = await resolvePath(ctx, exec, args.source)
      const sourceInfo = await ctx.fs.stat(sourceTarget, exec.signal)
      if (sourceInfo === undefined) throw new Error(`source file ${sourceTarget.displayPath} does not exist`)
      if (sourceInfo.type !== 'file') throw new Error(`source ${sourceTarget.displayPath} is not a regular file`)

      // The plugin settings are the defaults; a call may override either side
      // for one job, and the job keeps the pair it started with.
      const chunkChars = currentChunkChars(config)
      const sourceLanguage = (args.sourceLanguage ?? currentLanguage(config.sourceLanguage, DEFAULT_SOURCE_LANGUAGE)).trim()
        || DEFAULT_SOURCE_LANGUAGE
      const targetLanguage = (args.targetLanguage ?? currentLanguage(config.targetLanguage, DEFAULT_TARGET_LANGUAGE)).trim()
        || DEFAULT_TARGET_LANGUAGE

      const plan = await buildPlan(await ctx.fs.streamText(sourceTarget, exec.signal), {
        chunkChars,
        signal: exec.signal,
      })
      if (plan.chunks.length === 0) throw new Error(`source ${sourceTarget.displayPath} is empty`)

      const state = initialState({
        jobId,
        sourcePath: sourceTarget.displayPath,
        outputPath: args.output,
        chunkChars,
        sourceLanguage,
        targetLanguage,
        plan,
      })
      await writeState(ctx, exec, statePath, state, undefined)
      return {
        jobId,
        resumed: false,
        translated: 0,
        total: state.chunks.length,
        totalLines: state.totalLines,
        chunkChars,
        sourceLanguage,
        targetLanguage,
        outputPath: state.outputPath,
        statusLine: statusLine(state),
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `Start translation job ${args.jobId ?? defaultJobId(args.output)}`,
      kind: 'other',
      rawInput: args,
    }),
  }))

  ctx.tools.register(defineTool({
    name: 'translate_run',
    description:
      'Translate the next pending chunk(s) of a translation job with the configured local model and save them. '
      + 'The local model reads the source and returns the translation entirely inside the plugin; '
      + 'this tool returns only progress metadata, never source or translated text. '
      + 'Call repeatedly with the same jobId until `done` is true.',
    parameters: {
      jobId: { type: 'string', required: true, description: 'Job identifier returned by translate_start.' },
      maxChunks: { type: 'integer', description: 'Maximum number of pending chunks to translate in this call, from 1 to 50. Defaults to 1.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          jobId: { type: 'string', required: true },
          mode: { type: 'string', required: true, enum: ['progress', 'complete'] },
          done: { type: 'boolean', required: true },
          translated: { type: 'integer', required: true },
          total: { type: 'integer', required: true },
          processed: { type: 'integer', required: true },
          outputPath: { type: 'string', required: true },
          statusLine: { type: 'string', required: true },
        },
      },
      render: (_args, value) => {
        if (value.mode === 'complete') {
          return [{
            type: 'text',
            text: `Job ${value.jobId} is complete: ${value.translated}/${value.total} chunks translated. Output: ${value.outputPath}`,
          }]
        }
        return [{
          type: 'text',
          text: `Translated ${value.processed} chunk(s) with the local model. ${value.statusLine}. Output: ${value.outputPath}\n`
            + 'Call translate_run again with the same jobId for the next chunks.',
        }]
      },
    },
    async execute(args, exec) {
      const jobId = normalizeJobId(args.jobId)
      const maxChunks = args.maxChunks ?? 1
      if (!Number.isInteger(maxChunks) || maxChunks < 1 || maxChunks > MAX_RUN_CHUNKS) {
        throw new Error(`maxChunks must be an integer between 1 and ${MAX_RUN_CHUNKS}`)
      }
      const statePath = await resolveStatePath(ctx, exec, stateDir, jobId)
      const loaded = await readState(ctx, exec, statePath, jobId)
      const state = loaded.state
      let version = loaded.version
      const pending = state.chunks.filter((chunk) => chunk.status !== 'done').slice(0, maxChunks)
      let processed = 0
      let outputPath = state.outputPath

      if (pending.length > 0) {
        const local = localModelSettings(config)
        const { target: sourceTarget } = await resolvePath(ctx, exec, state.sourcePath)
        for (const chunk of pending) {
          try {
            const sourceText = await readChunkText(ctx.fs, sourceTarget, chunk, exec.signal)
            const translation = await translateChunkWithLocalModel({
              endpoint: local.endpoint,
              model: local.model,
              sourceLanguage: state.sourceLanguage ?? DEFAULT_SOURCE_LANGUAGE,
              targetLanguage: state.targetLanguage,
              sourceText,
              signal: exec.signal,
            })
            if (translation === sourceText) {
              throw new Error('local model returned text identical to the source chunk; nothing was saved')
            }
            applyChunk(state, chunk.index, translation)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            recordFailure(state, chunk.index, message)
            version = await writeState(ctx, exec, statePath, state, version)
            if (processed > 0) outputPath = await writeOutput(ctx, exec, state.outputPath, state)
            throw new Error(message)
          }
          version = await writeState(ctx, exec, statePath, state, version)
          processed += 1
        }
        outputPath = await writeOutput(ctx, exec, state.outputPath, state)
      }

      const progress = progressOf(state)
      const done = progress.pending === 0
      return {
        jobId,
        mode: done ? 'complete' : 'progress',
        done,
        translated: progress.done,
        total: progress.total,
        processed,
        outputPath,
        statusLine: statusLine(state),
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `Translate next chunks of ${args.jobId}`,
      kind: 'other',
      rawInput: args,
    }),
  }))

  ctx.tools.register(defineTool({
    name: 'translate_status',
    description:
      'Report a translation job\'s progress without reading any source or output text. '
      + 'Use it when you are unsure which chunk comes next, or after a context reset to re-orient.',
    parameters: {
      jobId: { type: 'string', required: true, description: 'Job identifier returned by translate_start.' },
    },
    output: {
      schema: {
        ...chunkResultSchema,
        properties: {
          ...chunkResultSchema.properties,
          state: { type: 'string', required: true, enum: ['translating', 'done', 'failed'] },
          lastError: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.statusLine}\nOutput: ${value.outputPath}\n`
          + `Languages: ${value.sourceLanguage === DEFAULT_SOURCE_LANGUAGE ? 'auto-detected' : value.sourceLanguage} → ${value.targetLanguage}`
          + (value.lastError === undefined ? '' : `\nLast error: ${value.lastError}`),
      }],
    },
    async execute(args, exec) {
      const jobId = normalizeJobId(args.jobId)
      const statePath = await resolveStatePath(ctx, exec, stateDir, jobId)
      const { state } = await readState(ctx, exec, statePath, jobId)
      const progress = progressOf(state)
      const result = {
        jobId,
        done: progress.pending === 0,
        translated: progress.done,
        total: progress.total,
        outputPath: state.outputPath,
        statusLine: statusLine(state),
        sourceLanguage: state.sourceLanguage ?? DEFAULT_SOURCE_LANGUAGE,
        targetLanguage: state.targetLanguage,
        state: state.status,
      }
      if (state.lastError !== null && state.lastError !== undefined) {
        result.lastError = `${state.lastError.message} (chunk ${state.lastError.chunkIndex})`
      }
      return result
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `Translation status of ${args.jobId}`,
      kind: 'other',
      rawInput: args,
    }),
  }))

  ctx.systemPrompt.section({
    name: 'article-translator',
    order: 620,
    text:
      'A chunked txt translation plugin is loaded. Translation runs inside the plugin through a local model; this '
      + 'conversation must never receive, read or repeat any source or translated text. When asked to translate a txt '
      + 'file, do NOT read the file, do NOT open the output or state files, do NOT translate anything yourself, and do '
      + 'NOT write the output file yourself: call `translate_start` once, then call `translate_run` with the jobId '
      + 'repeatedly (optionally with `maxChunks`, 1 to 50) until it reports `done`. `translate_run` translates pending '
      + 'chunks in the plugin and returns only progress metadata. Never call file-read or shell tools on the source file, '
      + 'the output file, or the state directory, and never pass document text in tool arguments. Chunk size, source '
      + 'language, target language and local model come from the plugin settings; pass `sourceLanguage` or '
      + '`targetLanguage` to `translate_start` only when the user asks for something different for this one job.',
  })
}

/**
 * Derive a job id from an output path when the model does not supply one.
 * @param {string} outputPath - model-supplied output path.
 * @returns {string} a stable id.
 */
function defaultJobId(outputPath) {
  const base = String(outputPath ?? '').split(/[\\/]/).pop() ?? ''
  const stem = base.replace(/\.[^.]*$/, '')
  return stem.length > 0 ? stem : 'translation'
}
