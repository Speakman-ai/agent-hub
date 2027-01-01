# The machine visitors of production apps reach. It ends HTTPS and passes requests to
# the hosts of the pool. The Hub is not in that path: the machine polls the Hub for
# its configuration, keeps it, and goes on with what it has while the Hub is away.
#
# The addresses and the disk are resources of their own, so a replaced machine gets
# the same ones: DNS records of customers point at the addresses, and the disk holds
# the certificates and their keys.

locals {
  ipv6 = cidrhost(aws_subnet.edge.ipv6_cidr_block, 10)
  # ACL rules of both directions, numbered as in the pool.
  directions = { in = false, out = true }
}

resource "aws_subnet" "edge" {
  vpc_id            = var.vpc_id
  cidr_block        = var.subnet_cidr_block
  ipv6_cidr_block   = cidrsubnet(var.vpc_ipv6_cidr_block, 8, 160)
  availability_zone = var.availability_zone
  tags              = merge(var.tags, { Name = var.name })
}

resource "aws_route_table" "edge" {
  vpc_id = var.vpc_id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = var.internet_gateway_id
  }
  route {
    ipv6_cidr_block = "::/0"
    gateway_id      = var.internet_gateway_id
  }
  tags = merge(var.tags, { Name = var.name })
}

resource "aws_route_table_association" "edge" {
  subnet_id      = aws_subnet.edge.id
  route_table_id = aws_route_table.edge.id
}

# In the VPC the machine reaches the apps' ports and nothing else, whoever controls
# it: not the Hub, a runner or a database.
resource "aws_network_acl" "edge" {
  vpc_id     = var.vpc_id
  subnet_ids = [aws_subnet.edge.id]
  tags       = merge(var.tags, { Name = var.name })
}

resource "aws_network_acl_rule" "to_apps" {
  network_acl_id = aws_network_acl.edge.id
  rule_number    = 10
  egress         = true
  protocol       = "tcp"
  rule_action    = "allow"
  cidr_block     = var.pool_subnet_cidr_block
  from_port      = var.app_ports.from
  to_port        = var.app_ports.to
}

# ACLs keep no state, so the answers need a rule too.
resource "aws_network_acl_rule" "app_replies" {
  network_acl_id = aws_network_acl.edge.id
  rule_number    = 10
  egress         = false
  protocol       = "tcp"
  rule_action    = "allow"
  cidr_block     = var.pool_subnet_cidr_block
  from_port      = 1024
  to_port        = 65535
}

resource "aws_network_acl_rule" "vpc_denied" {
  for_each       = local.directions
  network_acl_id = aws_network_acl.edge.id
  rule_number    = 100
  egress         = each.value
  protocol       = "-1"
  rule_action    = "deny"
  cidr_block     = var.vpc_cidr_block
}

resource "aws_network_acl_rule" "vpc_ipv6_denied" {
  for_each        = local.directions
  network_acl_id  = aws_network_acl.edge.id
  rule_number     = 110
  egress          = each.value
  protocol        = "-1"
  rule_action     = "deny"
  ipv6_cidr_block = var.vpc_ipv6_cidr_block
}

resource "aws_network_acl_rule" "internet_allowed" {
  for_each       = local.directions
  network_acl_id = aws_network_acl.edge.id
  rule_number    = 200
  egress         = each.value
  protocol       = "-1"
  rule_action    = "allow"
  cidr_block     = "0.0.0.0/0"
}

resource "aws_network_acl_rule" "internet_ipv6_allowed" {
  for_each        = local.directions
  network_acl_id  = aws_network_acl.edge.id
  rule_number     = 210
  egress          = each.value
  protocol        = "-1"
  rule_action     = "allow"
  ipv6_cidr_block = "::/0"
}

# Visitors on 80 and 443 are all that gets in. Caddy's admin interface is a socket on
# the machine, so there is no port for it here.
resource "aws_security_group" "edge" {
  name        = var.name
  description = "Production edge: visitors in, apps and the internet out"
  vpc_id      = var.vpc_id
  tags        = merge(var.tags, { Name = var.name })
}

