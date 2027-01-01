// Documents, knowledge bases and what agents find in them. A stand-in makes the embeddings and reads the scans.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { start } from './harness.mjs'
import { model, stream } from './model.mjs'
import { docx, pdf, xlsx, zip } from './papers.mjs'

let ai, socket, api, site, home
const pages = {}
before(async () => {
  ai = await model()
  ai.alike = [['car', 'automobile', 'vehicle'], ['price', 'cost', 'costs']]
  site = createServer((request, response) => {
    const { type = 'text/html', body, status = 200, headers = {} } = pages[request.url] ?? { status: 404, body: 'nothing' }
    response.writeHead(status, { 'content-type': type, ...headers }).end(body)
  })
  await new Promise((done) => site.listen(0, '0.0.0.0', done))
  home = `http://localhost:${site.address().port}`
  socket = await start()
  api = async (method, path, body, headers = socket.service) => socket.send(method, `/api${path}`, { headers, body })
  ok(await api('POST', '/ai-provider-keys', { provider: 'openai', api_key: 'good-openai' }))
})
after(() => {
  site?.close()
  socket?.stop()
  ai?.close()
})

const ok = ({ status, json, text }) => (assert.ok(status < 300, `${status} ${text}`), json)
const upload = async (name, content, fields = {}, headers = socket.service) => {
  const form = new FormData()
  form.append('file', new Blob([content]), name)
  for (const [field, value] of Object.entries(fields)) form.append(field, value)
  return socket.send('POST', '/api/sources/upload', { headers, body: form })
}
/** Asks again until it is so. Each question also lets the server work on. */
const until = async (path, done) => {
  let said
  for (const end = Date.now() + 8_000; Date.now() < end; await new Promise((next) => setTimeout(next, 150))) {
    said = await api('GET', path)
    if (done(said.json)) return said.json
  }
  assert.fail(`${path} stayed at ${said.text.slice(0, 600)}`)
}
const over = ({ extraction_status: status }) => !['pending', 'extracting'].includes(status)
const source = async (name, content, fields) => {
  const { id } = ok(await upload(name, content, fields))
  await api('GET', '/sources')
  return until(`/sources/${id}`, (one) => over(one) || void api('GET', '/sources'))
}
const text = async (id) => (await api('GET', `/sources/${id}/derivatives/markdown/download`)).text
const base = async (more = {}) => ok(await api('POST', '/knowledge-bases', { name: 'K', ...more })).id
const put = async (kb, ...sources) => {
  for (const one of sources) ok(await api('POST', `/knowledge-bases/${kb}/sources`, { source_id: one }))
  return until(`/knowledge-bases/${kb}/sources`, ({ items }) => items.length >= sources.length && items.every(({ index_status: status }) => !['pending', 'indexing'].includes(status)))
}
const find = async (kb, query, more = {}) => ok(await api('POST', `/knowledge-bases/${kb}/search`, { query, ...more })).results

