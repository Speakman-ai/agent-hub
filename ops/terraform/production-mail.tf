# Email for the production apps (modules/production-mail): a relay that alone may use
# Amazon SES, and the apps base as a verified sender.
# Off by default: with enable_production_mail = false nothing here exists. It needs the
# production edge. docs/deployment/production-mail.md has the steps, one of which only a
# person can do: asking AWS for production access.

locals {
  production_mail_name    = "${var.project_name}-production-mail"
  production_mail_ports   = { apps = 8025, unsubscribe = 8026 }
  production_mail_address = cidrhost(var.production_mail_subnet_cidr_block, 10)

  # The one thing beside their database that apps may reach in the VPC
  # (production-pool.tf opens the hosts' firewall and network ACL for it).
  production_mail_destinations = var.enable_production_mail ? [
    { cidr = "${local.production_mail_address}/32", port = local.production_mail_ports.apps },
  ] : []

  # Lines of the Hub's .env. The token reaches an existing Hub by hand, as the edge's.
  production_mail_hub_env = var.enable_production_mail ? [
    "AGENT_HUB_PRODUCTION_MAIL_URL=http://${local.production_mail_address}:${local.production_mail_ports.apps}",
    "AGENT_HUB_PRODUCTION_MAIL_UNSUBSCRIBE=${local.production_mail_address}:${local.production_mail_ports.unsubscribe}",
    "AGENT_HUB_PRODUCTION_MAIL_DAILY_LIMIT=${tostring(var.production_mail_daily_limit)}",
    "AGENT_HUB_PRODUCTION_MAIL_ANNOUNCEMENT_LIMIT=${tostring(var.production_mail_announcement_limit)}",
    "AGENT_HUB_PRODUCTION_MAIL_TOKEN=${random_password.production_mail_token[0].result}",
  ] : []
}

variable "enable_production_mail" {
  type        = bool
  default     = false
  description = "Let production apps send mail through Amazon SES. Needs enable_production_edge and a relay image."
}

variable "production_mail_image_uri" {
  type        = string
  default     = ""
  description = "Image built from ops/mail-relay/Dockerfile, in a public registry. Name a fixed tag: a new value replaces the machine."
}

variable "ecr_public_mail_relay_repo_name" {
  type        = string
  default     = "agent-hub-mail-relay"
  description = "ECR Public repository of the relay image. Created, and opened to the CI push role, only with enable_production_mail."
}

variable "production_mail_instance_type" {
  type        = string
  default     = "t3.micro"
  description = "x86-64 instance type of the relay."
}

variable "production_mail_subnet_cidr_block" {
  type        = string
  default     = "10.0.161.0/28"
  description = "Subnet for the relay only. Must be within vpc_cidr_block and overlap no other subnet."
}

variable "production_mail_daily_limit" {
  type        = number
  default     = 500
  description = "Transactional mails one app may send in a day."
}

variable "production_mail_announcement_limit" {
  type        = number
  default     = 2000
  description = "Announcement mails one app may send in a day. The rest of a longer list follows on the next days."
}

variable "production_mail_dkim_zone" {
  type        = string
  default     = "dkim.amazonses.com"
  description = "What the signing records of the apps base point at. SES names another zone for some regions and domains: SigningHostedZone in the answer of aws sesv2 get-email-identity."
}

resource "aws_ecrpublic_repository" "production_mail" {
  count           = var.enable_production_mail && var.manage_ecr_public_repositories ? 1 : 0
  provider        = aws.ecr_public
  repository_name = var.ecr_public_mail_relay_repo_name

  catalog_data {
    description       = "Agent Hub mail relay for production apps."
    architectures     = ["x86-64"]
    operating_systems = ["Linux"]
  }
  tags = { Project = var.project_name }
}

resource "random_password" "production_mail_token" {
  count   = var.enable_production_mail ? 1 : 0
  length  = 48
  special = false

  lifecycle {
    precondition {
      condition     = var.enable_production_edge && var.enable_production_pool
      error_message = "enable_production_mail needs enable_production_edge and enable_production_pool: the apps send from the edge's domain, and it serves their unsubscribe links."
    }
  }
}

resource "aws_secretsmanager_secret" "production_mail_token" {
  count       = var.enable_production_mail ? 1 : 0
  name        = "agent-hub/${local.production_mail_name}-token"
  description = "Token the mail relay talks to the Hub with."
  tags        = { Project = var.project_name }
}

resource "aws_secretsmanager_secret_version" "production_mail_token" {
  count         = var.enable_production_mail ? 1 : 0
  secret_id     = aws_secretsmanager_secret.production_mail_token[0].id
  secret_string = random_password.production_mail_token[0].result
}

# The apps base as a sender: signature, bounce address and policy, all in its zone.

