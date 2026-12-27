# Stripe data in your project

The Stripe Sync Engine copies your Stripe account (customers, subscriptions, invoices, payments
and the rest) into tables in the project's own database and keeps them current. It is the same
[engine](https://github.com/stripe/sync-engine) Supabase uses, so the `stripe` schema has the same
tables.

Install it under **Integrations, Stripe Sync Engine**. Nothing runs until you do.

## The key

Best is a [restricted key](https://docs.stripe.com/keys/restricted-api-keys) made for this:
**write** for Webhook Endpoints, **read** for everything else. A key for test data copies test
data.

The key and the webhook's signing secret are kept in a file in Studio's own volume, readable by
Studio only. They are in no table, so neither SQL nor an access token can read them, and in no
backup. After a restore on another server the page asks for the key again. The tables are in the
backup like all others.

## How it stays current

- Socket adds one webhook to your Stripe account. Stripe sends each change to
  `https://<your server>/socket/v1/stripe/webhook`, or
  `https://<your server>/projects/<ID>/socket/v1/stripe/webhook` for the other projects. A message
  without Stripe's valid signature changes nothing.
- For each message Socket reads the object from Stripe again and saves what it finds, so the order
  of the messages does not matter. That is one request to Stripe per message.
- Everything is copied again once a day, for messages that got lost. **Copy now** does it at once.
- Stripe needs a public `https://` address (`API_EXTERNAL_URL` in `.env`). Without one there is no
  webhook, the page says so, and everything is copied again every 6 hours.

Studio does this work itself, with at most 10 requests a second. There is no extra container, no
queue and no function, and it uses no extension that Socket does not have already.

## Using the tables

```sql
select c.email, s.status
from stripe.subscriptions s
join stripe.customers c on c.id = s.customer
where s.status = 'active';
```

The `stripe` schema is not served by the Data API. Do not add it to the exposed schemas: it
holds your customers' data, and its tables have no policies. Offer what an app needs through a
view or a function of yours. The tables are a copy: a change made there never reaches Stripe and is
overwritten.

A new project's database may already have a schema named `stripe` that something else made. Socket
then refuses to install and touches nothing.

Uninstalling removes the webhook at Stripe, the key on this server and the `stripe` schema with
its tables, along with views and foreign keys that use them.

When you delete a project, its data and its Stripe connection stay on the server for 7 days. Then
both are erased, and the webhook at Stripe with them. Uninstall first if it should stop at once.
