// node --test code-runner/tests/parts.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Collector } from '../src/collect.js'
import { base64Bytes, fileName, readLimits, readRequest } from '../src/limits.js'
import { Places } from '../src/places.js'

const limits = readLimits({})

test('limits stay between their bounds, whatever the settings say', () => {
  const odd = readLimits({ CODE_RUNNER_AT_ONCE: '99', CODE_RUNNER_SECONDS: '0', CODE_RUNNER_MEMORY_MB: 'lots' })
  assert.equal(odd.atOnce, 4)
  assert.equal(odd.seconds, 1)
  assert.equal(odd.memoryMb, limits.memoryMb)
})

test('only plain file names', () => {
  for (const name of ['sales.csv', 'Report 2026 (1).xlsx', 'naïve-file.txt', '数据.csv']) assert.equal(fileName(name), name)
  for (const name of ['', '.env', '../x', 'a/b', 'a\\b', 'a..b', 'x\n', 'nul', 'x.', '%2e', 'a?b', 'a#b', 5, 'x'.repeat(121)]) {
    assert.equal(fileName(name), null, String(name))
  }
})

test('base64 is measured without decoding it', () => {
  assert.equal(base64Bytes(''), 0)
  assert.equal(base64Bytes(Buffer.from('hello').toString('base64')), 5)
  assert.equal(base64Bytes('a=b='), -1)
  assert.equal(base64Bytes('abc'), -1)
})

test('a request is checked, and may only ask for less time', () => {
  const ok = readRequest({ language: 'python', code: '1', timeout: 5, extra: 1 }, limits)
  assert.deepEqual(ok, { language: 'python', code: '1', files: [], seconds: 5 })
  assert.equal(readRequest({ language: 'python', code: '1', timeout: 9999 }, limits).seconds, 30)
  const file = { name: 'a', base64: '' }
  for (const body of [null, [], { language: 'sh', code: '1' }, { language: 'python', code: ' ' },
    { language: 'python', code: '1', files: [file, file] }, { language: 'python', code: '1', files: 'x' }]) {
    assert.throws(() => readRequest(body, limits))
  }
})

test('output is cut at its limit, and the run is stopped', () => {
  const collector = new Collector({ ...limits, outputBytes: 10 })
  collector.push('{"t":"out","d":"12345"}\n{"t":"err","d":"678')
  assert.equal(collector.stderr, '')
  collector.push('90abc"}\n{"t":"out","d":"more"}\n')
  assert.equal(collector.stdout + collector.stderr, '1234567890')
  assert.equal(collector.over, 'output')
})

test('lines that are not events change nothing', () => {
  const collector = new Collector(limits)
  collector.push('null\n5\nnot json\n{"t":"out"}\n{"t":"file","name":"../x","base64":""}\n[]\n')
  assert.deepEqual([collector.stdout, collector.files, collector.over, collector.done], ['', [], null, false])
})

test('one runs, the next waits, and the hour has a limit', async () => {
  let time = 0
  const places = new Places({ ...limits, atOnce: 1, perHour: 3 }, () => time)
  const first = await places.enter()
  let entered = false
  const second = places.enter().then((place) => ((entered = true), place))
  await Promise.resolve()
  assert.equal(entered, false)
  assert.equal(places.waiting, 1)
  places.leave(first)
  places.leave(await second)
  places.leave(await places.enter())
  await assert.rejects(places.enter(), /limit/)
  time = 3_600_001
  places.leave(await places.enter())
  assert.equal(places.running, 0)
})
