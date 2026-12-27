/** What the Auth service calls an action, and what it means */
export const AUDIT_ACTIONS: Record<string, string> = {
  login: 'Signed in',
  logout: 'Signed out',
  user_signedup: 'Signed up',
  user_repeated_signup: 'Signed up again with the same address',
  user_confirmation_requested: 'Asked to confirm the address',
  user_invited: 'Invited',
  invite_accepted: 'Accepted an invitation',
  user_recovery_requested: 'Asked for a new password',
  user_reauthenticate_requested: 'Asked to confirm it is them',
  user_updated_password: 'Changed the password',
  user_modified: 'Changed the account',
  user_deleted: 'Deleted an account',
  identity_unlinked: 'Removed a way to sign in',
  token_refreshed: 'Stayed signed in',
  token_revoked: 'Replaced a session key',
  factor_in_progress: 'Started to add a second step',
  factor_updated: 'Changed a second step',
  factor_deleted: 'Removed a second step',
  factor_unenrolled: 'Removed a second step',
  challenge_created: 'Asked for the second step',
  verification_attempted: 'Tried the second step',
  mfa_code_login: 'Signed in with a second step',
  generate_recovery_codes: 'Made recovery codes',
  recovery_codes_deleted: 'Removed the recovery codes',
}

/** An action a newer Auth service adds still reads as words. */
export const actionName = (action: string) =>
  AUDIT_ACTIONS[action] ??
  (action ? action.charAt(0).toUpperCase() + action.slice(1).replaceAll('_', ' ') : 'Unknown')