resource "aws_sesv2_email_identity" "production_mail" {
  count          = var.enable_production_mail ? 1 : 0
  email_identity = local.production_edge_base
  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
  tags = { Project = var.project_name }
}

resource "aws_sesv2_email_identity_mail_from_attributes" "production_mail" {
  count                  = var.enable_production_mail ? 1 : 0
  email_identity         = aws_sesv2_email_identity.production_mail[0].email_identity
  mail_from_domain       = "bounces.${local.production_edge_base}"
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
}

resource "aws_route53_record" "production_mail_dkim" {
  count   = var.enable_production_mail ? 3 : 0
  zone_id = var.production_edge_zone_id
  name    = "${aws_sesv2_email_identity.production_mail[0].dkim_signing_attributes[0].tokens[count.index]}._domainkey.${local.production_edge_base}"
  type    = "CNAME"
  ttl     = 300
  records = ["${aws_sesv2_email_identity.production_mail[0].dkim_signing_attributes[0].tokens[count.index]}.${var.production_mail_dkim_zone}"]
}

resource "aws_route53_record" "production_mail_bounces" {
  for_each = var.enable_production_mail ? {
    MX  = "10 feedback-smtp.${var.aws_region}.amazonses.com"
    TXT = "v=spf1 include:amazonses.com ~all"
  } : {}
  zone_id = var.production_edge_zone_id
  name    = "bounces.${local.production_edge_base}"
  type    = each.key
  ttl     = 300
  records = [each.value]
}

# Nothing else sends from the apps base, so mail that only claims to is suspect.
resource "aws_route53_record" "production_mail_dmarc" {
  count   = var.enable_production_mail ? 1 : 0
  zone_id = var.production_edge_zone_id
  name    = "_dmarc.${local.production_edge_base}"
  type    = "TXT"
  ttl     = 300
  records = ["v=DMARC1; p=quarantine;"]
}

module "production_mail" {
  count  = var.enable_production_mail ? 1 : 0
  source = "./modules/production-mail"

  name                = local.production_mail_name
  aws_region          = var.aws_region
  account_id          = data.aws_caller_identity.current.account_id
  vpc_id              = aws_vpc.main.id
  vpc_cidr_block      = aws_vpc.main.cidr_block
  internet_gateway_id = aws_internet_gateway.main.id
  subnet_cidr_block   = var.production_mail_subnet_cidr_block
  availability_zone   = "${var.aws_region}${var.availability_zone_suffix}"

  pool_subnet_cidr_block = var.production_pool_subnet_cidr_block
  pool_security_group_id = one(module.production_pool[*].security_group_id)
  edge_subnet_cidr_block = var.production_edge_subnet_cidr_block
  edge_security_group_id = one(module.production_edge[*].security_group_id)
  ports                  = local.production_mail_ports

  ami_id            = local.effective_ami_id
  instance_type     = var.production_mail_instance_type
  image_uri         = var.production_mail_image_uri
  token_secret_arn  = aws_secretsmanager_secret.production_mail_token[0].arn
  apps_base         = local.production_edge_base
  protected_domains = local.production_edge_foreign_domains
  hub_url = (
    var.public_fqdn != null && trimspace(var.public_fqdn) != ""
    ? "https://${trimsuffix(trimspace(var.public_fqdn), "/")}"
    : ""
  )

  tags = { Project = var.project_name }
}

# From the edge to the relay's port for unsubscribe links, through the edge's own
# network ACL and group. Its ACL denies the VPC at rule 100, so these come before that.
resource "aws_vpc_security_group_egress_rule" "production_edge_to_mail" {
  count             = var.enable_production_mail && var.enable_production_edge ? 1 : 0
  security_group_id = module.production_edge[0].security_group_id
  description       = "Unsubscribe links, to the mail relay"
  ip_protocol       = "tcp"
  from_port         = local.production_mail_ports.unsubscribe
  to_port           = local.production_mail_ports.unsubscribe
  cidr_ipv4         = "${local.production_mail_address}/32"
}

resource "aws_network_acl_rule" "production_edge_to_mail" {
  count          = var.enable_production_mail && var.enable_production_edge ? 1 : 0
  network_acl_id = module.production_edge[0].network_acl_id
  rule_number    = 20
  egress         = true
  protocol       = "tcp"
  rule_action    = "allow"
  cidr_block     = "${local.production_mail_address}/32"
  from_port      = local.production_mail_ports.unsubscribe
  to_port        = local.production_mail_ports.unsubscribe
}

resource "aws_network_acl_rule" "production_edge_mail_answers" {
  count          = var.enable_production_mail && var.enable_production_edge ? 1 : 0
  network_acl_id = module.production_edge[0].network_acl_id
  rule_number    = 20
  egress         = false
  protocol       = "tcp"
  rule_action    = "allow"
  cidr_block     = "${local.production_mail_address}/32"
  from_port      = 1024
  to_port        = 65535
}
