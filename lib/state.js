/**
 * Durable translation-job state.
 *
 * The plugin, not the model, owns "where am I". State lives in one JSON file
 * per job under the session working directory so it survives context loss,
 * compaction, restarts and a different model picking the job up. Every mutation
 * is a whole-file rewrite guarded by the version returned from the previous
 * read, which turns concurrent or stale writers into a loud `FS_STALE_VERSION`
 * instead of a silently lost chunk.
 * @module dsh-article-translator/state
 */

/** Current on-disk state schema version. */
export const STATE_VERSION = 1

/** Job lifecycle states. */
export const JOB_STATUSES = ['planning', 'translating', 'done', 'failed']

/**
 * Build a filesystem-safe state file name for one job.
 * @param {string} jobId - caller-chosen identifier.
 * @returns {string} `<jobId>.json`, with unsafe characters replaced.
 */
export function stateFileName(jobId) {
  const safe = String(jobId).replace(/[^A-Za-z0-9._-]+/g, '_')
  if (safe.length === 0 || safe === '.' || safe === '..') {
    throw new Error(`invalid job id ${JSON.stringify(jobId)}: use letters, digits, dot, dash or underscore`)
  }
  return `${safe}.json`
}

/**
 * Validate the parts of a job id that the file name cannot express.
 * @param {string} jobId - caller-chosen identifier.
 * @returns {string} the trimmed id.
 */
export function normalizeJobId(jobId) {
  const id = String(jobId ?? '').trim()
  if (id.length === 0) throw new Error('jobId must be a non-empty string')
  if (id.length > 120) throw new Error('jobId must be at most 120 characters')
  stateFileName(id)
  return id
}

/**
 * Create the initial state object for a job that has a plan but no translation.
 * @param {{jobId: string, sourcePath: string, outputPath: string, chunkChars: number, sourceLanguage?: string, targetLanguage: string, plan: {chunks: Array<{index: number, startLine: number, endLine: number, startByte: number, endByte: number}>, totalLines: number, totalBytes: number}}} init
 * @returns {Record<string, unknown>} the state document.
 */
