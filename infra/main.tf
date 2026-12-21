terraform {
  required_version = ">= 1.10"

  backend "s3" {}

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.30"
    }
  }
}

provider "cloudflare" {}

variable "cloudflare_account_id" {
  type = string
}

variable "token" {
  type      = string
  sensitive = true

  validation {
    condition     = length(var.token) >= 32 && can(regex("^\\S+$", var.token))
    error_message = "token must be at least 32 characters with no whitespace."
  }
}

variable "token_next" {
  type      = string
  sensitive = true
  default   = ""

  validation {
    condition     = var.token_next == "" || (length(var.token_next) >= 32 && can(regex("^\\S+$", var.token_next)))
    error_message = "token_next must be empty or at least 32 characters with no whitespace."
  }
}

locals {
  worker = "${path.module}/../worker/dist/index.js"

  bindings = [
    { name = "DB", type = "d1", id = cloudflare_d1_database.blanc_d1.id },
    { name = "TOKEN", type = "secret_text", text = var.token },
    { name = "TOKEN_NEXT", type = "secret_text", text = var.token_next },
    { name = "RELAY", type = "durable_object_namespace", class_name = "ChangeRelay" },
    { name = "RL_AUTH", type = "ratelimit", namespace_id = "6711", simple = { limit = 10, period = 60 } },
  ]
}

resource "cloudflare_d1_database" "blanc_d1" {
  account_id = var.cloudflare_account_id
  name       = "blanc-d1"
}

resource "cloudflare_workers_script" "blanc_d1" {
  account_id         = var.cloudflare_account_id
  script_name        = "blanc-d1"
  main_module        = "index.js"
  content_file       = local.worker
  content_sha256     = filesha256(local.worker)
  compatibility_date = "2025-09-01"

  bindings = [for binding in local.bindings : binding if binding.name != "TOKEN_NEXT" || nonsensitive(var.token_next != "")]

  # The change feed stores the last seq it relayed, so whenever the D1 database
  # is recreated its class is deleted and the feed moves to a class with a new
  # name and empty storage, as in worker/wrangler.jsonc.
  migrations = {
    old_tag            = "v1"
    new_tag            = "v2"
    deleted_classes    = ["ChangeFeed"]
    new_sqlite_classes = ["ChangeRelay"]
  }

  observability = {
    enabled            = true
    head_sampling_rate = 1
    logs = {
      enabled            = true
      head_sampling_rate = 1
      invocation_logs    = true
      persist            = true
    }
    traces = {
      enabled            = false
      head_sampling_rate = 1
      persist            = true
    }
  }
}

resource "cloudflare_workers_script_subdomain" "blanc_d1" {
  account_id       = var.cloudflare_account_id
  script_name      = cloudflare_workers_script.blanc_d1.script_name
  enabled          = true
  previews_enabled = false
}
