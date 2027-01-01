// The server functions of a project, as a bundle carries them: functions/functions.json
// lists them, and their files lie in functions/<name>/. A secret never travels. Its name
// does, so that an import can say what is missing. Everything here is pure, like bundle.ts.

import {
  assertEntrypoint,
  assertFiles,
  assertSlug,
  type FunctionFiles,
} from '../functions/validate'
import { BundleError, type BundleFiles, type ImportMode } from './bundle'

export type KeptFunction = {
  slug: string
  name: string
  entrypoint: string
  verify_jwt: boolean
  files: FunctionFiles
}

export type FunctionsAnswer = {
  written: string[]
  unchanged: string[]
  skipped: { slug: string; why: string }[]
  /** The rest of the bundle is in, and these could not be written. Send them again. */
  failed: { slug: string; why: string }[]
  /** Functions in PHP that wait until an owner has read them. Only the PHP edition has any. */
  waiting: string[]
  /** Secrets the source had and this install does not */
  missing_secrets: string[]
}

/** What a file in a bundle may be called, below the folder of its function */
const FITS = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/
/** Where people keep passwords. Such a file stays where it is. */
const PRIVATE = /(^|\/)\.env[^/]*$/i
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const sorted = (files: FunctionFiles) =>
  Object.entries(files).sort(([a], [b]) => byText(a, b))

export function functionFiles(functions: KeptFunction[], secrets: string[]): BundleFiles {
  const found: BundleFiles = {}
  const list = [...functions]
    .sort((a, b) => byText(a.slug, b.slug))
    .map(({ slug, name, entrypoint, verify_jwt, files }) => {
      const odd: FunctionFiles = {}
      const leftOut: string[] = []
      for (const [path, text] of sorted(files)) {
        if (PRIVATE.test(path)) leftOut.push(path)
        else if (FITS.test(path) && !path.includes('..')) found[`functions/${slug}/${path}`] = text
        else odd[path] = text
      }
      return {
        slug,
        name,
        entrypoint,
        verify_jwt,
        // A name that a path in a bundle cannot have, such as "@lib/x.ts"
        ...(Object.keys(odd).length > 0 ? { files: odd } : {}),
        ...(leftOut.length > 0 ? { left_out: leftOut } : {}),
      }
    })
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`
  return {
    'functions/functions.json': json(list),
    'functions/secrets.json': json([...secrets].sort(byText)),
    ...found,
  }
}

export type BundledFunctions = { list: unknown; secrets: unknown; files: BundleFiles }

/** Looks at the functions of a bundle before anything is written */
export function planFunctions(
  { list, secrets, files }: BundledFunctions,
  here: { functions: KeptFunction[]; secrets: string[] },
  mode: ImportMode
): { write: KeptFunction[]; answer: FunctionsAnswer } {
  if (!Array.isArray(list)) throw new BundleError('functions/functions.json must be a list')

  const texts = new Map<string, FunctionFiles>()
  for (const [path, text] of Object.entries(files)) {
    const found = /^functions\/([^/]+)\/(.+)$/s.exec(path)
    if (found) texts.set(found[1], { ...texts.get(found[1]), [found[2]]: text })
  }

  const answer: FunctionsAnswer = {
    written: [],
    unchanged: [],
    skipped: [],
    failed: [],
    waiting: [],
    missing_secrets: missingSecrets(secrets, here.secrets),
  }
  const write: KeptFunction[] = []
  const seen = new Set<string>()

  for (const entry of list as Record<string, unknown>[]) {
    const slug = entry?.slug
    if (typeof slug !== 'string') {
      throw new BundleError('functions/functions.json has a function without a "slug"')
    }
    if (seen.has(slug)) throw new BundleError(`functions/functions.json lists "${slug}" twice`)
    seen.add(slug)

    const own = new Map(Object.entries(texts.get(slug) ?? {}))
    const odd = entry.files && typeof entry.files === 'object' ? entry.files : {}
    for (const [path, text] of Object.entries(odd as FunctionFiles)) {
      if (PRIVATE.test(path)) {
        throw new BundleError(
          `The file ${path} of the function "${slug}" holds secrets, and a bundle never does. Set them under Functions, Secrets.`
        )
      }
      if (own.has(path)) throw new BundleError(`The function "${slug}" has the file ${path} twice`)
      own.set(path, text)
    }
    if (typeof entry.entrypoint === 'string' && entry.entrypoint.endsWith('.php')) {
      answer.skipped.push({ slug, why: 'Functions in PHP run on the PHP edition only' })
      continue
    }

    const there = here.functions.find((candidate) => candidate.slug === slug)
    for (const path of Array.isArray(entry.left_out) ? entry.left_out : []) {
      // It was named and not sent, so the one that is here stays
      if (typeof path === 'string' && there && Object.hasOwn(there.files, path) && !own.has(path)) {
        own.set(path, there.files[path])
      }
    }

    const one = checked(slug, entry, Object.fromEntries(own))
    if (there) {
      const same =
        one.name === there.name &&
        one.verify_jwt === there.verify_jwt &&
        one.entrypoint === there.entrypoint &&
        JSON.stringify(sorted(one.files)) === JSON.stringify(sorted(there.files))
      if (same) {
        answer.unchanged.push(slug)
        continue
      }
      if (mode !== 'replace') {
        throw new BundleConflictError(
          `There is already a function "${slug}", and it is not the same`
        )
      }
    }
    write.push(one)
    answer.written.push(slug)
  }

  for (const slug of texts.keys()) {
    if (!seen.has(slug)) {
      answer.skipped.push({ slug, why: 'functions/functions.json does not list it' })
    }
  }
  return { write, answer }
}

/** Something of this name is already there. Answered like a table that is already there. */
export class BundleConflictError extends Error {
  readonly code = 'already_there'
  constructor(message: string) {
    super(message)
    this.name = 'BundleConflictError'
  }
}

function checked(slug: string, entry: Record<string, unknown>, files: FunctionFiles): KeptFunction {
  try {
    assertSlug(slug)
    const entrypoint = assertEntrypoint(entry.entrypoint)
    const name = entry.name ?? slug
    if (typeof name !== 'string' || name.length > 120) {
      throw new Error('A display name has up to 120 characters')
    }
    return {
      slug,
      name: name.trim() || slug,
      entrypoint,
      verify_jwt: entry.verify_jwt !== false,
      files: assertFiles(files, entrypoint),
    }
  } catch (error) {
    throw new BundleError(`Function "${slug}": ${(error as Error).message}`)
  }
}

function missingSecrets(names: unknown, here: string[]): string[] {
  if (!Array.isArray(names) || names.some((name) => !SECRET_NAME.test(String(name)))) {
    throw new BundleError('functions/secrets.json must be a list of names')
  }
  return [...new Set(names as string[])].filter((name) => !here.includes(name)).sort(byText)
}
