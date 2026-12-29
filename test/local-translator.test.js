import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildTranslationMessages,
  languageInstruction,
  translateChunkWithLocalModel,
} from '../lib/local-translator.js'

const baseOptions = {
  endpoint: 'http://127.0.0.1:11434/v1',
  model: 'qwen-test',
  sourceLanguage: 'English',
  targetLanguage: '简体中文',
  sourceText: 'Hello world.\n',
}

/**
 * Build a minimal fetch response stand-in.
 * @param {any} payload - JSON body.
 * @param {number} [status] - HTTP status.
 * @returns {Response} response.
 */
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('buildTranslationMessages puts the language rule in the system message and only the source in the user message', () => {
  assert.equal(languageInstruction('auto', '简体中文'), 'Translate it into 简体中文; keep anything already in 简体中文 unchanged.')
  assert.equal(languageInstruction('English', '日本語'), 'Translate it from English into 日本語; keep anything already in 日本語 unchanged.')

  const messages = buildTranslationMessages('English', '日本語', 'Hello.\n')
  assert.equal(messages.length, 2)
  assert.equal(messages[0].role, 'system')
  assert.match(messages[0].content, /from English into 日本語/)
  assert.match(messages[0].content, /Output only the translated text/)
  assert.deepEqual(messages[1], { role: 'user', content: 'Hello.\n' })
})

test('sends an OpenAI-compatible chat completions request and returns the translation', async () => {
  /** @type {any[]} */
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, init, body: JSON.parse(init.body) })
    return jsonResponse({ choices: [{ message: { content: '你好，世界。\n' } }] })
  }
  const result = await translateChunkWithLocalModel({ ...baseOptions, fetchImpl })
  assert.equal(result, '你好，世界。\n')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, 'http://127.0.0.1:11434/v1/chat/completions')
  assert.equal(seen[0].init.method, 'POST')
  assert.equal(seen[0].body.model, 'qwen-test')
  assert.equal(seen[0].body.stream, false)
  assert.equal(seen[0].body.temperature, 0)
  assert.equal(seen[0].body.messages[1].content, 'Hello world.\n')
})

test('accepts content parts and strips a trailing slash on the endpoint', async () => {
  /** @type {string[]} */
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(url)
    return jsonResponse({ choices: [{ message: { content: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] } }] })
  }
  const result = await translateChunkWithLocalModel({ ...baseOptions, endpoint: 'http://127.0.0.1:11434/v1///', fetchImpl })
  assert.equal(result, '第一段第二段')
  assert.equal(urls[0], 'http://127.0.0.1:11434/v1/chat/completions')
})

test('an HTTP error exposes only the status, never the response body', async () => {
  const fetchImpl = async () => new Response('secret source text echoed', { status: 500 })
  await assert.rejects(
    () => translateChunkWithLocalModel({ ...baseOptions, fetchImpl }),
    (error) => {
      assert.match(error.message, /HTTP 500/)
      assert.ok(!error.message.includes('secret'))
      return true
    },
  )
})

test('a transport error exposes only the sanitized error code', async () => {
  const fetchImpl = async () => {
    const error = new Error('request to http://127.0.0.1 failed while sending secret source text')
    error.cause = { code: 'ECONNREFUSED' }
    throw error
  }
  await assert.rejects(
    () => translateChunkWithLocalModel({ ...baseOptions, fetchImpl }),
    (error) => {
      assert.match(error.message, /local model request failed \(ECONNREFUSED\)/)
      assert.ok(!error.message.includes('secret'))
      return true
    },
  )
})

test('invalid JSON and empty translations are rejected without echoing the body', async () => {
  await assert.rejects(
    () => translateChunkWithLocalModel({ ...baseOptions, fetchImpl: async () => new Response('not json secret', { status: 200 }) }),
    (error) => {
      assert.match(error.message, /not valid JSON/)
      assert.ok(!error.message.includes('secret'))
      return true
    },
  )
  await assert.rejects(
    () => translateChunkWithLocalModel({ ...baseOptions, fetchImpl: async () => jsonResponse({ choices: [{ message: { content: '   ' } }] }) }),
    /empty translation/,
  )
  await assert.rejects(
    () => translateChunkWithLocalModel({ ...baseOptions, fetchImpl: async () => jsonResponse({ choices: [] }) }),
    /empty translation/,
  )
})

test('a slow local model times out with a sanitized error', async () => {
  const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
    if (init.signal.aborted) {
      reject(new Error('aborted'))
      return
    }
    init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  await assert.rejects(
    () => translateChunkWithLocalModel({ ...baseOptions, timeoutMs: 20, fetchImpl }),
    /local model request timed out after 20 ms/,
  )
})

test('an aborted caller signal stops the request', async () => {
  const controller = new AbortController()
  controller.abort()
  const fetchImpl = (_url, init) => {
    if (init.signal.aborted) return Promise.reject(new Error('aborted'))
    return Promise.resolve(jsonResponse({ choices: [{ message: { content: 'x' } }] }))
  }
  await assert.rejects(
    () => translateChunkWithLocalModel({ ...baseOptions, signal: controller.signal, fetchImpl }),
    /local model request aborted/,
  )
})
