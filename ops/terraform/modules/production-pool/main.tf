# Hosts for the public apps of self-running projects, and for nothing else.
#
# They run code agents wrote and serve strangers, so each layer below assumes the
# one inside it failed. docs/deployment/production-host-pool.md says what each one
# is for.

# A subnet of its own, because a network ACL is the only thing in a VPC that can
# deny, and it works at the subnet's edge.
resource "aws_subnet" "pool" {
  vpc_id                  = var.vpc_id
  cidr_block              = var.subnet_cidr_block
  availability_zone       = var.availability_zone
  map_public_ip_on_launch = true
  tags                    = merge(var.tags, { Name = var.name })
}

resource "aws_route_table" "pool" {
  vpc_id = var.vpc_id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = var.internet_gateway_id
  }
  tags = merge(var.tags, { Name = var.name })
}

resource "aws_route_table_association" "pool" {
  subnet_id      = aws_subnet.pool.id
  route_table_id = aws_route_table.pool.id
}

# Even root on a host reaches no address of the VPC outside this subnet: not the
# Hub, its registry mirror, or a runner.
resource "aws_network_acl" "pool" {
  vpc_id     = var.vpc_id
  subnet_ids = [aws_subnet.pool.id]
  tags       = merge(var.tags, { Name = var.name })
}

resource "aws_network_acl_rule" "vpc_denied" {
  for_each       = { in = false, out = true }
  network_acl_id = aws_network_acl.pool.id
  rule_number    = 100
  egress         = each.value
  protocol       = "-1"
  rule_action    = "deny"
  cidr_block     = var.vpc_cidr_block
}

resource "aws_network_acl_rule" "internet_allowed" {
  for_each       = { in = false, out = true }
  network_acl_id = aws_network_acl.pool.id
  rule_number    = 200
  egress         = each.value
  protocol       = "-1"
  rule_action    = "allow"
  cidr_block     = "0.0.0.0/0"
}

resource "aws_network_acl_rule" "allowed_private_out" {
  count          = length(var.allowed_private_destinations)
  network_acl_id = aws_network_acl.pool.id
  rule_number    = 10 + count.index
  egress         = true
  protocol       = "tcp"
  rule_action    = "allow"
  cidr_block     = var.allowed_private_destinations[count.index].cidr
  from_port      = var.allowed_private_destinations[count.index].port
  to_port        = var.allowed_private_destinations[count.index].port
}

# ACLs keep no state, so the answers need a rule too.
resource "aws_network_acl_rule" "allowed_private_replies" {
  count          = length(var.allowed_private_destinations)
  network_acl_id = aws_network_acl.pool.id
  rule_number    = 10 + count.index
  egress         = false
  protocol       = "tcp"
  rule_action    = "allow"
  cidr_block     = var.allowed_private_destinations[count.index].cidr
  from_port      = 1024
  to_port        = 65535
}

# No way in, also not from another host of the pool: the ACL does not see traffic
# inside the subnet. The agent and SSM dial out.
resource "aws_security_group" "pool" {
  name        = var.name
  description = "Production app hosts: outbound only"
  vpc_id      = var.vpc_id
  tags        = merge(var.tags, { Name = var.name })
}

resource "aws_vpc_security_group_egress_rule" "internet" {
  security_group_id = aws_security_group.pool.id
  description       = "Internet. The network ACL refuses the VPC"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_iam_role" "host" {
  name = "${var.name}-host"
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

# For a person to open a shell and run the check. No SSH.
resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.host.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "token" {
  name = "pool-token-read"
  role = aws_iam_role.host.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue"]
      Resource = [var.token_secret_arn]
    }]
  })
}

resource "aws_iam_instance_profile" "host" {
  name = "${var.name}-host"
  role = aws_iam_role.host.name
}

resource "aws_launch_template" "host" {
  name_prefix            = "${var.name}-"
  image_id               = var.ami_id
  instance_type          = var.instance_type
  vpc_security_group_ids = [aws_security_group.pool.id]

  iam_instance_profile {
    arn = aws_iam_instance_profile.host.arn
  }

  # The answer to a token request may travel one hop, and a container is a second
  # one. Set here because an AMI or account default can raise it to 2.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    instance_metadata_tags      = "disabled"
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = var.root_volume_size
      volume_type           = "gp3"
      encrypted             = true
      delete_on_termination = true
    }
  }

  block_device_mappings {
    device_name = "/dev/sdf"
    ebs {
      volume_size           = var.data_volume_size
      volume_type           = "gp3"
      encrypted             = true
      delete_on_termination = true
    }
  }

  user_data = base64gzip(templatefile("${path.module}/user-data.sh.tftpl", {
    firewall_b64 = base64encode(templatefile("${path.module}/firewall.nft.tftpl", {
      vpc_cidr                     = var.vpc_cidr_block
      allowed_private_destinations = var.allowed_private_destinations
    }))
    check_b64        = base64encode(file("${path.module}/host-check.sh"))
    agent_b64        = base64encode(file("${path.module}/agent.sh"))
    image            = var.image_uri
    capacity         = jsonencode(var.host_capacity)
    region           = var.aws_region
    token_secret_arn = var.token_secret_arn
    hub_url          = var.hub_url
    hub_private_ip   = var.hub_private_ip
    hub_port         = tostring(var.hub_port)
  }))

  tag_specifications {
    resource_type = "instance"
    tags          = merge(var.tags, { Name = var.name })
  }
  tag_specifications {
    resource_type = "volume"
    tags          = merge(var.tags, { Name = var.name })
  }

  lifecycle {
    precondition {
      condition     = var.hub_url != ""
      error_message = "The production pool needs public_fqdn: its hosts reach the Hub only at its public address."
    }
    precondition {
      condition     = var.image_uri != "" && !can(regex("\\.dkr\\.ecr\\.", var.image_uri))
      error_message = "The production pool needs the runner image in a public registry: its hosts have no rights on private repositories."
    }
  }
}

# On-demand and empty. The Hub starts a host when an app needs one, and ends one
# that has had no app for a while.
resource "aws_autoscaling_group" "pool" {
  name                      = var.name
  vpc_zone_identifier       = [aws_subnet.pool.id]
  min_size                  = 0
  max_size                  = var.max_hosts
  health_check_type         = "EC2"
  wait_for_capacity_timeout = "0"
  # Nothing but the Hub picks a host to end: it knows which ones are empty.
  protect_from_scale_in = true

  launch_template {
    id      = aws_launch_template.host.id
    version = aws_launch_template.host.latest_version
  }

  dynamic "tag" {
    for_each = merge(var.tags, { Name = var.name })
    content {
      key                 = tag.key
      value               = tag.value
      propagate_at_launch = true
    }
  }

  lifecycle {
    ignore_changes = [desired_capacity]
  }

  depends_on = [
    aws_route_table_association.pool,
    aws_network_acl_rule.vpc_denied,
    aws_network_acl_rule.internet_allowed,
  ]
}
