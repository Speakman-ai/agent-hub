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
  use_ecs_optimized_ami = false
  public_fqdn           = "hub.example.com"
  agent_hub_image_uri   = "public.ecr.aws/example/agent-hub:main"
  enable_ssh_ingress    = false
  # Any value: the default has no address to fall back to without a load balancer.
  agent_hub_allowed_origins = "https://hub.example.com"
}

run "off_by_default" {
  command = plan

  assert {
    condition = (
      length(module.production_pool) == 0
      && length(aws_secretsmanager_secret.production_pool_token) == 0
      && length(random_password.production_pool_token) == 0
      && length(aws_iam_role_policy.hub_production_pool) == 0
      && length(data.aws_ec2_instance_type.production_pool) == 0
    )
    error_message = "The pool must create nothing while enable_production_pool is false."
  }
  assert {
    condition     = length(local.production_pool_hub_env) == 0
    error_message = "The Hub must get no pool settings while the pool is off."
  }
}

run "on" {
  command = plan
  variables {
    enable_production_pool = true
  }

  assert {
    condition     = length(module.production_pool) == 1 && length(aws_iam_role_policy.hub_production_pool) == 1
    error_message = "The pool was not planned."
  }
  assert {
    condition = (
      local.production_pool_host_cpus == 3.5
      && local.production_pool_host_memory_mib == 6676
      && local.production_pool_host_disk_gib == 100
    )
    error_message = "The room a host offers apps changed."
  }
}
