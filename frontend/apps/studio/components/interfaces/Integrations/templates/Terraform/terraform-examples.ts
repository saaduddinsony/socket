export const providerExample = (origin: string) => `terraform {
  required_providers {
    supabase = {
      source  = "supabase/supabase"
      version = "~> 1.0"
    }
  }
}

provider "supabase" {
  endpoint = "${origin}"
}`

export const projectExample = (organization: string) => `variable "database_password" {
  type      = string
  sensitive = true
}

resource "supabase_project" "shop" {
  organization_id   = "${organization}"
  name              = "shop"
  region            = "us-east-1"
  database_password = var.database_password
}`

export const settingsExample = (ref: string) => `resource "supabase_settings" "main" {
  project_ref = "${ref}"

  api = jsonencode({
    db_schema            = "public,storage,graphql_public"
    db_extra_search_path = "public,extensions"
    max_rows             = 1000
  })

  auth = jsonencode({
    site_url = "https://app.example.com"
  })
}`
