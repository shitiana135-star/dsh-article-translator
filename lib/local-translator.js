/**
 * Local-model translation transport for dsh-article-translator.
 *
 * The plugin itself talks to a local OpenAI-compatible endpoint (Ollama,
 * llama.cpp, LM Studio, ...). Source text and translated text stay on this
 * path: nothing returned by this module is handed back to the conversation
 * model, and every error it raises names a status or failure class instead of
 * echoing a response body that could contain document text.
 * @module dsh-article-translator/local-translator
 */

/** Default request timeout for one chunk, in milliseconds. */
export const DEFAULT_LOCAL_TIMEOUT_MS = 180_000

/**
 * Describe the language pair for one chunk.
 * @param {string} sourceLanguage - language of the source text, or `auto`.
 * @param {string} targetLanguage - language to translate into.
 * @returns {string} one sentence naming both sides.
 */
export function languageInstruction(sourceLanguage, targetLanguage) {
  const keep = `keep anything already in ${targetLanguage} unchanged`
  if (sourceLanguage === 'auto') return `Translate it into ${targetLanguage}; ${keep}.`
  return `Translate it from ${sourceLanguage} into ${targetLanguage}; ${keep}.`
}

/**
 * Build the chat messages sent to the local model for one chunk.
 * @param {string} sourceLanguage - language of the source text, or `auto`.
 * @param {string} targetLanguage - language to translate into.
 * @param {string} sourceText - chunk text; only ever sent to the local model.
 * @returns {Array<{role: string, content: string}>} chat messages.
 */
export function buildTranslationMessages(sourceLanguage, targetLanguage, sourceText) {
  const rule = languageInstruction(sourceLanguage, targetLanguage)
  return [
    {
      role: 'system',
      content: `You are a translation engine. ${rule} Output only the translated text: no explanations, no notes, no markdown fences and no surrounding quotes. Preserve line breaks and paragraph breaks.`,
    },
    { role: 'user', content: sourceText },
  ]
}

/**
 * Extract the assistant message text from an OpenAI-compatible response.
 * @param {any} payload - parsed JSON response.
 * @returns {string} the translation.
 */
function extractContent(payload) {
  const content = payload?.choices?.[0]?.message?.content
  let text
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    text = content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
  }
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('local model returned an empty translation')
  }
  return text
}

/**
 * Turn a transport failure into a message that carries no request body.
 * @param {any} error - error thrown by fetch.
 * @returns {Error} sanitized error.
 */
function networkError(error) {
  const code = error?.cause?.code ?? error?.code
  const suffix = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ''
  return new Error(`local model request failed${suffix}`)
}

/**
 * Translate one chunk by calling the local chat completions endpoint.
 *
 * Throws a sanitized Error on transport, HTTP, JSON or empty-output failures;
 * response bodies are never included in the message because they may echo the
 * source text.
 * @param {{
 *   endpoint: string,
 *   model: string,
 *   sourceLanguage: string,
 *   targetLanguage: string,
 *   sourceText: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} options - request settings.
 * @returns {Promise<string>} the translated chunk text.
 */
export async function translateChunkWithLocalModel(options) {
  const { endpoint, model, sourceLanguage, targetLanguage, sourceText, signal } = options
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_TIMEOUT_MS
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new Error('local model request failed: fetch is not available')
  }

  const url = `${String(endpoint).replace(/\/+$/, '')}/chat/completions`
  const controller = new AbortController()
  let timedOut = false
  const onAbort = () => controller.abort()
  if (signal !== undefined) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    let response
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          temperature: 0,
          stream: false,
          messages: buildTranslationMessages(sourceLanguage, targetLanguage, sourceText),
        }),
        signal: controller.signal,
      })
    } catch (error) {
      if (signal?.aborted) throw new Error('local model request aborted')
      if (timedOut) throw new Error(`local model request timed out after ${timeoutMs} ms`)
      throw networkError(error)
    }
    if (response === null || typeof response !== 'object' || typeof response.ok !== 'boolean') {
      throw new Error('local model request failed: invalid response')
    }
    if (!response.ok) {
      throw new Error(`local model request failed with HTTP ${response.status}`)
    }
    let payload
    try {
      payload = await response.json()
    } catch {
      if (signal?.aborted) throw new Error('local model request aborted')
      if (timedOut) throw new Error(`local model request timed out after ${timeoutMs} ms`)
      throw new Error('local model response was not valid JSON')
    }
    return extractContent(payload)
  } finally {
    clearTimeout(timer)
    if (signal !== undefined) signal.removeEventListener('abort', onAbort)
  }
}
