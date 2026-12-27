// The helper and its workers run as plain files that no build puts together, and `node --check`
// does not follow imports. This finds a name that is imported and that nobody exports any more.

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'

const here = path.join(process.cwd(), 'provisioner')
// esbuild comes with Vitest. Its own program is asked, because it does not load in a test page.
const from = (file) => createRequire(file).resolve
const vite = from(from(path.join(process.cwd(), 'x.js'))('vitest'))('vite')
const esbuild = path.join(path.dirname(from(vite)('esbuild/package.json')), 'bin', 'esbuild')

it('every import finds what it asks for', () => {
  const files = readdirSync(here, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith('.mjs') && !/\.(test|e2e)\.mjs$/.test(file))
  expect(files).toContain(path.join('backup', 'job.mjs'))
  const out = mkdtempSync(path.join(os.tmpdir(), 'imports-'))
  try {
    const { status, stderr } = spawnSync(
      esbuild,
      [
        ...files.map((file) => path.join(here, file)),
        ...['--bundle', '--platform=node', '--format=esm', '--packages=external'],
        ...['--log-level=error', '--color=false', `--outdir=${out}`],
      ],
      { encoding: 'utf8' }
    )
    expect(stderr).toBe('')
    expect(status).toBe(0)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})
