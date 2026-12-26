import crypto from 'crypto-js'

import { ENCRYPTION_KEY, POSTGRES_USER_READ_ONLY, POSTGRES_USER_READ_WRITE } from './constants'
import { constructPgMetaHeaders, stackConnectionString } from './project-stack'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * Asserts that the current environment is self-hosted.
 */
export function assertSelfHosted() {
  if (IS_PLATFORM) {
    throw new Error('This function can only be called in self-hosted environments')
  }
}

export function encryptString(stringToEncrypt: string): string {
  return crypto.AES.encrypt(stringToEncrypt, ENCRYPTION_KEY).toString()
}

export function getConnectionString({ readOnly }: { readOnly: boolean }) {
  const postgresUser = readOnly ? POSTGRES_USER_READ_ONLY : POSTGRES_USER_READ_WRITE

  // The database of the project this request is about
  return stackConnectionString(postgresUser)
}

/** Headers for a request to the database tools service, naming the current project's database. */
export function pgMetaHeaders(headers: { [prop: string]: any }) {
  return constructPgMetaHeaders(headers, encryptString, POSTGRES_USER_READ_WRITE)
}
