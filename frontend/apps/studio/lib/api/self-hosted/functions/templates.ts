// Starting points for a new server function. Plain text, safe to load in the browser.

export type FunctionTemplate = { id: string; label: string; description: string; code: string }

export const FUNCTION_TEMPLATES: FunctionTemplate[] = [
  {
    id: 'hello',
    label: 'Hello world',
    description: 'Reads a JSON body and answers with JSON',
    code: `// A server function. Call it at /functions/v1/<name>.
// Secrets you set for the project are in Deno.env.

Deno.serve(async (req) => {
  const { name = 'world' } = await req.json().catch(() => ({}))

  return Response.json({ message: \`Hello \${name}!\` })
})
`,
  },
  {
    id: 'database',
    label: 'Read the database',
    description: 'Uses supabase-js with the token of the caller, so row-level security applies',
    code: `import { createClient } from 'npm:@supabase/supabase-js@2'

// Answers browsers that call from another address
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })

  // The caller's own token, so they only see the rows your policies allow
  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
  })

  // Change "todos" to one of your tables
  const { data, error } = await supabase.from('todos').select('*').limit(10)
  if (error) return Response.json({ error: error.message }, { status: 400, headers: cors })

  return Response.json({ data }, { headers: cors })
})
`,
  },
  {
    id: 'webhook',
    label: 'Webhook',
    description: 'A public address that checks a shared secret. Turn "Require a token" off for it.',
    code: `// A webhook from another service. Set the secret WEBHOOK_SECRET for the project and
// turn off "Require a token" in this function's settings.

Deno.serve(async (req) => {
  if (req.headers.get('x-webhook-secret') !== Deno.env.get('WEBHOOK_SECRET')) {
    return new Response('Not allowed', { status: 401 })
  }

  const event = await req.json()
  console.log('Received', event)

  return Response.json({ received: true })
})
`,
  },
  {
    id: 'scheduled',
    label: 'Scheduled job',
    description:
      'Work to run on a schedule, with the service key. Add the schedule after creating it.',
    code: `import { createClient } from 'npm:@supabase/supabase-js@2'

// Add a schedule on the Schedules tab. Socket calls this function with the service
// key, which passes row-level security: keep "Require a token" on.

Deno.serve(async () => {
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  )

  // Change this to the work you want done
  const { count, error } = await supabase.from('todos').select('*', { count: 'exact', head: true })
  if (error) return Response.json({ error: error.message }, { status: 500 })

  console.log(\`There are \${count} rows\`)
  return Response.json({ count })
})
`,
  },
]

/** What every function finds in Deno.env without setting it */
export const BUILT_IN_VARIABLES = [
  { name: 'SUPABASE_URL', description: "The project's API address, as the function reaches it" },
  {
    name: 'SUPABASE_ANON_KEY',
    description: 'The key for public clients. Row-level security applies.',
  },
  {
    name: 'SUPABASE_SERVICE_ROLE_KEY',
    description: 'The key that passes row-level security. Never send it to a browser.',
  },
  { name: 'SOCKET_PUBLIC_URL', description: "The project's API address, as your users reach it" },
  { name: 'SOCKET_PROJECT_REF', description: "The project's ID" },
]
