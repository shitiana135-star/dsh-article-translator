/**
 * Chunked txt translation for DeepSeek Harness.
 *
 * The failure modes this plugin exists to remove, and how it removes them:
 *
 * - "The model reads the whole file and blows its context." The model never
 *   reads the source. `translate_next` returns one planned chunk, and the chunk
 *   plan is computed by streaming the file, so the plugin's own memory stays
 *   flat as well.
 * - "The model forgets which line it reached." Progress is not in the model's
 *   head. It lives in a state file owned by the plugin; every call reports
 *   `chunk N of M` and the next pending chunk, so a fresh or compacted context
 *   resumes exactly where the previous one stopped.
 * - "Every write starts at line 1, so only the last chunk survives." The model
 *   never writes the output file. `translate_next` records the chunk in the
 *   state and rewrites the output file from all finished chunks, so the result
 *   is the translated prefix and nothing can be clobbered out of order.
 * @module dsh-article-translator
 */

import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { buildPlan, readChunkText } from './chunk-plan.js'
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

/** Plugin configuration. */
export const Config = z.object({
  chunkChars: z.number().description('Source characters per translation chunk.').default(2000),
  stateDir: z.string().description('Directory for job state files, relative to the session working directory.').default('.dsh-translate'),
})

const DEFAULT_TARGET_LANGUAGE = '简体中文'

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
 * @returns {Promise<void>} when persisted.
 */
async function writeState(ctx, exec, statePath, state, expectedVersion) {
  const expected = expectedVersion === undefined
    ? { kind: 'createIfAbsent' }
    : { kind: 'replaceIfVersion', version: expectedVersion }
  state.updatedAt = new Date().toISOString()
  await ctx.fs.writeText(
    statePath.target,
    `${JSON.stringify(state, null, 2)}\n`,
    expected,
    exec.signal,
    sandboxPolicyFor(ctx, exec),
  )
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

/** Shared result shape for `translate_next` and `translate_status`. */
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
  },
}

/**
 * Register the translation tools.
 * @param {any} ctx - plugin context carrying `tools`, `fs` and `workingDirectory`.
 * @param {{chunkChars: number, stateDir: string}} config - resolved plugin configuration.
 * @returns {Promise<void>} when registered.
 */
