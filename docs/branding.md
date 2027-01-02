# Your own name and logo

Set these in `.env` and run `docker compose up -d`:

| Setting | Meaning |
| --- | --- |
| `SOCKET_BRAND_NAME` | The name in the titles of pages |
| `SOCKET_BRAND_LOGO` | Address of your logo, an SVG or PNG of at most 1 MB |
| `SOCKET_BRAND_LOGO_DARK` | Another one for the dark theme. Left out: the same |
| `SOCKET_BRAND_ICON` | The icon in the browser's tab |
| `SOCKET_BRAND_LINK_URL`, `SOCKET_BRAND_LINK_NAME` | One entry in the account menu, such as a page where people see their plan |

The server fetches the images and keeps them for an hour, so visitors ask nobody but you. When
one cannot be fetched, Socket's own is shown and the log of the dashboard says why.

Texts in the dashboard go on naming Socket where they are about Socket itself. Its licence and
the NOTICE file stay with every copy. The mails that a project sends are set in that project,
under Authentication, Emails.
