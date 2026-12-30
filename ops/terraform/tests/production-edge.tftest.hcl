# terraform init -backend=false && terraform test
# Plans the whole stack against mocked providers: no account, no credentials.

mock_provider "aws" {
  mock_data "aws_ec2_instance_type" {
    defaults = {
      default_vcpus = 4
      memory_size   = 8192
    }
  }
}
mock_provider "aws" {
  alias = "ecr_public"
}
mock_provider "aws" {
  alias = "root_dns"
}

variables {
  use_ecs_optimized_ami     = false
  public_fqdn               = "hub.example.com"
  agent_hub_image_uri       = "public.ecr.aws/example/agent-hub:main"
  enable_ssh_ingress        = false
  agent_hub_allowed_origins = "https://hub.example.com"
}

run "off_by_default" {
  command = plan

  assert {
    condition = (
      length(module.production_edge) == 0
      && length(aws_secretsmanager_secret.production_edge_token) == 0
      && length(random_password.production_edge_token) == 0
      && length(aws_vpc_ipv6_cidr_block_association.production_edge) == 0
      && length(aws_vpc_security_group_ingress_rule.production_edge_to_apps) == 0
      && length(aws_network_acl_rule.production_edge_to_apps) == 0
      && length(aws_network_acl_rule.production_edge_app_replies) == 0
      && length(local.production_edge_hub_env) == 0
      && output.production_edge_addresses == null
    )
    error_message = "The edge must create nothing while enable_production_edge is false."
  }
}

run "the_pool_alone_opens_nothing" {
  command = plan
  variables {
    enable_production_pool = true
  }

  assert {
    condition = (
      length(aws_vpc_security_group_ingress_rule.production_edge_to_apps) == 0
      && length(aws_network_acl_rule.production_edge_to_apps) == 0
    )
    error_message = "The pool must stay closed without the edge."
  }
}

run "on" {
  command = plan
  variables {
    enable_production_pool     = true
    enable_production_edge     = true
    production_edge_apps_base  = "example-apps.com"
    production_edge_zone_id    = "Z123"
    production_edge_image_uri  = "public.ecr.aws/example/agent-hub-edge:abc1234"
    production_edge_acme_email = "ops@example.com"
  }

  assert {
    condition = (
      length(module.production_edge) == 1
      && length(aws_vpc_security_group_ingress_rule.production_edge_to_apps) == 1
      && length(aws_network_acl_rule.production_edge_to_apps) == 1
    )
    error_message = "The edge was not planned."
  }
}

run "refuses_the_hubs_domain" {
  command = plan
  variables {
    enable_production_pool     = true
    enable_production_edge     = true
    production_edge_apps_base  = "apps.hub.example.com"
    production_edge_zone_id    = "Z123"
    production_edge_image_uri  = "public.ecr.aws/example/agent-hub-edge:abc1234"
    production_edge_acme_email = "ops@example.com"
  }

  assert {
    condition     = !local.production_edge_base_is_separate
    error_message = "A part of the Hub's domain must not pass for a domain of its own."
  }
  expect_failures = [random_password.production_edge_token]
}
