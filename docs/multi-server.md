# Several servers as one Socket

Socket can run on more than one server. One is the **main server**: it has the dashboard,
the sign-in and the list of everything. The others are **joined servers**, in any region,
on ARM or Intel/AMD.

This is being built in four steps. **Steps 1, 2 and 3 are built.**

| Step | What you can do |
| --- | --- |
| 1. Join (built) | Join a server with one command. See every server's health, location, processor type, version and measured delay in one place. Joined servers follow the main server's version. |
| 2. Place (built) | Create a project on a chosen server, so its database, Auth, API and files run in that region. |
| 3. Read copy (built) | Give a project's database a live copy, on the same server or another one, with an address of its own and its real delay shown. |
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
  on the main server, like other backups, with the uploaded files in them. A backup can be
  restored **into a new project** on the main server from **Database → Backups**. Restoring
  over the project itself, going back to a chosen minute, and `restore-backup.sh --project`
  work only for projects on the main server. Socket says so and changes nothing otherwise.
- **The connection pooler** of such a project runs on the main server, so an app connects
  to it there and each query pays the delay to the joined server.
- **Realtime, image resizing, server functions, AI features, analytics buckets and custom
  email templates** are available only for projects on the main server for now. Vector
  buckets and old versions of files work.
- **Its services keep the versions they were made with** when Socket is updated. "Update
  services" is for projects on the main server for now.
- **A branch** of such a project is made on the main server.
- **Logs**: the Logs page of such a project has the API gateway's lines. What its database,
  Auth, Data API and Storage wrote stays on the joined server
  (`docker logs socket-<project>-<service>`). The page says so.
- **Issues** tells you when a joined server has been out of contact for five minutes, and
  sends an alert if you set alerts up.
- A server that runs a project cannot be removed. Delete the project first. A deleted
  project's data is kept for 7 days, and the server has to stay for that time.
- On the joined server the containers are named `socket-<project ID>-db`, `-auth`,
  `-rest` and `-storage`, on a Docker network `socket-projects`, or each project on a network
  of its own (`SOCKET_PROJECT_NETWORKS`). `SOCKET_MAX_PROJECTS` on
  the joined server (default 5) limits how many projects and read copies it accepts.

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

## Read copies

A read copy is a second, live copy of a project's database that apps can only read from. Use
one to keep heavy reports away from the main database, or to hold the data in a second place.
It is PostgreSQL's own streaming replication. Nothing runs until you make one.

Open the project's **Database → Read copies** and choose a server. A copy is two containers,
a database and its Data API (about 90 MB of memory together for a small project), and needs
as much disk as the database itself. A project can have two copies.

| | On the main server | On a joined server |
| --- | --- | --- |
| Copy of the first project | yes | no |
| Copy of a project on the main server | yes | yes |
| Copy of a project on a joined server | yes | yes, on the same one or another |

The first project's database also holds Socket's own records, so it never leaves the main
server, not even as a copy.

### Read from it

The page shows the copy's address, `https://<your Socket>/projects/<copy ID>/rest/v1`. It
takes the project's own keys, and the same row level security rules apply. It only reads:
writing is refused. Auth, files, Realtime and GraphQL stay with the project's own address, and
secrets in Vault cannot be read from a copy. Requests to a copy enter at the main server, as
all requests do. The page also shows a database address, for containers on the copy's server.

A copy is a little behind. Read what a person has just saved from the project's own address.
A new table or column can be asked for at the copy about a minute after it was made.

### How far behind it is

The page shows one of these:

- **Up to date**: the copy had everything the database had when it was asked.
- **At most 3 seconds behind**: an upper limit. The true delay can be lower and is never
  shown as smaller than it is.

### It cannot fill the main database's disk

While a copy is away, the main database has to keep the changes the copy has not had yet.
That is limited:

- To **1 GB** for each copy. Change it with `SOCKET_COPY_KEEP_MB` in `.env` (64 to 4096).
  Socket looks every minute, so a very busy database can pass the number a little.
- To less when the disk is nearly full: with under 2 GB free, a copy that holds back more
  than 64 MB is given up.
- PostgreSQL itself stops at 4 GB, also when nothing of Socket is running to look.

A copy that passes the limit is **given up**: the changes kept for it are deleted, its address
stops answering, and the page says so. The project goes on as before and loses nothing, because
a copy never holds data that the database does not have. Socket then makes the copy anew from
the start by itself, not more often than every six hours, or at once when you press
**Copy again**. An app that reads from a copy should use the project's own address when the
copy does not answer.

### What else to know

- A copy runs the same PostgreSQL image as the project. When an update changes that image,
  the copy is made anew by itself.
- Removing a copy frees what the main database kept for it. If its server is out of contact,
  its containers are deleted there when it is back.
- Pausing a project pauses its copies. Deleting a project deletes them.
- A copy is not a backup: what is deleted in the database is deleted in the copy a moment later.
- A copy cannot take over from a lost database yet (step 4).

### How a copy is kept from becoming a way in

- Copies sign in with a login that the PostgreSQL image reserves. A project's own SQL can
  neither change its password nor use it. The password is worked out from a secret that is in
  no database, and it is off while a project has no copy.
- The login is let in from the containers' own networks only, and no port is published.
- A copy on a joined server never calls the main server's database. The main server keeps a
  connection waiting inside the protected link, lets only that copy's own replication through,
  and ends the connection at anything else. It never sends the first project's data.
- A server that holds a copy holds all data of that project. Join only servers you trust.

## How the link is protected

- The joined server calls the main server at its normal address, path `/socket-link/v1`.
  The main server never has to reach in.
- Inside that connection runs a second layer of encryption (TLS with a key only these two
  servers hold, and a fresh key exchange per connection). The link stays private on plain
  HTTP and behind a proxy or CDN.
- Each server has its own key. Keys are derived from a master secret that lives in the
  `socket-cluster` Docker volume. They are not in the database.
- A joined server answers a short list of requests: report health, move to a version number,
  and make, start, stop or delete the containers of projects and read copies, each checked as
  described above. It never runs text it is sent as a command, and to update itself it only
  ever pulls the image it already runs.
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
| `SOCKET_COPY_KEEP_MB` | main server `.env` | How many MB of changes a database keeps for a read copy that is behind. Default 1024, from 64 to 4096. |
| `SOCKET_HUB` | joined server, set by the command | The main server's address. |
| `SOCKET_JOIN_TOKEN` | joined server, set by the command | Used once, to join. |
| `SOCKET_MAX_PROJECTS` | joined server | Most projects and read copies it accepts. Default 5. |
| `SOCKET_PROJECT_NETWORKS` | both | `own` gives each project a network of its own, so that projects do not reach each other. The join command carries the main server's choice. A joined server that says nothing keeps one network for all. |
| `SOCKET_PROJECT_ADDRESSES` | both | The addresses those networks take. Default `10.213.0.0/16`. |
| `SOCKET_NODE_IMAGES` | joined server | Image names it may run, separated by commas. Default: Socket's own four. |

## The older compute worker

`gateways/compute/socket-worker.sh` is a separate, older feature: a task runner for hosts
without Docker. It runs shell commands sent from the dashboard. It is not used for joined
servers.
