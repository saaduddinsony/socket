# Secret headers in workflow blocks

A request block (**API call** or **general API**) and a **response** block can carry headers, and a
header often holds a secret: an `Authorization` bearer token, an API key, a cookie. Socket stores
those secret header values **encrypted, off the graph**. The workflow's graph, its snapshots, its
diffs, its run logs and its exports carry only the header's name and a placeholder — never the value.

You enter the value once. From then on the editor shows the header as **set** rather than showing the
value again. Leave it as set to keep it; type a new value to replace it.

## What is treated as a secret

Only a **typed** value is sealed. Two kinds of header stay visible in the graph, because neither
holds a secret of its own:

- A header that is only a **reference** to another block's output, such as
  `Authorization: Bearer <Start.token>`. The real value arrives at run time from the block it names.
- A header whose name is never a credential, such as `Content-Type` or `Accept`.

A header that mixes a reference with typed text has its typed part sealed and its reference kept, so
the editor still shows the reference.

## Re-entering a header

A sealed value is bound to the block's **address** (the scheme, host and port of its URL or
endpoint) at the time you entered it. If that address changes — you point the block at a different
host, or restore an older encryption key — the stored value no longer matches, and the block will
**not** send it. The editor marks the header **Re-enter this header** at the block, and a run fails
closed on that block until you type the value in again. Nothing is sent to the new address with the
old secret, and the placeholder is never sent as if it were the value.

If a block's **address is itself a reference** (for example `https://<Start.host>/v1`, where the host
comes from another block), the editor notes that the header **follows the address**: the secret is
sent to whatever address that reference resolves to when the workflow runs. Point such a block only
at references you trust.

## A code block can still expose a secret it is handed

Socket keeps a secret out of a run's stored output by matching the stored value and removing it. That
match is on the value **as stored**. A **code block** that receives a secret and passes it on in a
**different form** — re-encoded, sliced, wrapped in other text — produces a value Socket cannot match,
so that transformed value can land in the run's results. Do not have a code block re-emit a secret it
was given.

How widely a value is hidden depends on what it is:

- A **long, random** key is treated as distinctive and removed wherever it appears in a run's output.
- A **short or ordinary** value is removed only where it sits under its own header name, because
  removing it everywhere would blank out ordinary data that happens to share those characters.

## After a roll-back

If you roll a project back to an **older app or graph version**, that older build does not know how to
read a sealed header: it would send the placeholder, which the endpoint rejects. No real secret
leaks. Re-enter the header in the rolled-back version, and calls that carry it work again.

## Removing a block

A block removed from a graph keeps its stored secret for a short while so an **undo** can bring the
block back with its header intact. The stored secret is cleared when you save the block with its
secret headers removed or made visible.
