# Addresses that agents may ask

Agents and workflows can ask other services on the web. These requests go to public addresses
over `http` or `https` only:

- the web request tool of an agent, and tools of your own
- MCP servers
- hooks that call a web address
- the API block of a workflow
- imports from web addresses, with their pictures, sitemaps and redirects
- the address of a reranker, and `FIRECRAWL_API_BASE` in the AI settings

An address that leads somewhere else is refused, and the run says so. A name is checked by where it
leads, and so is every redirect. An answer may have up to 10 MB (1 MB for the web request tool, 50 MB
for a sitemap), and a request ends after 5 minutes (2 for the web request tool).

## A service inside your own network

If an agent has to reach a service in your private network (10.x, 172.16-31.x, 192.168.x, 100.64.x),
add this to `.env` and run `docker compose up -d`:

```
SOCKET_AGENT_PRIVATE_ADDRESSES=on
```

A project of its own takes it over with **Update services**.

> **Before you turn it on:** it counts for every agent and workflow of the server, and for whoever may
> talk to them. They can then also reach the ports that this server itself publishes, by its private
> address, and every other private network that it is connected to. Leave it off unless you
> need it, and let a firewall or a key protect what they should not use.

`localhost` and the Docker networks that Socket's own services are on stay closed.
A service of yours in a container therefore needs a network of its own and an address outside those
networks, or a public name.

A hook that calls a refused address does not hold a tool back: as with any hook that gets no
answer, the run goes on, and the run's history shows the hook as failed.
