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
      length(aws_db_instance.production_database) == 0
      && length(aws_subnet.production_database) == 0
      && length(aws_security_group.production_database) == 0
      && length(aws_s3_bucket.production_database) == 0
      && length(aws_iam_role_policy.hub_production_database) == 0
    )
    error_message = "The database service must create nothing while enable_production_database is false."
  }
  assert {
    condition     = length(local.production_database_hub_env) == 0 && length(local.production_database_destinations) == 0
    error_message = "The Hub and the pool must know nothing of a database while it is off."
  }
}

run "the_pool_alone_reaches_nothing_private" {
  command = plan
  variables {
    enable_production_pool = true
  }

  assert {
    condition     = length(local.production_database_destinations) == 0 && length(aws_db_instance.production_database) == 0
    error_message = "Turning the pool on must not open or create a database."
  }
}

run "on" {
  command = plan
  variables {
    enable_production_pool     = true
    enable_production_database = true
  }

  assert {
    condition = (
      aws_db_instance.production_database[0].publicly_accessible == false
      && aws_db_instance.production_database[0].storage_encrypted
      && aws_db_instance.production_database[0].deletion_protection
      && aws_db_instance.production_database[0].backup_retention_period == 14
    )
    error_message = "The instance must be private, encrypted, protected from deletion and backed up."
  }
  assert {
    condition     = length(local.production_database_destinations) == 2
    error_message = "Apps must reach both subnets of the database, since a failover changes the zone."
  }
}

run "needs_the_pool" {
  command = plan
  variables {
    enable_production_database = true
    enable_production_pool     = false
  }
  expect_failures = [aws_db_instance.production_database]
}

run "last_backups_outlive_the_instance_backups" {
  command = plan
  variables {
    enable_production_pool                = true
    enable_production_database            = true
    production_database_retention_days    = 14
    production_database_final_backup_days = 13
  }
  expect_failures = [aws_db_instance.production_database]
}
