import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'

import { readManagementBody } from './body'

const request = (type: string | undefined, ...parts: (string | Buffer)[]) =>
  Object.assign(Readable.from(parts.map((part) => Buffer.from(part as string))), {
    headers: type ? { 'content-type': type } : {},
  })

describe('the body of a management request', () => {
  it('keeps the bytes of an upload', async () => {
    const bytes = Buffer.from([0x2d, 0xff, 0xfe, 0x00, 0x0d, 0x0a])
    const body = await readManagementBody(request('multipart/form-data; boundary=x', bytes))
    expect(Buffer.isBuffer(body)).toBe(true)
    expect(Buffer.compare(body as Buffer, bytes)).toBe(0)
  })

  it('reads JSON, forms and text like Next.js does', async () => {
    const json = 'application/json; charset=utf-8'
    expect(await readManagementBody(request(json, '{"a":', '1}'))).toEqual({ a: 1 })
    expect(await readManagementBody(request(json))).toEqual({})
    await expect(readManagementBody(request(json, '{'))).rejects.toMatchObject({ status: 400 })
    const form = 'application/x-www-form-urlencoded'
    expect(await readManagementBody(request(form, 'a=1&b=x%20y'))).toEqual({ a: '1', b: 'x y' })
    expect(await readManagementBody(request(undefined, 'text'))).toBe('text')
  })

  it('stops at the limit', async () => {
    const upload = request('multipart/form-data', 'abc', 'def')
    await expect(readManagementBody(upload, 5)).rejects.toMatchObject({ status: 413 })
  })
})
