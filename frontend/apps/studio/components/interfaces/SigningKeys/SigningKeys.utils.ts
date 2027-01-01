import type { OldKeyUse } from '@/lib/api/self-hosted/signing/usage'
import type { SigningAction, SigningView } from '@/data/config/signing-keys-query'
import { IS_PHP_EDITION } from '@/lib/edition'

type Step = SigningView['step']

/** The Laravel edition has no services of its own to restart: a change counts at once. */
export const RESTART_TEXT = IS_PHP_EDITION
  ? 'The change counts at once. Nothing has to restart.'
  : 'Services start again one after the other, a few seconds each.'

/** What the project does now, in one line and one sentence. */
export const STATE_TEXTS: Record<Step, { title: string; text: string }> = {
  first: {
    title: 'The project signs with the secret it was made with',
    text: 'Replace it when it may have been seen by someone who should not have it. Users, files and passwords stay as they are.',
  },
  prepared: {
    title: 'Step 1 of 3 is done: the new keys work next to the old ones',
    text: 'New tokens are still signed with the old secret. Put the new keys into your apps and servers now.',
  },
  switched: {
    title: 'Step 2 of 3 is done: new tokens are signed with the new secret',
    text: 'The old keys still work. End them when nothing uses them any more.',
  },
  settled: {
    title: 'The project signs with one secret',
    text: 'Only the keys made with it are accepted.',
  },
}

/** The button that leads on, for each state. */
export const NEXT_STEP: Record<Step, { action: SigningAction; label: string; text: string }> = {
  first: {
    action: 'prepare',
    label: 'Prepare new keys',
    text: 'Makes a new secret with a new anon and service_role key, which work next to the ones in use. Nobody notices.',
  },
  settled: {
    action: 'prepare',
    label: 'Prepare new keys',
    text: 'Makes a new secret with a new anon and service_role key, which work next to the ones in use. Nobody notices.',
  },
  prepared: {
    action: 'switch',
    label: 'Sign with the new secret',
    text: 'New tokens are signed with the new secret from then on. The old keys go on working, and people stay signed in.',
  },
  switched: {
    action: 'retire',
    label: 'End the old keys',
    text: 'Only the new secret counts from then on. Whatever still uses the old anon or service_role key is refused.',
  },
}

export const UNDO_TEXTS: Partial<Record<Step, { label: string; text: string }>> = {
  prepared: {
    label: 'Drop the new keys',
    text: 'The new secret and its keys stop working. The project goes on with the old ones.',
  },
  switched: {
    label: 'Sign with the old secret again',
    text: 'Both secrets stay accepted. This goes back to step 1.',
  },
  settled: {
    label: 'Accept the old keys again',
    text: 'For an app that was forgotten. The project goes on signing with the new secret.',
  },
}

export const BUSY_TEXTS: Record<SigningAction, string> = {
  prepare: 'Making the new keys and handing them to every service…',
  switch: 'Changing every service to the new secret…',
  retire: 'Ending the old secret at every service…',
  undo: 'Going one step back at every service…',
  replace: 'Replacing the secret at every service…',
  pair: 'Every service learns the new key pair, then Auth signs with it…',
  pair_stop: 'Auth goes back to the secret…',
  pair_end: 'Ending the earlier key pairs at every service…',
}

export type PairAction = Extract<SigningAction, `pair${string}`>

/** What the dialog says before a change of the key pair. */
export const PAIR_STEPS: Record<PairAction, { title: string; label: string; points: string[] }> = {
  pair: {
    title: 'Sign the tokens of people with a new key pair',
    label: 'Use a new key pair',
    points: [
      'Tokens from before go on working until they run out. Nobody has to sign in again.',
      'Your own server refuses the new tokens if it checks them with the secret. Let it use the address of the public keys first, or ask Auth who is signed in.',
      RESTART_TEXT,
    ],
  },
  pair_stop: {
    title: 'Sign the tokens of people with the secret',
    label: 'Sign with the secret',
    points: [
      'Tokens of the key pair are accepted for 7 more days, longer than any of them lives.',
      // The Laravel edition signs ID tokens with a key of their own
      ...(IS_PHP_EDITION
        ? []
        : ['Apps that ask for an OpenID Connect ID token can no longer sign in with this project.']),
      RESTART_TEXT,
    ],
  },
  pair_end: {
    title: 'End the earlier key pairs now',
    label: 'End them now',
    points: [
      'Do this when a private key may have got out. Otherwise they end by themselves.',
      'People whose token was signed with one of them are refused until their app renews the session, which most apps do by themselves.',
      'This cannot be undone.',
    ],
  },
}

export const USE_LABELS = { signs: 'Signs', accepted: 'Accepted', ended: 'Ended' } as const

const DAY = 24 * 60 * 60 * 1000

/** What still came with the old keys while both were accepted. */
export function describeOldUse(use: OldKeyUse) {
  return [
    { id: 'anon', label: 'Old anon key', at: use.anon },
    { id: 'service', label: 'Old service_role key', at: use.service },
    { id: 'user', label: 'Tokens of people who signed in before', at: use.user },
  ]
}

/**
 * Whether ending the old keys now is likely to stop something. People's old tokens do not
 * count: their apps get new ones by themselves.
 */
export function stillInUse(view: SigningView, now = Date.now()): boolean {
  const recent = (at: string | null | undefined) => !!at && now - new Date(at).getTime() < 7 * DAY
  return (
    recent(view.oldKeyUse?.anon) || recent(view.oldKeyUse?.service) || view.sqlWithOldKey.length > 0
  )
}

/** Whether both keys were accepted long enough to say that nothing uses the old ones. */
export function quietForAWeek(view: SigningView, now = Date.now()): boolean {
  return (
    view.step === 'switched' &&
    !stillInUse(view, now) &&
    !!view.changedAt &&
    now - new Date(view.changedAt).getTime() >= 7 * DAY
  )
}
