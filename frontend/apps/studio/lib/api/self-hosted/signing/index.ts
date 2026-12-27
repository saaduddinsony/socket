// Replacing the secret a project signs its tokens with.
//
// One step at a time (state.ts), for one project at a time. Each step is written down first,
// then every service is brought to it and asked whether it is. If one is not, the step is
// taken back everywhere. A restart in the middle is no problem: what is written down is what
// the scheduler goes on with, and every step in between accepts whatever the one before did.

import { listProjectSettings, setProjectSetting, SettingsError } from '../project-settings'
import {
  forgetProjectStack,
  getProjectStack,
  getSocketProjectByRef,
  isProjectStackPaused,
  ProjectRemovedError,
  refreshSocketProjectStatus,
} from '../metadata'
import {
  currentStack,
  defaultStack,
  hasOwnStack,
  remoteServerOf,
  runWithProjectStack,
} from '../project-stack'
import { ensureServerKeys, recordsAreProtected } from '../server-keys'
import { serviceConfigAvailable } from '../service-config'
import { ensureLinkKey, getLinkKey } from '../storage-config'
import { canWriteProjectKeys, NEEDS_UPDATE } from './files'
import { endPastPairs, forgetPastPairs, learnPair, newKeyPair, stopPair, startPair } from './pairs'
import { applyKeys, keepKeys, keysProblem } from './services'
import {
  acceptedKeys,
  firstKeyName,
  forgetRetired,
  goBack,
  KEEP_RETIRED_DAYS,
  newSigningKey,
  prepare,
  retire,
  type Signing,
  type SigningKey,
  SigningStepError,
  switchOver,
} from './state'
import {
  canKeepSigning,
  keepSigning,
  openSigning,
  readSigning,
  refsWithSigning,
  type SealedSigning,
  sealSigning,
  storedSigning,
} from './store'
import { noteOldKeyUse, type OldKeyUse, readOldKeyUse, sqlWithKey } from './usage'

export const SIGNING_ACTIONS = [
  'prepare',
  'switch',
  'retire',
  'undo',
  'replace',
  // The key pair for the tokens of people (pairs.ts): use one or a new one, stop, end past ones
  'pair',
  'pair_stop',
  'pair_end',
] as const
export type SigningAction = (typeof SIGNING_ACTIONS)[number]

export type SigningKeyView = {
  id: string
  /** What the project does with it */
  use: 'signs' | 'accepted' | 'ended'
  createdAt: string | null
}

export type SigningView = {
  available: boolean
  /** Why nothing can be changed now, in words for a person */
  reason: string | null
  /** `first`: the secret the project was made with was never touched */
  step: 'first' | Signing['step']
  changedAt: string | null
  keys: SigningKeyView[]
  /** The step that is being taken now */
  busy: SigningAction | null
  /** Why the last step was taken back */
  error: string | null
  canUndo: boolean
  /** Until when a key that ended can be accepted again */
  undoUntil: string | null
  /** Only while the project signs with the new key and still accepts the old one */
  oldKeyUse: OldKeyUse | null
  /** The project's own SQL that holds a key which ends with the next step, or has ended */
  sqlWithOldKey: string[]
  /** Links to files made since then go on working when the old key ends */
  linksSafeSince: string | null
  /** What the tokens of people are signed with */
  signIns: {
    /** The pair that signs, or null when the secret does */
    pair: { id: string; createdAt: string } | null
    /** Earlier pairs whose tokens are still accepted */
    past: { id: string; until: string }[]
  }
}

const shared = globalThis as unknown as {
  __socketSigningWork?: Map<string, { action: SigningAction | null; error: string | null }>
  __socketSigningTurns?: Map<string, Promise<unknown>>
}
const work = () => (shared.__socketSigningWork ??= new Map())

