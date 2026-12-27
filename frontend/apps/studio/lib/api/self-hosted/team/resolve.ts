/** Works out who sent a request, from its session cookie or the login sent along with it. */
import { hasValidDashboardCredentials, liveSessionIdentity } from '../dashboard-auth'
import { type CallerAddresses, guardedLogin } from '../login-guard'
import {
  type Caller,
  callerOf,
  type Directory,
  getDirectory,
  lastKnownServerLoginTwoStep,
  SERVER_LOGIN_CALLER,
} from './directory'
import { SERVER_LOGIN_ID } from './roles'

export type Resolved =
  | { kind: 'caller'; caller: Caller; directory: Directory | null }
  /** Not signed in, or the session is over */
  | { kind: 'none'; reason?: string }
  /** Too many wrong logins from this address */
  | { kind: 'locked' }
  /** The database could not say who this is */
  | { kind: 'unavailable' }

export const TWO_STEP_BLOCKS_HEADER_LOGIN =
  'Two-step sign-in is on for this login, so it cannot be sent with each request. Sign in on the sign-in page.'

export const SERVER_LOGIN_NOT_READY =
  'This login cannot be used at the moment. Sign in on the sign-in page to see why.'

async function directoryOrNull(): Promise<Directory | null> {
  try {
    return await getDirectory()
  } catch (error) {
    console.error('Could not read the dashboard members:', error)
    return null
  }
}

export async function resolveCaller(request: {
  session: string | null | undefined
  authorization?: string | null
  addresses?: CallerAddresses
}): Promise<Resolved> {
  const identity = liveSessionIdentity(request.session)
  if (identity) {
    const directory = await directoryOrNull()
    if (!directory) {
      // The login from the server's settings needs no database: it is the way back in
      return identity.userId === SERVER_LOGIN_ID
        ? { kind: 'caller', caller: SERVER_LOGIN_CALLER, directory: null }
        : { kind: 'unavailable' }
    }
    const user = directory.users.get(identity.userId)
    // Removed, or signed out everywhere since this session began
    if (!user || identity.issuedAtMs < user.sessionsValidFromMs) return { kind: 'none' }
    return { kind: 'caller', caller: callerOf(directory, user.id) as Caller, directory }
  }

  // Scripts and older gateways can still send the server's login with each request. Wrong ones
  // count as failed sign-ins, so this is no way around the limit of the sign-in page.
  const authorization = request.authorization
  if (request.addresses && /^Basic\s/i.test(authorization ?? '')) {
    const check = guardedLogin(request.addresses, () => hasValidDashboardCredentials(authorization))
    if (check === 'locked') return { kind: 'locked' }
    if (check === 'wrong') return { kind: 'none' }

    const directory = await directoryOrNull()
    if (!directory) {
      // Without the database this login still works, when it is known to have no second step
      return lastKnownServerLoginTwoStep() === false
        ? { kind: 'caller', caller: SERVER_LOGIN_CALLER, directory: null }
        : { kind: 'unavailable' }
    }
    const user = [...directory.users.values()].find((candidate) => candidate.isServerLogin)
    if (!user) return { kind: 'none', reason: SERVER_LOGIN_NOT_READY }
    // A password alone must not be enough once a second step was asked for
    if (user.hasTwoStep) return { kind: 'none', reason: TWO_STEP_BLOCKS_HEADER_LOGIN }
    return { kind: 'caller', caller: callerOf(directory, user.id) as Caller, directory }
  }

  return { kind: 'none' }
}
