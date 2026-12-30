# Hosts for the public apps of self-running projects (modules/production-pool).
# Off by default: with enable_production_pool = false nothing here exists. With it
# on the pool starts empty, and the Hub starts no host until its owner also turns
# on the productionPoolEnabled setting.

locals {
  production_pool_name = "${var.project_name}-production-pool"

  # What a host offers apps: its size minus the system, Docker, the agent, and on
  # the disk the images.
  production_pool_host_cpus = var.enable_production_pool ? data.aws_ec2_instance_type.production_pool[0].default_vcpus - 0.5 : 0
  production_pool_host_memory_mib = (
    var.enable_production_pool ? floor(data.aws_ec2_instance_type.production_pool[0].memory_size * 0.94) - 1024 : 0
  )
  production_pool_host_disk_gib = var.production_pool_data_volume_size - var.production_pool_image_disk_size

  # Lines of the Hub's .env. The token matches hub_env_secret_key_regex, so the SSM
  # sync leaves it out and it reaches an existing Hub by hand, from Secrets Manager.
  production_pool_hub_env = var.enable_production_pool ? [
    "AGENT_HUB_PRODUCTION_POOL_ASG=${local.production_pool_name}",
    "AGENT_HUB_PRODUCTION_POOL_REGION=${var.aws_region}",
    "AGENT_HUB_PRODUCTION_POOL_MAX_HOSTS=${tostring(var.production_pool_max_hosts)}",
    "AGENT_HUB_PRODUCTION_POOL_HOST_CPUS=${tostring(local.production_pool_host_cpus)}",
    "AGENT_HUB_PRODUCTION_POOL_HOST_MEMORY_MIB=${tostring(local.production_pool_host_memory_mib)}",
    "AGENT_HUB_PRODUCTION_POOL_HOST_DISK_GIB=${tostring(local.production_pool_host_disk_gib)}",
    "AGENT_HUB_PRODUCTION_POOL_TOKEN=${random_password.production_pool_token[0].result}",
  ] : []
}

data "aws_ec2_instance_type" "production_pool" {
  count         = var.enable_production_pool ? 1 : 0
  instance_type = var.production_pool_instance_type
}

# Not the fleet token: with this one a host can register as a production host and
# as nothing else, so it can never take a CI job.
resource "random_password" "production_pool_token" {
  count   = var.enable_production_pool ? 1 : 0
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret" "production_pool_token" {
  count       = var.enable_production_pool ? 1 : 0
  name        = "agent-hub/${local.production_pool_name}-token"
  description = "Registration token of production app hosts."
  tags        = { Project = var.project_name }
}

resource "aws_secretsmanager_secret_version" "production_pool_token" {
  count         = var.enable_production_pool ? 1 : 0
  secret_id     = aws_secretsmanager_secret.production_pool_token[0].id
  secret_string = random_password.production_pool_token[0].result
}

module "production_pool" {
  count  = var.enable_production_pool ? 1 : 0
  source = "./modules/production-pool"

  name                = local.production_pool_name
  aws_region          = var.aws_region
  vpc_id              = aws_vpc.main.id
  vpc_cidr_block      = aws_vpc.main.cidr_block
  internet_gateway_id = aws_internet_gateway.main.id
  subnet_cidr_block   = var.production_pool_subnet_cidr_block
  availability_zone   = "${var.aws_region}${var.availability_zone_suffix}"

  ami_id           = local.effective_ami_id
  instance_type    = var.production_pool_instance_type
  max_hosts        = var.production_pool_max_hosts
  data_volume_size = var.production_pool_data_volume_size
  image_uri        = local.finalize_agent_image_uri_effective

  host_capacity = {
    cpus      = local.production_pool_host_cpus
    memoryMib = local.production_pool_host_memory_mib
    diskGib   = local.production_pool_host_disk_gib
  }

  hub_url = (
    var.public_fqdn != null && trimspace(var.public_fqdn) != ""
    ? "https://${trimsuffix(trimspace(var.public_fqdn), "/")}"
    : ""
  )
  hub_private_ip   = aws_instance.app.private_ip
  hub_port         = var.agent_hub_target_port
  token_secret_arn = aws_secretsmanager_secret.production_pool_token[0].arn

  # Empty without a database service (production-database.tf) and a mail relay
  # (production-mail.tf).
  allowed_private_destinations = concat(
    local.production_database_destinations,
    local.production_mail_destinations,
  )

  # The Hub finds the cost of the hosts in the AWS bill by this tag, once it is
  # activated as a cost allocation tag (docs/deployment/production-costs.md).
  tags = { Project = var.project_name, AgentHubCost = "production-pool" }
}

# Only the Hub process sizes the pool: the group's desired count (never above its
# max_size) and ending one named host.
resource "aws_iam_role_policy" "hub_production_pool" {
  count = var.enable_production_pool && var.enable_instance_ssm ? 1 : 0
  name  = "production-pool"
  role  = aws_iam_role.ec2_ssm[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Describe calls take no resource.
        Effect   = "Allow"
        Action   = ["autoscaling:DescribeAutoScalingGroups"]
        Resource = ["*"]
      },
      {
        Effect = "Allow"
        Action = ["autoscaling:SetDesiredCapacity", "autoscaling:TerminateInstanceInAutoScalingGroup"]
        Resource = [
          "arn:aws:autoscaling:${var.aws_region}:${data.aws_caller_identity.current.account_id}:autoScalingGroup:*:autoScalingGroupName/${local.production_pool_name}",
        ]
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [aws_secretsmanager_secret.production_pool_token[0].arn]
      },
    ]
  })
}

check "production_pool_requires_ssm" {
  assert {
    condition     = !var.enable_production_pool || var.enable_instance_ssm
    error_message = "enable_production_pool = true requires enable_instance_ssm = true: the Hub's rights on the pool attach to that role, so it could start no host."
  }
}
