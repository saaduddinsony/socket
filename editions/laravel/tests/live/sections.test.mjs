// Documents that are indexed by their chapters, by what their sections refer to, and as structured data. A stand-in plays the models.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { start } from './harness.mjs'
import { model } from './model.mjs'

let ai, socket, api, handed
before(async () => {
  ai = await model()
  socket = await start()
  api = async (method, path, body, headers = socket.service) => socket.send(method, `/api${path}`, { headers, body })
  ok(await api('POST', '/ai-provider-keys', { provider: 'openai', api_key: 'good-openai' }))
})
after(() => {
  socket?.stop()
  ai?.close()
})

const ok = ({ status, json, text }) => (assert.ok(status < 300, `${status} ${text}`), json)
const until = async (path, done, more = async () => {}) => {
  let said
  for (const end = Date.now() + 12_000; Date.now() < end; await new Promise((next) => setTimeout(next, 150))) {
    await more()
    said = await api('GET', path)
    if (done(said.json)) return said.json
  }
  assert.fail(`${path} stayed at ${said.text.slice(0, 600)}`)
}
const source = async (name, content) => {
  const form = new FormData()
  form.append('file', new Blob([content]), name)
  const { id } = ok(await socket.send('POST', '/api/sources/upload', { headers: socket.service, body: form }))
  await until(`/sources/${id}`, (one) => one.extraction_status === 'extracted', () => api('GET', '/sources'))
  return id
}
const base = async (indexing_config, more = {}) => ok(await api('POST', '/knowledge-bases', { name: 'K', indexing_config, ...more })).id
const settled = (kb, many) => until(`/knowledge-bases/${kb}/sources`, ({ items }) => items.length >= many && items.every(({ index_status: status }) => !['pending', 'indexing'].includes(status)))
const put = async (kb, ...ids) => {
  for (const source_id of ids) ok(await api('POST', `/knowledge-bases/${kb}/sources`, { source_id }))
  const { items } = await settled(kb, ids.length)
  for (const one of items) assert.equal(one.index_status, 'indexed', one.error_message)
  return items
}
const search = async (kb, query, more = {}) => ok(await api('POST', `/knowledge-bases/${kb}/search`, { query, ...more })).results

/** What the stand-in was asked, and how it answers: by the task that a prompt sets */
const asked = []
const plays = (parts) => {
  asked.length = 0
  ai.script = ({ body }) => {
    const said = JSON.stringify(body.input)
    const prompt = body.input.map(({ content }) => (typeof content === 'string' ? content : content.map(({ text }) => text).join(''))).join('\n')
    for (const [word, answer] of Object.entries(parts)) {
      if (said.includes(word)) {
        asked.push([word, prompt, body])
        const given = typeof answer === 'function' ? answer(prompt, body) : answer
        return given.status ? given : [{ text: typeof given === 'string' ? given : JSON.stringify(given) }]
      }
    }
    asked.push(['?', prompt, body])
    return [{ text: '{}' }]
  }
}
const many = (word) => asked.filter(([one]) => one === word).length

const filler = (about, sentences = 12) => Array.from({ length: sentences }, (_, at) => `The ${about} keeps its own rule number ${at + 1}, and everybody on board follows it.`).join(' ')
const handbook = [
  'A note before all chapters.', '# Harbour handbook', '## Ropes', filler('rope'), '### Knots', `Take a bowline. ${filler('knot', 4)} See chapter Fees for what a lost rope costs.`,
  '```\n# not a heading\n```', '## Fees', `A berth costs 40 crowns a night. ${filler('fee', 5)}`, '## Night watch', `${filler('watch', 6)} The ropes are checked as described in Knots.`,
].join('\n\n')