export function initialState(init) {
  const chunks = init.plan.chunks.map((chunk) => ({
    index: chunk.index,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    startByte: chunk.startByte,
    endByte: chunk.endByte,
    // How many newlines the source chunk ended with. The model's translation
    // normally keeps only one, which collapses paragraph breaks; saving re-adds
    // the rest so the output keeps the source's paragraph structure.
    trailingNewlines: chunk.trailingNewlines ?? 0,
    status: 'pending',
    translation: null,
  }))
  return {
    stateVersion: STATE_VERSION,
    jobId: init.jobId,
    status: 'translating',
    sourcePath: init.sourcePath,
    outputPath: init.outputPath,
    // `auto` means the model detects the source language per chunk; a named
    // language is only a hint in the instruction, never a gate on the text.
    sourceLanguage: init.sourceLanguage ?? 'auto',
    targetLanguage: init.targetLanguage,
    chunkChars: init.chunkChars,
    totalLines: init.plan.totalLines,
    totalBytes: init.plan.totalBytes,
    chunks,
    lastError: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

/**
 * Parse and structurally validate a state document read from disk.
 * @param {string} raw - file contents.
 * @param {string} displayPath - path used in error messages.
 * @returns {Record<string, unknown>} the validated state.
 */
export function parseState(raw, displayPath) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`translation state ${displayPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`translation state ${displayPath} is not a JSON object`)
  }
  if (parsed.stateVersion !== STATE_VERSION) {
    throw new Error(
      `translation state ${displayPath} has stateVersion ${JSON.stringify(parsed.stateVersion)}, `
      + `but this plugin understands ${STATE_VERSION}`,
    )
  }
  if (!Array.isArray(parsed.chunks) || parsed.chunks.length === 0) {
    throw new Error(`translation state ${displayPath} has no chunks`)
  }
  for (const chunk of parsed.chunks) {
    if (!Number.isInteger(chunk?.index) || typeof chunk.startByte !== 'number' || typeof chunk.endByte !== 'number') {
      throw new Error(`translation state ${displayPath} has a malformed chunk entry`)
    }
    if (chunk.status !== 'pending' && chunk.status !== 'done') {
      throw new Error(`translation state ${displayPath} chunk ${chunk.index} has status ${JSON.stringify(chunk.status)}`)
    }
  }
  return parsed
}

/**
 * Count chunks by status.
 * @param {{chunks: Array<{status: string}>}} state - job state.
 * @returns {{done: number, pending: number, total: number}} counts.
 */
export function progressOf(state) {
  const done = state.chunks.filter((chunk) => chunk.status === 'done').length
  return { done, pending: state.chunks.length - done, total: state.chunks.length }
}

/**
 * First chunk that still needs translation, or undefined when the job is done.
 * @param {{chunks: Array<{status: string}>}} state - job state.
 * @returns {number|undefined} 1-based chunk index.
 */
export function nextChunkIndex(state) {
  const next = state.chunks.find((chunk) => chunk.status !== 'done')
  return next?.index
}

/**
 * Compose the output file body from the state, in chunk order.
 *
 * Only `done` chunks contribute, so a partially translated file always reads as
 * the translated prefix of the source and never as a stale or reordered mix.
 * @param {{chunks: Array<{status: string, translation: string|null}>}} state - job state.
 * @returns {string} the file body.
 */
export function renderOutput(state) {
  const parts = []
  for (const chunk of state.chunks) {
    if (chunk.status !== 'done' || typeof chunk.translation !== 'string') continue
    parts.push(chunk.translation)
  }
  return parts.join('')
}

/**
 * Mark one chunk translated and return the updated state plus its new body.
 *
 * Throws when the chunk index is out of range or the chunk is already done, so
 * a model that re-submits a chunk gets a hard error instead of quietly
 * duplicating text in the output file.
 * @param {Record<string, any>} state - job state, mutated in place.
 * @param {number} index - 1-based chunk index.
 * @param {string} translation - translated text for that chunk.
 * @returns {{state: Record<string, any>, output: string}} updated state and body.
 */
export function applyChunk(state, index, translation) {
  const chunk = state.chunks.find((entry) => entry.index === index)
  if (chunk === undefined) {
    throw new Error(`chunk ${index} does not exist; this job has chunks 1-${state.chunks.length}`)
  }
  if (chunk.status === 'done') {
    throw new Error(`chunk ${index} is already translated; call the tool again without an index to get the next chunk`)
  }
  if (typeof translation !== 'string' || translation.trim().length === 0) {
    throw new Error(`chunk ${index} translation must be a non-empty string`)
  }
  chunk.translation = preserveTrailingNewlines(translation, chunk.trailingNewlines ?? 0)
  chunk.status = 'done'
  const progress = progressOf(state)
  state.status = progress.pending === 0 ? 'done' : 'translating'
  state.lastError = null
  state.updatedAt = new Date().toISOString()
  return { state, output: renderOutput(state) }
}

/**
 * Restore the blank lines a chunk ended with in the source.
 *
 * A chunk that spans a paragraph break ends with two or more newlines. Models
 * almost always answer with a single newline, which would glue every paragraph
 * of the output into one block. The count comes from the source, not from the
 * model, so the structure survives regardless of how the model formats.
 * @param {string} translation - the model's text.
 * @param {number} expected - newline count the source chunk ended with.
 * @returns {string} the text with that trailing newline count.
 */
export function preserveTrailingNewlines(translation, expected) {
  if (expected <= 0) return translation
  const trimmed = translation.replace(/[\r\n]+$/, '')
  // A chunk that ends a paragraph must not be merged with the next one even if
  // the model dropped every newline, so this always ends with `expected`.
  return trimmed + '\n'.repeat(expected)
}

/**
 * Record a failed chunk attempt without losing the progress already written.
 * @param {Record<string, any>} state - job state, mutated in place.
 * @param {number} index - 1-based chunk index.
 * @param {string} message - failure reason shown back to the model.
 * @returns {Record<string, any>} updated state.
 */
export function recordFailure(state, index, message) {
  state.lastError = { chunkIndex: index, message, at: new Date().toISOString() }
  state.updatedAt = new Date().toISOString()
  return state
}
