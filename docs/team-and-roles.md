# Team logins, roles and the audit log

How to give each person their own login to the Socket dashboard, and what each role may do.

The login in your `.env` (`DASHBOARD_USERNAME`, `DASHBOARD_PASSWORD`) is the **server login**. It is the first owner, it cannot be removed, and it is your way back in. Everyone else gets a login of their own:

1. Open **Organization settings > Team** and choose **Invite a member**. Socket gives you a link. Pass it on yourself: no email service is needed.
2. The person opens the link, chooses a password, and from then on signs in with their email address.

| Role | May |
| --- | --- |
| Owner | Everything in the organization, including its name, its deletion and other owners |
| Administrator | Invite and remove members up to their own role, change project settings and keys, read the audit log |
| Developer | Work in projects: tables, SQL, storage, auth users, AI. See the API keys. No project settings, no members |
| Read-only | Look at projects and settings. No SQL, no table rows, no keys or passwords. Saved queries by name, running queries and database webhooks without their text, address and headers |

The server checks the role on every request. Things to know before you hand out roles:

- The first project (`default`) shares its database with Socket's own tables: logins, invitations and the keys of every project. On it, a Developer reads along like a Read-only member, and changing anything, running SQL and seeing keys needs Administrator. Give Administrator in the organization that runs the server only to people you trust with the server. Projects with a stack of their own are fully open to their Developers.
- Roles apply to a whole organization. To keep a client's team apart, give them an organization of their own.
- A personal access token (for MCP, the Supabase CLI or Terraform) has the access and the projects you choose when you make it, and not the role of a person. Only owners of the first organization can create one. See [supabase-cli.md](supabase-cli.md#access-tokens).

**Two-step sign-in** is under **Account > Security**: scan the code with an authenticator app and keep the ten recovery codes. Once it is on for the server login, scripts can no longer send that login as a `Basic` header.

**Audit log**: **Organization settings > Audit Logs** shows sign-ins, failed sign-ins, changes, refused requests, views of API keys and SQL that changed something, with who, when and from which address, for 365 days.

**Logs**: the Logs page of a project shows the last 7 days (`SOCKET_LOG_RETENTION_DAYS` in `.env`); older lines go by themselves. To remove certain lines sooner, start the `logs` service once with `-delete.enable`, run a delete task (`POST /delete/run_task?filter=…`) and take the flag away again. The database log leaves out the values of statements that set passwords or keys and keeps everything else as the database wrote it. That includes error details such as "Failing row contains (…)", so data of your own tables can appear in that project's logs.

**Locked out?** Run this on the server. It never deletes a login or any data:

```bash
./reset-dashboard-login.sh                          # list the logins
./reset-dashboard-login.sh --two-step-off server    # lost the authenticator of the server login, or
                                                    # the dashboard does not know that login any more
./reset-dashboard-login.sh --two-step-off <email>   # ...or of someone else
./reset-dashboard-login.sh --sign-out everyone      # end every session
```

A forgotten server password is changed in `.env` (`docker compose up -d studio` afterwards). For anyone else, an owner or administrator opens the Team page and chooses **Make a link to set a new password** next to the member.
