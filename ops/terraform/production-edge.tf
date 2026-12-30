# The public entrance of the production apps (modules/production-edge): one small
# machine that visitors reach instead of the Hub.
# Off by default: with enable_production_edge = false nothing here exists. It needs
# the production pool. docs/deployment/production-edge.md has the steps.

locals {
  production_edge_name = "${var.project_name}-production-edge"
  production_edge_base = lower(trimspace(var.production_edge_apps_base))
  # Ports apps have on their hosts (server/preview/production-app-ports.ts).
  production_app_ports = { from = 20000, to = 29999 }

  # No cookie may be shared with the Hub, so the apps get a domain of their own. The
  # Hub checks this again with the Public Suffix List, which Terraform has not.
  production_edge_foreign_domains = [
    for d in [var.public_fqdn, var.base_domain, local.alb_fqdn] :
    lower(trimspace(d)) if d != null && trimspace(d == null ? "" : d) != ""
  ]
  production_edge_base_is_separate = alltrue([
    for d in local.production_edge_foreign_domains :
    local.production_edge_base != d
    && !endswith(local.production_edge_base, ".${d}")
    && !endswith(d, ".${local.production_edge_base}")
  ])

  # Lines of the Hub's .env. The token reaches an existing Hub by hand, as the pool's.
  production_edge_hub_env = var.enable_production_edge ? [
    "AGENT_HUB_PRODUCTION_EDGE_APPS_BASE=${local.production_edge_base}",
    "AGENT_HUB_PRODUCTION_EDGE_IPV4=${module.production_edge[0].ipv4}",
    "AGENT_HUB_PRODUCTION_EDGE_IPV6=${module.production_edge[0].ipv6}",
    "AGENT_HUB_PRODUCTION_EDGE_ACME_EMAIL=${var.production_edge_acme_email}",
    "AGENT_HUB_PRODUCTION_EDGE_ACME_DIRECTORY=${var.production_edge_acme_directory}",
    "AGENT_HUB_PRODUCTION_EDGE_ZONE_ID=${var.production_edge_zone_id}",
    "AGENT_HUB_PRODUCTION_EDGE_REGION=${var.aws_region}",
    "AGENT_HUB_PRODUCTION_EDGE_APP_RPS=${tostring(var.production_edge_app_requests_per_second)}",
    "AGENT_HUB_PRODUCTION_EDGE_VISITOR_RPS=${tostring(var.production_edge_visitor_requests_per_second)}",
    "AGENT_HUB_PRODUCTION_EDGE_MAX_BODY_MB=${tostring(var.production_edge_max_body_mb)}",
    "AGENT_HUB_PRODUCTION_EDGE_LOG_GROUP=${module.production_edge[0].log_group}",
    "AGENT_HUB_PRODUCTION_EDGE_TOKEN=${random_password.production_edge_token[0].result}",
  ] : []
}

variable "enable_production_edge" {
  type        = bool
  default     = false
  description = "Create the public entrance of the production apps. Needs enable_production_pool, a domain for the apps with its zone in Route 53, and an edge image."
}

variable "production_edge_apps_base" {
  type        = string
  default     = ""
  description = "Domain the apps get their addresses under, e.g. example-apps.com for shop.example-apps.com. A registered domain of its own, never the Hub's or a part of it."

  validation {
    condition     = var.production_edge_apps_base == "" || can(regex("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$", lower(trimspace(var.production_edge_apps_base))))
    error_message = "production_edge_apps_base must be a domain name without a wildcard, such as example-apps.com."
  }
}

variable "production_edge_zone_id" {
  type        = string
  default     = ""
  description = "Route 53 hosted zone of production_edge_apps_base, in this account. The edge writes one TXT record there to renew the wildcard certificate."
}

variable "production_edge_image_uri" {
  type        = string
  default     = ""
  description = "Image built from ops/edge/Dockerfile, in a public registry. Name a fixed tag: a new value replaces the machine."
}

variable "ecr_public_edge_repo_name" {
  type        = string
  default     = "agent-hub-edge"
  description = "ECR Public repository of the edge image. Created, and opened to the CI push role, only with enable_production_edge."
}

variable "production_edge_acme_email" {
  type        = string
  default     = ""
  description = "Address the certificate authority may write to about the certificates."
}

variable "production_edge_acme_directory" {
  type        = string
  default     = "https://acme-v02.api.letsencrypt.org/directory"
  description = "ACME directory of the certificate authority. Let's Encrypt's staging one is https://acme-staging-v02.api.letsencrypt.org/directory; browsers do not trust its certificates."
}

variable "production_edge_instance_type" {
  type        = string
  default     = "t3.small"
  description = "x86-64 instance type of the edge."
}

variable "production_edge_subnet_cidr_block" {
  type        = string
  default     = "10.0.160.0/24"
  description = "Subnet for the edge only. Must be within vpc_cidr_block and overlap no other subnet."
}

variable "production_edge_app_requests_per_second" {
  type        = number
  default     = 200
  description = "Requests per second one app gets, all visitors together. More are answered 429."
}

variable "production_edge_visitor_requests_per_second" {
  type        = number
  default     = 30
  description = "Requests per second one visitor may send to one app, averaged over ten seconds."
}

variable "production_edge_max_body_mb" {
  type        = number
  default     = 25
  description = "Largest request an app gets, in MiB."
}

