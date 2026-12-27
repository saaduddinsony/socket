// Run while the image is built: keeps the parts of Pyodide that programs get, and writes a
// list (pyodide-lock.json) with only those, so that nothing else is ever looked for.
//   deno run -A packages.js <unpacked pyodide> <folder with extra wheels> <target>

const [source, extra, target] = Deno.args
// Asked for by name; what they need comes along
const WANTED = ['numpy', 'pandas', 'matplotlib', 'pillow', 'xlrd', 'pytz', 'tzdata']
const CORE = ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'package.json']
// Pure Python wheels from PyPI that Pyodide does not bring
const EXTRA = [
  { name: 'openpyxl', imports: ['openpyxl'], depends: ['et-xmlfile'] },
  { name: 'et-xmlfile', imports: ['et_xmlfile'], depends: [] },
]

const lock = JSON.parse(Deno.readTextFileSync(`${source}/pyodide-lock.json`))
const kept = {}
const take = (name) => {
  if (kept[name]) return
  const entry = lock.packages[name]
  if (!entry) throw new Error(`Pyodide has no package ${name}`)
  kept[name] = entry
  entry.depends.forEach(take)
}
WANTED.forEach(take)

const hash = async (bytes) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex()

for (const { name, imports, depends } of EXTRA) {
  const prefix = `${name.replace('-', '_')}-`
  const file = [...Deno.readDirSync(extra)].map((entry) => entry.name).find((entry) => entry.startsWith(prefix))
  if (!file) throw new Error(`No wheel of ${name}`)
  kept[name] = {
    name,
    version: file.slice(prefix.length).split('-')[0],
    file_name: file,
    install_dir: 'site',
    sha256: await hash(Deno.readFileSync(`${extra}/${file}`)),
    package_type: 'package',
    imports,
    depends,
    unvendored_tests: false,
  }
  Deno.copyFileSync(`${extra}/${file}`, `${source}/${file}`)
}

Deno.mkdirSync(target, { recursive: true })
for (const file of [...CORE, ...Object.values(kept).map((entry) => entry.file_name)]) {
  Deno.copyFileSync(`${source}/${file}`, `${target}/${file}`)
}
for (const entry of Object.values(kept)) {
  if ((await hash(Deno.readFileSync(`${target}/${entry.file_name}`))) !== entry.sha256) {
    throw new Error(`${entry.file_name} is not the file Pyodide lists`)
  }
}
Deno.writeTextFileSync(`${target}/pyodide-lock.json`, JSON.stringify({ ...lock, packages: kept }))
console.log(Object.values(kept).map((entry) => `${entry.name} ${entry.version}`).join('\n'))
