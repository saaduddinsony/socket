import crypto from 'crypto-js'

import {
  ENCRYPTION_KEY,
  POSTGRES_USER_OWNER,
  POSTGRES_USER_READ_ONLY,
  POSTGRES_USER_READ_WRITE,
} from './constants'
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

// Socket's own SQL names every table with its schema and calls only functions of Postgres. With
// nothing else in the search path, a function that a person made cannot take the place of one.
const OWN_SEARCH_PATH = `options=${encodeURIComponent('-c search_path=pg_catalog')}`

/** The database of the project this request is about, for Socket itself or for the project's owner */
export function getConnectionString({
  readOnly,
  asOwner = false,
  exactNumbers = false,
}: {
  readOnly: boolean
  asOwner?: boolean
  exactNumbers?: boolean
}) {
  const exact = exactNumbers ? `?options=${encodeURIComponent('-c extra_float_digits=3')}` : ''
  if (readOnly) return `${stackConnectionString(POSTGRES_USER_READ_ONLY)}${exact}`
  if (asOwner) return `${stackConnectionString(POSTGRES_USER_OWNER)}${exact}`
  return `${stackConnectionString(POSTGRES_USER_READ_WRITE)}?${OWN_SEARCH_PATH}`
}

/** Headers for a request to the database tools service, as the owner of the current project. */
export function pgMetaHeaders(headers: { [prop: string]: any }) {
  return constructPgMetaHeaders(headers, encryptString, POSTGRES_USER_OWNER)
}
