# Networks of projects

By default the containers of every project are on the Docker networks of the Socket stack.
With one setting each project gets networks of its own instead:

```
SOCKET_PROJECT_NETWORKS=own
```

Run `docker compose up -d` after the change. New projects start on their own networks.
Projects that are there already move over while they run, one after the other. In the
seconds of its move a project may leave a request unanswered.

A project has three networks:

| Network | On it |
| --- | --- |
| `socket-<project>-network` | its database, Auth, Data API, Storage, pooler and read copies |
| `socket-<project>-functions-net` | its functions service |
| `socket-<project>-images-net` | its image resizer and its Storage, without a way out |

Socket's gateway, Studio, its table service, Realtime and the link to joined servers are on
the first one as well, because they have work in every project. The gateway is on the second.
Nothing else of Socket is on them, and no container of another project.

The networks take their addresses from `SOCKET_PROJECT_ADDRESSES`, `10.213.0.0/16` unless
you set another range. That is enough for some 680 projects. Choose another one if your
server's own network or a VPN already uses it. A range that another Docker network has is
passed over.

With `own`, Socket also asks the server's firewall to keep containers from the addresses
`169.254.0.0/16`, at which cloud providers tell a server about itself. Where that does not
work, one line in the log of `default-provisioner` says so; add the rule to the server's
firewall by hand.

**Going back**: a project that has its own networks keeps them when the setting is taken out.
It goes on working, and new projects are then made on the stack's networks.

**Joined servers** have the same setting. The command that the dashboard gives you for a new
server carries the main server's choice. For a server that joined before, start its
`socket-node` container again with `-e SOCKET_PROJECT_NETWORKS=own`.
