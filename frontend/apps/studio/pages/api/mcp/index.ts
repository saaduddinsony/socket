import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createSupabaseMcpServer, SupabasePlatform } from '@supabase/mcp-server-supabase'
import { stripIndent } from 'common-tags'
import { NextApiRequest, NextApiResponse } from 'next'
import { z } from 'zod'

import { commaSeparatedStringIntoArray, zBooleanString } from '@/lib/api/apiHelpers'
import {
  getDatabaseOperations,
  getDebuggingOperations,
  getDevelopmentOperations,
} from '@/lib/api/self-hosted/mcp'
import { resolveMcpAccess } from '@/lib/api/self-hosted/mcp-access'
import { docsReachable } from '@/lib/api/self-hosted/mcp-docs'
import { signInOrigin } from '@/lib/api/self-hosted/oauth/http'
import {
  protectedResourceMetadataUrl,
  SCOPE_READ,
  SCOPE_WRITE,
} from '@/lib/api/self-hosted/oauth/urls'
import { runWithProjectStack } from '@/lib/api/self-hosted/project-stack'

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
    .optional()
    .describe(
      'Whether the MCP server only reads. This is the default: SQL then runs as a read-only Postgres user. Send read_only=false to let it write, which needs the service role key or an access token that may write.'
    ),
  project_ref: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,62}$/)
    .optional()
    .describe('The project to work on. Left out: the first project.'),
})

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const { error, data } = mcpQuerySchema.safeParse(req.query)
  if (error) {
    return res.status(400).json({ error: error.flatten().fieldErrors })
  }
  const { features, read_only, project_ref } = data

  const access = await resolveMcpAccess({
    headers: req.headers,
    projectRef: project_ref,
    readOnly: read_only,
    remoteAddress: req.socket?.remoteAddress,
  })
  if (!access.ok) {
    if (access.status === 401) {
      // Tells an app where it can sign in for this address, and what to ask for there.
      // Without HTTPS or a dashboard login there is no sign-in, and a key is the only way.
      const origin = signInOrigin(req)
      const challenge = ['Bearer realm="Socket MCP"']
      if (origin) {
        const scope = read_only === false ? `${SCOPE_READ} ${SCOPE_WRITE}` : SCOPE_READ
        challenge.push(
          `resource_metadata="${protectedResourceMetadataUrl(origin, project_ref || 'default')}"`,
          `scope="${scope}"`
        )
        if (/^Bearer\s+\S/i.test(String(req.headers.authorization ?? ''))) {
          challenge.push('error="invalid_token"')
        }
      }
      res.setHeader('WWW-Authenticate', challenge.join(', '))
    }
    return res.status(access.status).json({ error: { message: access.message } })
  }

  const offered =
    features ?? ((await docsReachable()) ? undefined : ['database', 'development', 'debugging'])

  // Nothing of the caller's request is passed on to the database tools: not its key either
  const headers = {}
  const platform: SupabasePlatform = {
    database: getDatabaseOperations({ headers, caller: access.caller }),
    development: getDevelopmentOperations({ headers }),
    debugging: getDebuggingOperations({ headers }),
  }

  // Everything the tools do goes to the stack of the project in the address
  return runWithProjectStack(access.stack, async () => {
    try {
      const server = createSupabaseMcpServer({
        platform,
        projectId: access.ref,
        features: offered,
        readOnly: access.readOnly,
      })

      // The library introduces itself as "Supabase". Tools show that name to the person
      // who connects, and this server is Socket. The library has no option for it.
      const named = server as unknown as { _serverInfo?: { name: string; title?: string } }
      named._serverInfo = { ...named._serverInfo, name: 'socket', title: 'Socket' }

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
  })
}

export default handler
