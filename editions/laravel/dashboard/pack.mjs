// Puts the static dashboard together: the pages, the list of them for PHP, the old addresses, and
// the small Postgres that answers questions about the schema in the browser.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const [, , built, out] = process.argv
const here = dirname(fileURLToPath(import.meta.url))

rmSync(out, { recursive: true, force: true })
mkdirSync(dirname(out), { recursive: true })
cpSync(join(built, 'out'), out, { recursive: true })

const walk = (folder) =>
  readdirSync(folder).flatMap((name) => {
    const path = join(folder, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })

// Pages with a fixed name come before those that fit any name
const weight = (page) =>
  page.split('/').map((part) => (part.startsWith('[[...') ? 3 : part.startsWith('[...') ? 2 : part.startsWith('[') ? 1 : 0))
const order = (a, b) => {
  const [x, y] = [weight(a), weight(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const difference = (x[i] ?? -1) - (y[i] ?? -1)
    if (difference) return difference
  }
  return a < b ? -1 : 1
}
const pages = walk(out)
  .filter((file) => file.endsWith('.html'))
  .map((file) => relative(out, file).slice(0, -5))
  .sort(order)
writeFileSync(join(out, 'pages.json'), JSON.stringify(pages))

process.env.NEXT_PUBLIC_IS_PLATFORM = 'false'
process.env.NEXT_PUBLIC_BASE_PATH = ''
delete process.env.SOCKET_STATIC
const config = createRequire(join(built, 'package.json'))(join(built, 'next.config.js'))
const rules = (await config.redirects())
  .filter((rule) => !rule.has && !rule.source.includes('(('))
  .map((rule) => [
    '^' +
      rule.source
        .replace(/[.]/g, '\\.')
        .replace(/\/:(\w+)\*/g, '(?:/(?<$1>.*))?')
        .replace(/:(\w+)/g, '(?<$1>[^/]+)') +
      '$',
    rule.destination.replace(/:(\w+)\*/g, ':$1'),
  ])
writeFileSync(join(out, 'redirects.json'), JSON.stringify(rules))

const pglite = join(here, 'node_modules/@electric-sql/pglite')
mkdirSync(join(out, 'pglite'))
const wanted = new Set()
const take = (name) => {
  if (wanted.has(name)) return
  wanted.add(name)
  const text = name.endsWith('.js') ? readFileSync(join(pglite, 'dist', name), 'utf8') : ''
  for (const [, part] of text.matchAll(/["']\.\/([\w.-]+\.(?:js|wasm|data))["']/g)) if (existsSync(join(pglite, 'dist', part))) take(part)
}
take('index.js')
for (const name of wanted) cpSync(join(pglite, 'dist', name), join(out, 'pglite', name))
cpSync(join(pglite, 'LICENSE'), join(out, 'pglite', 'LICENSE.txt'))
cpSync(join(here, 'socket-dashboard.js'), join(out, 'socket-dashboard.js'))
await build({ entryPoints: [join(here, 'lists.js')], outfile: join(out, 'pglite/lists.js'), bundle: true, minify: true, format: 'esm', target: 'es2022', nodePaths: [join(here, 'node_modules')] })
const bytes = walk(out).reduce((sum, file) => sum + statSync(file).size, 0)
console.log(`${pages.length} pages, ${rules.length} old addresses, ${(bytes / 1e6).toFixed(1)} MB`)
