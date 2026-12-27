# Terraform on Socket

Socket answers [Supabase's own Terraform provider](https://registry.terraform.io/providers/supabase/supabase/latest),
so the same files work with your server: create projects and API keys, and keep the settings of
Auth, the Data API and storage in Git. OpenTofu works the same way.

Checked with Terraform 1.14 and version 1 of the provider, built from its source.

## Set up

1. In the dashboard, open **Account, Access Tokens** and make a token with the access
   **Manage projects**, for all projects. It runs no SQL. It can delete projects and read their
   secret keys, so keep it as you keep a password.
2. Put it into the environment where Terraform runs, never into a file:

   ```bash
   export SUPABASE_ACCESS_TOKEN=sbp_...
   ```

3. Point the provider at your server. Without `endpoint` it would work on Supabase's hosted
   service.

   ```hcl
   terraform {
     required_providers {
       supabase = {
         source  = "supabase/supabase"
         version = "~> 1.0"
       }
     }
   }

   provider "supabase" {
     endpoint = "https://socket.example.com"
   }
   ```

## Create a project

```hcl
variable "database_password" {
  type      = string
  sensitive = true
}

resource "supabase_project" "shop" {
  organization_id   = "default-org-slug" # the last part of the organization's address
  name              = "shop"
  region            = "us-east-1"
  database_password = var.database_password
}

resource "supabase_apikey" "server" {
  project_ref = supabase_project.shop.id
  name        = "server"
  type        = "secret"
}
```

- `region` is a label. Every project runs on your server, whatever it says, and the provider only
  takes region codes of Supabase's list.
- `database_password` needs at least 16 characters: letters, digits, `.`, `_` and `-`. It cannot
  be changed later through Terraform.
- Leave `instance_size` out. Projects share the server.
- Destroying a project stops it at once. Its data stays on the server for 7 days.

## Settings

```hcl
resource "supabase_settings" "shop" {
  project_ref = supabase_project.shop.id

  api = jsonencode({
    db_schema            = "public,storage,graphql_public"
    db_extra_search_path = "public,extensions"
    max_rows             = 1000
  })

  auth = jsonencode({
    site_url = "https://shop.example.com"
  })
}
```

Only what you write is changed. A setting saved here shows in the dashboard and the other way
round. The storage settings can be changed on the first project only.

## Take over a project that exists

```bash
terraform import supabase_project.shop <ID>
```

The ID is the one in `GET /v1/projects`, twenty letters, or the ID in the dashboard's address.
Projects made in the dashboard have no region code, and Terraform does not know their password.
**Without the block below Terraform would plan to replace the project, which deletes it and makes
an empty one.** Read the plan before you apply it.

```hcl
resource "supabase_project" "shop" {
  organization_id   = "default-org-slug"
  name              = "shop"
  region            = "us-east-1"
  database_password = "kept-as-it-is"

  lifecycle {
    ignore_changes  = [region, database_password]
    prevent_destroy = true
  }
}
```

The first project of a server cannot be deleted by Terraform at all.

A project that Terraform deletes is stopped at once. Its data stays on the server for 7 days and is
then erased, the same as after deleting it in the dashboard.

## What is refused

These answer with a message instead of pretending:

| In Terraform | On Socket |
| --- | --- |
| `supabase_edge_function`, `supabase_edge_function_secrets` | Not available through this API |
| `supabase_branch` | Not available through this API |
| `supabase_third_party_auth` | Not available through this API |
| `database`, `network`, `ssl_enforcement` in `supabase_settings` | Socket has no such settings behind this API |
| `instance_size` other than `nano` | Projects share the server |
| A new `database_password` for a project that exists | Leave it as it was |
| Catalog and vector buckets in `storage` | Not available through this API |

Which routes there are, and what each one needs, is in [supabase-cli.md](supabase-cli.md#the-management-api).