describe('documents', () => {
  test('only the service key gets at them', async () => {
    const ann = await socket.user('ann@example.com')
    for (const headers of [{}, socket.anon, ann.headers]) {
      for (const path of ['/sources', '/knowledge-bases', '/context-handlers', '/config/kb-defaults']) assert.ok([401, 403].includes((await api('GET', path, undefined, headers)).status))
      assert.ok([401, 403].includes((await upload('a.txt', 'x', {}, headers)).status))
    }
  })

  test('become text, each kind in its own way', async () => {
    const plain = await source('notes.md', '# Boats\n\nA sloop has one mast.\n', { name: 'Boats', metadata: '{"team":"sea"}' })
    assert.deepEqual([plain.extraction_status, plain.name, plain.metadata, plain.error_message], ['extracted', 'Boats', { team: 'sea' }, null])
    assert.equal(await text(plain.id), '# Boats\n\nA sloop has one mast.')
    const word = await source('plan.docx', docx(['# The plan', 'Sails & ropes < 40 m', 'Second paragraph']))
    assert.equal(await text(word.id), '# The plan\n\nSails & ropes < 40 m\n\nSecond paragraph')
    const paper = await source('three.pdf', pdf(['First page about anchors', 'Second page (with brackets) about knots', 'Third page about tides']))
    assert.equal(paper.auto_metadata.stats.page_count, 3)
    assert.deepEqual(ok(await api('GET', `/sources/${paper.id}/page-texts`)), { page_texts: ['First page about anchors', 'Second page (with brackets) about knots', 'Third page about tides'], count: 3 })
    assert.deepEqual(ok(await api('GET', `/sources/${paper.id}/page-texts?page=2`)), { text: 'Second page (with brackets) about knots', page: 2, count: 3 })
    assert.equal((await api('GET', `/sources/${paper.id}/page-texts?page=4`)).status, 404)
    assert.equal((await api('GET', `/sources/${paper.id}/page-texts?page=x`)).status, 400)
    const old = await source('old.txt', Buffer.from('Caf\xe9 \x80 5', 'latin1'))
    assert.equal(await text(old.id), 'Café € 5')
    const wide = await source('wide.txt', Buffer.from('\ufeffTěsto', 'utf16le'))
    assert.equal(await text(wide.id), 'Těsto')
    const restricted = await source('restricted.pdf', readFileSync(new URL('papers/restricted.pdf', import.meta.url)))
    assert.match(await text(restricted.id), /Second page/)
    const file = await socket.send('GET', `/api/sources/${paper.id}/download`, { headers: socket.service })
    assert.match(file.headers.get('content-disposition'), /^attachment; filename="three.pdf"/)
    assert.match(file.text, /^%PDF-1.5/)
  })

  test('that cannot be read say why', async () => {
    for (const [name, content, why] of [
      ['junk.pdf', 'hello', /not a PDF/], ['locked.pdf', readFileSync(new URL('papers/locked.pdf', import.meta.url)), /locked with a password/],
      ['junk.docx', 'PK\x03\x04nothing', /./], ['empty.txt', '  \n ', /no text/],
      // Small files that would become very large ones
      ['wide.xlsx', xlsx('<c r="ALK1"><v>1</v></c>', 60_000), /too large to read as a document/],
      ['often.xlsx', xlsx('<c t="s"><v>0</v></c>', 30_000, 'x'.repeat(20_000)), /too large to read as a document/],
      ['entity.docx', zip({ 'word/document.xml': Buffer.from(`<?xml version="1.0" encoding="UTF-16LE"?><!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/hostname">]><document><body><p><r><t>&x;</t></r></p></body></document>`, 'utf16le') }), /no document of this kind has/],
    ]) {
      const one = await source(name, content)
      assert.deepEqual([one.extraction_status, one.error_code], ['failed', 'permanent'], name)
      assert.match(one.error_message, why)
    }
    for (const [name, why] of [['a.xls', /xlsx/], ['a.exe', /Unsupported file type/], ['a', /Unsupported/]]) {
      const said = await upload(name, 'x')
      assert.equal(said.status, 400)
      assert.match(said.json.error, why)
    }
    assert.equal((await upload('a.txt', '')).status, 400)
    assert.equal((await upload('a.txt', 'z', { metadata: '[' })).status, 400)
    assert.equal((await upload('a.txt', 'z', { extraction_model: 'mistral' })).status, 400)
    assert.equal((await socket.send('POST', '/api/sources/upload', { headers: socket.service, body: new FormData() })).status, 400)
  })

  test('are kept once, listed, renamed and deleted with all they left', async () => {
    const one = await source('../../once.txt', 'the only one of its kind')
    assert.match(one.storage_path, /^sources\/[0-9a-f-]{36}\/original\/once\.txt$/)
    const again = await upload('other.txt', 'the only one of its kind')
    assert.deepEqual([again.status, again.json.error, again.json.duplicate.id], [409, 'duplicate_source', one.id])
    const list = ok(await api('GET', '/sources?q=ONCE&limit=1'))
    assert.deepEqual([list.total, list.limit, list.sources.map(({ id }) => id)], [1, 1, [one.id]])
    assert.equal(ok(await api('GET', '/sources?q=100%25')).total, 0)
    assert.equal((await api('GET', '/sources?sort=storage_path')).status, 400)
    const named = ok(await api('PATCH', `/sources/${one.id}`, { name: 'Renamed', metadata: { a: { b: 1 }, source_type: 'url' } }))
    assert.deepEqual([named.name, named.metadata], ['Renamed', { a: { b: 1 } }])
    ok(await api('DELETE', `/sources/${one.id}`))
    assert.equal((await api('GET', `/sources/${one.id}`)).status, 404)
    const left = await socket.send('POST', '/storage/v1/object/list/sources', { headers: socket.service, body: { prefix: one.id, limit: 10 } })
    assert.deepEqual(left.json, [])
  })

  test('come from Storage too', async () => {
    ok(await socket.send('POST', '/storage/v1/bucket', { headers: socket.service, body: { name: 'papers' } }))
    ok(await socket.send('POST', '/storage/v1/object/papers/a/letter.txt', { headers: { ...socket.service, 'content-type': 'text/plain' }, body: 'Dear reader', raw: true }))
    const made = ok(await api('POST', '/sources/import-from-storage', { bucket: 'papers', path: 'a/letter.txt' }))
    assert.equal(made.name, 'letter')
    const one = await until(`/sources/${made.id}`, over)
    assert.equal(await text(one.id), 'Dear reader')
    assert.equal((await api('POST', '/sources/import-from-storage', { bucket: 'papers', path: 'a/none.txt' })).status, 404)
    assert.equal((await api('POST', '/sources/import-from-storage', { bucket: 'papers', path: '../x.txt' })).status, 404)
  })

  test('that were scanned are read by a model, page by page', async () => {
    const said = []
    ai.script = ({ body }) => {
      const { content } = body.input.at(-1)
      said.push(content)
      const many = Number(/has (\d+) pages/.exec(content.at(-1).text)?.[1] ?? 1)
      return [{ text: many === 1 ? `Scan ${said.length}` : Array.from({ length: many }, (_, at) => `[[page ${at + 1}]]\nScan ${said.length} page ${at + 1}`).join('\n\n') }]
    }
    const one = await source('mixed.pdf', pdf(['A page of text to begin with', null, null, 'Another page of text here', null]))
    assert.equal(one.extraction_status, 'extracted', one.error_message)
    assert.equal(await text(one.id), 'A page of text to begin with\n\nScan 1 page 1\n\nScan 1 page 2\n\nAnother page of text here\n\nScan 2')
    assert.deepEqual([one.auto_metadata.extraction_method, one.auto_metadata.stats.pages_read_by_model], ['model', 3])
    assert.deepEqual(said.map(([file]) => [file.type, file.file_data.slice(0, 33)]), [['input_file', 'data:application/pdf;base64,JVBER'], ['input_file', 'data:application/pdf;base64,JVBER']])
    // Only the pages that it has to look at go to the provider
    assert.doesNotMatch(Buffer.from(said[0][0].file_data.slice(28), 'base64').toString('latin1'), /to begin with/)
    const never = await source('scan.pdf', pdf([null, null, null]), { extraction_model: 'text' })
    assert.equal(never.extraction_status, 'failed')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
    const picture = await source('photo.png', png)
    assert.equal(await text(picture.id), 'Scan 3')
    assert.equal(said.at(-1)[0].type, 'input_image')
  })

  test('go on where a server stopped, and wait when a provider is busy', async () => {
    let count = 0
    ai.script = () => (++count === 1 ? { status: 429, body: { error: { message: 'slow down' } }, headers: { 'retry-after': '30' } } : [{ text: 'never' }])
    const { id } = ok(await upload('busy.pdf', pdf([null, null, null, null, null, null])))
    const waiting = await until(`/sources/${id}`, ({ error_code: code }) => code === 'rate_limited' || void api('GET', '/sources'))
    assert.deepEqual([waiting.extraction_status, waiting.error_message], ['pending', 'slow down'])
    ok(await api('POST', `/sources/${id}/cancel`))
    assert.equal((await api('POST', `/sources/${id}/cancel`)).status, 409)
    assert.equal(ok(await api('GET', `/sources/${id}`)).extraction_status, 'cancelled')
    ai.script = () => [{ text: '[[page 1]]\none\n[[page 2]]\ntwo\n[[page 3]]\nthree\n[[page 4]]\nfour' }]
    ok(await api('POST', `/sources/${id}/reextract`))
    const done = await until(`/sources/${id}`, (one) => over(one) || void api('GET', '/sources'))
    assert.deepEqual([done.extraction_status, done.auto_metadata.stats.page_count], ['extracted', 6])
  })

  test('are read to their end after the visitor was sent away', async () => {
    const { id } = await source('gone.md', 'A line of a long document.\n'.repeat(40_000))
    const { stdout, stderr } = spawnSync('php', [join(dirname(fileURLToPath(import.meta.url)), 'gone.php'), `sources/${id}/original/gone.md`], { encoding: 'utf8', env: { ...process.env, SOCKET_DATA: socket.data } })
    assert.equal(stdout, `${27 * 40_000} 0`, stderr)
  })

  test('are taken up again where a host ended the work', async () => {
    const asked = []
    let hung
    const stuck = new Promise((done) => (hung = done))
    ai.script = ({ body }) => {
      const file = Buffer.from(body.input.at(-1).content[0].file_data.split(',')[1], 'base64').toString('latin1')
      asked.push(file.match(/\/Type \/Page\b/g).length)
      if (asked.length === 2) return hung(), new Promise(() => {})
      return [{ text: Array.from({ length: asked.at(-1) }, (_, at) => `[[page ${at + 1}]]\nAnswer ${asked.length} page ${at + 1}`).join('\n\n') }]
    }
    const { id } = ok(await upload('long-scan.pdf', pdf(Array(10).fill(null))))
    void api('GET', '/sources').catch(() => {})
    await stuck
    await socket.crash()
    const done = await until(`/sources/${id}`, (one) => over(one) || void api('GET', '/sources'))
    assert.equal(done.extraction_status, 'extracted', done.error_message)
    // Four at a time: the first four were not paid for twice
    assert.deepEqual(asked, [4, 4, 4, 2])
    assert.match(await text(id), /^Answer 1 page 1\n\n.*Answer 1 page 4\n\nAnswer 3 page 1\n\n.*Answer 4 page 2$/s)
  })
})