describe('a knowledge base by chapters', () => {
  let kb, first

  test('takes the sections from the headings', async () => {
    plays({ 'Say in one or two sentences what this document is': { description: 'The handbook of a harbour.' } })
    first = handed = await source('handbook.md', handbook)
    kb = await base({ strategy: 'page_index' })
    const [{ id, stats }] = await put(kb, first)
    assert.deepEqual([stats.artifact_count, stats.strategy, stats.making, stats.task], [6, 'page_index', undefined, undefined])
    const { toc } = ok(await api('GET', `/knowledge-bases/${kb}/indexed-sources/${id}/page-index-toc`))
    assert.deepEqual([toc.doc_name, toc.doc_description], ['handbook.md', 'The handbook of a harbour.'])
    const names = (nodes) => nodes.map(({ title, nodes }) => (nodes ? [title, names(nodes)] : title))
    assert.deepEqual(names(toc.structure), ['Introduction', ['Harbour handbook', [['Ropes', ['Knots']], 'Fees', 'Night watch']]])
    const { nodes } = ok(await api('GET', `/knowledge-bases/${kb}/indexed-sources/${id}/page-index-nodes`))
    assert.deepEqual(nodes.map(({ node_id, depth, parent_node_id }) => [node_id, depth, parent_node_id]), [['0001', 0, null], ['0002', 0, null], ['0003', 1, '0002'], ['0004', 2, '0003'], ['0005', 1, '0002'], ['0006', 1, '0002']])
    assert.match(nodes[3].text, /^### Knots\n\nTake a bowline[^]*# not a heading/)
    assert.deepEqual(nodes[3].meta.headers, ['Harbour handbook', 'Ropes', 'Knots'])
    assert.equal(handbook.slice(nodes[4].meta.start_char, nodes[4].meta.end_char), nodes[4].text)
    assert.equal(nodes[4].line_num, handbook.split('\n').indexOf('## Fees') + 1)
    const items = ok(await api('POST', `/knowledge-bases/${kb}/items`, { source_ids: [first] }))
    assert.deepEqual([items.total, items.strategy, items.items[4].title], [6, 'page_index', 'Fees'])
    // Nothing here is long enough to be summed up, and there is nothing to embed
    assert.equal(many('Say in one or two sentences what this document is'), 1)
    assert.equal(ai.embedded.length, 0)
  })

  test('is searched by a model that reads the tables of contents', async () => {
    plays({ 'Which sections should be read': (prompt) => {
      const [, id] = /\[(1\.\d+)\] Fees/.exec(prompt)
      return { sections: [id, '1.0002', '9.9999', 7] }
    } })
    const found = await search(kb, 'What does a night cost?')
    assert.deepEqual(found.map(({ meta }) => [meta.title, meta.retrieval_method]), [['Fees', 'tree_search'], ['Harbour handbook', 'tree_search']])
    assert.match(found[0].text, /40 crowns/)
    // The title of the book says nothing by itself, so what stands below it comes along
    assert.match(found[1].text, /rope keeps its own rule[^]*bowline/)
    assert.ok(found[0].score > found[1].score)
    assert.match(asked[0][1], /What does a night cost\?/)
    assert.match(asked[0][1], /The handbook of a harbour/)
    assert.equal((await api('POST', `/knowledge-bases/${kb}/search`, { query: 'x', retrieval_method: 'hybrid' })).status, 400)
    plays({ 'Which sections should be read': 'I would say the third one.' })
    assert.equal((await api('POST', `/knowledge-bases/${kb}/search`, { query: 'x' })).status, 502)
    plays({ 'Which sections should be read': { sections: [] } })
    assert.deepEqual(await search(kb, 'Who was king?'), [])
  })

  test('gives agents and context handlers its sections', async () => {
    plays({ 'Which sections should be read': { sections: ['1.0004'] } })
    const context = ok(await api('POST', '/context-handlers', { query: 'Which knot?', knowledge_bases: [{ id: kb }] }))
    const [, item] = context.retrieved_context
    assert.deepEqual([item._type, item.meta.title, item.retrieval_method, item.indexing_strategy], ['page_index_node', 'Knots', 'tree_search', 'page_index'])
    assert.match(context.formatted_context, /Section: Harbour handbook > Ropes > Knots[^]*bowline/)
    const { id } = ok(await api('POST', '/agents', { name: 'A', model: 'gpt-5-mini' }))
    plays({ hello: 'Fine.' })
    const run = await api('POST', `/agents/${id}/run`, { message: 'hello', context_items: [{ item_id: item.id }] })
    assert.ok(run.status < 300, run.text)
    assert.match(asked[0][1] + JSON.stringify(asked[0][2]), /bowline/)
  })

  test('chooses among many documents first', async () => {
    plays({})
    const others = []
    for (let at = 0; at < 3; at++) others.push(await source(`other-${at}.md`, Array.from({ length: 160 }, (_, one) => `## Part ${at}-${one}\n\n${filler(`thing ${at}`, 8)}`).join('\n\n')))
    await put(kb, ...others)
    plays({ 'In which of them does the answer': (prompt) => ({ documents: [Number(/\[(\d+)\] other-1\.md/.exec(prompt)[1]), 99] }), 'Which sections should be read': { sections: ['1.0007'] } })
    const found = await search(kb, 'Where?')
    assert.deepEqual(found.map(({ meta }) => meta.title), ['Part 1-6'])
    // Only in one document, where nothing is to choose
    plays({ 'Which sections should be read': { sections: ['1.0005'] } })
    assert.deepEqual((await search(kb, 'Fees?', { source_ids: [first] })).map(({ meta }) => meta.title), ['Fees'])
    assert.equal(asked.length, 1)
  })

  test('lets a model find the sections where nothing is a heading, and sum up long ones', async () => {
    const lines = Array.from({ length: 60 }, (_, at) => (at % 20 === 0 ? `Act ${at / 20 + 1}` : filler(`scene ${at}`, 6)))
    const id = await source('play.txt', lines.join('\n'))
    plays({
      'table of contents of': (prompt) => ({ sections: [...prompt.matchAll(/^(\d+): (Act \d)$/gm)].map(([, line, title]) => ({ line: Number(line), level: 1, title })) }),
      'Say of each section': (prompt) => ({ summaries: Object.fromEntries([...prompt.matchAll(/=== Section (\d+): (.*)/g)].map(([, id, title]) => [id, `Summary of ${title}`])) }),
    })
    const play = await base({ strategy: 'page_index', summary_token_threshold: 500 })
    const [{ id: indexed }] = await put(play, id)
    const { nodes } = ok(await api('GET', `/knowledge-bases/${play}/indexed-sources/${indexed}/page-index-nodes`))
    assert.deepEqual(nodes.map(({ title, line_num, meta }) => [title, line_num, meta.summary]), [['Act 1', 1, 'Summary of Act 1'], ['Act 2', 21, 'Summary of Act 2'], ['Act 3', 41, 'Summary of Act 3']])
    // A model that finds nothing costs only the good titles
    plays({ 'table of contents of': 'none' })
    const plain = await base({ strategy: 'page_index', summary_token_threshold: 50000 })
    const [{ id: other, stats }] = await put(plain, id)
    assert.ok(stats.node_count >= 3)
    assert.match(ok(await api('GET', `/knowledge-bases/${plain}/indexed-sources/${other}/page-index-nodes`)).nodes[1].title, /^Part 1 of \d+: /)
  })
})

describe('a knowledge base by references', () => {
  let kb, indexed
  const refers = (prompt) => {
    const id = (title) => new RegExp(`\\[(\\d+)\\] ${title}`).exec(prompt)[1]
    return { references: { [id('Knots')]: [id('Fees'), id('Knots'), id('Ropes'), '0042'], [id('Night watch')]: [id('Knots')], [id('Ropes')]: [id('Knots')] } }
  }

  test('writes down what a section refers to', async () => {
    plays({ 'names or points to': refers })
    kb = await base({ strategy: 'graph_index' })
    const [one] = await put(kb, handed)
    indexed = one.id
    const { nodes } = ok(await api('GET', `/knowledge-bases/${kb}/indexed-sources/${indexed}/graph-index-nodes`))
    // Neither itself nor what stands right above or below it
    assert.deepEqual(nodes.map(({ meta }) => meta.referenced_nodes), [[], [], [], ['0005'], [], ['0004']])
    assert.deepEqual(ok(await api('GET', `/knowledge-bases/${kb}/graph-enrichment/errors`)), { [indexed]: { total: 6, failed: 0 } })
    assert.ok(ok(await api('GET', `/knowledge-bases/${kb}/indexed-sources/${indexed}/graph-index-toc`)).toc.structure.length === 2)
    assert.equal(one.stats.embedding_dim, 512)
  })

  test('brings along what the found sections refer to', async () => {
    for (const method of ['full_text', 'hybrid', 'vector_search']) {
      const found = await search(kb, 'bowline', { top_k: 1, retrieval_method: method })
      assert.deepEqual(found.map(({ meta }) => [meta.title ?? null, meta.retrieval_method]), [['Knots', method], [null, 'graph_toc'], ['Fees', 'graph_expansion']], method)
      assert.match(found[1].text, /^\[0001\] Introduction\n\[0002\] Harbour handbook\n {2}\[0003\] Ropes\n {4}\[0004\] Knots/)
      assert.ok(found[0].score > found[1].score && found[1].score > found[2].score)
    }
    ok(await api('PATCH', `/knowledge-bases/${kb}`, { retrieval_config: { method: 'full_text', graph_expansion: { include_doc_toc: false, max_referenced_nodes: 0 } } }))
    assert.equal((await search(kb, 'bowline', { top_k: 1 })).length, 1)
    ok(await api('PATCH', `/knowledge-bases/${kb}`, { retrieval_config: { method: 'full_text', graph_expansion: { include_doc_toc: false } } }))
    const context = ok(await api('POST', '/context-handlers', { query: 'bowline', knowledge_bases: [{ id: kb, top_k: 1 }] }))
    assert.deepEqual(context.retrieved_context.slice(1).map(({ meta }) => meta.title), ['Knots', 'Fees'])
  })

  test('looks for them again, without new sections', async () => {
    const before = ok(await api('GET', `/knowledge-bases/${kb}/indexed-sources/${indexed}/graph-index-nodes`)).nodes.map(({ id }) => id)
    const embedded = ai.embedded.length
    plays({ 'names or points to': 'nothing here' })
    ok(await api('POST', `/knowledge-bases/${kb}/graph-enrichment/run`, {}))
    await settled(kb, 1)
    const { total, failed } = ok(await api('GET', `/knowledge-bases/${kb}/graph-enrichment/errors`))[indexed]
    assert.ok(total === 6 && failed >= 4)
    plays({ 'names or points to': refers })
    ok(await api('POST', `/knowledge-bases/${kb}/graph-enrichment/run`, { retry_failed: true }))
    const { items } = await settled(kb, 1)
    assert.deepEqual([items[0].index_status, items[0].stats.node_count], ['indexed', 6])
    assert.equal(ok(await api('GET', `/knowledge-bases/${kb}/graph-enrichment/errors`))[indexed].failed, 0)
    const { nodes } = ok(await api('GET', `/knowledge-bases/${kb}/indexed-sources/${indexed}/graph-index-nodes`))
    assert.deepEqual([nodes.map(({ id }) => id), nodes[3].meta.referenced_nodes, ai.embedded.length], [before, ['0005'], embedded])
  })

  test('can take details from sections, and change to another way', async () => {
    plays({ 'metadata extractor': { topic: 'sea' } })
    ok(await api('PUT', `/knowledge-bases/${kb}/enrichment`, { fields: [{ name: 'topic', type: 'text', description: 'What it is about' }] }))
    const { config } = await until(`/knowledge-bases/${kb}/enrichment`, ({ config }) => config.status === 'completed')
    assert.equal(config.total_count, 6)
    assert.deepEqual((await search(kb, 'bowline', { top_k: 1 }))[0].meta.enrichment, { topic: 'sea' })
    const changed = ok(await api('PATCH', `/knowledge-bases/${kb}`, { indexing_config: { strategy: 'page_index' } }))
    assert.deepEqual([changed.retrieval_config.method, changed.drift], ['tree_search', 'full'])
    plays({})
    ok(await api('POST', `/knowledge-bases/${kb}/reindex`, {}))
    const { items } = await settled(kb, 1)
    assert.equal(items[0].index_status, 'indexed', items[0].error_message)
    assert.deepEqual(ok(await api('GET', `/knowledge-bases/${kb}/indexed-sources/${indexed}/graph-index-nodes`)).nodes, [])
    assert.equal((await api('GET', `/knowledge-bases/${kb}/graph-enrichment/errors`)).status, 400)
  })
})

describe('a knowledge base of structured data', () => {
  const json_schema = {
    number: { type: 'string', description: 'Number of the invoice', examples: ['A-1'] }, total: { type: 'number', description: 'What is due' }, paid: { type: 'boolean', default: false },
    lines: { type: 'array', items: { type: 'object', properties: { what: { type: 'string' }, price: { type: 'number' } } } }, seller: { type: 'object', properties: { name: { type: 'string' }, city: { type: 'string' } } },
  }

  test('takes the fields out of a document, part by part', async () => {
    const id = await source('invoice.txt', [`Invoice A-77 from Rope Works. ${filler('invoice', 40)}`, `Two anchors for 1,200.50. ${filler('anchor', 40)}`, `In all 1,300 crowns. ${filler('end', 40)}`].join('\n\n'))
    plays({
      'Find these fields': (prompt) => {
        const [, part] = /This is part (\d)/.exec(prompt)
        return [
          { data: { number: 'A-77', total: null, lines: [{ what: 'Rope', price: '99.5' }], seller: { name: 'Rope Works', city: null }, made_up: 1 }, summary: 'An invoice of Rope Works.' },
          { data: { number: null, total: 1, lines: [{ what: 'rope', price: null }, { what: 'Anchor', price: '1,200.50' }], seller: null }, summary: 'It lists anchors.' },
          { data: { total: '1,300', lines: [] }, summary: 'It ends.' },
        ][Number(part) - 1] ?? { data: {}, summary: '' }
      },
      'summaries of the parts': { summary: 'Invoice A-77 of Rope Works about anchors.' },
    })
    const kb = await base({ strategy: 'doc2json', json_schema, window_size: 1000, window_overlap: 0 })
    const [{ id: indexed, stats }] = await put(kb, id)
    const { document, source_derivatives } = ok(await api('GET', `/knowledge-bases/${kb}/indexed-sources/${indexed}/doc2json-document`))
    assert.deepEqual(document.extracted_json, { number: 'A-77', total: 1300, paid: false, lines: [{ what: 'Rope', price: 99.5 }, { what: 'Anchor', price: 1200.5 }], seller: { name: 'Rope Works', city: null } })
    assert.deepEqual([document.summary, document.window_count, stats.window_count, document.window_summaries.length], ['Invoice A-77 of Rope Works about anchors.', stats.window_count, stats.window_count, stats.window_count])
    assert.ok(stats.window_count >= 3 && source_derivatives.markdown.length === 1)
    const reads = asked.filter(([word]) => word === 'Find these fields').map(([, prompt]) => prompt)
    assert.match(reads[0], /"number": <string: Number of the invoice\. Examples: A-1>/)
    assert.match(reads[1], /Earlier parts gave: \{"number":"A-77"/)
    for (const method of ['hybrid', 'full_text', 'vector_search']) {
      const [one] = await search(kb, 'anchors', { retrieval_method: method })
      assert.match(one.text, /^Invoice A-77[^]*Extracted data:[^]*"total": 1300/)
      assert.equal(one.meta.extracted_json.seller.name, 'Rope Works')
    }
    const { items } = ok(await api('POST', `/knowledge-bases/${kb}/items`, { source_ids: [id] }))
    assert.equal(items[0].extracted_json.total, 1300)
  })

  test('goes on after a model was busy, from the part where it stopped', async () => {
    const id = await source('long.txt', Array.from({ length: 4 }, (_, at) => `Part ${at}. ${filler(`page ${at}`, 40)}`).join('\n\n'))
    const kb = await base({ strategy: 'doc2json', json_schema: { fields: [{ name: 'title', type: 'string' }] }, window_size: 1000, window_overlap: 0 })
    let stop = true
    plays({ 'Find these fields': (prompt) => (stop && prompt.includes('This is part 3') ? { status: 401, body: { error: { message: 'no such key' } } } : { data: { title: 'T' }, summary: 's' }), 'summaries of the parts': { summary: 'All.' } })
    ok(await api('POST', `/knowledge-bases/${kb}/sources`, { source_id: id }))
    assert.equal((await settled(kb, 1)).items[0].index_status, 'failed')
    assert.equal(many('Find these fields'), 3)
    stop = false
    ok(await api('POST', `/knowledge-bases/${kb}/reindex`, { failed_only: true }))
    assert.equal((await settled(kb, 1)).items[0].index_status, 'indexed')
  })

  test('says what is wrong with how it is set up', async () => {
    const wrong = [
      { strategy: 'doc2json' }, { strategy: 'doc2json', json_schema: {} }, { strategy: 'doc2json', json_schema: { a: 'text' } }, { strategy: 'doc2json', json_schema: { a: { type: 'date' } } }, { strategy: 'doc2json', json_schema, use_images: true },
      { strategy: 'doc2json', json_schema, window_size: 10 }, { strategy: 'doc2json', json_schema, window_overlap: 3000 }, { strategy: 'doc2json', json_schema, extraction_model: 'nobody/none' }, { strategy: 'page_index', model: 7 },
      { strategy: 'page_index', reasoning_effort: 'huge' }, { strategy: 'graph_index', enrichment_model: 'nobody/none' }, { strategy: 'graph_index', embedding_model: 'gpt-5-mini' },
    ]
    for (const indexing_config of wrong) assert.equal((await api('POST', '/knowledge-bases', { name: 'x', indexing_config })).status, 400, JSON.stringify(indexing_config))
    for (const retrieval_config of [{ method: 'tree_search' }, { graph_expansion: { max_referenced_nodes: 101 } }, { graph_expansion: { include_children: 'yes' } }]) assert.equal((await api('POST', '/knowledge-bases', { name: 'x', indexing_config: { strategy: 'graph_index' }, retrieval_config })).status, 400, JSON.stringify(retrieval_config))
    assert.equal((await api('POST', '/knowledge-bases', { name: 'x', indexing_config: { strategy: 'page_index' }, retrieval_config: { method: 'hybrid' } })).status, 400)
  })
})
