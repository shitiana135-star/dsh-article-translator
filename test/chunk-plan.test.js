import test from 'node:test'
import assert from 'node:assert/strict'
import { buildPlan, readChunkText, readLines, splitOversizedLine } from '../lib/chunk-plan.js'

/**
 * Turn a source string into a chunk plan the way the plugin does, then verify
 * the plan is a gapless partition of the source bytes and that every chunk
 * reads back exactly the slice it claims.
 * @param {string} source - file contents.
 * @param {number} chunkChars - chunk size.
 * @returns {Promise<{plan: any, texts: string[]}>} plan and chunk texts.
 */
async function plan(source, chunkChars) {
  const bytes = Buffer.from(source, 'utf8')
  const fs = {
    async readByteRange(_target, { offset, length }) {
      return new Uint8Array(bytes.subarray(offset, offset + length))
    },
  }
  const fragments = (function* fragmentsOf() {
    // Yield in awkward pieces to prove the line reader re-assembles them.
    for (let i = 0; i < source.length; i += 7) yield source.slice(i, i + 7)
  })()
  const built = await buildPlan(fragments, { chunkChars })
  const texts = []
  for (const chunk of built.chunks) texts.push(await readChunkText(fs, {}, chunk))

  let cursor = 0
  for (const chunk of built.chunks) {
    assert.equal(chunk.startByte, cursor, 'chunks must be contiguous')
    cursor = chunk.endByte
  }
  assert.equal(cursor, bytes.length, 'chunks must cover the whole file')
  assert.equal(texts.join(''), source, 'concatenated chunks must equal the source')
  return { plan: built, texts }
}

test('splits paragraphs on blank lines and keeps every byte', async () => {
  const source = [
    'First paragraph line one.',
    'First paragraph line two.',
    '',
    'Second paragraph.',
    '',
    '',
    'Third paragraph after two blank lines.',
    '',
  ].join('\n')
  const { plan: built, texts } = await plan(source, 10_000)
  assert.equal(built.totalLines, 7)
  assert.equal(built.totalBytes, Buffer.byteLength(source, 'utf8'))
  // A blank line ends the chunk it terminates, so a boundary always falls
  // between paragraphs and the trailing newlines stay attached to the text
  // before them. The two blank lines after "Second paragraph." therefore open
  // the third chunk rather than trailing the second.
  assert.deepEqual(texts, [
    'First paragraph line one.\nFirst paragraph line two.\n\n',
    'Second paragraph.\n\n',
    '\nThird paragraph after two blank lines.\n',
  ])
})

test('packs consecutive lines until the character budget is reached', async () => {
  const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1} with some words`)
  const source = `${lines.join('\n')}\n`
  const { texts } = await plan(source, 60)
  for (const text of texts) {
    assert.ok(text.length <= 60 + 30, `chunk of ${text.length} characters should stay near the budget`)
  }
  assert.ok(texts.length > 1, 'a 10-line file at 60 characters must span several chunks')
})

test('splits a single over-long line at sentence boundaries', async () => {
  const sentence = 'This is one sentence that runs on for a while. '
  const source = sentence.repeat(20)
  const { plan: built, texts } = await plan(source, 100)
  assert.ok(built.chunks.length > 1)
  for (const text of texts) {
    assert.ok(text.length <= 200, `piece of ${text.length} characters should respect the doubled window`)
  }
  for (const text of texts.slice(0, -1)) {
    assert.ok(/[.]\s*$/.test(text), `piece should end at a sentence boundary: ${JSON.stringify(text.slice(-20))}`)
  }
})

test('hard-cuts a line with no sentence boundary', async () => {
  const source = 'x'.repeat(1000)
  const { plan: built, texts } = await plan(source, 100)
  assert.equal(built.chunks.length, 10)
  assert.ok(texts.every((text) => text.length === 100))
})

test('preserves CRLF byte offsets', async () => {
  const source = 'line one\r\nline two\r\n\r\nline four\r\n'
  const { plan: built, texts } = await plan(source, 5_000)
  assert.equal(texts.join(''), source)
  assert.ok(texts[0].includes('\r\n'), 'CR must stay inside the chunk')
  assert.equal(built.totalBytes, Buffer.byteLength(source, 'utf8'))
})

test('handles a final line without a trailing newline', async () => {
  const source = 'alpha\nomega'
  const { plan: built, texts } = await plan(source, 5_000)
  assert.equal(built.totalLines, 2)
  assert.deepEqual(texts, ['alpha\nomega'])
})

test('reports an empty plan for an empty source', async () => {
  const built = await buildPlan([], { chunkChars: 100 })
  assert.equal(built.chunks.length, 0)
  assert.equal(built.totalLines, 0)
})

test('rejects an invalid chunk size', async () => {
  await assert.rejects(() => buildPlan(['x'], { chunkChars: 0 }), /chunkChars must be a positive integer/)
})

test('rejects a chunk above the byte ceiling', async () => {
  // Multi-byte characters make the byte size exceed the ceiling at a small
  // character count, which is the case the ceiling exists for.
  const source = '汉'.repeat(100)
  await assert.rejects(
    () => buildPlan([source], { chunkChars: 100, maxChunkBytes: 50 }),
    /above maxChunkBytes 50/,
  )
})

test('readLines tracks line numbers and blankness', async () => {
  const lines = []
  for await (const line of readLines(['a\n\nb'])) lines.push(line)
  assert.deepEqual(lines.map((line) => [line.lineNo, line.text, line.blank, line.terminated]), [
    [1, 'a', false, true],
    [2, '', true, true],
    [3, 'b', false, false],
  ])
})

test('splitOversizedLine never returns an empty piece', () => {
  for (const chunkChars of [1, 2, 3, 50]) {
    const pieces = splitOversizedLine('a。b。c。', chunkChars)
    assert.ok(pieces.every((piece) => piece.length > 0))
    assert.equal(pieces.join(''), 'a。b。c。')
  }
})
