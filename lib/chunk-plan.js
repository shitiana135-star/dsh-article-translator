/**
 * Chunk planning for txt translation.
 *
 * Pure logic: no DSH imports, no filesystem access. The caller feeds decoded
 * text fragments (as `ctx.fs.streamText` yields them) and receives a plan of
 * byte windows; each window is later read back with `readByteRange`, so the
 * plugin never holds the whole source in memory and the model never receives
 * more than one window.
 *
 * The plan is a partition: every byte of the source belongs to exactly one
 * chunk, in order, so translating all chunks in order and concatenating them
 * reproduces the document with its paragraph breaks intact.
 * @module dsh-article-translator/chunk-plan
 */

/** Sentence terminators used when a single line is longer than one chunk. */
const SENTENCE_ENDS = new Set(['。', '！', '？', '!', '?', '.', ';', '；', '…', ':', '：', '、', '，', ','])

/** Hard upper bound on the bytes one chunk may occupy. */
export const DEFAULT_MAX_CHUNK_BYTES = 200_000

/**
 * Split one over-long line into pieces no longer than `chunkChars`, preferring
 * sentence boundaries. A line with no usable boundary is hard-cut.
 * @param {string} text - the line without its newline.
 * @param {number} chunkChars - target maximum characters per piece.
 * @returns {string[]} consecutive non-empty pieces whose concatenation equals `text`.
 */
export function splitOversizedLine(text, chunkChars) {
  /** @type {string[]} */
  const pieces = []
  let start = 0
  while (start < text.length) {
    if (text.length - start <= chunkChars) {
      pieces.push(text.slice(start))
      break
    }
    // Prefer the first sentence end at or past the target size; fall back to the
    // last one before it, and finally to a hard cut so the loop always advances.
    const windowEnd = Math.min(text.length, start + chunkChars * 2)
    let cut = -1
    let lastEnd = -1
    for (let i = start; i < windowEnd; i += 1) {
      if (!SENTENCE_ENDS.has(text[i])) continue
      lastEnd = i + 1
      if (lastEnd - start >= chunkChars) {
        cut = lastEnd
        break
      }
    }
    if (cut < 0) cut = lastEnd > start ? lastEnd : Math.min(text.length, start + chunkChars)
    pieces.push(text.slice(start, cut))
    start = cut
  }
  return pieces
}

/**
 * Yield logical lines from decoded text fragments, tracking byte offsets.
 *
 * `text` excludes the terminating `\n` but keeps a `\r` from CRLF files, so
 * `Buffer.byteLength(text) + (terminated ? 1 : 0)` always equals
 * `endByte - startByte`. Chunk windows are cut from those exact byte offsets,
 * which keeps this correct for CRLF sources without normalizing them.
 * @param {AsyncIterable<string>|Iterable<string>} fragments - decoded text.
 * @param {AbortSignal} [signal] - cooperative cancellation.
 * @returns {AsyncGenerator<{lineNo: number, text: string, startByte: number, endByte: number, blank: boolean, terminated: boolean}>}
 */
export async function* readLines(fragments, signal) {
  let pending = ''
  let lineNo = 0
  let bytePos = 0
  for await (const fragment of fragments) {
    signal?.throwIfAborted()
    pending += fragment
    let newline = pending.indexOf('\n')
    while (newline >= 0) {
      const text = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      const endByte = bytePos + Buffer.byteLength(text, 'utf8') + 1
      lineNo += 1
      yield { lineNo, text, startByte: bytePos, endByte, blank: text.trim().length === 0, terminated: true }
      bytePos = endByte
      newline = pending.indexOf('\n')
    }
  }
  if (pending.length > 0) {
    const endByte = bytePos + Buffer.byteLength(pending, 'utf8')
    lineNo += 1
    yield { lineNo, text: pending, startByte: bytePos, endByte, blank: pending.trim().length === 0, terminated: false }
  }
}

/**
 * Build the chunk plan for one source file.
 *
 * Packing rules:
 * - Lines accumulate until the chunk reaches `chunkChars`.
 * - A blank line ends the chunk that follows it, so a chunk boundary falls
 *   between paragraphs rather than inside one. A leading blank line is attached
 *   to the paragraph after it, which keeps every byte assigned exactly once.
 * - A single line longer than `chunkChars` (minified text, no blank lines) is
 *   split at sentence boundaries into several chunks that share one line number
 *   but occupy disjoint byte windows.
 * @param {AsyncIterable<string>|Iterable<string>} fragments - decoded source text.
 * @param {{chunkChars: number, maxChunkBytes?: number, signal?: AbortSignal}} options
 * @returns {Promise<{chunks: Array<{index: number, startLine: number, endLine: number, startByte: number, endByte: number, trailingNewlines: number}>, totalLines: number, totalBytes: number}>}
 */
