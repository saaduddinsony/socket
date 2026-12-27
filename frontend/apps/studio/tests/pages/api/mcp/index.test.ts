import { createMocks } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import handler from '../../../../pages/api/mcp/index'
import { mswServer } from '@/tests/lib/msw'

// Mock the MCP SDK and Supabase MCP server to avoid Hono/node-mocks-http compatibility issues.
//
// Starting with MCP SDK v1.25.x (required by @supabase/mcp-server-supabase@0.6.2), the SDK
// uses @hono/node-server for converting between Node.js HTTP and Web Standard APIs. This is
// incompatible with the node-mocks-http library used in these tests.
//
// Since these tests focus on query parameter validation in the API handler rather than
// testing the MCP transport implementation, we mock both packages to avoid hitting the
// incompatible Hono code paths.
vi.mock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
  StreamableHTTPServerTransport: vi.fn().mockImplementation(() => ({
    handleRequest: vi.fn().mockResolvedValue(undefined),
  })),
}))

vi.mock('@supabase/mcp-server-supabase', () => ({
  createSupabaseMcpServer: vi.fn().mockReturnValue({
    connect: vi.fn().mockResolvedValue(undefined),
  }),
}))

const { verifySocketPersonalAccessToken } = vi.hoisted(() => ({
  verifySocketPersonalAccessToken: vi.fn(),
}))

vi.mock('@/lib/api/self-hosted/metadata', () => ({
  verifySocketPersonalAccessToken,
  getSocketProjectByRef: vi.fn(),
}))

const SERVICE_KEY = 'test-service-key'
const headers = { authorization: `Bearer ${SERVICE_KEY}` }

describe('/api/mcp', () => {
  beforeEach(() => {
    vi.stubEnv('SUPABASE_SERVICE_KEY', SERVICE_KEY)
    verifySocketPersonalAccessToken.mockResolvedValue(false)
    // Disable MSW for these tests
    mswServer.close()
    // Clear mock state between tests
    vi.clearAllMocks()
  })

  describe('Authentication', async () => {
    const send = async (requestHeaders: Record<string, string>) => {
      const { req, res } = createMocks({ method: 'POST', headers: requestHeaders, body: {} })
      await handler(req, res)
      return res
    }

    it('should reject requests without a valid key', async () => {
      const attempts = [{}, { authorization: 'Bearer wrong' }, { apikey: 'wrong' }]
      for (const requestHeaders of attempts) {
        const res = await send(requestHeaders as Record<string, string>)
        expect(res._getStatusCode()).toBe(401)
        expect(res.getHeader('www-authenticate')).toMatch(/^Bearer/)
      }
    })

    it('should reject every key when no service key is configured', async () => {
      vi.stubEnv('SUPABASE_SERVICE_KEY', '')
      expect((await send({ authorization: 'Bearer ' }))._getStatusCode()).toBe(401)
      expect((await send(headers))._getStatusCode()).toBe(401)
    })

    it('should accept the service role key as bearer token or apikey header', async () => {
      expect((await send(headers))._getStatusCode()).toBe(200)
      expect((await send({ apikey: SERVICE_KEY }))._getStatusCode()).toBe(200)
    })

    it('should accept a valid personal access token', async () => {
      verifySocketPersonalAccessToken.mockResolvedValue(true)
      expect((await send({ authorization: 'Bearer skt_abc' }))._getStatusCode()).toBe(200)
      expect(verifySocketPersonalAccessToken).toHaveBeenCalledWith('skt_abc')
    })
  })

  describe('Method handling', async () => {
    it('should handle POST requests', async () => {
      const { req, res } = createMocks({
        method: 'POST',
        headers,
        query: {},
        body: {},
      })

      await handler(req, res)

      expect(res._getStatusCode()).not.toBe(405)
    })

    // The transport closes the connection shortly after its answer, so the gateway must
    // not reuse it: a call on a closing connection fails with a 502
    it('tells the gateway not to reuse the connection of an MCP answer', async () => {
      const { req, res } = createMocks({ method: 'POST', headers, query: {}, body: {} })

      await handler(req, res)

      expect(res._getHeaders().connection).toBe('close')
    })

    it('should return 405 for non-POST methods', async () => {
      const { req, res } = createMocks({
        method: 'GET',
        headers,
      })

      await handler(req, res)

      expect(res._getStatusCode()).toBe(405)
      expect(JSON.parse(res._getData())).toEqual({
        error: { message: 'Method GET Not Allowed' },
      })
      expect(res._getHeaders()).toEqual({ allow: ['POST'], 'content-type': 'application/json' })
    })
  })

  describe('Query validation', async () => {
    it('should accept valid feature groups', async () => {
      const { req, res } = createMocks({
        method: 'POST',
        headers,
        query: { features: 'docs,database' },
        body: {},
      })

      await handler(req, res)

      expect(res._getStatusCode()).not.toBe(400)
    })

    it('should reject invalid feature groups', async () => {
      const { req, res } = createMocks({
        method: 'POST',
        headers,
        query: { features: 'invalid,unknown' },
        body: {},
      })

      await handler(req, res)

      expect(res._getStatusCode()).toBe(400)
      expect(JSON.parse(res._getData())).toHaveProperty('error')
    })

    it('should work without features parameter', async () => {
      const { req, res } = createMocks({
        method: 'POST',
        headers,
        query: {},
        body: {},
      })

      await handler(req, res)

      expect(res._getStatusCode()).not.toBe(400)
    })
  })
})
