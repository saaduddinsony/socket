# Installing Socket on your own server

Socket runs with Docker Compose on ARM and on Intel or AMD. The [README](../README.md#install) has
the one-line installer and the steps by hand. This page is for platforms that deploy it for you.

Everything is served by one service, **`kong`**, on port **8000**: the dashboard, `/rest/v1`,
`/auth/v1`, `/storage/v1`, `/realtime/v1`, `/functions/v1` and `/mcp`. Point your domain there, not
at `studio`. Put HTTPS in front of it before people use it over the internet.

## Your keys

A platform starts containers, but it does not create Socket's keys. Make them once on your computer:

```bash
git clone --branch stable https://github.com/saaduddinsony/socket.git
cd socket
cp .env.example .env
python3 gen-keys.py   # needs the Python packages PyJWT and cryptography
```

The file `.env` now holds every setting. Keep a copy in a password manager. Without
`PG_META_CRYPTO_KEY` and `API_KEY_ENCRYPTION_KEY`, saved keys in your database can't be read again.

## Dokploy

1. Create a **Compose** service from this repository. Choose the branch `stable` and the compose
   path `./docker-compose.yml`.
2. Paste the content of your `.env` into **Environment**.
3. Remove the lines `SOCKET_PROXY_NETWORK` and `SOCKET_PROXY_NETWORK_EXTERNAL`, so that Socket joins
   Dokploy's own network.
4. Under **Domains**, add your domain for the service `kong`, port `8000`, with HTTPS.
5. In the environment, set `API_EXTERNAL_URL` to that address with `https://`, and `SITE_URL` to the
   address of your own app, where people land after they sign in. Then deploy.

To get new releases, redeploy, or let Dokploy deploy when `stable` changes.

## Coolify

Create a **Docker Compose** resource from this repository with the branch `stable`, add the content
of your `.env` as environment variables, and give the service `kong` your domain on port `8000`. We
have not tried this on a Coolify server ourselves.

The file `templates/coolify.yaml` starts only the dashboard. It is not a whole install.

## OpenShip

[OpenShip](https://github.com/oblien/openship) starts containers itself instead of running Docker Compose, so it gets a file of its own: [deploy/openship/docker-compose.yml](../deploy/openship/docker-compose.yml), which `openship.json` in this repository selects for you. It starts one small service that sets Socket up as the ordinary install in `/opt/socket` on the server and passes requests on to it. This needs a Socket release newer than 0.9.2.

1. **Once on the OpenShip server**, allow services to use Docker. Socket needs this to create a stack per project and to update itself:
   ```bash
   echo 'OPENSHIP_ALLOW_HOST_BIND_MOUNTS=true' >> ~/.openship/compose/.env
   openship up
   ```
   **Read this before you turn it on.** The setting is not limited to Socket. It applies to the whole OpenShip server: from then on every project on it, and so every person who is allowed to deploy there, can mount any folder of the server into a container, and the Docker socket as well. Whoever can do that controls the server and can read the data of every other app on it, Socket's database and keys included. Turn it on only on a server where you trust everyone who can deploy. A server that runs only Socket, or only your own apps, is fine. Do not turn it on where clients or outside people deploy their own projects; give Socket a server of its own instead, or install it with the one-line installer next to OpenShip.
2. In OpenShip choose **New Project → Repositories**, pick this repository (or your fork) and deploy. No variables are required: Socket makes its own keys on the first deploy.
3. Open the **socket** service, make it public and give it your domain. It listens on port **8000** and serves the dashboard and all APIs.

The first deploy downloads the services and takes a few minutes; the address shows "Socket is starting" until it is done. The dashboard user and password are printed once in the log of the `socket` service and kept in `/opt/socket/.env`. To choose them yourself, set `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD` in the project's variables before the first deploy.

| Variable (all optional) | Meaning |
| --- | --- |
| `SOCKET_PUBLIC_URL` | The address people reach Socket at, such as `https://api.example.com` |
| `SOCKET_STUDIO_VERSION` | A version such as `1.2.3` keeps the server on that release. Empty follows the newest release |
| `SOCKET_INSTALL_DIR` | The folder on the server that holds the install. Default `/opt/socket` |
| any setting of `.env.example` | For example `SMTP_HOST` or `OPENAI_API_KEY`. Applied on every deploy |

**What a redeploy does.** It starts the small service again, which finds the install as it was. The database, uploaded files, keys and settings belong to the install in `/opt/socket` and its Docker volumes, not to the OpenShip project, so a redeploy, a restart, or deleting and re-creating the project in OpenShip removes none of them. A redeploy after a new Socket release updates the install the same way **Settings → Updates** does: backup first, and back to the version before if the new one does not start. Keys are written once and never changed afterwards, also when a variable in OpenShip says otherwise.

Deleting the project in OpenShip leaves Socket running. To stop it, run `docker compose stop` in `/opt/socket` on the server.
