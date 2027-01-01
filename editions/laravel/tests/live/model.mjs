// Stands in for OpenAI, Anthropic, Google and OpenRouter, and for the services that tools call.
// `script` decides what the model says: it gets the request, and gives a list of what to send.
import { createServer } from 'node:http'

const frame = (event, data) => `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`
const usage = { input: 11, output: 7 }

/** Each part is { text }, { think }, { call: [name, arguments] } or { wait: ms } */
const spoken = {
  *anthropic(parts, model) {
    yield frame('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: usage.input, output_tokens: 1, cache_read_input_tokens: 3 } } })
    let index = 0
    for (const part of parts) {
      const block = part.text !== undefined ? { type: 'text', text: '' } : part.think !== undefined ? { type: 'thinking', thinking: '', signature: '' } : part.call ? { type: 'tool_use', id: `toolu_${index}`, name: part.call[0], input: {} } : null
      if (!block) {
        yield part
        continue
      }
      yield frame('content_block_start', { type: 'content_block_start', index, content_block: block })
      const delta = (one) => frame('content_block_delta', { type: 'content_block_delta', index, delta: one })
      for (const piece of (part.text ?? part.think ?? '').match(/.{1,5}/gs) ?? []) yield delta(part.text !== undefined ? { type: 'text_delta', text: piece } : { type: 'thinking_delta', thinking: piece })
      if (part.think !== undefined) yield delta({ type: 'signature_delta', signature: 'signed' })
      if (part.call) for (const piece of (typeof part.call[1] === 'string' ? part.call[1] : JSON.stringify(part.call[1])).match(/.{1,9}/gs) ?? []) yield delta({ type: 'input_json_delta', partial_json: piece })
      yield frame('content_block_stop', { type: 'content_block_stop', index })
      index++
    }
    yield frame('message_delta', { type: 'message_delta', delta: { stop_reason: parts.some((part) => part.call) ? 'tool_use' : 'end_turn' }, usage: { output_tokens: usage.output } })
    yield frame('message_stop', { type: 'message_stop' })
  },
  *openai(parts, model) {
    yield frame('response.created', { type: 'response.created', response: { id: 'resp_1', model, status: 'in_progress' } })
    const output = []
    for (const part of parts) {
      const at = { output_index: output.length }
      if (part.text !== undefined) {
        for (const piece of part.text.match(/.{1,5}/gs) ?? []) yield frame('response.output_text.delta', { type: 'response.output_text.delta', ...at, content_index: 0, delta: piece })
        output.push({ type: 'message', id: `msg_${output.length}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: part.text, annotations: [] }] })
      } else if (part.think !== undefined) {
        yield frame('response.reasoning_summary_text.delta', { type: 'response.reasoning_summary_text.delta', ...at, summary_index: 0, delta: part.think })
        output.push({ type: 'reasoning', id: `rs_${output.length}`, summary: [{ type: 'summary_text', text: part.think }], encrypted_content: 'sealed' })
      } else if (part.call) output.push({ type: 'function_call', id: `fc_${output.length}`, call_id: `call_${output.length}`, name: part.call[0], arguments: typeof part.call[1] === 'string' ? part.call[1] : JSON.stringify(part.call[1]), status: 'completed' })
      else {
        yield part
        continue
      }
      yield frame('response.output_item.done', { type: 'response.output_item.done', ...at, item: output.at(-1) })
    }
    yield frame('response.completed', { type: 'response.completed', response: { id: 'resp_1', model, status: 'completed', output, usage: { input_tokens: usage.input, input_tokens_details: { cached_tokens: 3 }, output_tokens: usage.output, output_tokens_details: { reasoning_tokens: 2 }, total_tokens: usage.input + usage.output } } })
  },
  *completions(parts, model) {
    const chunk = (delta, finish = null, more = {}) => frame('', { id: 'c1', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: finish }], ...more })
    let index = 0
    for (const part of parts) {
      if (part.text !== undefined) for (const piece of part.text.match(/.{1,5}/gs) ?? []) yield chunk({ role: 'assistant', content: piece })
      else if (part.think !== undefined) yield chunk({ reasoning: part.think })
      else if (part.call) {
        const text = typeof part.call[1] === 'string' ? part.call[1] : JSON.stringify(part.call[1])
        yield chunk({ tool_calls: [{ index, id: `call_${index}`, type: 'function', function: { name: part.call[0], arguments: text.slice(0, 4) }, extra_content: { google: { thought_signature: 'kept' } } }] })
        yield chunk({ tool_calls: [{ index: index++, function: { arguments: text.slice(4) } }] })
      } else yield part
    }
    yield chunk({}, index > 0 ? 'tool_calls' : 'stop')
    yield frame('', { id: 'c1', object: 'chat.completion.chunk', model, choices: [], usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output } })
    yield 'data: [DONE]\n\n'
  },
}

/** Numbers for a text, close together for texts that share words. Words that `alike` puts together count as one. */
export const meaning = (text, alike = [], dims = 512) => {
  const numbers = new Array(dims).fill(0)
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const one = alike.find((some) => some.includes(word))?.[0] ?? word
    let seed = 2166136261
    for (const letter of one) seed = Math.imul(seed ^ letter.codePointAt(0), 16777619) >>> 0
    // Each word points somewhere of its own, in all the numbers
    for (let at = 0; at < dims; at++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      numbers[at] += seed / 2 ** 31 - 1
    }
  }
  return numbers
}

export const model = async ({ port = 0, host = '127.0.0.1' } = {}) => {
  const seen = []
  const state = { script: () => [{ text: 'Hello.' }], other: () => null, seen, alike: [], embedded: [], refuse: null }
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    let body = null
    try {
      body = JSON.parse(text)
    } catch {}
    const [, area, path] = /^\/([a-z_]+)(\/.*)$/.exec(request.url) ?? []
    const one = { area, path, method: request.method, headers: request.headers, body, text }
    const json = (status, value, headers = {}) => response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof value === 'string' ? value : JSON.stringify(value))
    const kind = { openai: '/v1/responses', anthropic: '/v1/messages', google: '/v1beta/openai/chat/completions', openrouter: '/api/v1/chat/completions' }
    if (kind[area] !== undefined) {
      const key = request.headers['x-api-key'] ?? request.headers['x-goog-api-key'] ?? (request.headers.authorization ?? '').replace('Bearer ', '')
      if (!key.startsWith('good')) return json(401, { error: { message: `Incorrect API key provided: ${key}` } })
      if (request.method === 'GET') return json(200, { data: [] })
      if (path.endsWith('/embeddings')) {
        state.embedded.push(body)
        const refused = state.refuse?.(body, state.embedded.length)
        if (refused) return json(refused.status, refused.body ?? { error: { message: 'no' } }, refused.headers)
        return json(200, { object: 'list', data: body.input.map((text, index) => ({ object: 'embedding', index, embedding: meaning(text, state.alike) })), usage: { prompt_tokens: 5 * body.input.length, total_tokens: 5 * body.input.length } })
      }
      if (path.endsWith(':generateContent')) {
        seen.push(one)
        const parts = await state.script(one, seen.length)
        return Array.isArray(parts) ? json(200, { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] }) : json(parts.status, parts.body)
      }
      if (path !== kind[area]) return json(404, { error: { message: 'no such path' } })
      seen.push(one)
      const parts = await state.script(one, seen.length)
      if (!Array.isArray(parts)) return json(parts.status, parts.body, parts.headers)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const piece of (spoken[area] ?? spoken.completions)(parts, body.model)) {
        if (typeof piece === 'string') response.write(piece)
        else if (piece.wait) await new Promise((done) => setTimeout(done, piece.wait))
        else if (piece.hangUp) return response.destroy()
      }
      return response.end()
    }
    const answer = await state.other(one)
    answer === null || answer === undefined ? json(404, { error: 'not here' }) : json(answer.status ?? 200, answer.body, answer.headers)
  })
  await new Promise((done) => server.listen(port, host, done))
  const url = `http://127.0.0.1:${server.address().port}`
  for (const name of ['openai', 'anthropic', 'google', 'openrouter', 'exa', 'firecrawl', 'cohere', 'jina_ai', 'voyage', 'zerank']) process.env[`SOCKET_AI_${name.toUpperCase()}_URL`] = `${url}/${name}`
  return Object.assign(state, { url, close: () => server.close() })
}

/** Reads a stream of events. `on` may act on each while it comes. */
export const stream = async (url, { headers = {}, body, on = () => {} } = {}) => {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  if (!(response.headers.get('content-type') ?? '').startsWith('text/event-stream')) return { status: response.status, headers: response.headers, json: await response.json().catch(() => null), events: [] }
  const events = []
  let text = ''
  const decoder = new TextDecoder()
  for await (const chunk of response.body) {
    text += decoder.decode(chunk, { stream: true })
    for (let end = text.indexOf('\n\n'); end !== -1; end = text.indexOf('\n\n')) {
      const line = text.slice(0, end)
      text = text.slice(end + 2)
      if (line.startsWith('data: ')) {
        events.push({ ...JSON.parse(line.slice(6)), at: Date.now() })
        await on(events.at(-1), events)
      }
    }
  }
  const all = (type) => events.filter(({ event }) => event === type)
  return { status: response.status, headers: response.headers, events, all, text: all('content_delta').map(({ delta }) => delta).join(''), done: all('complete')[0] }
}