/** One change of a project's keys at a time, a person's or the scheduler's. */
const queues = (shared.__socketSigningTurns ??= new Map<string, Promise<unknown>>())
function alone<T>(ref: string, run: () => Promise<T>): Promise<T> {
  const turn = (queues.get(ref) ?? Promise.resolve()).then(run, run)
  queues.set(ref, turn)
  void turn
    .catch(() => {})
    .then(() => {
      if (queues.get(ref) === turn) queues.delete(ref)
    })
  return turn
}

const busyWith = (ref: string): SigningAction | null => work().get(ref)?.action ?? null

/** The keys the current project works with now, whether or not they were ever replaced. */
function keysInUse(): { current: SigningKey } {
  const { ref, jwtSecret, anonKey, serviceKey } = currentStack()
  return {
    current: { kid: firstKeyName(ref), secret: jwtSecret, anonKey, serviceKey, createdAt: '' },
  }
}

/** Why the current project's secret cannot be replaced now, or null. */
async function obstacle(): Promise<string | null> {
  const { ref, kind } = currentStack()
  await ensureServerKeys()
  if (!canKeepSigning()) return NEEDS_UPDATE
  if (ref === 'default') {
    if (!canWriteProjectKeys() || !serviceConfigAvailable()) return NEEDS_UPDATE
    // Older versions sealed their records with this secret. The update seals them again.
    return recordsAreProtected()
      ? null
      : 'Socket is still finishing its last update. Try again in a few minutes.'
  }
  const project = kind === 'stack' ? await getSocketProjectByRef(ref) : null
  if (!project || !hasOwnStack(project)) {
    return 'This project is of the older kind that works with the keys of the first project. Replace the secret there.'
  }
  // A rotation that stopped halfway on a joined server would lock that project's
  // users out until the server was reached again, so hold it off until it has run
  // on two real servers. Projects on the main server are unaffected.
  if (remoteServerOf(project)) {
    return 'Signing keys cannot be changed yet for a project on a joined server. This is coming in a later release.'
  }
  const status = await refreshSocketProjectStatus(ref)
  if (status?.status !== 'ACTIVE_HEALTHY') {
    return 'This project is not running. Its services have to run to take a new key.'
  }
  return null
}

export async function getSigningView(): Promise<SigningView> {
  const { ref } = currentStack()
  const signing = readSigning(ref)
  const reason = await obstacle()
  const keys: SigningKeyView[] = signing
    ? [
        ...acceptedKeys(signing).map((key) => ({
          id: key.kid,
          use: key.kid === signing.current.kid ? ('signs' as const) : ('accepted' as const),
          createdAt: key.createdAt || null,
        })),
        ...(signing.retired
          ? [
              {
                id: signing.retired.kid,
                use: 'ended' as const,
                createdAt: signing.retired.createdAt || null,
              },
            ]
          : []),
      ]
    : [{ id: firstKeyName(ref), use: 'signs', createdAt: null }]
  const ending = signing?.step === 'switched' ? signing.other : signing?.retired
  const use = signing?.step === 'switched' ? await readOldKeyUse() : null
  const since = (at: string | null) => (at && at > signing!.changedAt ? at : null)
  return {
    available: reason === null,
    reason,
    step: signing?.step ?? 'first',
    changedAt: signing?.changedAt ?? null,
    keys,
    busy: busyWith(ref),
    error: work().get(ref)?.error ?? null,
    canUndo: !!signing && (signing.step !== 'settled' || !!signing.retired),
    undoUntil: signing?.retired
      ? new Date(
          new Date(signing.retired.retiredAt).getTime() + KEEP_RETIRED_DAYS * 24 * 60 * 60 * 1000
        ).toISOString()
      : null,
    oldKeyUse: use && {
      anon: since(use.anon),
      service: since(use.service),
      user: since(use.user),
    },
    sqlWithOldKey: ending ? await sqlWithKey(ending).catch(() => []) : [],
    linksSafeSince: (await getLinkKey()).createdAt,
    signIns: signInsOf(signing),
  }
}

function signInsOf(signing: Signing | undefined): SigningView['signIns'] {
  const { pair, past = [] } = signing?.pairs ?? {}
  return {
    pair: pair ? { id: pair.publicKey.kid, createdAt: pair.createdAt } : null,
    past: past.map(({ publicKey, until }) => ({ id: publicKey.kid, until })),
  }
}

