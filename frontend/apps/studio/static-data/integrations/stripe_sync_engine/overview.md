[Stripe](https://stripe.com/) handles payments and subscriptions.

The Stripe Sync Engine copies customers, subscriptions, invoices, payments and the rest of your Stripe account into tables in this project's database, and keeps them current. You query them with SQL and join them with your own tables. Apart from adding its webhook it only reads: a change you make in these tables never reaches Stripe.
