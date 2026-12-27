// Who approved a connection, and whether that approval still stands.
//
// Today a Socket dashboard has one shared login, so the approver is "whoever holds the
// dashboard login". The approval is tied to that login as it was at the time: changing the
// dashboard password (or the server's JWT secret) ends every connection made before, the same
// way it signs every browser out. When members get logins of their own, this file is the one
// place that changes: `approverOf` returns the member, and `mayApprove` asks their role.

import { createHmac } from 'node:crypto'

import { isDashboardAuthEnabled, safeEqual } from '../dashboard-auth'

export type Approver = {
  /** Stored with the connection and shown in the list of connected apps */
  id: string
  label: string
  /** Changes when the login behind the approval changes */
  stamp: string
}

function loginStamp(): string | null {
  const username = process.env.DASHBOARD_USERNAME
  const password = process.env.DASHBOARD_PASSWORD
  if (!username || !password) return null
  return createHmac('sha256', process.env.AUTH_JWT_SECRET || 'socket-dashboard')
    .update(`socket-app-connections:${username}:${password}`)
    .digest('hex')
}

/**
 * The person behind a request that passed the dashboard login. Null when this server has no
 * dashboard login at all: then anyone who reaches it could approve, so nobody can.
 */
export function approverOf(_request?: unknown): Approver | null {
  const stamp = loginStamp()
  if (!isDashboardAuthEnabled() || !stamp) return null
  return { id: 'dashboard', label: process.env.DASHBOARD_USERNAME as string, stamp }
}

/** Whether this person may let an app into this project, to read or also to write. */
export function mayApprove(_approver: Approver, _projectRef: string, _write: boolean): boolean {
  return true
}

/** Whether the login that approved a connection is still the login of this server. */
export function approvalStillStands(stamp: string | null | undefined): boolean {
  const current = loginStamp()
  return !!current && !!stamp && safeEqual(stamp, current)
}
