# The mail relay of the production apps: the only machine that may send mail for them.
# Apps reach one port of it, the edge another, and nothing reaches the mail service but
# its own role. It polls the Hub and goes on with what it has while the Hub is away.
#
# The disk is a resource of its own: it holds each app's list of people who agreed to
# mail, who unsubscribed, and the queue.

locals {
  address    = cidrhost(var.subnet_cidr_block, 10)
  directions = { in = false, out = true }
  # Who may connect to which port.
  callers = {
    apps = {
      cidr = var.pool_subnet_cidr_block, group = var.pool_security_group_id, port = var.ports.apps
    }
    unsubscribe = {
      cidr = var.edge_subnet_cidr_block, group = var.edge_security_group_id, port = var.ports.unsubscribe
    }
  }
  caller_rules = { apps = 10, unsubscribe = 20 }
  ses_arn      = "arn:aws:ses:${var.aws_region}:${var.account_id}"
}

resource "aws_subnet" "mail" {
  vpc_id            = var.vpc_id
  cidr_block        = var.subnet_cidr_block
  availability_zone = var.availability_zone
  tags              = merge(var.tags, { Name = var.name })
}

resource "aws_route_table" "mail" {
  vpc_id = var.vpc_id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = var.internet_gateway_id
  }
  tags = merge(var.tags, { Name = var.name })
}

resource "aws_route_table_association" "mail" {
  subnet_id      = aws_subnet.mail.id
  route_table_id = aws_route_table.mail.id
}

# In the VPC the machine answers its two callers and reaches nothing.
resource "aws_network_acl" "mail" {
  vpc_id     = var.vpc_id
  subnet_ids = [aws_subnet.mail.id]
  tags       = merge(var.tags, { Name = var.name })
}

resource "aws_network_acl_rule" "callers" {
  for_each       = local.callers
  network_acl_id = aws_network_acl.mail.id
  rule_number    = local.caller_rules[each.key]
  egress         = false
  protocol       = "tcp"
  rule_action    = "allow"
  cidr_block     = each.value.cidr
  from_port      = each.value.port
  to_port        = each.value.port
}

# ACLs keep no state, so the answers need a rule too.
resource "aws_network_acl_rule" "answers" {
  for_each       = local.callers
  network_acl_id = aws_network_acl.mail.id
  rule_number    = local.caller_rules[each.key]
  egress         = true
  protocol       = "tcp"
  rule_action    = "allow"
  cidr_block     = each.value.cidr
  from_port      = 1024
  to_port        = 65535
}

resource "aws_network_acl_rule" "vpc_denied" {
  for_each       = local.directions
  network_acl_id = aws_network_acl.mail.id
  rule_number    = 100
  egress         = each.value
  protocol       = "-1"
  rule_action    = "deny"
  cidr_block     = var.vpc_cidr_block
}

resource "aws_network_acl_rule" "internet_allowed" {
  for_each       = local.directions
  network_acl_id = aws_network_acl.mail.id
  rule_number    = 200
  egress         = each.value
  protocol       = "-1"
  rule_action    = "allow"
  cidr_block     = "0.0.0.0/0"
}

resource "aws_security_group" "mail" {
  name        = var.name
  description = "Mail relay: production apps and the edge in, HTTPS out"
  vpc_id      = var.vpc_id
  tags        = merge(var.tags, { Name = var.name })
}

resource "aws_vpc_security_group_ingress_rule" "callers" {
  for_each                     = local.callers
  security_group_id            = aws_security_group.mail.id
  referenced_security_group_id = each.value.group
  description                  = "From ${each.key == "apps" ? "production hosts" : "the edge"}"
  ip_protocol                  = "tcp"
  from_port                    = each.value.port
  to_port                      = each.value.port
}

resource "aws_vpc_security_group_egress_rule" "https" {
  security_group_id = aws_security_group.mail.id
  description       = "The Hub, AWS and the image registry"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_ebs_volume" "state" {
  availability_zone = var.availability_zone
  size              = 10
  type              = "gp3"
  encrypted         = true
  tags              = merge(var.tags, { Name = "${var.name}-state" })
}

# What became of each mail: the mail service tells a topic, the topic a queue, and the
# relay reads the queue. Nothing on the internet can write to it.

resource "aws_sesv2_configuration_set" "mail" {
  configuration_set_name = var.name
  reputation_options {
    reputation_metrics_enabled = true
  }
  suppression_options {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }
  tags = var.tags
}

resource "aws_sns_topic" "events" {
  name = "${var.name}-events"
  tags = var.tags
}

resource "aws_sns_topic_policy" "events" {
  arn = aws_sns_topic.events.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ses.amazonaws.com" }
      Action    = "sns:Publish"
      Resource  = aws_sns_topic.events.arn
      Condition = {
        StringEquals = {
          "AWS:SourceAccount" = var.account_id
          "AWS:SourceArn"     = "${local.ses_arn}:configuration-set/${var.name}"
        }
      }
    }]
  })
}