describe('pages of websites', () => {
  before(() => {
    pages['/'] = { body: '<html><head><title>Harbour</title></head><body><nav><a href="/about#team">About</a><a href="/style.css">x</a><a href="http://elsewhere.example/">y</a></nav><main><h1>The harbour</h1><p>Boats <b>rest</b> here.</p><script>evil()</script></main></body></html>' }
    pages['/about'] = { body: '<main><h2>About us</h2><ul><li>Open daily</li></ul></main>' }
    pages['/empty'] = { body: '<div id="root"></div>' }
    pages['/busy'] = { status: 503, body: 'later' }
    pages['/paper'] = { type: 'application/pdf', body: pdf(['A paper that lies at an address']) }
    pages['/map.xml'] = { type: 'application/xml', body: `<sitemapindex><sitemap><loc>${home}/more.xml</loc></sitemap></sitemapindex>` }
    pages['/more.xml'] = { type: 'application/xml', body: `<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><urlset><url><loc>${home}/about?a=1&amp;b=2</loc></url><url><loc><![CDATA[${home}/]]></loc></url><url><loc>http://10.0.0.1/</loc></url><url><loc>file:///etc/passwd</loc></url></urlset>` }
    pages['/about?a=1&b=2'] = pages['/about']
  })
  const got = async (body) => {
    const { sources } = ok(await api('POST', '/sources/import-url', body))
    return Promise.all(sources.map(({ id }) => until(`/sources/${id}`, (one) => over(one) || one.error_code || void api('GET', '/sources'))))
  }

  test('become text, one by one, by their links and by a sitemap', async () => {
    const [one, paper, empty, none, busy] = await got({ mode: 'urls', urls: [`${home}/`, `${home}/paper`, `${home}/empty`, `${home}/none`, `${home}/busy`, `${home}#again`] })
    assert.deepEqual([one.name, one.extraction_status, one.auto_metadata.origin_url], ['Harbour', 'extracted', `${home}/`])
    assert.match(await text(one.id), /# The harbour\n\nBoats \*\*rest\*\* here\./)
    assert.doesNotMatch(await text(one.id), /evil/)
    assert.equal(await text(paper.id), 'A paper that lies at an address')
    assert.match(empty.error_message, /no text of its own/)
    assert.match(none.error_message, /404/)
    assert.deepEqual([busy.extraction_status, busy.error_message], ['pending', 'The page answered with status 503'])
    ok(await api('POST', `/sources/${busy.id}/cancel`))
    const crawled = ok(await api('POST', '/sources/import-url', { mode: 'crawl', url: home }))
    assert.deepEqual(crawled.sources.map(({ url }) => url.replace(home, '')), ['', '/about'])
    const mapped = ok(await api('POST', '/sources/import-url', { mode: 'sitemap', url: `${home}/map.xml` }))
    assert.deepEqual(mapped.sources.map(({ url }) => url.replace(home, '')), ['/about?a=1&b=2', '/'])
    assert.equal(ok(await api('POST', '/sources/import-url', { mode: 'sitemap', url: `${home}/map.xml`, max_pages: 1 })).count, 1)
  })

  test('are asked for on the internet only', async () => {
    const inner = `http://127.0.0.1:${site.address().port}/`
    for (const body of [{ mode: 'urls', urls: [inner] }, { mode: 'crawl', url: 'http://10.0.0.1/' }, { mode: 'sitemap', url: 'http://[::1]/map.xml' }, { mode: 'urls', urls: ['file:///etc/passwd'] }, { mode: 'urls', urls: [] }, { mode: 'all' }]) {
      assert.equal((await api('POST', '/sources/import-url', body)).status, 400, JSON.stringify(body))
    }
    // Neither does a page lead there
    pages['/away'] = { status: 302, body: '', headers: { location: inner } }
    const [one] = await got({ mode: 'urls', urls: [`${home}/away`] })
    assert.equal(one.extraction_status, 'failed')
    assert.doesNotMatch(one.error_message, /harbour/i)
  })
})

describe('knowledge bases', () => {
  const papers = {}
  let kb
  before(async () => {
    papers.cars = await source('cars.md', '# Cars\n\n## Red model\n\nThe red automobile costs 9000 euros.\n\n## Blue model\n\nThe blue automobile costs 7000 euros.\n', { metadata: '{"team":"sales","year":2024}' })
    papers.boats = await source('sail.md', '# Sailing\n\nA sloop has one mast. A ketch has two masts, zebrafish-7 on board.\n', { metadata: '{"team":"sea"}' })
    papers.long = await source('long.txt', Array.from({ length: 400 }, (_, at) => `Sentence number ${at} speaks of nothing much, only of topic${at}.`).join(' '))
    kb = await base({ name: 'Things', indexing_config: { strategy: 'chunk_embed', chunk_size: 60, overlap: 10 } })
    const { items } = await put(kb, papers.cars.id, papers.boats.id, papers.long.id)
    assert.deepEqual(items.map(({ index_status: status, error_message: why }) => [status, why]), [['indexed', null], ['indexed', null], ['indexed', null]])
  })

  test('are made, shown, changed and deleted', async () => {
    const id = await base({ name: 'Plain', description: 'd' })
    const one = ok(await api('GET', `/knowledge-bases/${id}`))
    assert.deepEqual([one.name, one.description, one.indexing_config.strategy, one.retrieval_config.method, one.source_counts.total, one.drift], ['Plain', 'd', 'chunk_embed', 'hybrid', 0, 'none'])
    for (const body of [{}, { name: ' ' }, { name: 'x', indexing_config: { strategy: 'none' } }, { name: 'x', indexing_config: { chunk_size: 3 } }, { name: 'x', indexing_config: { overlap: 3000 } }, { name: 'x', indexing_config: { embedding_model: 'nobody/none' } }, { name: 'x', retrieval_config: { top_k: 0 } }, { name: 'x', retrieval_config: { method: 'tree' } }, { name: 'x', retrieval_config: { min_per_source: -1 } }, { name: 'x', retrieval_config: { ts_language: 'klingon' } }, { name: 'x', retrieval_config: { reranker: { enabled: true, model: 'a' } } }, { name: 'x', retrieval_config: { reranker: { model: 'voyage/rerank-2.5', candidate_count: 0 } } }, { name: 'x', retrieval_config: { reranker: { model: 'voyage/rerank-2.5', api_key: 'k' } } }, { name: 'x', retrieval_config: { query_enrichment: { enabled: true, model: 'nobody/none' } } }, { name: 'x', indexing_config: [1] }]) {
      assert.equal((await api('POST', '/knowledge-bases', body)).status, 400, JSON.stringify(body))
    }
    const changed = ok(await api('PATCH', `/knowledge-bases/${id}`, { name: 'Other', retrieval_config: { method: 'full_text', top_k: 3 } }))
    assert.deepEqual([changed.name, changed.retrieval_config], ['Other', { method: 'full_text', top_k: 3 }])
    assert.equal((await api('PATCH', `/knowledge-bases/${id}`, { nothing: 1 })).status, 400)
    const list = ok(await api('GET', '/knowledge-bases?q=thing'))
    assert.deepEqual([list.total, list.knowledge_bases[0].source_counts.indexed], [1, 3])
    assert.ok(list.knowledge_bases[0].chunk_count > 10)
    ok(await api('DELETE', `/knowledge-bases/${id}`))
    assert.equal((await api('GET', `/knowledge-bases/${id}`)).status, 404)
    assert.equal((await api('GET', '/knowledge-bases/none')).status, 404)
  })

  test('cut documents where they part, and lose nothing', async () => {
    const { items } = ok(await api('GET', `/knowledge-bases/${kb}/sources`))
    const of = async (id) => ok(await api('GET', `/knowledge-bases/${kb}/indexed-sources/${items.find(({ source_id: one }) => one === id).id}/chunks?limit=200`)).chunks
    const cars = await of(papers.cars.id)
    assert.ok(cars.some(({ meta }) => JSON.stringify(meta.headers) === '["Cars","Red model"]'), JSON.stringify(cars))
    const long = await of(papers.long.id)
    const whole = await text(papers.long.id)
    let reached = 0
    for (const { start_char: start, end_char: end, tokens, text: part } of long) {
      assert.ok(start <= reached, `${start} after ${reached}`)
      assert.equal(whole.slice(start, end).trim(), part.trim())
      assert.ok(tokens <= 90)
      reached = end
    }
    assert.equal(reached, whole.length)
  })

  test('find by meaning, by words and by both', async () => {
    const near = await find(kb, 'price of a vehicle, red', { retrieval_method: 'vector_search', top_k: 2 })
    assert.match(near[0].text, /red automobile/)
    assert.ok(near[0].score > near[1].score && near[0].score <= 1)
    const word = await find(kb, 'zebrafish', { retrieval_method: 'full_text' })
    assert.deepEqual(word.map(({ source_id: id }) => id), [papers.boats.id])
    // The end of a word does not matter
    assert.equal((await find(kb, 'ketches with a mast', { retrieval_method: 'full_text' }))[0].source_id, papers.boats.id)
    assert.deepEqual(await find(kb, 'xylophone', { retrieval_method: 'full_text' }), [])
    const both = await find(kb, 'blue vehicle', { top_k: 1 })
    assert.match(both[0].text, /blue automobile/)
    assert.equal((await find(kb, 'topic123')).at(0).text.includes('topic123.'), true)
    assert.equal((await find(kb, 'sentence', { top_k: 7 })).length, 7)
    assert.deepEqual(await find(kb, 'red vehicle', { retrieval_method: 'vector_search', similarity_threshold: 1 }), [])
    // One long document need not take all the places
    const of = async () => (await find(kb, 'sentence of nothing much, sloop', { top_k: 4, retrieval_method: 'vector_search' })).map(({ source_id: id }) => id)
    const kinds = async (more) => {
      ok(await api('PATCH', `/knowledge-bases/${kb}`, { retrieval_config: { method: 'hybrid', top_k: 5, ...more } }))
      const found = await of()
      return [papers.long.id, papers.boats.id, papers.cars.id].map((id) => found.filter((one) => one === id).length)
    }
    assert.ok((await kinds({}))[0] >= 3)
    assert.equal((await kinds({ max_per_source: 1 }))[0], 1)
    const [long, boats, cars] = await kinds({ min_per_source: 1 })
    assert.ok(long >= 1 && boats >= 1 && cars >= 1)
    await kinds({})
  })

  test('look a second time with a reranker, and go on without it when it fails', async () => {
    const asked = []
    let status = 200
    ai.other = ({ area, path, body, headers }) => {
      asked.push({ area, path, body, key: headers.authorization })
      if (status !== 200) return { status, body: { message: 'too many' } }
      // It likes what is about boats, and names it by its place
      const list = body.documents.map((text, index) => ({ index, relevance_score: text.includes('sloop') ? 0.99 : index / 1000 }))
      return { body: area === 'voyage' ? { data: list } : { results: list } }
    }
    const set = (reranker, more = {}) => api('PATCH', `/knowledge-bases/${kb}`, { retrieval_config: { method: 'vector_search', reranker, ...more } })
    const red = { query: 'price of a vehicle, red', top_k: 2 }
    ok(await set({ model: 'cohere/rerank-english-v3.0', candidate_count: 30 }))
    const plain = ok(await api('POST', `/knowledge-bases/${kb}/search`, red))
    assert.match(plain.results[0].text, /red automobile/)
    assert.match(plain.warning, /needs your key at Cohere/)
    ok(await api('PUT', '/settings', { settings: { COHERE_API_KEY: 'co', VOYAGE_API_KEY: 'vo', JINA_API_KEY: 'ji', ZEROENTROPY_API_KEY: 'ze' } }))
    for (const [model, area, name, many, path] of [['cohere/rerank-english-v3.0', 'cohere', 'rerank-english-v3.0', 'top_n', '/v2/rerank'], ['voyage/rerank-2.5', 'voyage', 'rerank-2.5', 'top_k', '/v1/rerank'], ['jina_ai/jina-reranker-v2-base-multilingual', 'jina_ai', 'jina-reranker-v2-base-multilingual', 'top_n', '/v1/rerank'], ['zerank-2', 'zerank', 'zerank-2', 'top_n', '/v1/models/rerank']]) {
      ok(await set({ model, candidate_count: 200 }))
      const [first, ...rest] = await find(kb, red.query, { top_k: 2 })
      assert.match(first.text, /sloop/, model)
      assert.deepEqual([rest.length, first.score, first.meta.reranker_score, first.meta.reranker_config], [1, 0.99, 0.99, { model, candidate_count: 200 }])
      assert.ok(first.meta.vector_similarity_score < 0.99)
      const last = asked.at(-1)
      assert.deepEqual([last.area, last.path, last.body.model, last.body.query, last.body[many] === last.body.documents.length, last.key], [area, path, name, red.query, true, `Bearer ${area.slice(0, 2)}`])
    }
    ok(await set({ model: 'zerank-2', candidate_count: 3 }))
    await find(kb, red.query, { top_k: 2 })
    assert.equal(asked.at(-1).body.documents.length, 3)
    // The limits for each document hold for the new order
    ok(await set({ model: 'zerank-2', candidate_count: 200 }, { max_per_source: 1 }))
    const each = (await find(kb, 'sentence of nothing much, sloop', { top_k: 10 })).map(({ source_id: id }) => id)
    assert.ok(each.length > 1 && new Set(each).size === each.length)
    const handler = ok(await api('POST', '/context-handlers', { query: red.query, knowledge_bases: [{ id: kb, top_k: 2 }] }))
    assert.equal(handler.metadata.per_kb[0].reranker.model, 'zerank-2')
    assert.equal(handler.retrieved_context[1].reranker_score, 0.99)
    assert.ok(handler.retrieved_context[1].retrieval_score < 0.99)
    status = 429
    ok(await set({ model: 'voyage/rerank-2.5', candidate_count: 30 }))
    assert.match((await find(kb, red.query, { top_k: 2 }))[0].text, /red automobile/)
    const failed = ok(await api('POST', '/context-handlers', { query: red.query, knowledge_bases: [{ id: kb }] }))
    assert.equal(failed.status, 'completed')
    assert.match(failed.errors.find(({ type }) => type === 'reranker_error').message, /429: too many/)
    const text = (await api('GET', '/settings')).text
    assert.ok(text.includes('COHERE_API_KEY') && !/"value":"(co|vo|ji|ze)"/.test(text))
    ok(await set({ enabled: false, model: 'zerank-2' }))
    assert.equal(ok(await api('GET', `/knowledge-bases/${kb}`)).retrieval_config.reranker, undefined)
    ai.other = () => null
  })

  test('ask a model to write the question anew', async () => {
    ok(await api('PATCH', `/knowledge-bases/${kb}`, { retrieval_config: { method: 'hybrid', query_enrichment: { enabled: true, model: 'gpt-5-mini', reasoning_effort: 'low' } } }))
    const keywords = 'zebrafish OR "sloop boat"'
    ai.script = () => [{ text: `Here: ${JSON.stringify({ enriched_query: 'What is a zebrafish sloop?', keywords })}` }]
    const said = ok(await api('POST', `/knowledge-bases/${kb}/search`, { query: 'and that one?', top_k: 1 }))
    assert.equal(said.results[0].source_id, papers.boats.id)
    assert.deepEqual(said.query_enrichment, { original_query: 'and that one?', enriched_query: 'What is a zebrafish sloop?', keyword_query: keywords, model: 'gpt-5-mini', method: 'llm_enrichment' })
    assert.match(JSON.stringify(ai.seen.at(-1).body), /User query: and that one\?/)
    const before = ai.seen.length
    const two = ok(await api('POST', '/context-handlers', { query: 'and that one?', knowledge_bases: [{ id: kb }, { id: kb }] }))
    assert.equal(ai.seen.length, before + 1, 'once for all of them')
    assert.equal(two.metadata.query_enrichment.enriched_query, 'What is a zebrafish sloop?')
    // Without an answer, the question goes as it is
    ai.script = () => [{ text: 'I would rather not' }]
    const plain = ok(await api('POST', `/knowledge-bases/${kb}/search`, { query: 'zebrafish', top_k: 1 }))
    assert.equal(plain.results[0].source_id, papers.boats.id)
    assert.match(plain.query_enrichment.error, /did not answer/)
    ai.script = () => ({ status: 400, body: { error: { message: 'no' } } })
    assert.match(ok(await api('POST', `/knowledge-bases/${kb}/search`, { query: 'zebrafish', top_k: 1 })).query_enrichment.error, /failed/)
    ok(await api('PATCH', `/knowledge-bases/${kb}`, { retrieval_config: { method: 'hybrid', top_k: 5 } }))
  })

  test('read details from every piece, and show them where they are found', async () => {
    const at = `/knowledge-bases/${kb}/enrichment`
    const fields = [{ name: 'topic', type: 'enum', description: 'What it is about', enum_values: ['Cars', 'Boats', 'Other'] }, { name: 'about_price', type: 'boolean', description: 'Does it speak of a price?' }, { name: 'count', type: 'number', description: 'How many' }, { name: 'gist', type: 'text', description: 'The gist' }]
    assert.equal(ok(await api('GET', at)).config, null)
    for (const bad of [[], [{ name: 'item_id', type: 'text', description: 'x' }], [{ name: 'a b', type: 'text', description: 'x' }], [{ name: 'a', type: 'date', description: 'x' }], [{ name: 'a', type: 'enum', description: 'x', enum_values: ['one'] }], [{ name: 'a', type: 'text' }], [fields[0], fields[0]]]) assert.equal((await api('PUT', at, { fields: bad })).status, 400, JSON.stringify(bad))
    assert.equal((await api('PUT', at, { fields, use_multimodal: true })).status, 400)
    let trouble = null
    const asked = []
    ai.script = ({ body }) => {
      const said = JSON.stringify(body)
      asked.push(said)
      if (trouble) return trouble(said)
      const topic = /sloop/.test(said) ? 'boats' : /automobile/.test(said) ? 'CARS' : 'nonsense'
      return [{ text: JSON.stringify({ topic, about_price: 'yes', count: '3', gist: `about ${topic}`, more: 1 }) }]
    }
    const ready = () => until(at, ({ config }) => config.status !== 'enriching')
    trouble = (said) => (/sloop/.test(said) ? [{ text: 'no idea' }] : [{ text: '{"topic":"Cars","about_price":null,"count":"many","gist":"g"}' }])
    const made = await api('PUT', at, { fields, llm_model: 'gpt-5-mini', max_tokens: 500 })
    assert.deepEqual([made.status, made.json.config.status, made.json.re_enrichment_triggered], [201, 'enriching', true])
    assert.equal((await api('PUT', at, { fields: fields.slice(1), llm_model: 'gpt-5-mini' })).status, 409)
    let { config } = await ready()
    assert.equal(config.status, 'completed_with_errors')
    assert.match(config.error_message, /items failed: The model did not answer with JSON/)
    assert.ok(config.enriched_count > 5 && config.enriched_count < config.total_count)
    // Only those that failed are read again
    trouble = null
    asked.length = 0
    ok(await api('POST', `${at}/run`, { retry_failed: true }))
    ;({ config } = await ready())
    assert.deepEqual([config.status, config.enriched_count, asked.length < 5], ['completed', config.total_count, true])
    ok(await api('POST', `${at}/run`, {}))
    ;({ config } = await ready())
    assert.equal(config.status, 'completed')
    const [sloop] = await find(kb, 'zebrafish', { retrieval_method: 'full_text' })
    assert.deepEqual(sloop.meta.enrichment, { topic: 'Boats', about_price: true, count: 3, gist: 'about boats' })
    const shown = ok(await api('GET', `${at}/results?item_ids=${sloop.chunk_id},00000000-0000-4000-8000-000000000000,x`))
    assert.deepEqual([shown.results, shown.item_errors, shown.fields.length], [{ [sloop.chunk_id]: { topic: 'Boats', about_price: true, count: 3, gist: 'about boats' } }, {}, 4])
    const handler = ok(await api('POST', '/context-handlers', { query: 'zebrafish', knowledge_bases: [{ id: kb, retrieval_method: 'full_text' }] }))
    assert.match(handler.formatted_context, /topic: Boats \| about_price: true \| count: 3/)
    assert.equal(ok(await api('GET', '/knowledge-bases')).knowledge_bases.find(({ id }) => id === kb).enrichment_status, 'enriched')
    // A document that comes later is read by itself, and only that one
    asked.length = 0
    const late = await source('late.txt', 'The narwhal automobile, a late arrival.')
    await put(kb, late.id)
    ;({ config } = await until(at, ({ config }) => config.status === 'completed' && asked.length > 0))
    assert.equal(asked.length, 1)
    assert.equal((await find(kb, 'narwhal', { retrieval_method: 'full_text' }))[0].meta.enrichment.topic, 'Cars')
    ok(await api('DELETE', `/sources/${late.id}`))
    // A provider that refuses everything ends it
    trouble = () => ({ status: 401, body: { error: { message: 'bad key' } } })
    ok(await api('POST', `${at}/run`, {}))
    ;({ config } = await ready())
    assert.deepEqual([config.status, config.error_message], ['failed', 'bad key'])
    ok(await api('DELETE', at))
    assert.equal((await api('POST', `${at}/run`, {})).status, 404)
    assert.equal((await find(kb, 'zebrafish', { retrieval_method: 'full_text' }))[0].meta.enrichment, undefined)
    ai.script = () => [{ text: 'Hello.' }]
  })

  test('look only where they are told', async () => {
    const only = async (more, query = 'automobile sloop sentence') => [...new Set((await find(kb, query, { top_k: 50, ...more })).map(({ source_id: id }) => id))]
    assert.deepEqual(await only({ source_ids: [papers.boats.id] }), [papers.boats.id])
    assert.deepEqual(await only({ filter_metadata: { team: 'sales' } }), [papers.cars.id])
    assert.deepEqual(await only({ filter_metadata: { team: 'sales', year: 2024 } }), [papers.cars.id])
    assert.deepEqual(await only({ filter_metadata: { team: 'sales', year: 2025 } }), [])
    assert.deepEqual(await only({ filter_metadata: { "x') or 1=1 --": 'a' } }), [])
    for (const body of [{}, { query: '' }, { query: 'x', top_k: 101 }, { query: 'x', retrieval_method: 'tree' }, { query: 'x', source_ids: ['a'] }, { query: 'x', filter_metadata: [1] }, { query: 'x', similarity_threshold: 2 }]) {
      assert.equal((await api('POST', `/knowledge-bases/${kb}/search`, body)).status, 400, JSON.stringify(body))
    }
    for (const query of ['"', '*', '!!! & | ( ) <->', "'; drop table x; --", '\u0000a', '日本語', '%_']) assert.ok([200, 400].includes((await api('POST', `/knowledge-bases/${kb}/search`, { query })).status), query)
    const none = await api('POST', `/knowledge-bases/${await base()}/search`, { query: 'x' })
    assert.deepEqual([none.status, none.json.error], [400, 'No chunks indexed in this knowledge base. Add and index sources first.'])
  })

  test('write what they found for a model, and keep it', async () => {
    const said = ok(await api('POST', '/context-handlers', { query: 'red vehicle', knowledge_bases: [{ id: kb, top_k: 2 }] }))
    assert.match(said.formatted_context, /^--- Document: "cars.md" ---\n\n {2}\[1\] \[Section: Cars > Red model\]\n {2}/)
    assert.deepEqual([said.status, said.retrieved_context.length, said.retrieved_context[0]._type], ['completed', 3, 'retrieval_diagnostics'])
    const kept = ok(await api('GET', `/context-handlers/${said.id}`))
    assert.deepEqual([kept.formatted_context, kept.retrieved_context], [said.formatted_context, said.retrieved_context])
    assert.ok(ok(await api('GET', '/context-handlers')).total >= 1)
    const less = ok(await api('POST', '/context-handlers', { query: 'sentence topic5', knowledge_bases: [{ id: kb, top_k: 50 }], max_context_tokens: 200 }))
    assert.ok(less.metadata.total_items_dropped > 0 && less.metadata.estimated_tokens_used <= 200)
    assert.equal(less.errors[0].type, 'context_truncation')
    const none = ok(await api('POST', '/context-handlers', { query: 'x', knowledge_bases: [{ id: '00000000-0000-4000-8000-000000000000' }] }))
    assert.deepEqual([none.status, none.errors[0].type], ['failed', 'kb_retrieval_error'])
  })

  test('keep whole documents with a summary', async () => {
    ai.script = ({ body }) => [{ text: /ketch/.test(JSON.stringify(body)) ? 'All about sailing ships' : 'All about automobiles' }]
    const whole = await base({ name: 'Whole', indexing_config: { strategy: 'full_document' } })
    const { items } = await put(whole, papers.cars.id, papers.boats.id)
    assert.ok(items.every(({ index_status: status }) => status === 'indexed'), JSON.stringify(items))
    const [one] = await find(whole, 'sailing ships', { top_k: 1 })
    assert.equal(one.source_id, papers.boats.id)
    assert.equal(one.text, await text(papers.boats.id))
    const { document } = ok(await api('GET', `/knowledge-bases/${whole}/indexed-sources/${items.find(({ source_id: id }) => id === papers.boats.id).id}/full-document`))
    assert.equal(document.summary, 'All about sailing ships')
  })

  test('go on after a refusal, and start again when asked', async () => {
    let count = 0
    ai.refuse = () => (++count <= 1 ? { status: 401, body: { error: { message: 'wrong key' } } } : null)
    const id = await base({ name: 'Again' })
    const { items: [one] } = await put(id, papers.cars.id)
    assert.equal(one.index_status, 'failed')
    assert.match(one.error_message, /wrong key/)
    ai.refuse = null
    assert.equal(ok(await api('POST', `/knowledge-bases/${id}/reindex`, { failed_only: true })).count, 1)
    await until(`/knowledge-bases/${id}/sources`, ({ items }) => items[0].index_status === 'indexed')
    assert.equal(ok(await api('POST', `/knowledge-bases/${id}/reindex`, { failed_only: true })).status, 'noop')
    ok(await api('PATCH', `/knowledge-bases/${id}`, { indexing_config: { chunk_size: 100, overlap: 0 } }))
    assert.equal(ok(await api('GET', `/knowledge-bases/${id}`)).drift, 'full')
    ok(await api('POST', `/knowledge-bases/${id}/reindex`))
    await until(`/knowledge-bases/${id}/sources`, ({ items }) => items[0].index_status === 'indexed')
    assert.equal(ok(await api('GET', `/knowledge-bases/${id}`)).drift, 'none')
    const left = ok(await api('GET', `/knowledge-bases/${id}/available-sources?q=sail`))
    assert.deepEqual(left.sources.map(({ id: other }) => other), [papers.boats.id])
    ok(await api('DELETE', `/knowledge-bases/${id}/sources/${one.id}`))
    assert.equal((await api('POST', `/knowledge-bases/${id}/search`, { query: 'red' })).status, 400)
  })
})

describe('agents', () => {
  let kb, other, tides, sails
  const agent = async (...bases) => {
    const { id } = ok(await api('POST', '/agents', { name: 'A', model: 'gpt-5-mini', system_prompt: 'Be short.' }))
    for (const one of bases) ok(await api('POST', `/agents/${id}/knowledge-bases`, typeof one === 'string' ? { knowledge_base_id: one } : one))
    return id
  }
  const run = (id, body) => stream(`${socket.url}/api/agents/${id}/run/stream`, { headers: socket.service, body: typeof body === 'string' ? { message: body } : body })
  const heard = (at) => ai.seen.at(-1).body.input.filter(({ type }) => type === 'function_call_output').map(({ output }) => output).at(at ?? -1)
  /** The model looks for something, and then says this */
  const says = (text, ...calls) => (ai.script = ({ body }) => {
    const past = body.input.filter(({ type }) => type === 'function_call_output').length
    return past < calls.length ? [{ call: calls[past] }] : [{ text }]
  })
  before(async () => {
    tides = await source('tides.pdf', pdf([['High water comes twice a day.', 'The moon pulls the sea.', ...Array(12).fill('Filling words about nothing in particular here.')].join('\n'), ['Spring tides happen at full moon with 7 metres of range.', 'Neap tides are weak.'].join('\n')]))
    sails = await source('sails.md', 'The jib is the sail in front of the mast.')
    kb = await base({ name: 'Tides', description: 'About the sea', indexing_config: { chunk_size: 600, overlap: 0 } })
    other = await base({ name: 'Sails' })
    await put(kb, tides.id)
    await put(other, sails.id)
  })

  test('are given knowledge bases, each once', async () => {
    const id = await agent()
    const made = ok(await api('POST', `/agents/${id}/knowledge-bases`, { knowledge_base_id: kb, config: { top_k: 3 } }))
    assert.deepEqual(ok(await api('GET', `/agents/${id}/knowledge-bases`)).knowledge_bases.map(({ knowledge_base_id: one, config }) => [one, config]), [[kb, { top_k: 3 }]])
    assert.equal((await api('POST', `/agents/${id}/knowledge-bases`, { knowledge_base_id: kb })).status, 409)
    assert.equal((await api('POST', `/agents/${id}/knowledge-bases`, { knowledge_base_id: '00000000-0000-4000-8000-000000000000' })).status, 404)
    assert.equal((await api('POST', `/agents/${id}/knowledge-bases`, { knowledge_base_id: other, config: { top_k: 0 } })).status, 400)
    ok(await api('DELETE', `/agents/${id}/knowledge-bases/${made.id}`))
    assert.equal((await api('DELETE', `/agents/${id}/knowledge-bases/${made.id}`)).status, 404)
  })

  test('search them, and cite the page that they mean', async () => {
    const id = await agent(kb, other)
    says('Spring tides happen at full moon with 7 metres of range [1]. Not this [9]. `list[9]`', ['knowledge_search', { query: 'spring tides', knowledge_base_names: ['Tides'] }])
    const { all, done } = await run(id, { message: 'When?', citations_enabled: true })
    const { body } = ai.seen.at(-1)
    assert.match(body.tools[0].description, /- Tides: About the sea\n- Sails/)
    assert.match(body.instructions, /include citations in brackets/)
    assert.match(heard(), /^--- Document: "tides.pdf" ---\n\n {2}\[1\] \[Pages: 1, 2\]/)
    assert.equal(done.content, 'Spring tides happen at full moon with 7 metres of range [1]. Not this . `list[9]`')
    const [one] = done.citations
    assert.deepEqual([one.key, one.source_id, one.source_name, one.kind, one.tool_name, one.page, one.pages, one.page_exact, one.page_mentions, one.page_excerpts], ['1', tides.id, 'tides.pdf', 'kb_chunk', 'knowledge_search', 2, [2], true, [2], { 2: 'Spring tides happen at full moon with 7 metres of range.' }])
    assert.deepEqual(all('citation_registered').map(({ key, title }) => [key, title]), [[1, 'tides.pdf']])
    assert.ok(done.context_handler_id)
    const kept = ok(await api('GET', `/sessions/${done.session_id}/runs`)).runs[0]
    assert.deepEqual([kept.context_handler_id, kept.citations[0].page, kept.citations[0].page_excerpts], [done.context_handler_id, 2, one.page_excerpts])
    assert.equal(ok(await api('GET', `/sessions/${done.session_id}/messages`)).messages[1].citations[0].key, '1')
    const [context] = [ok(await api('GET', `/sessions/${done.session_id}/runs/${done.run_id}/retrieved-context`)).retrieved_context]
    assert.deepEqual([context[0].source, context[1].source_id], ['tool_calls', tides.id])

    // What was cited before can be cited again, by the number that it has now
    says('As I said [2]. And the jib [1].')
    const next = await run(id, { message: 'Sure?', session_id: done.session_id, citations_enabled: true, context_items: [{ text: 'The jib is in front', title: 'Note' }] })
    assert.match(JSON.stringify(ai.seen.at(-1).body.input), /7 metres of range \[2\]\. Not this/)
    assert.deepEqual(next.done.citations.map(({ key, source_name: name, title }) => [key, name || title]), [['1', null], ['2', 'tides.pdf']])
    // Without citations, old numbers would only mislead
    says('Fine.')
    await run(id, { message: 'And?', session_id: done.session_id })
    assert.doesNotMatch(JSON.stringify(ai.seen.at(-1).body.input), /\[\d\]\./)
    assert.doesNotMatch(ai.seen.at(-1).body.instructions, /citations/)
  })

  test('get what an app chooses for one run', async () => {
    const id = await agent()
    says('It is in front [1].', ['knowledge_search', { query: 'jib' }])
    const { done } = await run(id, { message: 'Where?', citations_enabled: true, runtime_knowledge_bases: [{ id: other, top_k: 1, source_ids: [sails.id] }] })
    assert.equal(done.citations[0].source_id, sails.id)
    for (const [entry, why] of [[{ id: other, topk: 1 }, /unknown key/], [{ id: 'x' }, /invalid knowledge base id/], [{ id: '00000000-0000-4000-8000-000000000000' }, /unknown knowledge base/], [{ id: other, source_ids: [tides.id] }, /not in knowledge base/], [{ id: other, top_k: '3' }, /top_k/], [{ id: other, agent_ids: [id] }, /orchestration/]]) {
      const said = await run(id, { message: 'x', runtime_knowledge_bases: [entry] })
      assert.equal(said.status, 400, JSON.stringify(entry))
      assert.match(said.json.error, why)
    }
    assert.equal((await run(id, { message: 'x', runtime_knowledge_bases: [{ id: other }, { id: other }] })).status, 400)
    assert.equal((await api('POST', `/agents/${id}/run`, { message: 'x', runtime_knowledge_bases: [{ id: other }] })).status, 400)
  })

  test('are told things before they begin', async () => {
    const id = await agent()
    ai.script = () => [{ text: 'In front [1].' }]
    const one = ok(await api('POST', `/agents/${id}/run`, { message: 'Where is the jib?', knowledge_bases: [{ id: other }], citations_enabled: true }))
    assert.match(ai.seen.at(-1).body.instructions, /Context:\n--- Document: "sails.md" ---\n\n {2}\[1\]\n {2}The jib/)
    assert.deepEqual([one.retrieved_items, one.citations[0].source_id, one.citation_candidates.length], [1, sails.id, 1])
    const same = ok(await api('POST', `/agents/${id}/run`, { message: 'Again', context_handler_id: one.context_handler_id }))
    assert.deepEqual([same.context_handler_id, same.citations], [one.context_handler_id, undefined])
    assert.match(ai.seen.at(-1).body.instructions, /The jib/)
    ok(await api('POST', `/agents/${id}/run`, { message: 'Named', context_items: [{ item_id: one.citations[0].item_id }] }))
    assert.match(ai.seen.at(-1).body.instructions, /\[1\] sails.md\nThe jib/)
    assert.equal((await api('POST', `/agents/${id}/run`, { message: 'x', context_handler_id: 'none' })).status, 404)
    assert.equal((await api('POST', `/agents/${id}/run`, { message: 'x', context_items: [{ item_id: '1' }] })).status, 400)
    assert.equal((await api('POST', `/agents/${id}/run`, { message: 'x', context_override: 'a', knowledge_bases: [{ id: other }] })).status, 400)
  })

  test('go on when a search fails', async () => {
    const id = await agent(kb)
    ai.refuse = () => ({ status: 401, body: { error: { message: 'wrong key' } } })
    says('I could not look.', ['knowledge_search', { query: 'nothing asked before' }], ['knowledge_search', {}])
    const { done } = await run(id, 'x')
    ai.refuse = null
    assert.equal(done.status, 'completed')
    assert.match(heard(0), /knowledge_search errors: Tides: .*wrong key/)
    assert.match(heard(1), /query is required/)
  })

  test('cite what MCP servers say, as their owner wants', async () => {
    const list = { total: 2, results: [{ name: 'One', link: { to: 'https://one.example' } }, { name: 'Two' }] }
    ai.other = ({ body }) => ({ body: { jsonrpc: '2.0', id: body.id, result: body.method === 'tools/list' ? { tools: ['find', 'say', 'hush'].map((name) => ({ name, inputSchema: { type: 'object' } })) } : body.method === 'tools/call' ? { content: [{ type: 'text', text: body.params.name === 'find' ? JSON.stringify(list) : body.params.name }] } : { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: {} } } })
    const id = await agent()
    const add = (rules) => api('POST', `/agents/${id}/mcp-servers`, { name: 'web', url: `${ai.url.replace('127.0.0.1', 'localhost')}/mcp/x`, citation_mapping: rules })
    for (const rules of [[1], { find: 1 }, { find: {} }, { find: { items: '$..x' } }, { find: { items: 'none', more: 1 } }, { find: { items: '$', title: '.a' } }]) assert.equal((await add(rules)).status, 400, JSON.stringify(rules))
    const rules = { find: { items: '$.results[*]', title: 'name', url: 'link.to' }, hush: { items: 'none' } }
    assert.deepEqual(ok(await add(rules)).citation_mapping, rules)
    says('Two [2], and said [3].', ['mcp__web__find', {}], ['mcp__web__say', { a: 1 }], ['mcp__web__hush', {}])
    const { done } = await run(id, { message: 'x', citations_enabled: true })
    assert.deepEqual(JSON.parse(heard(0)).results.map(({ cite }) => cite), ['[1]', '[2]'])
    assert.deepEqual([heard(1), heard(2)], ['[3] say', 'hush'])
    assert.deepEqual(done.citations.map(({ key, kind, title, url }) => [key, kind, title, url]), [['2', 'tool_item', 'Two', null], ['3', 'tool_call', 'mcp__web__say {"a":1}', null]])
    const units = ok(await api('GET', `/agents/runs/${done.run_id}`))
    assert.deepEqual((units.citation_units ?? []).map(({ key, url, cited }) => [key, url, cited]), [['1', 'https://one.example', false], ['2', null, true], ['3', null, true]])
  })

  test('forget a document that was deleted', async () => {
    const id = await agent(kb)
    ok(await api('DELETE', `/sources/${tides.id}`))
    says('Nothing.', ['knowledge_search', { query: 'spring' }])
    await run(id, 'x')
    assert.match(heard(), /No chunks indexed/)
  })
})
