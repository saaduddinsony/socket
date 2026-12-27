import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createSupabaseMcpServer, SupabasePlatform } from '@supabase/mcp-server-supabase'
import { stripIndent } from 'common-tags'
import { NextApiRequest, NextApiResponse } from 'next'
import { z } from 'zod'

import {
  commaSeparatedStringIntoArray,
  fromNodeHeaders,
  zBooleanString,
} from '@/lib/api/apiHelpers'
import { hasValidDashboardCredentials, safeEqual } from '@/lib/api/self-hosted/dashboard-auth'
import { callerAddresses, guardedLogin } from '@/lib/api/self-hosted/login-guard'
import {
  getDatabaseOperations,
  getDebuggingOperations,
  getDevelopmentOperations,
} from '@/lib/api/self-hosted/mcp'
import { verifySocketPersonalAccessToken } from '@/lib/api/self-hosted/metadata'
import { DEFAULT_PROJECT } from '@/lib/constants/api'

const supportedFeatureGroupSchema = z.enum(['docs', 'database', 'development', 'debugging'])

const mcpQuerySchema = z.object({
  features: z
    .string()
    .transform(commaSeparatedStringIntoArray)
    .optional()
    .describe(
      stripIndent`
        A comma-separated list of feature groups to filter tools by. If not provided, all tools are available.

        The following feature groups are supported: ${supportedFeatureGroupSchema.options.map((group) => `\`${group}\``).join(', ')}.
      `
    )
    .pipe(z.array(supportedFeatureGroupSchema).optional()),
  read_only: zBooleanString()
    .default('false')
    .describe(
      'Indicates whether or not the MCP server should operate in read-only mode. This prevents write operations on any of your databases by executing SQL as a read-only Postgres user.'
    ),
})

/**
 * MCP tools can run any SQL, so callers need the service role key, a personal access token with
 * full access, or the dashboard login.
 */
async function isAuthorized(req: NextApiRequest): Promise<boolean> {
  const authorization = req.headers.authorization as string | undefined
  const apikey = req.headers.apikey
  if (/^Basic\s/i.test(authorization ?? '')) {
    // A wrong dashboard login counts as a failed sign-in here as well
    const check = guardedLogin(
      callerAddresses(req.headers['x-forwarded-for'], req.socket?.remoteAddress),
      () => hasValidDashboardCredentials(authorization)
    )
    return check === 'ok'
  }

  const bearer = /^Bearer\s+(.+)$/i.exec(authorization ?? '')?.[1].trim()
  const token = bearer || (typeof apikey === 'string' ? apikey.trim() : undefined)
  if (!token) return false

  const serviceKey = process.env.SUPABASE_SERVICE_KEY
  if (serviceKey && safeEqual(token, serviceKey)) return true

  return await verifySocketPersonalAccessToken(token)
}

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (!(await isAuthorized(req))) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="Socket MCP"')
    return res.status(401).json({
      error: {
        message:
          'Send the service role key or a personal access token as "Authorization: Bearer <key>"',
      },
    })
  }

  switch (req.method) {
    case 'POST':
      return handlePost(req, res)
    default:
      res.setHeader('Allow', ['POST'])
      return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
}

async function handlePost(req: NextApiRequest, res: NextApiResponse) {
  const { error, data } = mcpQuerySchema.safeParse(req.query)

  if (error) {
    return res.status(400).json({ error: error.flatten().fieldErrors })
  }

  const { features, read_only } = data
  const headers = fromNodeHeaders(req.headers)

  const platform: SupabasePlatform = {
    database: getDatabaseOperations({ headers }),
    development: getDevelopmentOperations({ headers }),
    debugging: getDebuggingOperations({ headers }),
  }

  try {
    const server = createSupabaseMcpServer({
      platform,
      projectId: DEFAULT_PROJECT.ref,
      features,
      readOnly: read_only,
    })

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // Stateless, don't use session management
      enableJsonResponse: true, // Stateless, discourage SSE streams
    })

    await server.connect(transport)
    // Next.js has read the request body by now, and the transport then closes the
    // connection half a second after its answer. The gateway keeps connections to Studio
    // open and reuses them, so about one call in six landed on a closing one and failed
    // with a 502. Saying so up front makes the gateway open a new connection instead.
    res.setHeader('Connection', 'close')
    await transport.handleRequest(req, res, req.body)
  } catch (error) {
    // Errors at this point will be due MCP setup issues
    // Future errors will be handled at the JSON-RPC level within the MCP protocol
    if (error instanceof Error) {
      return res.status(400).json({ error: error.message })
    }

    return res.status(500).json({ error: 'Unable to process MCP request', cause: error })
  }
}

export default handler
