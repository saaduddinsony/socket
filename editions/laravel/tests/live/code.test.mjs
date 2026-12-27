// What a look at the code itself can tell
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
test('no call that early versions of PHP 8.3 crash on, see callables.php', () => {
  const { status, stdout } = spawnSync('php', ['tests/callables.php', 'app', 'bootstrap', 'config', 'packages/core/src', 'public'], { cwd: root, encoding: 'utf8' })
  assert.equal(status, 0, stdout)
})
