// The inner network of IPv6, which the machines that run these tests do not have
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const closed = (...args) => {
  const folder = mkdtempSync(join(tmpdir(), 'socket-walls-'))
  const { stdout, stderr } = spawnSync('php', [join(dirname(fileURLToPath(import.meta.url)), 'walls.php'), folder, ...args], { encoding: 'utf8' })
  rmSync(folder, { recursive: true, force: true })
  assert.equal(stderr, '')
  return stdout.split('\n')
}
const PUBLIC = '10.0.0.7,fe80::1,2a01:4f8::7'

test('a Deno that takes ranges of IPv6 is kept from every inner one', () => {
  const list = closed('range', `${PUBLIC},fd12::7`)
  for (const range of ['10.0.0.0/8', '[fc00::]/7', '[fe80::]/10', '[64:ff9b::a00:0]/104', '[64:ff9b::a9fe:0]/112', '[ff00::]/8', '[::1]', '[fd00:ec2::254]', '[fd12::7]']) assert.ok(list.includes(range), `${range} in ${list}`)
  assert.ok(!list.includes('[64:ff9b::]/96'), 'the internet behind such a gateway stays open')
})

test('one that does not is not used where the inner network speaks IPv6', () => {
  for (const own of ['fd12::7', 'fc00::1', 'fdff:ffff::1%eth0']) assert.match(closed('plain', `${PUBLIC},${own}`)[0], /^503 .*socket:allow ipv6/, own)
  const list = closed('plain', `${PUBLIC},fd12::7`, 'ipv6')
  for (const one of ['10.0.0.0/8', '[::1]', '[fe80::1]', '[fd12::7]']) assert.ok(list.includes(one), `${one} in ${list}`)
})

test('and is used everywhere else', () => {
  // The last one is on the internet, though it begins like an inner one
  const list = closed('plain', `${PUBLIC},fc::1`)
  assert.ok(list.includes('[fe80::1]') && !list.includes('[2a01:4f8::7]') && !list.join().includes('/7'), String(list))
})
