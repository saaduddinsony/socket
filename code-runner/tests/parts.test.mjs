// node --test code-runner/tests/parts.test.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'

import { Collector, ranOutOfMemory } from '../src/collect.js'
import { base64Bytes, fileName, readLimits, readRequest } from '../src/limits.js'
import { Places } from '../src/places.js'

const limits = readLimits({})

test('limits stay between their bounds, whatever the settings say', () => {
  const odd = readLimits({ CODE_RUNNER_AT_ONCE: '99', CODE_RUNNER_SECONDS: '0', CODE_RUNNER_MEMORY_MB: 'lots' })
  assert.equal(odd.atOnce, 4)
  assert.equal(odd.seconds, 1)
  assert.equal(odd.memoryMb, limits.memoryMb)
})

test('an error that says there was no more memory, and one that only speaks of it', () => {
  const trace = 'Traceback (most recent call last):\n  File "program.py", line 2, in <module>\n'
  for (const last of ['MemoryError', 'numpy._core._exceptions._ArrayMemoryError: Unable to allocate 15 MiB'])
    assert.equal(ranOutOfMemory(trace + last), true)
  assert.equal(ranOutOfMemory('RangeError: Array buffer allocation failed\n    at program.js:1:1'), true)
  for (const other of [null, '', `${trace}ValueError: MemoryError`, 'RangeError: Invalid array length'])
    assert.equal(ranOutOfMemory(other), false)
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

const base64 = (bytes) => Buffer.from(bytes).toString('base64')
const line = (event) => JSON.stringify(event) + '\n'

test('a file is put together from its parts, however the pipe cuts them', () => {
  const collector = new Collector({ ...limits, outputBytes: 10, fileBytes: 600_000 })
  const bytes = Buffer.alloc(600_000, 'socket')
  let sent = line({ t: 'file', name: 'a.bin', size: bytes.length })
  for (let at = 0; at < bytes.length; at += 300_000) sent += line({ t: 'part', d: base64(bytes.subarray(at, at + 300_000)) })
  sent += line({ t: 'end' }) + line({ t: 'file', name: 'empty', size: 0 }) + line({ t: 'end' }) + line({ t: 'out', d: '1234567890' })
  for (let at = 0; at < sent.length; at += 65_521) collector.push(sent.slice(at, at + 65_521))
  // More than ten times what text may be, and the text next to it is not counted against it
  assert.equal(collector.over, null)
  assert.equal(collector.stdout, '1234567890')
  assert.deepEqual(collector.files.map(({ name, size }) => [name, size]), [['a.bin', 600_000], ['empty', 0]])
  assert.ok(Buffer.from(collector.files[0].parts.join(''), 'base64').equals(bytes))
})

test('a file that is too large, incomplete or longer than it said is left out and named', () => {
  const collector = new Collector({ ...limits, fileBytes: 100 })
  collector.push(line({ t: 'file', name: 'big', size: 101 }) + line({ t: 'end' }))
  collector.push(line({ t: 'file', name: 'half', size: 6 }) + line({ t: 'part', d: 'AAAA' }) + line({ t: 'end' }))
  collector.push(line({ t: 'file', name: 'more', size: 3 }) + line({ t: 'part', d: 'AAAAAAAA' }) + line({ t: 'end' }))
  collector.push(line({ t: 'file', name: 'odd', size: 5 }) + line({ t: 'part', d: 'AA==' }) + line({ t: 'part', d: 'AAAA' }) + line({ t: 'end' }))
  collector.push(line({ t: 'file', name: 'good', size: 3 }) + line({ t: 'part', d: 'AAAA' }) + line({ t: 'end' }))
  assert.deepEqual(collector.files.map(({ name }) => name), ['good'])
  for (const name of ['big', 'half', 'more', 'odd']) assert.ok(collector.skipped.some((note) => note.startsWith(name)), name)
})

test('parts of no accepted file count as text, so they end a run that floods', () => {
  const collector = new Collector({ ...limits, outputBytes: 100_000 })
  for (let count = 0; count < 100; count++) collector.push(line({ t: 'part', d: 'A'.repeat(20_000) }))
  assert.equal(collector.over, 'output')
  const endless = new Collector({ ...limits, outputBytes: 100_000 })
  for (let count = 0; count < 100; count++) endless.push('A'.repeat(20_000))
  assert.equal(endless.over, 'output')
  const files = new Collector(limits)
  for (let count = 0; count < 300; count++) {
    files.push(line({ t: 'file', name: `f${count}`, size: limits.fileBytes }) + line({ t: 'part', d: 'A'.repeat(400_000) }))
  }
  assert.ok(files.fileBytes <= limits.fileBytes)
})

test('lines that are not events change nothing', () => {
  const collector = new Collector(limits)
  collector.push('null\n5\nnot json\n{"t":"out"}\n{"t":"file","name":"../x","size":0}\n{"t":"end"}\n[]\n')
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

test('the watcher stops the program that holds too much, and nobody else', async () => {
  const watch = new URL('../src/watch.sh', import.meta.url).pathname
  const me = process.getuid()
  // Holds 150 MB, says so, and waits
  const eats = "const mine = Buffer.alloc(150e6, 1); console.log(mine.length); setInterval(() => {}, 1000)"
  const cases = [
    ['more than it may have', 100, me, 'SIGKILL'],
    ['less than it may have', 1000, me, null],
    ["another user's process", 100, me + 1, null],
  ]
  for (const [name, most, user, wanted] of cases) {
    const program = spawn(process.execPath, ['-e', eats], { stdio: ['ignore', 'pipe', 'inherit'] })
    await once(program.stdout, 'data')
    const watcher = spawn('/bin/bash', [watch, program.pid, most, user], { stdio: ['pipe', 'ignore', 'inherit'] })
    const ended = await Promise.race([
      once(program, 'exit').then(([, signal]) => signal),
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ])
    assert.equal(ended, wanted, name)
    // It ends when nobody holds its input any more
    if (watcher.exitCode === null) {
      watcher.stdin.end()
      await once(watcher, 'exit')
    }
    program.kill('SIGKILL')
  }
})