export async function buildPlan(fragments, options) {
  const chunkChars = options.chunkChars
  const maxChunkBytes = options.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES
  if (!Number.isInteger(chunkChars) || chunkChars < 1) {
    throw new Error('chunkChars must be a positive integer')
  }

  /** @type {Array<{index: number, startLine: number, endLine: number, startByte: number, endByte: number, trailingNewlines: number}>} */
  const chunks = []
  /** @type {{startLine: number, startByte: number, endLine: number, endByte: number, chars: number, hasContent: boolean, trailingNewlines: number}|undefined} */
  let open
  let totalLines = 0
  let totalBytes = 0

  const push = (startLine, startByte, endLine, endByte, trailingNewlines) => {
    chunks.push({ index: chunks.length + 1, startLine, endLine, startByte, endByte, trailingNewlines })
  }
  const close = () => {
    if (open === undefined) return
    push(open.startLine, open.startByte, open.endLine, open.endByte, open.trailingNewlines)
    open = undefined
  }

  for await (const line of readLines(fragments, options.signal)) {
    totalLines = line.lineNo
    totalBytes = line.endByte

    if (line.text.length > chunkChars) {
      close()
      // Every piece is exactly its own bytes; the last one also swallows the
      // trailing newline so the byte partition stays gapless.
      let cursor = line.startByte
      const pieces = splitOversizedLine(line.text, chunkChars)
      for (const [position, piece] of pieces.entries()) {
        const end = position === pieces.length - 1 ? line.endByte : cursor + Buffer.byteLength(piece, 'utf8')
        const trailing = position === pieces.length - 1 ? (line.terminated ? 1 : 0) : 0
        push(line.lineNo, cursor, line.lineNo, end, trailing)
        cursor = end
      }
      continue
    }

    if (open === undefined) {
      open = {
        startLine: line.lineNo,
        startByte: line.startByte,
        endLine: line.lineNo,
        endByte: line.endByte,
        chars: line.text.length,
        hasContent: !line.blank,
        trailingNewlines: line.terminated ? 1 : 0,
      }
    } else {
      open.endLine = line.lineNo
      open.endByte = line.endByte
      open.chars += line.text.length
      if (!line.blank) open.hasContent = true
      // Only a trailing run of newlines counts: a blank line in the middle is
      // followed by content, so the count restarts on the next non-blank line.
      open.trailingNewlines = line.blank && line.terminated ? open.trailingNewlines + 1 : (line.terminated ? 1 : 0)
    }
    // A blank line closes the paragraph it ends, but only once that paragraph
    // has text: a run of blank lines with nothing before it is carried into the
    // next chunk instead of becoming a chunk of newlines on its own.
    if (open.chars >= chunkChars || (line.blank && open.hasContent)) close()
  }
  close()

  for (const chunk of chunks) {
    const bytes = chunk.endByte - chunk.startByte
    if (bytes <= 0) throw new Error(`internal error: chunk ${chunk.index} is empty`)
    if (bytes > maxChunkBytes) {
      throw new Error(
        `chunk ${chunk.index} (lines ${chunk.startLine}-${chunk.endLine}) is ${bytes} bytes, above maxChunkBytes ${maxChunkBytes}; `
        + 'lower chunkChars or raise maxChunkBytes',
      )
    }
  }

  return { chunks, totalLines, totalBytes }
}

/**
 * Read one planned chunk's exact source text.
 * @param {{readByteRange(target: unknown, range: {offset: number, length: number}, signal?: AbortSignal): Promise<Uint8Array>}} fs - DSH filesystem port.
 * @param {unknown} target - resolved source target.
 * @param {{startByte: number, endByte: number}} chunk - plan entry.
 * @param {AbortSignal} [signal] - cooperative cancellation.
 * @returns {Promise<string>} the chunk text.
 */
export async function readChunkText(fs, target, chunk, signal) {
  const bytes = await fs.readByteRange(target, { offset: chunk.startByte, length: chunk.endByte - chunk.startByte }, signal)
  return Buffer.from(bytes).toString('utf8')
}
