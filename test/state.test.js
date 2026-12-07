import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyChunk,
  initialState,
  nextChunkIndex,
  normalizeJobId,
  parseState,
  preserveTrailingNewlines,
  progressOf,
  recordFailure,
  renderOutput,
  stateFileName,
  STATE_VERSION,
} from '../lib/state.js'

/**
 * Build a two-chunk job for the state tests.
 * @returns {Record<string, any>} fresh state.
 */
function job() {
  return initialState({
    jobId: 'demo',
    sourcePath: '/src/demo.txt',
    outputPath: '/out/demo.zh.txt',
    chunkChars: 2000,
    targetLanguage: '简体中文',
    plan: {
      chunks: [
        { index: 1, startLine: 1, endLine: 3, startByte: 0, endByte: 30 },
        { index: 2, startLine: 4, endLine: 6, startByte: 30, endByte: 60 },
      ],
      totalLines: 6,
      totalBytes: 60,
    },
  })
}

test('initial state starts with every chunk pending', () => {
  const state = job()
  assert.equal(state.stateVersion, STATE_VERSION)
  assert.equal(state.status, 'translating')
  assert.deepEqual(progressOf(state), { done: 0, pending: 2, total: 2 })
  assert.equal(nextChunkIndex(state), 1)
  assert.equal(renderOutput(state), '')
})

test('applying chunks accumulates output instead of replacing it', () => {
  const state = job()
  const first = applyChunk(state, 1, '第一段译文\n')
  assert.equal(first.output, '第一段译文\n')
  assert.deepEqual(progressOf(first.state), { done: 1, pending: 1, total: 2 })
  assert.equal(nextChunkIndex(first.state), 2)

  const second = applyChunk(first.state, 2, '第二段译文\n')
  assert.equal(second.output, '第一段译文\n第二段译文\n', 'earlier chunks must survive a later write')
  assert.equal(second.state.status, 'done')
  assert.deepEqual(progressOf(second.state), { done: 2, pending: 0, total: 2 })
  assert.equal(nextChunkIndex(second.state), undefined)
})

test('output follows chunk order regardless of save order', () => {
  const state = job()
  applyChunk(state, 2, 'second\n')
  const result = applyChunk(state, 1, 'first\n')
  assert.equal(result.output, 'first\nsecond\n')
})

test('re-saving a finished chunk is refused', () => {
  const state = job()
  applyChunk(state, 1, 'done\n')
  assert.throws(() => applyChunk(state, 1, 'again\n'), /chunk 1 is already translated/)
})

test('unknown chunk index and empty translation are refused', () => {
  const state = job()
  assert.throws(() => applyChunk(state, 9, 'x'), /chunk 9 does not exist/)
  assert.throws(() => applyChunk(state, 1, '   '), /must be a non-empty string/)
})

test('a failure is recorded without losing progress', () => {
  const state = job()
  applyChunk(state, 1, 'kept\n')
  recordFailure(state, 2, 'model truncated')
  assert.equal(renderOutput(state), 'kept\n')
  assert.equal(state.lastError.chunkIndex, 2)
  assert.equal(state.lastError.message, 'model truncated')
  assert.equal(progressOf(state).done, 1)
})

test('state round-trips through JSON and validates', () => {
  const state = job()
  applyChunk(state, 1, 'translated\n')
  const parsed = parseState(JSON.stringify(state), 'state.json')
  assert.equal(renderOutput(parsed), 'translated\n')
  assert.equal(parsed.chunks[1].status, 'pending')
})

test('parseState rejects corrupt or foreign state', () => {
  assert.throws(() => parseState('not json', 's.json'), /not valid JSON/)
  assert.throws(() => parseState('[]', 's.json'), /not a JSON object/)
  assert.throws(() => parseState('{"stateVersion":99}', 's.json'), /stateVersion 99/)
  const noChunks = JSON.stringify({ stateVersion: STATE_VERSION, chunks: [] })
  assert.throws(() => parseState(noChunks, 's.json'), /has no chunks/)
  const badStatus = JSON.stringify({
    stateVersion: STATE_VERSION,
    chunks: [{ index: 1, startByte: 0, endByte: 1, status: 'weird' }],
  })
  assert.throws(() => parseState(badStatus, 's.json'), /status "weird"/)
})

test('job ids are sanitized into file names', () => {
  assert.equal(stateFileName('my doc'), 'my_doc.json')
  assert.equal(stateFileName('a/b'), 'a_b.json')
  // Separators cannot escape the state directory because they become `_`.
  assert.equal(stateFileName('../etc/passwd'), '.._etc_passwd.json')
  assert.throws(() => normalizeJobId('   '), /non-empty/)
  assert.throws(() => normalizeJobId('x'.repeat(121)), /at most 120/)
})

test('a single trailing newline is raised back to the source count', () => {
  assert.equal(preserveTrailingNewlines('译文\n', 2), '译文\n\n')
  assert.equal(preserveTrailingNewlines('译文\n\n', 2), '译文\n\n')
  assert.equal(preserveTrailingNewlines('译文', 2), '译文\n\n')
  assert.equal(preserveTrailingNewlines('译文\r\n', 2), '译文\n\n')
})

test('a chunk that ends mid-paragraph keeps exactly one newline', () => {
  assert.equal(preserveTrailingNewlines('译文\n', 1), '译文\n')
  assert.equal(preserveTrailingNewlines('译文\n\n\n', 1), '译文\n')
  assert.equal(preserveTrailingNewlines('译文', 1), '译文\n')
})

test('the final chunk of a file without a trailing newline adds none', () => {
  assert.equal(preserveTrailingNewlines('译文', 0), '译文')
  assert.equal(preserveTrailingNewlines('译文\n\n', 0), '译文\n\n')
})

test('paragraph breaks survive when the model drops blank lines', () => {
  // Two paragraphs, each its own chunk, ending with a blank line (2 newlines).
  const state = initialState({
    jobId: 'paras',
    sourcePath: '/src/paras.txt',
    outputPath: '/out/paras.txt',
    chunkChars: 2000,
    targetLanguage: '简体中文',
    plan: {
      chunks: [
        { index: 1, startLine: 1, endLine: 3, startByte: 0, endByte: 30, trailingNewlines: 2 },
        { index: 2, startLine: 4, endLine: 5, startByte: 30, endByte: 60, trailingNewlines: 1 },
      ],
      totalLines: 5,
      totalBytes: 60,
    },
  })
  // The model answers each chunk with a single newline, as models usually do.
  applyChunk(state, 1, '第一段。\n')
  const result = applyChunk(state, 2, '第二段。\n')
  assert.equal(result.output, '第一段。\n\n第二段。\n', 'the blank line between paragraphs must be restored')
})
