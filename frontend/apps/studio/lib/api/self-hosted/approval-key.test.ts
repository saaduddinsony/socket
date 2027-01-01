import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { approvalKey } from './approval-key'

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-'))
const file = path.join(folder, 'key')
afterEach(() => vi.unstubAllEnvs())

describe('the key for answers to workflow approvals', () => {
  it('is the one from the file, unless .env has one', () => {
    fs.writeFileSync(file, 'from-the-file\n')
    vi.stubEnv('APPROVAL_SIGNING_KEY', '')
    vi.stubEnv('APPROVAL_SIGNING_KEY_FILE', file)
    expect(approvalKey()).toBe('from-the-file')
    vi.stubEnv('APPROVAL_SIGNING_KEY', 'from-env')
    expect(approvalKey()).toBe('from-env')
  })

  it('is missing without a file or with an empty one, and never an empty text', () => {
    vi.stubEnv('APPROVAL_SIGNING_KEY', '')
    vi.stubEnv('APPROVAL_SIGNING_KEY_FILE', path.join(folder, 'none'))
    expect(approvalKey()).toBeNull()
    fs.writeFileSync(file, ' \n')
    vi.stubEnv('APPROVAL_SIGNING_KEY_FILE', file)
    expect(approvalKey()).toBeNull()
  })
})
