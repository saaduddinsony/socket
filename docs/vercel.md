# Apps on Vercel

Under **Integrations, Vercel** a project sends its address and API keys to an app on Vercel as
environment variables, so nobody copies keys by hand. Nothing is sent until you press the button.

## Connect

1. Make an [access token at Vercel](https://vercel.com/account/settings/tokens), limited to the
   team your app is in, and paste it.
2. Choose the Vercel project, the environments (production, preview, development) and how your
   framework names variables for the browser, for example `NEXT_PUBLIC_`.
3. Press **Send to Vercel**, then redeploy the app. Vercel gives new values to new deployments
   only.

The token is kept in a file in Studio's own volume, in no table and in no backup.

## What is sent

| Variable | Browser | Notes |
| --- | --- | --- |
| `SUPABASE_URL` | yes | The project's public address |
| `SUPABASE_ANON_KEY`, `SUPABASE_PUBLISHABLE_KEY` | yes | Row level security applies |
| `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SECRET_KEY` | never | Saved as secrets, which Vercel shows to nobody again |
| `SUPABASE_PROJECT_REF` | no | The project's twenty-letter ID |
| `POSTGRES_URL`, `POSTGRES_PRISMA_URL`, `POSTGRES_URL_NON_POOLING`, `POSTGRES_USER`, `POSTGRES_HOST`, `POSTGRES_POOLER_HOST`, `POSTGRES_PASSWORD`, `POSTGRES_DATABASE` | never | Only while the connection pooler is on with outside access |

"Browser" means the variable is also sent with the prefix you chose. The names are those of
Supabase's integration, so its templates work unchanged. `SUPABASE_JWT_SECRET` is left out: it can
sign a key for anyone, and an app does not need it.

Keys that you turned off are not sent. When the project has no new publishable or secret key, its
first two keys are sent under those names too.

## Later

- When the project's address or keys change, the page says **Out of date**. **Send again** updates
  the variables.
- A variable that somebody else set at Vercel is never replaced without asking. One that belongs
  to a single Git branch is left alone.
- **Disconnect** forgets the token and, if you tick it, removes the variables Socket sent.

Differences from Supabase's integration: it is not in Vercel's marketplace, so you connect from
here with a token and not from Vercel's side, and preview deployments use the same project because
Socket creates no branch for them.

When you delete a project, the token is erased with the project's data after 7 days. The variables
at Vercel stay. Disconnect first, with their removal, if they should go.
