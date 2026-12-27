# Several servers as one Socket

Socket can run on more than one server. One is the **main server**: it has the dashboard,
the sign-in and the list of everything. The others are **joined servers**, in any region,
on ARM or Intel/AMD.

This is being built in four steps. **Steps 1 and 2 are built.**

| Step | What you can do |
| --- | --- |
| 1. Join (built) | Join a server with one command. See every server's health, location, processor type, version and measured delay in one place. Joined servers follow the main server's version. |
| 2. Place (built) | Create a project on a chosen server, so its database, Auth, API and files run in that region. |
| 3. Read copy | Give a project's database a live copy on another server, with its real delay shown. |
| 4. Move and fail over | Move a project between servers. Switch to a copy, by hand, when a server is lost. |

## What "one Socket" means

- One dashboard and one sign-in for every server.
- More servers hold more projects, and each project can run close to its users.
- A lost server does not take the other servers' projects with it.

What it does not mean: a PostgreSQL database has one place where writes happen. Writes to
one project do not spread across regions, and two servers do not make one project faster.
A copy in another region is a little behind the writer. Socket never switches a database's
writer by itself, because a wrong guess loses data.

## Join a server

You need a second machine with Docker and a way out to the internet. No port has to be
opened on it.

1. In the dashboard open **Settings → Servers** and choose **Add server**.
2. Give it a name, and where it is if you want it on the map.
3. Check the address of this server. It must be the address your apps use to reach Socket,
   not `localhost`.
4. Copy the command and run it on the new server. It works once and for 30 minutes.

The server appears as connected within a few seconds.

To remove a server, use the bin on its card, then run `docker rm -f socket-node` on that
server. Its key stops working the moment you remove it.

If a server shows **Out of contact**, it reconnects by itself when it can reach the main
server again. **Connect again** gives a new command for a server that lost its volume.

## Put a project on a joined server

When at least one joined server is connected, **New project** shows a **Server** choice.
Pick the server and create the project as usual. Its database, Auth, Data API and files
then run on that server, in its own volumes there, and the project shows that server's
location. Settings → Servers lists the projects on each server.

You use the project exactly like any other: the same dashboard, the same API address
(`https://<your Socket>/projects/<project ID>`), the same keys.

What to know before you rely on it:

- **Requests still enter at the main server.** The main server forwards each request
  through the link to the joined server. The data lives in the other region, but a user
  next to the joined server is not yet served from there directly, and every request pays
  the delay between the two servers. Large files pass through the main server too.
- **If the joined server is out of contact, its projects are unreachable** until it is
  back. Projects on other servers are not affected. Nothing is lost: the data is on the
  joined server's disk.
- **If the main server is down, every project is unreachable from outside**, also those
  on joined servers.
- **A project cannot be moved** to another server yet (step 4).
- **Backups** of such a project are taken by the main server through the link and stored
  on the main server, like other backups. `restore-backup.sh --project` works only for
  projects on the main server; it says so and changes nothing otherwise.
- **Realtime, AI features and custom email templates** are available only for projects on
  the main server for now.
- A server that runs a project cannot be removed. Delete the project first. A deleted
  project's data is kept for 7 days, and the server has to stay for that time.
- On the joined server the containers are named `socket-<project ID>-db`, `-auth`,
  `-rest` and `-storage`, on a Docker network `socket-projects`. `SOCKET_MAX_PROJECTS` on
  the joined server (default 5) limits how many it accepts.

### How a joined server is kept from running anything else

The main server sends the joined server a description of the four containers. The agent
does not trust it. It accepts only a fixed list of fields, only images from Socket's own
list (`SOCKET_NODE_IMAGES` to change it), only volumes that carry that project's ID, and
it decides the network, the names and the limits itself. A description that asks for a
folder of the machine, Docker's socket, extra privileges, a published port or anything
not on the list is refused whole. Connections to a project reach only the four services
of a project that exists on that server.

The containers it starts get a memory limit, a limit on processes, and only the few
privileges these services need to start. They are not a full barrier: someone who took
over the main server could still run a container from the allowed images with settings of
their choice on the joined server, and that container can reach what the joined server's
network lets it reach, including a hosting company's metadata address (`169.254.169.254`).
If that matters to you, block that address for containers with a firewall rule on the
joined server. All projects on one joined server share one Docker network, as they do on
the main server.

A deleted project's containers are removed at once. Its volumes stay on the joined server
for 7 days, then the main server tells the joined server to delete them. If the joined
server is out of contact at that time, they are deleted when it is back.

On the main server, a small stand-in container (`socket-<project ID>-relay`) answers
under the project's service names and passes each connection to the cluster service,
which sends it through the protected link. It proves itself with a token that is valid
for that one project on that one server and cannot be worked out from the database.
The project's keys and passwords travel only inside the link.

## How the link is protected

- The joined server calls the main server at its normal address, path `/socket-link/v1`.
  The main server never has to reach in.
- Inside that connection runs a second layer of encryption (TLS with a key only these two
  servers hold, and a fresh key exchange per connection). The link stays private on plain
  HTTP and behind a proxy or CDN.
- Each server has its own key. Keys are derived from a master secret that lives in the
  `socket-cluster` Docker volume. They are not in the database.
- A joined server answers two requests: report health, and move to a version number. It
  never runs text it is sent as a command, and it only ever pulls the image it already runs.
- The service that accepts links has no access to Docker and none to the database. The
  dashboard talks to it with a random token of its own, kept in a small volume, and not
  with anything that can be read from the database.
- A joined server does not move back to an older version when asked. Going back is done
  by hand on that server.

Good to know:

- The join command, with its token, stays in the new server's shell history and in
  `docker inspect socket-node`. The token is spent the first time it is used and runs out
  after 30 minutes, so what stays behind opens nothing.
- An update names a version number, not the exact content of an image. The joined server
  trusts the image registry for that, as the main server does.

What stays true: the main server directs the joined servers, and the agent on a joined
server holds Docker's socket. Whoever takes over the main server controls the joined
servers. Protect the dashboard login accordingly.

## Updates, redeploys and backups

- Update the main server as usual (Settings → Updates). Joined servers then move to the
  same version by themselves. If one cannot, its card says why.
- The `socket-cluster` volume has a fixed name, so a redeploy keeps the server list. If
  that volume is lost, every server has to join again.
- A joined server is one container (`socket-node`) and one volume (`socket-node`), outside
  Dokploy, Coolify or OpenShip.

## Settings

| Setting | Where | Meaning |
| --- | --- | --- |
| `SOCKET_CLUSTER_VOLUME` | main server `.env` | Name of the volume with the keys and the server list. Default `socket-cluster`. |
| `SOCKET_SERVER_LOCATION`, `SOCKET_SERVER_COORDINATES` | main server `.env` | Where the main server is, for its card and the map. |
| `SOCKET_HUB` | joined server, set by the command | The main server's address. |
| `SOCKET_JOIN_TOKEN` | joined server, set by the command | Used once, to join. |
| `SOCKET_MAX_PROJECTS` | joined server | Most projects it accepts. Default 5. |
| `SOCKET_NODE_IMAGES` | joined server | Image names it may run, separated by commas. Default: Socket's own four. |

## The older compute worker

`gateways/compute/socket-worker.sh` is a separate, older feature: a task runner for hosts
without Docker. It runs shell commands sent from the dashboard. It is not used for joined
servers.