export async function apply(ctx, config) {
  // Reject a bad chunk size instead of silently clamping it: a config that says
  // 150 must not quietly become 200, or the plan the model sees disagrees with
  // the one the operator wrote.
  if (!Number.isInteger(config.chunkChars) || config.chunkChars < 1) {
    throw new Error(`chunkChars must be a positive integer, got ${JSON.stringify(config.chunkChars)}`)
  }
  const chunkChars = config.chunkChars
  const stateDir = config.stateDir

  ctx.tools.register(defineTool({
    name: 'translate_start',
    description:
      'Start a chunked translation job for a txt file. The plugin streams the source, plans chunks and records them in a state file; '
      + 'the source is never loaded into this conversation. Call this once, then call translate_next repeatedly. '
      + 'Re-running with the same jobId on an unfinished job resumes it instead of replanning.',
    parameters: {
      source: { type: 'string', required: true, description: 'Path to the txt file to translate.' },
      output: { type: 'string', required: true, description: 'Path of the txt file to write the translation into.' },
      jobId: { type: 'string', description: 'Stable identifier for this job; defaults to the output file name without extension.' },
      targetLanguage: { type: 'string', description: 'Target language, for the per-chunk instruction. Defaults to 简体中文.' },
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
          outputPath: { type: 'string', required: true },
          statusLine: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.resumed
          ? `Resumed job ${value.jobId} (${value.translated}/${value.total} chunks translated).\n${value.statusLine}\nOutput: ${value.outputPath}`
          : `Planned job ${value.jobId}: ${value.total} chunks over ${value.totalLines} lines, about ${value.chunkChars} characters each.\n`
            + `Output: ${value.outputPath}\nNow call translate_next with this jobId.`,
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
          outputPath: existing.outputPath,
          statusLine: statusLine(existing),
        }
      }

      const { target: sourceTarget } = await resolvePath(ctx, exec, args.source)
      const sourceInfo = await ctx.fs.stat(sourceTarget, exec.signal)
      if (sourceInfo === undefined) throw new Error(`source file ${sourceTarget.displayPath} does not exist`)
      if (sourceInfo.type !== 'file') throw new Error(`source ${sourceTarget.displayPath} is not a regular file`)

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
        targetLanguage: (args.targetLanguage ?? DEFAULT_TARGET_LANGUAGE).trim() || DEFAULT_TARGET_LANGUAGE,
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
    name: 'translate_next',
    description:
      'Return the next untranslated chunk of a translation job, or save the translation of a chunk. '
      + 'With no `index` and no `translation` it returns the next chunk\'s source text and its line range. '
      + 'With `index` and `translation` it saves that chunk and rewrites the output file from all finished chunks, '
      + 'so progress can never be overwritten. Never translate more than the chunk this tool returns.',
    parameters: {
      jobId: { type: 'string', required: true, description: 'Job identifier returned by translate_start.' },
      index: { type: 'integer', description: 'Chunk to save. Omit to fetch the next chunk instead.' },
      translation: { type: 'string', description: 'Translated text for `index`. Omit to fetch the next chunk instead.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          jobId: { type: 'string', required: true },
          mode: { type: 'string', required: true, enum: ['chunk', 'saved', 'complete'] },
          done: { type: 'boolean', required: true },
          translated: { type: 'integer', required: true },
          total: { type: 'integer', required: true },
          outputPath: { type: 'string', required: true },
          statusLine: { type: 'string', required: true },
          index: { type: 'integer', description: 'Chunk number this result refers to.' },
          startLine: { type: 'integer' },
          endLine: { type: 'integer' },
          targetLanguage: { type: 'string' },
          sourceText: { type: 'string', description: 'The chunk to translate; absent when saving.' },
        },
      },
      render: (args, value) => {
        if (value.mode === 'chunk') {
          return [{
            type: 'text',
            text: `Chunk ${value.index} of ${value.total} (source lines ${value.startLine}-${value.endLine}). `
              + `Translate it into ${value.targetLanguage}, then call translate_next with jobId=${value.jobId}, `
              + `index=${value.index} and the translated text as translation.\n\n`
              + `----- BEGIN CHUNK ${value.index} -----\n${value.sourceText}\n----- END CHUNK ${value.index} -----`,
          }]
        }
        if (value.mode === 'saved') {
          return [{
            type: 'text',
            text: `Saved chunk ${value.index}. ${value.statusLine}. Output rewritten: ${value.outputPath}\n`
              + 'Call translate_next again without index/translation for the next chunk.',
          }]
        }
        return [{
          type: 'text',
          text: `Job ${value.jobId} is complete: ${value.translated}/${value.total} chunks translated. Output: ${value.outputPath}`,
        }]
      },
    },
    async execute(args, exec) {
      const jobId = normalizeJobId(args.jobId)
      const wantsSave = args.index !== undefined || args.translation !== undefined
      if (wantsSave && (args.index === undefined || args.translation === undefined)) {
        throw new Error('to save a chunk pass both `index` and `translation`; to fetch the next chunk pass neither')
      }
      const statePath = await resolveStatePath(ctx, exec, stateDir, jobId)
      const { state, version } = await readState(ctx, exec, statePath, jobId)

      if (!wantsSave) {
        const index = nextChunkIndex(state)
        if (index === undefined) {
          return {
            jobId,
            mode: 'complete',
            done: true,
            translated: state.chunks.length,
            total: state.chunks.length,
            outputPath: state.outputPath,
            statusLine: statusLine(state),
          }
        }
        const chunk = state.chunks[index - 1]
        const { target: sourceTarget } = await resolvePath(ctx, exec, state.sourcePath)
        const sourceText = await readChunkText(ctx.fs, sourceTarget, chunk, exec.signal)
        return {
          jobId,
          mode: 'chunk',
          done: false,
          translated: progressOf(state).done,
          total: state.chunks.length,
          outputPath: state.outputPath,
          statusLine: statusLine(state),
          index,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          targetLanguage: state.targetLanguage,
          sourceText,
        }
      }

      const index = args.index
      let updated
      try {
        updated = applyChunk(state, index, args.translation)
      } catch (error) {
        recordFailure(state, index, error instanceof Error ? error.message : String(error))
        await writeState(ctx, exec, statePath, state, version)
        throw error
      }
      await writeState(ctx, exec, statePath, updated.state, version)
      const outputPath = await writeOutput(ctx, exec, updated.state.outputPath, updated.state)
      const progress = progressOf(updated.state)
      return {
        jobId,
        mode: progress.pending === 0 ? 'complete' : 'saved',
        done: progress.pending === 0,
        translated: progress.done,
        total: progress.total,
        outputPath,
        statusLine: statusLine(updated.state),
        index,
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: args.index === undefined ? `Fetch next chunk of ${args.jobId}` : `Save chunk ${args.index} of ${args.jobId}`,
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
        text: `${value.statusLine}\nOutput: ${value.outputPath}`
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
      'A chunked txt translation plugin is loaded. When asked to translate a txt file, do NOT read the file, do NOT '
      + 'translate it in one pass, and do NOT write the output file yourself: call `translate_start` once, then call '
      + '`translate_next` with no arguments other than `jobId` to receive exactly one chunk, translate only that chunk, '
      + 'and call `translate_next` again with `index` and `translation` to save it. Repeat until the result reports '
      + '`done`. The plugin owns chunking, progress and writing, so never paste the whole document into the conversation '
      + 'and never use file-write tools on the output path.',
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