resource "aws_sesv2_configuration_set_event_destination" "events" {
  configuration_set_name = aws_sesv2_configuration_set.mail.configuration_set_name
  event_destination_name = "relay"
  event_destination {
    enabled              = true
    matching_event_types = ["BOUNCE", "COMPLAINT", "DELIVERY", "REJECT"]
    sns_destination {
      topic_arn = aws_sns_topic.events.arn
    }
  }
  depends_on = [aws_sns_topic_policy.events]
}

resource "aws_sqs_queue" "events" {
  name                       = "${var.name}-events"
  sqs_managed_sse_enabled    = true
  visibility_timeout_seconds = 60
  # The longest there is: a relay that was down still hears about every complaint.
  message_retention_seconds = 1209600
  tags                      = var.tags
}

resource "aws_sqs_queue_policy" "events" {
  queue_url = aws_sqs_queue.events.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "sns.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.events.arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_sns_topic.events.arn } }
    }]
  })
}

resource "aws_sns_topic_subscription" "events" {
  topic_arn            = aws_sns_topic.events.arn
  protocol             = "sqs"
  endpoint             = aws_sqs_queue.events.arn
  raw_message_delivery = true
}

resource "aws_iam_role" "mail" {
  name = var.name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
    }]
  })
  tags = var.tags
}

# For a person to open a shell. No SSH.
resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.mail.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

# No other role of this stack may use the mail service, the Hub's included.
resource "aws_iam_role_policy" "mail" {
  name = "mail"
  role = aws_iam_role.mail.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid      = "Token"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [var.token_secret_arn]
      },
      {
        # Custom domains come and go, so they cannot be named here.
        Sid    = "Send"
        Effect = "Allow"
        Action = ["ses:SendEmail"]
        Resource = [
          "${local.ses_arn}:identity/*",
          "${local.ses_arn}:configuration-set/${var.name}",
        ]
      },
      {
        Sid    = "CustomDomains"
        Effect = "Allow"
        Action = [
          "ses:CreateEmailIdentity",
          "ses:GetEmailIdentity",
          "ses:PutEmailIdentityMailFromAttributes",
          "ses:DeleteEmailIdentity",
          "ses:TagResource",
        ]
        Resource = ["${local.ses_arn}:identity/*"]
      },
      {
        # Takes no resource.
        Sid      = "Account"
        Effect   = "Allow"
        Action   = ["ses:GetAccount"]
        Resource = ["*"]
      },
      {
        Sid      = "KeepAppsBase"
        Effect   = "Deny"
        Action   = ["ses:DeleteEmailIdentity", "ses:PutEmailIdentityMailFromAttributes"]
        Resource = ["${local.ses_arn}:identity/${var.apps_base}"]
      },
      {
        Sid      = "Events"
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage"]
        Resource = [aws_sqs_queue.events.arn]
      },
      ], length(var.protected_domains) > 0 ? [
      {
        Sid    = "NeverAsTheHub"
        Effect = "Deny"
        Action = ["ses:*"]
        Resource = flatten([
          for d in var.protected_domains : [
            "${local.ses_arn}:identity/${d}",
            "${local.ses_arn}:identity/*@${d}",
          ]
        ])
      },
    ] : [])
  })
}

resource "aws_iam_instance_profile" "mail" {
  name = var.name
  role = aws_iam_role.mail.name
}

resource "aws_instance" "mail" {
  ami                         = var.ami_id
  instance_type               = var.instance_type
  iam_instance_profile        = aws_iam_instance_profile.mail.name
  subnet_id                   = aws_subnet.mail.id
  vpc_security_group_ids      = [aws_security_group.mail.id]
  private_ip                  = local.address
  associate_public_ip_address = true

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    instance_metadata_tags      = "disabled"
  }

  root_block_device {
    volume_size = 30
    volume_type = "gp3"
    encrypted   = true
  }

  user_data_base64 = base64gzip(templatefile("${path.module}/user-data.sh.tftpl", {
    image             = var.image_uri
    region            = var.aws_region
    token_secret_arn  = var.token_secret_arn
    hub_url           = var.hub_url
    configuration_set = var.name
    queue_url         = aws_sqs_queue.events.id
    address           = local.address
    app_port          = var.ports.apps
    unsubscribe_port  = var.ports.unsubscribe
  }))
  user_data_replace_on_change = true

  tags        = merge(var.tags, { Name = var.name })
  volume_tags = merge(var.tags, { Name = var.name })

  lifecycle {
    # A newer base image is taken on purpose, with -replace.
    ignore_changes = [ami]

    precondition {
      condition     = var.hub_url != ""
      error_message = "The mail relay needs public_fqdn: it reaches the Hub only at its public address."
    }
    precondition {
      condition     = var.image_uri != "" && !can(regex("\\.dkr\\.ecr\\.", var.image_uri))
      error_message = "production_mail_image_uri must name an image in a public registry: the relay has no rights on private repositories."
    }
  }

  depends_on = [
    aws_route_table_association.mail,
    aws_network_acl_rule.internet_allowed,
    aws_iam_role_policy.mail,
  ]
}

resource "aws_volume_attachment" "state" {
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.state.id
  instance_id                    = aws_instance.mail.id
  stop_instance_before_detaching = true
}