/** The keys to put into apps: the next ones while they are prepared, then the ones in use. */
export function newestKeys(): { anonKey: string; serviceKey: string; secret: string } {
  const signing = readSigning(currentStack().ref)
  const { anonKey, serviceKey, secret } = signing
    ? acceptedKeys(signing).at(-1)!
    : keysInUse().current
  return { anonKey, serviceKey, secret }
}

async function save(ref: string, signing: Signing) {
  const stored = sealSigning(ref, signing)
  keepSigning(ref, stored)
  forgetProjectStack(ref)
  // A copy for the backups. The file above is the one that counts.
  await setProjectSetting(ref, 'signing', { changedAt: stored.changedAt, sealed: stored.sealed })
}

/**
 * A project that is in no list, as after a restore of a backup from before it was made, is
 * treated as the first one elsewhere. Its keys must not reach the services of the first one.
 */
async function withStackOf<T>(ref: string, run: () => Promise<T>): Promise<T> {
  const stack = ref === 'default' ? defaultStack() : await getProjectStack(ref)
  if (ref !== 'default' && stack.kind === 'default') throw new ProjectRemovedError()
  return runWithProjectStack(stack, run)
}

const markApplied = (ref: string) => keepSigning(ref, { ...storedSigning(ref)!, applied: true })

/** The state of the project, also when nothing of it was ever changed. */
const stateOf = (ref: string): Signing =>
  readSigning(ref) ?? { step: 'settled', ...keysInUse(), changedAt: new Date().toISOString() }

/** Brings the project's services from one state to the next, or back when one does not follow. */
async function take(ref: string, next: Signing) {
  const before = stateOf(ref)
  const accepted = acceptedKeys(next).map((key) => key.kid)
  const ended = acceptedKeys(before).find((key) => !accepted.includes(key.kid))
  await save(ref, next)
  try {
    await withStackOf(ref, async () => {
      await applyKeys(next)
      const problem = await keysProblem(next, ended)
      if (problem) throw new SettingsError(problem, 502)
    })
    markApplied(ref)
  } catch (error) {
    await save(ref, { ...before, changedAt: new Date().toISOString() })
    // The scheduler goes on with it when this does not work now
    await withStackOf(ref, () => applyKeys(before))
      .then(() => markApplied(ref))
      .catch((cause) => console.error(`The signing keys of ${ref} are put back later:`, cause))
    throw error
  }
}

async function run(ref: string, action: SigningAction) {
  const signing = () => readSigning(ref)
  const next = () => {
    const now = signing() ?? keysInUse()
    return prepare(now, newSigningKey(now.current))
  }
  if (action === 'prepare' || action === 'replace') await ensureLinkKey()
  switch (action) {
    case 'prepare':
      return take(ref, next())
    case 'switch':
      return take(ref, switchOver(signing()))
    case 'retire':
      return take(ref, retire(signing()))
    case 'undo':
      return take(ref, goBack(signing()))
    case 'replace': {
      // Everything at once, for a secret that got out. Whatever was done already is done.
      const step = signing()?.step
      if (step !== 'prepared' && step !== 'switched') await take(ref, next())
      if (step !== 'switched') await take(ref, switchOver(signing()))
      return take(ref, retire(signing()))
    }
    case 'pair': {
      const before = stateOf(ref)
      await take(ref, learnPair(before, newKeyPair()))
      return take(ref, startPair(stateOf(ref))).catch(async (error) => {
        // Not half of it: a pair that signs nothing is of no use to anyone
        await take(ref, { ...before, changedAt: new Date().toISOString() }).catch(() => {})
        throw error
      })
    }
    case 'pair_stop':
      return take(ref, stopPair(signing()))
    case 'pair_end':
      return take(ref, endPastPairs(signing()))
  }
}

