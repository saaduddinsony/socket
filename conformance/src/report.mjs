// Turns the last run into the pass list for an edition: results/<edition>.md and .json.
//
//   pnpm test; pnpm report

import { mkdir, readFile, writeFile } from 'node:fs/promises'

const run = JSON.parse(await readFile(new URL('../results/run.json', import.meta.url), 'utf8'))

let install = { edition: process.env.SOCKET_EDITION || 'full', version: 'unknown', contract: '0' }
if (process.env.SOCKET_URL && process.env.SOCKET_ANON_KEY) {
  try {
    const response = await fetch(`${process.env.SOCKET_URL.replace(/\/+$/, '')}/socket/v1/capabilities`, {
      headers: { apikey: process.env.SOCKET_ANON_KEY },
    })
    if (response.ok) install = { ...install, ...(await response.json()) }
  } catch {
    // An install from before the capabilities document
  }
}

const groups = new Map()
const totals = { passed: 0, failed: 0, 'not offered': 0 }
for (const file of run.testResults) {
  for (const test of file.assertionResults) {
    const group = test.ancestorTitles[0] ?? 'other'
    const outcome =
      test.status === 'passed' ? 'passed' : test.status === 'failed' ? 'failed' : 'not offered'
    totals[outcome]++
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group).push({ name: test.title, outcome })
  }
}

const MARK = { passed: 'pass', failed: 'FAIL', 'not offered': 'not offered' }
const lines = [
  `# Socket contract: ${install.edition} edition ${install.version}`,
  '',
  `Contract ${install.contract}, run on ${new Date(run.startTime).toISOString().slice(0, 10)} with supabase-js.`,
  '',
  `**${totals.passed} passed, ${totals.failed} failed, ${totals['not offered']} not offered** of ${
    totals.passed + totals.failed + totals['not offered']
  } checks.`,
  '',
  '"Not offered" is a check for something this install says it does not have.',
  '',
]
for (const [group, tests] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
  lines.push(`## ${group}`, '', '| Check | Result |', '| --- | --- |')
  for (const test of tests) lines.push(`| ${test.name.replace(/\|/g, '\\|')} | ${MARK[test.outcome]} |`)
  lines.push('')
}

const directory = new URL('../results/', import.meta.url)
await mkdir(directory, { recursive: true })
await writeFile(new URL(`${install.edition}.md`, directory), lines.join('\n'))
await writeFile(
  new URL(`${install.edition}.json`, directory),
  `${JSON.stringify(
    {
      edition: install.edition,
      version: install.version,
      contract: install.contract,
      totals,
      checks: Object.fromEntries(groups),
    },
    null,
    2
  )}\n`
)
console.log(
  `${install.edition} ${install.version}: ${totals.passed} passed, ${totals.failed} failed, ${totals['not offered']} not offered. Written to results/${install.edition}.md`
)
