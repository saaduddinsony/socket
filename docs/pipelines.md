# Data pipelines

A pipeline sends the changes in your tables to another place, moments after they happen:
another **Postgres**, **ClickHouse**, or an **HTTP address** of your own. It first copies the
rows that are there, then follows every insert, update, delete and truncate.

Open **Database**, then **Pipelines** in a project.

## What to know before you start

- **A table needs a primary key.** Without one, a changed row cannot be found again. Tables
  that cannot be sent are in the list with the reason.
- **Do not take the primary key off a table that is in a pipeline.** Postgres then refuses
  updates and deletes on that table until the key is back or the table is out of the pipeline.
- **A change can arrive twice, and never goes missing.** After a restart or a lost connection
  the pipeline sends the last changes again. In Postgres and ClickHouse you do not notice. An
  HTTP receiver should look at the `id` of each change.
- **Generated columns are not sent**, and new or dropped columns are followed once the table
  next changes. A dropped column stays at the destination.
- **A database has room for about three pipelines.** Put the tables that go to one place in
  one pipeline.

## The disk limit

While a destination is away, or a pipeline is paused, your database keeps the changes on its
own disk. Each pipeline has a limit for this. Past it, or when the disk of the server is
almost full, the changes are let go, the pipeline stops, and **Start over** copies its tables
again. Your own data is never touched.

The limit is checked once a minute, so a very busy database can go a little over it.

A pipeline that cannot send for five minutes, or that stopped, is in the **Issues** list of the
dashboard, and in the alerts if you turned them on. The reason is on the Pipelines page and not
in the alert, because an error of a database can hold values of your rows.

## Postgres

Each table is made in the schema you pick, with the same columns and primary key. Tables
outside `public` get their schema in front of the name: `shop.orders` becomes `shop_orders`.
Types that do not come with Postgres itself, such as enums and `vector`, arrive as text.

The user needs the right to make tables there. A pipeline never writes to a table that it did
not make: when the name is taken, it says so and waits.

## ClickHouse

Needs ClickHouse 23.2 or newer, reached over its HTTP interface. Per table you get:

- `orders`: every version of each row, with `_socket_version` and `_socket_deleted`. ClickHouse
  merges older versions away in the background.
- `orders_current`: a view with one line per row as it is now, without the deleted ones. Use
  this one in reports.

`numeric` without a fixed size, `json`, arrays and types that ClickHouse does not have arrive as
text. Dates that are `infinity` become empty.

## HTTP address

Your address gets `POST` requests with up to 500 changes, in the order they were made:

```json
{
  "pipeline": { "id": "7e8b2a34-…", "name": "Reports" },
  "project": "default",
  "changes": [
    {
      "id": "0/1A2B3C8:0",
      "op": "update",
      "schema": "public",
      "table": "orders",
      "committed_at": "2026-12-27T09:30:00.123Z",
      "key": { "id": "42" },
      "row": { "id": "42", "status": "paid", "total": "19.90" }
    }
  ]
}
```

- `op` is `copy` (a row that was there before the start), `insert`, `update`, `delete` or
  `truncate`. A `delete` has only a `key`, a `truncate` has neither.
- `key` is the primary key before the change. It differs from the one in `row` when the key
  itself was changed.
- `bigint`, `numeric` and dates are text, so that nothing is rounded.
- `not_sent` lists large values that the update did not touch and that could not be looked up
  because the row is gone by now.
- Answer with any 2xx status once you have the changes. Anything else is sent again, first after
  a second, then less often, until it works. Redirects are not followed.
- **Test the connection**, and starting a pipeline, send one request with no changes in it.
- After **Start over**, or when the first copy of a table was interrupted, its rows are sent
  again as `copy`.

When you give a signing secret, each request has a header
`X-Socket-Signature: t=<seconds>,v1=<signature>`. The signature is the HMAC-SHA256 of
`<seconds>.<body>` with your secret, in hexadecimal. In Node:

```js
const [t, v1] = header.split(',').map((part) => part.split('=')[1])
const wanted = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')
const isReal =
  v1.length === wanted.length && crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(wanted))
```

Also check that `t` is only a few minutes old.

## Destinations inside your own network

Pipelines only send to public addresses unless you allow more. For a database in the same
private network as your server, add this to `.env` and run `docker compose up -d`:

```
SOCKET_PIPELINES_PRIVATE_ADDRESSES=on
```

The server itself (`localhost`) stays out of reach, and so does Socket's own network for
ClickHouse and HTTP destinations, because services that ask for no password stand there.

## Backups, updates and pausing

- An update of Socket or a restart of the server needs nothing from you. Pipelines go on where
  they were.
- After restoring a backup of a project, its pipelines stop and ask to start over, because the
  changes since the backup are not in the restored database. The same goes for moving a project to
  a newer Postgres, and for going back.
- Passwords and keys of destinations are kept encrypted with `PG_META_CRYPTO_KEY` from `.env`.
  With another key, for example after moving to a new server, a pipeline asks for them again.
- Deleting a pipeline leaves what it sent at the destination.
