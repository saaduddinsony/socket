// The dashboard's list of who may ask for what is written once, for the full edition. This edition takes it over:
// node editions/laravel/dashboard/rules.mjs   writes app/Dashboard/access-rules.php (a test compares the two)
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = (path) => fileURLToPath(new URL(path, import.meta.url))
export const target = here('../app/Dashboard/access-rules.php')
export const made = () => {
  const text = readFileSync(here('../../../frontend/apps/studio/lib/api/self-hosted/team/access-rules.ts'), 'utf8')
  const list = text.slice(text.indexOf('export const RULES'), text.indexOf('const compiled'))
  const rows = [...list.matchAll(/^  \['\w+', '([^']+)', '(\w+)', '(\w+)'\],$/gm)]
  if (rows.length !== [...list.matchAll(/^  \[/gm)].length || rows.length < 100) throw new Error('The list of the full edition is written in a way that this script cannot read')
  return `<?php\n\n// Made by dashboard/rules.mjs from the full edition's access-rules.ts: address, lowest role to read, lowest role to change.\n// O owner, A administrator, D developer, R read-only, any: whoever is signed in. The first line that fits counts.\n\nreturn [\n${rows.map(([, address, read, write]) => `    ['${address}', '${read}', '${write}'],\n`).join('')}];\n`
}
if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(target, made())