variable "production_edge_log_days" {
  type        = number
  default     = 30
  description = "Days the request log is kept in CloudWatch."
}

resource "aws_ecrpublic_repository" "production_edge" {
  count           = var.enable_production_edge && var.manage_ecr_public_repositories ? 1 : 0
  provider        = aws.ecr_public
  repository_name = var.ecr_public_edge_repo_name

  catalog_data {
    description       = "Agent Hub production edge: Caddy with request limits and Route 53 validation."
    architectures     = ["x86-64"]
    operating_systems = ["Linux"]
  }
  tags = { Project = var.project_name }
}

# Not the pool's token: a production host could register with that one, and must not
# be able to read where every other app is.
resource "random_password" "production_edge_token" {
  count   = var.enable_production_edge ? 1 : 0
  length  = 48
  special = false

  lifecycle {
    precondition {
      condition     = local.production_edge_base_is_separate
      error_message = "production_edge_apps_base must be a domain of its own: not the Hub's domain, a part of it, or one it is a part of. Otherwise apps and the Hub could share cookies."
    }
  }
}

resource "aws_secretsmanager_secret" "production_edge_token" {
  count       = var.enable_production_edge ? 1 : 0
  name        = "agent-hub/${local.production_edge_name}-token"
  description = "Token the production edge gets its configuration from the Hub with."
  tags        = { Project = var.project_name }
}

resource "aws_secretsmanager_secret_version" "production_edge_token" {
  count         = var.enable_production_edge ? 1 : 0
  secret_id     = aws_secretsmanager_secret.production_edge_token[0].id
  secret_string = random_password.production_edge_token[0].result
}

# For the edge's fixed IPv6 address. No other subnet gets a range of it.
resource "aws_vpc_ipv6_cidr_block_association" "production_edge" {
  count                            = var.enable_production_edge ? 1 : 0
  vpc_id                           = aws_vpc.main.id
  assign_generated_ipv6_cidr_block = true
}

module "production_edge" {
  count  = var.enable_production_edge ? 1 : 0
  source = "./modules/production-edge"

  name                = local.production_edge_name
  aws_region          = var.aws_region
  vpc_id              = aws_vpc.main.id
  vpc_cidr_block      = aws_vpc.main.cidr_block
  vpc_ipv6_cidr_block = aws_vpc_ipv6_cidr_block_association.production_edge[0].ipv6_cidr_block
  internet_gateway_id = aws_internet_gateway.main.id
  subnet_cidr_block   = var.production_edge_subnet_cidr_block
  availability_zone   = "${var.aws_region}${var.availability_zone_suffix}"

  pool_subnet_cidr_block = var.production_pool_subnet_cidr_block
  pool_security_group_id = one(module.production_pool[*].security_group_id)
  app_ports              = local.production_app_ports

  ami_id           = local.effective_ami_id
  instance_type    = var.production_edge_instance_type
  image_uri        = var.production_edge_image_uri
  apps_base        = local.production_edge_base
  zone_id          = var.production_edge_zone_id
  log_days         = var.production_edge_log_days
  token_secret_arn = aws_secretsmanager_secret.production_edge_token[0].arn
  hub_url = (
    var.public_fqdn != null && trimspace(var.public_fqdn) != ""
    ? "https://${trimsuffix(trimspace(var.public_fqdn), "/")}"
    : ""
  )
  acme_email        = var.production_edge_acme_email
  pool_is_turned_on = var.enable_production_pool

  tags = { Project = var.project_name }
}

# From the edge to the apps' ports on the hosts, through both of the pool's layers.
# Its ACL denies the VPC at rule 100, so these come before that.
resource "aws_vpc_security_group_ingress_rule" "production_edge_to_apps" {
  count                        = var.enable_production_edge && var.enable_production_pool ? 1 : 0
  security_group_id            = module.production_pool[0].security_group_id
  referenced_security_group_id = module.production_edge[0].security_group_id
  description                  = "Visitors, from the production edge"
  ip_protocol                  = "tcp"
  from_port                    = local.production_app_ports.from
  to_port                      = local.production_app_ports.to
}

resource "aws_network_acl_rule" "production_edge_to_apps" {
  count          = var.enable_production_edge && var.enable_production_pool ? 1 : 0
  network_acl_id = module.production_pool[0].network_acl_id
  rule_number    = 60
  egress         = false
  protocol       = "tcp"
  rule_action    = "allow"
  cidr_block     = var.production_edge_subnet_cidr_block
  from_port      = local.production_app_ports.from
  to_port        = local.production_app_ports.to
}

resource "aws_network_acl_rule" "production_edge_app_replies" {
  count          = var.enable_production_edge && var.enable_production_pool ? 1 : 0
  network_acl_id = module.production_pool[0].network_acl_id
  rule_number    = 60
  egress         = true
  protocol       = "tcp"
  rule_action    = "allow"
  cidr_block     = var.production_edge_subnet_cidr_block
  from_port      = 1024
  to_port        = 65535
}

output "production_edge_addresses" {
  description = "Addresses of the production edge. People point the A and AAAA records of their own domains at them, so they must not change."
  value = var.enable_production_edge ? {
    ipv4 = module.production_edge[0].ipv4
    ipv6 = module.production_edge[0].ipv6
  } : null
}