resource "aws_vpc_security_group_ingress_rule" "visitors" {
  for_each          = toset(["80", "443"])
  security_group_id = aws_security_group.edge.id
  description       = "Visitors"
  ip_protocol       = "tcp"
  from_port         = tonumber(each.value)
  to_port           = tonumber(each.value)
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "visitors_ipv6" {
  for_each          = toset(["80", "443"])
  security_group_id = aws_security_group.edge.id
  description       = "Visitors"
  ip_protocol       = "tcp"
  from_port         = tonumber(each.value)
  to_port           = tonumber(each.value)
  cidr_ipv6         = "::/0"
}

resource "aws_vpc_security_group_egress_rule" "apps" {
  security_group_id            = aws_security_group.edge.id
  description                  = "Apps on the production hosts"
  ip_protocol                  = "tcp"
  from_port                    = var.app_ports.from
  to_port                      = var.app_ports.to
  referenced_security_group_id = var.pool_security_group_id
}

resource "aws_vpc_security_group_egress_rule" "https" {
  security_group_id = aws_security_group.edge.id
  description       = "The Hub, the certificate authority, AWS and the image registry"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

# Caddy asks the name servers of the apps base whether its record has arrived.
resource "aws_vpc_security_group_egress_rule" "dns" {
  for_each          = toset(["tcp", "udp"])
  security_group_id = aws_security_group.edge.id
  description       = "Name servers"
  ip_protocol       = each.value
  from_port         = 53
  to_port           = 53
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_network_interface" "edge" {
  subnet_id       = aws_subnet.edge.id
  security_groups = [aws_security_group.edge.id]
  ipv6_addresses  = [local.ipv6]
  tags            = merge(var.tags, { Name = var.name })
}

resource "aws_eip" "edge" {
  domain            = "vpc"
  network_interface = aws_network_interface.edge.id
  tags              = merge(var.tags, { Name = var.name })
}

# Certificates, their keys, the account key and the last configuration.
resource "aws_ebs_volume" "state" {
  availability_zone = var.availability_zone
  size              = 10
  type              = "gp3"
  encrypted         = true
  tags              = merge(var.tags, { Name = "${var.name}-state" })
}

resource "aws_cloudwatch_log_group" "requests" {
  name              = "/agent-hub/${var.name}"
  retention_in_days = var.log_days
  tags              = var.tags
}

resource "aws_iam_role" "edge" {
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
  role       = aws_iam_role.edge.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "edge" {
  name = "edge"
  role = aws_iam_role.edge.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [var.token_secret_arn]
      },
      {
        # The one record that proves the wildcard certificate's domain.
        Effect   = "Allow"
        Action   = ["route53:ChangeResourceRecordSets"]
        Resource = ["arn:aws:route53:::hostedzone/${var.zone_id}"]
        Condition = {
          "ForAllValues:StringEquals" = {
            "route53:ChangeResourceRecordSetsNormalizedRecordNames" = ["_acme-challenge.${var.apps_base}"]
            "route53:ChangeResourceRecordSetsRecordTypes"           = ["TXT"]
          }
        }
      },
      {
        Effect   = "Allow"
        Action   = ["route53:ListResourceRecordSets"]
        Resource = ["arn:aws:route53:::hostedzone/${var.zone_id}"]
      },
      {
        Effect   = "Allow"
        Action   = ["route53:GetChange"]
        Resource = ["arn:aws:route53:::change/*"]
      },
      {
        # These take no resource.
        Effect   = "Allow"
        Action   = ["route53:ListHostedZones", "route53:ListHostedZonesByName"]
        Resource = ["*"]
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = ["${aws_cloudwatch_log_group.requests.arn}:*"]
      },
    ]
  })
}

resource "aws_iam_instance_profile" "edge" {
  name = var.name
  role = aws_iam_role.edge.name
}

resource "aws_instance" "edge" {
  ami                  = var.ami_id
  instance_type        = var.instance_type
  iam_instance_profile = aws_iam_instance_profile.edge.name

  network_interface {
    network_interface_id = aws_network_interface.edge.id
    device_index         = 0
  }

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
    sync_b64         = base64encode(file("${path.module}/edge-sync.sh"))
    visits_b64       = base64encode(file("${path.module}/edge-visits.sh"))
    image            = var.image_uri
    region           = var.aws_region
    log_group        = aws_cloudwatch_log_group.requests.name
    token_secret_arn = var.token_secret_arn
    hub_url          = var.hub_url
  }))
  user_data_replace_on_change = true

  tags        = merge(var.tags, { Name = var.name })
  volume_tags = merge(var.tags, { Name = var.name })

  lifecycle {
    # A newer base image is taken on purpose, with -replace.
    ignore_changes = [ami]

    precondition {
      condition     = var.pool_is_turned_on
      error_message = "enable_production_edge needs enable_production_pool: there would be no apps to reach."
    }
    precondition {
      condition     = var.hub_url != ""
      error_message = "The production edge needs public_fqdn: it reaches the Hub only at its public address."
    }
    precondition {
      condition     = var.apps_base != "" && var.zone_id != "" && var.acme_email != ""
      error_message = "The production edge needs production_edge_apps_base, production_edge_zone_id and production_edge_acme_email."
    }
    precondition {
      condition     = var.image_uri != "" && !can(regex("\\.dkr\\.ecr\\.", var.image_uri))
      error_message = "production_edge_image_uri must name an image in a public registry: the edge has no rights on private repositories."
    }
  }

  depends_on = [
    aws_eip.edge,
    aws_route_table_association.edge,
    aws_network_acl_rule.internet_allowed,
    aws_iam_role_policy.edge,
  ]
}

resource "aws_volume_attachment" "state" {
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.state.id
  instance_id                    = aws_instance.edge.id
  stop_instance_before_detaching = true
}

# Every app's built-in address. The bare name answers that there is nothing here.
resource "aws_route53_record" "apps" {
  for_each = {
    for pair in setproduct([var.apps_base, "*.${var.apps_base}"], ["A", "AAAA"]) :
    "${pair[0]} ${pair[1]}" => { name = pair[0], type = pair[1] }
  }
  zone_id = var.zone_id
  name    = each.value.name
  type    = each.value.type
  ttl     = 300
  records = [each.value.type == "A" ? aws_eip.edge.public_ip : local.ipv6]
}
