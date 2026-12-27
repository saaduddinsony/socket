import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { approvalStillStands, approverOf, forgetLoginGeneration } from './approver'

describe('the login a connection is tied to', () => {
  let folder: string
  const file = () => path.join(folder, '.socket-app-sign-in.json')

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'socket-sign-in-'))
    vi.stubEnv('SOCKET_SIGN_IN_STATE_DIR', folder)
    vi.stubEnv('DASHBOARD_USERNAME', 'owner')
    vi.stubEnv('DASHBOARD_PASSWORD', 'correct horse battery staple')
    vi.stubEnv('AUTH_JWT_SECRET', 'a-test-secret')
    forgetLoginGeneration()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    forgetLoginGeneration()
    fs.rmSync(folder, { recursive: true, force: true })
  })

  it('gives a random stamp that says nothing about the password', () => {
    const first = approverOf()
    expect(first?.stamp).toMatch(/^[0-9a-f]{48}$/)

    // The same login on a fresh server gets another stamp, so the stamp is not worked out from it
    fs.rmSync(file())
    forgetLoginGeneration()
    expect(approverOf()?.stamp).not.toBe(first?.stamp)
  })

  it('keeps the stamp through a restart of Studio', () => {
    const before = approverOf()?.stamp
    forgetLoginGeneration()
    expect(approverOf()?.stamp).toBe(before)
    expect(approvalStillStands(before)).toBe(true)
  })

  it('ends every approval when the password changes, also across a restart', () => {
    const before = approverOf()?.stamp
    vi.stubEnv('DASHBOARD_PASSWORD', 'another password')
    expect(approvalStillStands(before)).toBe(false)
    const after = approverOf()?.stamp
    expect(after).not.toBe(before)
    forgetLoginGeneration()
    expect(approvalStillStands(before)).toBe(false)
    expect(approvalStillStands(after)).toBe(true)
  })

  it('does not go back to an old stamp when the old password returns', () => {
    const before = approverOf()?.stamp
    vi.stubEnv('DASHBOARD_PASSWORD', 'another password')
    approverOf()
    vi.stubEnv('DASHBOARD_PASSWORD', 'correct horse battery staple')
    expect(approvalStillStands(before)).toBe(false)
  })

  it('keeps the file private and holds only a salted slow check', () => {
    approverOf()
    const state = JSON.parse(fs.readFileSync(file(), 'utf8'))
    expect(Object.keys(state).sort()).toEqual(['check', 'generation', 'salt'])
    expect(fs.statSync(file()).mode & 0o077).toBe(0)
    expect(JSON.stringify(state)).not.toContain('correct horse')
  })

  it('still works in memory when the folder cannot be written', () => {
    vi.stubEnv('SOCKET_SIGN_IN_STATE_DIR', path.join(folder, 'missing', 'deeper'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const stamp = approverOf()?.stamp
    expect(stamp).toMatch(/^[0-9a-f]{48}$/)
    expect(approvalStillStands(stamp)).toBe(true)
    forgetLoginGeneration()
    expect(approvalStillStands(stamp)).toBe(false)
    warn.mockRestore()
  })

  it('has no approver without a dashboard login', () => {
    vi.stubEnv('DASHBOARD_PASSWORD', '')
    expect(approverOf()).toBeNull()
    expect(approvalStillStands('00')).toBe(false)
  })
})
