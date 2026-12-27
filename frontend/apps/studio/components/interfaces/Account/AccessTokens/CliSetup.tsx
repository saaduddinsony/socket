import { useEffect, useState } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from 'ui'
import { CodeBlock } from 'ui-patterns/CodeBlock'

/** The commands that point the Supabase CLI at this server. */
export function cliSetupCommands(origin: string) {
  return [
    '# 1. Tell the CLI where this server is',
    `curl -o socket.yaml ${origin}/v1/cli/profile.yaml`,
    'export SUPABASE_PROFILE=$PWD/socket.yaml',
    '',
    '# 2. Use a token from this page',
    'export SUPABASE_ACCESS_TOKEN=sbp_...',
    '',
    '# 3. Work as usual',
    'supabase projects list',
    'supabase link --project-ref <project id from the list>',
    'supabase gen types --linked > database.types.ts',
    'supabase db push',
  ].join('\n')
}

/**
 * How to use an access token with the Supabase CLI and with AI tools. Shown on the
 * self-hosted Access Tokens page in place of links to documentation for another product.
 */
export const CliSetup = () => {
  // The address the dashboard was opened at is the address the CLI must use
  const [origin, setOrigin] = useState('https://your-socket-server')
  useEffect(() => setOrigin(window.location.origin), [])

  return (
    <Card className="mt-8">
      <CardHeader>
        <CardTitle>Use a token with the Supabase CLI</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-y-4">
        <p className="text-sm text-foreground-light">
          Socket answers the Supabase CLI. Listing and linking projects, generating types and{' '}
          <code className="text-code-inline whitespace-nowrap">supabase db query</code> work with a token alone.
        </p>
        <CodeBlock
          hideLineNumbers
          language="bash"
          value={cliSetupCommands(origin)}
          className="[&_code]:text-foreground"
        />
        <p className="text-sm text-foreground-light">
          <code className="text-code-inline">db push</code>,{' '}
          <code className="text-code-inline">db pull</code> and{' '}
          <code className="text-code-inline">db diff</code> open a database connection from your
          computer. They work once the server's database can be reached from outside and{' '}
          <code className="text-code-inline">SOCKET_DB_PUBLIC_HOST</code> names its address, or
          through an SSH tunnel with <code className="text-code-inline">--db-url</code>. Function
          commands are not available yet.
        </p>
        <p className="text-sm text-foreground-light">
          For AI coding tools, open a project and choose Connect, then MCP. The address there is for
          that project, and it only reads unless you say otherwise.
        </p>
      </CardContent>
    </Card>
  )
}
