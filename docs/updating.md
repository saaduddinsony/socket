# Updating Socket

How to move a self-hosted Socket server to a newer release, and what happens to your data.

> **Before the first update of a server installed before version 0.9.0 on Dokploy, or on any platform that clones the repository for each deployment: copy the uploaded files first.** Older versions kept them inside the code folder, and the platform empties that folder at the start of the deployment, before the new version can save them. Run this on the server, then redeploy. It only reads the running storage container:
>
> ```bash
> docker run --rm --volumes-from default-storage:ro -v socket-storage:/new --network none \
>   --entrypoint python3 supabase/storage-api:v1.33.0 \
>   -c "import shutil; shutil.copytree('/var/lib/storage', '/new', dirs_exist_ok=True)"
> ```
>
> This is needed once. From then on files are in the Docker volume `socket-storage` and a redeploy keeps them.

**From the dashboard.** Open **Settings → Updates** (or **Check for updates** in the account menu). Studio shows the installed version, the newest release and its notes. **Update** then:

1. backs up the database (the backup appears under Database → Backups),
2. downloads the release and checks its checksum,
3. saves the current `docker-compose.yml`, gateway file and `.env` in `.socket-update/`,
4. writes the new files, pulls the images and restarts the services,
5. waits until every service is healthy and the dashboard answers.

If the new version does not start, Socket goes back to the version it had: the saved files, the old images and, where the new Storage or Realtime had already changed their tables, those tables from the backup. Your database, uploaded files, keys and settings are not touched by an update. An update that would move data to another place is refused before anything changes.

The update is carried out by a short-lived container, so it also works when Studio itself is replaced. Under Dokploy and Coolify it keeps the domains and networks the platform added. Projects with their own stack keep the service versions they have until you press **Update services** under Project Settings > General > Services. That makes a backup first.

Studio looks for a new release every 6 hours by reading one file from this repository's releases. Nothing about your server is sent. Settings in `.env`:

| Setting | Meaning |
| --- | --- |
| `SOCKET_UPDATE_CHECK=false` | Do not look for releases |
| `SOCKET_UPDATE_REPO=owner/name` | Take releases from a fork |
| `SOCKET_UPDATE_MIRROR=https://…` | Take releases from your own server (for servers without access to GitHub) |

The Updates page arrived with version 0.9.0. A server on an older version needs one update by hand first.

**By hand.**

```bash
git fetch origin stable && git checkout stable && git pull
docker compose pull
docker compose up -d
```

**Which branch to deploy.** `stable` always points at the newest release, and its `docker-compose.yml` names the Studio image of that release. Deploy from `stable` (in Dokploy and Coolify: set the branch of the app to `stable`). `main` is where work lands between releases and can be ahead of the published image.

## What a redeploy keeps

| What you do on the platform | What happens to your data |
| --- | --- |
| Redeploy, also many times, also a deployment that fails | Kept. Database, users, uploaded files and backups are in Docker volumes, outside the code folder. |
| Change `.env` values and redeploy | Kept. (A changed `POSTGRES_PASSWORD` or `JWT_SECRET` does not change the database: the services then cannot sign in to it until you put the old value back.) |
| Replace a project's signing secret (Settings, JWT Keys), then update or redeploy | Kept. The new keys are not in `.env`; they are sealed next to the backups and win over it ([docs/signing-secret.md](https://github.com/saaduddinsony/socket/blob/stable/docs/signing-secret.md)). |
| Delete the app and set it up again, under any name, **without** deleting its volumes | Kept. Uploaded files are in a volume with a fixed name. The database volumes carry the app's name, so before the database starts the `install-guard` service looks for the older app's database and copies it into the new app, with its settings, backups and encryption key. The old volumes are only read, and stay on the server as a second copy until you remove them. Use the same `POSTGRES_PASSWORD`, `JWT_SECRET` and other secrets as before. |
| Delete the app **with** "also delete volumes", "Deploy with fresh volumes", `docker compose down -v`, `docker volume rm` or `docker system prune --volumes` | **Deleted for good.** These tell Docker to delete the data, and nothing inside Socket can stop Docker. Only a backup kept somewhere else helps. |

`install-guard` writes what it did to its log (`docker logs default-install-guard`). It stops the start, and says why, in two cases: the server holds more than one older Socket database (set `SOCKET_ADOPT_FROM` to the app to continue with), or the disk has no room for the copy. To start with an empty database on purpose, set `SOCKET_NEW_DATABASE=yes`. It needs to read `/var/lib/docker/volumes` on the server. With rootless Docker, or a Docker data folder in another place, set `SOCKET_DOCKER_VOLUMES_DIR` in `.env` to that folder's `volumes` directory, or the stack may not start; on a platform that does not run the compose file with Docker Compose on the server itself, it finds nothing and lets Socket start as before.

> **Note on Data Safety:** Never run `docker compose down -v` or `smoke-test.sh` against a production deployment — `smoke-test.sh` is **destructive** and wipes persistent Docker volumes.
