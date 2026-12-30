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
      length(module.production_mail) == 0
      && length(aws_sesv2_email_identity.production_mail) == 0
      && length(aws_route53_record.production_mail_dkim) == 0
      && length(aws_route53_record.production_mail_bounces) == 0
      && length(aws_route53_record.production_mail_dmarc) == 0
      && length(random_password.production_mail_token) == 0
      && length(aws_vpc_security_group_egress_rule.production_edge_to_mail) == 0
      && length(aws_network_acl_rule.production_edge_to_mail) == 0
      && length(local.production_mail_hub_env) == 0
      && length(local.production_mail_destinations) == 0
    )
    error_message = "Email must create nothing and open nothing while enable_production_mail is false."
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
    enable_production_mail     = true
    production_mail_image_uri  = "public.ecr.aws/example/agent-hub-mail-relay:abc1234"
  }

  assert {
    condition = (
      length(module.production_mail) == 1
      && module.production_mail[0].address == "10.0.161.10"
      && local.production_mail_destinations[0].cidr == "10.0.161.10/32"
      && local.production_mail_destinations[0].port == 8025
      && length(aws_network_acl_rule.production_edge_to_mail) == 1
    )
    error_message = "The mail relay was not planned."
  }
  assert {
    condition = (
      length(aws_route53_record.production_mail_dkim) == 3
      && aws_route53_record.production_mail_bounces["MX"].name == "bounces.example-apps.com"
      && aws_route53_record.production_mail_dmarc[0].name == "_dmarc.example-apps.com"
    )
    error_message = "The sender records of the apps base were not planned."
  }
}

run "refuses_to_work_without_the_edge" {
  command = plan
  variables {
    production_edge_apps_base = "example-apps.com"
    production_edge_zone_id   = "Z123"
    enable_production_mail    = true
    production_mail_image_uri = "public.ecr.aws/example/agent-hub-mail-relay:abc1234"
  }

  expect_failures = [random_password.production_mail_token]
}