/** Checks a step without taking it, so that whoever asked hears at once why it cannot be. */
function check(ref: string, action: SigningAction) {
  const signing = readSigning(ref)
  if (action === 'prepare') prepare(signing ?? keysInUse(), keysInUse().current)
  if (action === 'switch') switchOver(signing)
  if (action === 'retire') retire(signing)
  if (action === 'undo') goBack(signing)
  if (action === 'pair') learnPair(stateOf(ref), newKeyPair())
  if (action === 'pair_stop') stopPair(signing)
  if (action === 'pair_end') endPastPairs(signing)
}

/**
 * Starts a step for the current project. Answers once it is under way; `getSigningView` shows
 * how it goes.
 */
export async function startSigningStep(action: SigningAction): Promise<SigningView> {
  const { ref } = currentStack()
  const reason = await obstacle()
  if (reason) throw new SettingsError(reason, 409)
  if (busyWith(ref)) throw new SettingsError('The keys of this project are being changed.', 409)
  try {
    check(ref, action)
  } catch (error) {
    if (error instanceof SigningStepError) throw new SettingsError(error.message, 409)
    throw error
  }
  // Before the first wait, so that two clicks do not take two steps
  work().set(ref, { action, error: null })
  void alone(ref, () => run(ref, action))
    .then(() => work().delete(ref))
    .catch((error) => {
      console.error(`Changing the signing keys of ${ref} (${action}) was taken back:`, error)
      const message = error instanceof Error ? error.message : 'A service did not take the keys.'
      work().set(ref, { action: null, error: message })
    })
  return getSigningView()
}

/** The copy in the database counts on a server without the file, and when it is the later one. */
async function reconcile(): Promise<string[]> {
  const inDatabase = new Map(
    (await listProjectSettings<SealedSigning>('signing')).map(({ ref, value }) => [ref, value])
  )
  for (const [ref, copy] of inDatabase) {
    const known = storedSigning(ref)
    if (known?.sealed === copy.sealed) continue
    // Sealed on another server whose key did not come along: nothing to work with. The time is
    // read from the sealed text, because whoever writes to the database can write any other.
    const inCopy = openSigning(ref, copy)
    if (!inCopy || (known && inCopy.changedAt <= (readSigning(ref)?.changedAt ?? ''))) continue
    keepSigning(ref, { changedAt: inCopy.changedAt, sealed: copy.sealed })
  }
  for (const ref of refsWithSigning()) {
    const { changedAt, sealed } = storedSigning(ref)!
    if (inDatabase.get(ref)?.sealed === sealed) continue
    await setProjectSetting(ref, 'signing', { changedAt, sealed })
  }
  return refsWithSigning()
}

/** Run by the scheduler every minute. Costs next to nothing while no secret was replaced. */
export async function syncSigningKeys(): Promise<void> {
  if (!canKeepSigning()) return
  for (const ref of await reconcile()) {
    if (queues.has(ref)) continue
    await alone(ref, () => syncProject(ref)).catch((error) => {
      if (error instanceof ProjectRemovedError) return
      console.error(`Could not check the signing keys of ${ref}:`, error)
    })
  }
}

async function syncProject(ref: string) {
  const signing = readSigning(ref)
  if (!signing) return
  const forgotten = forgetRetired(signing)
  if (forgotten) {
    // The key that ended is erased. Nothing changes for the services.
    const { applied } = storedSigning(ref)!
    await save(ref, forgotten)
    if (applied) markApplied(ref)
  }
  // The services are told that a past pair has ended: that is a change of what they accept
  const ended = forgetPastPairs(readSigning(ref)!)
  if (ended) await save(ref, ended)
  await withStackOf(ref, async () => {
    if (isProjectStackPaused(ref)) return
    if (!storedSigning(ref)?.applied) {
      await applyKeys(readSigning(ref)!)
      markApplied(ref)
      console.log(`The signing keys of ${ref} were put to work again`)
    } else if (await keepKeys(readSigning(ref)!)) {
      console.log(`The signing keys of ${ref} were put back`)
    }
    if (signing.step === 'switched') await noteOldKeyUse()
  })
}
