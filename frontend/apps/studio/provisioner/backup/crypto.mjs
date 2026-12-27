// Encryption of backups that leave the server.
//
// AES-256-GCM in frames, so that a file of any size is encrypted and checked as it
// streams, and a file that was cut short or changed is refused:
//
//   "SOCKBAK1" | 8 random bytes | frame, frame, ..., last frame
//   frame = 4-byte length of the plain text | cipher text | 16-byte tag
//
// Each frame has its own nonce (the random bytes and a counter). Whether a frame is the
// last one is part of what the tag signs, so dropping the end of a file is noticed.

import crypto from 'node:crypto'
import { Transform } from 'node:stream'

const MAGIC = Buffer.from('SOCKBAK1')
const KEY_PREFIX = 'sbk1_'
const FRAME = 1024 * 1024
const TAG = 16
const HEADER = MAGIC.length + 8

/** A new backup key, in the form the dashboard shows once and asks for on another server. */
export function generateBackupKey() {
  return KEY_PREFIX + crypto.randomBytes(32).toString('base64url')
}

/** The 32 key bytes of a backup key, or an error a person can act on. */
export function parseBackupKey(text) {
  const value = String(text ?? '').trim()
  const bytes = value.startsWith(KEY_PREFIX)
    ? Buffer.from(value.slice(KEY_PREFIX.length), 'base64url')
    : Buffer.alloc(0)
  if (bytes.length !== 32 || KEY_PREFIX + bytes.toString('base64url') !== value) {
    throw new Error(
      'This is not a Socket backup key. A key starts with "sbk1_" and has 48 characters.'
    )
  }
  return bytes
}

/** A short name for a key that gives nothing of it away: tells a wrong key from a damaged file. */
export function backupKeyId(key) {
  return crypto
    .createHash('sha256')
    .update('socket-backup-key-id:')
    .update(key)
    .digest('hex')
    .slice(0, 12)
}

function nonce(prefix, counter) {
  const value = Buffer.alloc(12)
  prefix.copy(value, 0)
  value.writeUInt32BE(counter, 8)
  return value
}

function seal(key, prefix, counter, plain, last) {
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce(prefix, counter))
  cipher.setAAD(Buffer.from([last ? 1 : 0]))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(plain.length)
  return Buffer.concat([length, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
}

/** How large the encrypted form of `size` bytes is. */
export function encryptedSize(size) {
  const frames = Math.floor(size / FRAME) + 1
  return HEADER + size + frames * (4 + TAG)
}

/** A stream that turns plain bytes into the encrypted form. */
export function encryptStream(key) {
  const prefix = crypto.randomBytes(8)
  let pending = Buffer.alloc(0)
  let counter = 0
  let started = false
  return new Transform({
    transform(chunk, _encoding, done) {
      if (!started) {
        this.push(Buffer.concat([MAGIC, prefix]))
        started = true
      }
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
      while (pending.length >= FRAME) {
        this.push(seal(key, prefix, counter++, pending.subarray(0, FRAME), false))
        pending = pending.subarray(FRAME)
      }
      done()
    },
    flush(done) {
      if (!started) this.push(Buffer.concat([MAGIC, prefix]))
      this.push(seal(key, prefix, counter, pending, true))
      done()
    },
  })
}

/** A stream that turns the encrypted form back into plain bytes, or fails. */
export function decryptStream(key) {
  let pending = Buffer.alloc(0)
  let prefix = null
  let counter = 0
  let finished = false
  const wrongKey = () =>
    new Error(
      counter === 0
        ? 'The backup key does not open this backup. Check that it is the key of the server that made it.'
        : 'This backup is damaged: part of it does not match what was written.'
    )

  return new Transform({
    transform(chunk, _encoding, done) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
      try {
        if (!prefix) {
          if (pending.length < HEADER) return done()
          if (!pending.subarray(0, MAGIC.length).equals(MAGIC)) {
            throw new Error('This is not an encrypted Socket backup.')
          }
          prefix = Buffer.from(pending.subarray(MAGIC.length, HEADER))
          pending = pending.subarray(HEADER)
        }
        for (;;) {
          if (pending.length < 4) break
          const length = pending.readUInt32BE(0)
          if (length > FRAME)
            throw new Error('This backup is damaged: a part has an impossible size.')
          const total = 4 + length + TAG
          // The last frame is the one that is followed by nothing, so one frame is held back
          if (pending.length <= total) break
          if (finished) throw new Error('This backup is damaged: there is data after its end.')
          this.push(open(pending.subarray(4, total), false))
          pending = pending.subarray(total)
        }
        done()
      } catch (error) {
        done(error)
      }
    },
    flush(done) {
      try {
        if (!prefix || pending.length < 4 + TAG) throw new Error('This backup is cut short.')
        const length = pending.readUInt32BE(0)
        if (pending.length !== 4 + length + TAG) throw new Error('This backup is cut short.')
        this.push(open(pending.subarray(4), true))
        finished = true
        done()
      } catch (error) {
        done(error)
      }
    },
  })

  function open(frame, last) {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce(prefix, counter))
    decipher.setAAD(Buffer.from([last ? 1 : 0]))
    decipher.setAuthTag(frame.subarray(frame.length - TAG))
    try {
      const plain = Buffer.concat([
        decipher.update(frame.subarray(0, frame.length - TAG)),
        decipher.final(),
      ])
      counter++
      return plain
    } catch {
      throw last && counter > 0 ? new Error('This backup is cut short.') : wrongKey()
    }
  }
}

export function encryptBuffer(key, plain) {
  const prefix = crypto.randomBytes(8)
  const parts = [MAGIC, prefix]
  let counter = 0
  let at = 0
  for (; plain.length - at >= FRAME; at += FRAME) {
    parts.push(seal(key, prefix, counter++, plain.subarray(at, at + FRAME), false))
  }
  parts.push(seal(key, prefix, counter, plain.subarray(at), true))
  return Buffer.concat(parts)
}

export async function decryptBuffer(key, sealed) {
  const stream = decryptStream(key)
  const chunks = []
  stream.on('data', (chunk) => chunks.push(chunk))
  const done = new Promise((resolve, reject) => {
    stream.on('end', resolve)
    stream.on('error', reject)
  })
  stream.end(sealed)
  await done
  return Buffer.concat(chunks)
}
