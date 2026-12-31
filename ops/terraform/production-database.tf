# PostgreSQL for the apps of self-running projects: one instance, one database and
# role per app, made by the Hub (server/preview/production-database.ts).
# docs/deployment/production-database.md says how restores and drills work.
#
# Off by default: with enable_production_database = false nothing here exists.

locals {
  production_database_name = "${var.project_name}-production-db"
  production_database_port = 5432

  # Temporary copies the Hub makes. Its rights to change and delete an instance end
  # at this name, so it can never touch the live one.
  production_database_copy_prefix = "${local.production_database_name}-restore-"

  # What the pool's firewall and network ACL let apps reach (production-pool.tf).
  production_database_destinations = var.enable_production_database ? [
    for cidr in var.production_database_subnet_cidr_blocks : { cidr = cidr, port = local.production_database_port }
  ] : []

  # Lines of the Hub's .env. None is a secret: the admin password stays in Secrets
  # Manager, where RDS changes it every seven days.
  production_database_hub_env = var.enable_production_database ? [
    "AGENT_HUB_PRODUCTION_DATABASE_INSTANCE=${local.production_database_name}",
    "AGENT_HUB_PRODUCTION_DATABASE_REGION=${var.aws_region}",
    "AGENT_HUB_PRODUCTION_DATABASE_ADMIN_ARN=${aws_db_instance.production_database[0].master_user_secret[0].secret_arn}",
    "AGENT_HUB_PRODUCTION_DATABASE_SUBNET_GROUP=${local.production_database_name}",
    "AGENT_HUB_PRODUCTION_DATABASE_SECURITY_GROUP=${aws_security_group.production_database[0].id}",
    "AGENT_HUB_PRODUCTION_DATABASE_PARAMETER_GROUP=${aws_db_parameter_group.production_database[0].name}",
    "AGENT_HUB_PRODUCTION_DATABASE_BACKUP_BUCKET=${local.production_database_bucket}",
    "AGENT_HUB_PRODUCTION_DATABASE_MAX_APPS=${tostring(var.production_database_max_apps)}",
    "AGENT_HUB_PRODUCTION_DATABASE_APP_STORAGE_GIB=${tostring(var.production_database_app_storage_gib)}",
    "AGENT_HUB_PRODUCTION_DATABASE_RETENTION_DAYS=${tostring(var.production_database_retention_days)}",
    "AGENT_HUB_PRODUCTION_DATABASE_FINAL_BACKUP_DAYS=${tostring(var.production_database_final_backup_days)}",
  ] : []

  production_database_bucket = "${local.production_database_name}-backups-${data.aws_caller_identity.current.account_id}"
  production_database_arn    = "arn:aws:rds:${var.aws_region}:${data.aws_caller_identity.current.account_id}"
}

# Subnets with no route out of the VPC.
resource "aws_subnet" "production_database" {
  count             = var.enable_production_database ? 2 : 0
  vpc_id            = aws_vpc.main.id
  cidr_block        = var.production_database_subnet_cidr_blocks[count.index]
  availability_zone = "${var.aws_region}${[var.availability_zone_suffix, var.alb_availability_zone_suffix_b][count.index]}"
  tags              = { Name = "${local.production_database_name}-${count.index}", Project = var.project_name }
}

resource "aws_route_table" "production_database" {
  count  = var.enable_production_database ? 1 : 0
  vpc_id = aws_vpc.main.id
  tags   = { Name = local.production_database_name, Project = var.project_name }
}

resource "aws_route_table_association" "production_database" {
  count          = var.enable_production_database ? 2 : 0
  subnet_id      = aws_subnet.production_database[count.index].id
  route_table_id = aws_route_table.production_database[0].id
}

resource "aws_db_subnet_group" "production_database" {
  count      = var.enable_production_database ? 1 : 0
  name       = local.production_database_name
  subnet_ids = aws_subnet.production_database[*].id
  tags       = { Project = var.project_name }
}

# The production hosts and the Hub, and nobody else: not the CI fleet, which runs
# pull request and QA environments. No egress rule, so the instance calls nobody.
resource "aws_security_group" "production_database" {
  count       = var.enable_production_database ? 1 : 0
  name        = local.production_database_name
  description = "Databases of production apps: from the production hosts and the Hub"
  vpc_id      = aws_vpc.main.id
  tags        = { Name = local.production_database_name, Project = var.project_name }
}

resource "aws_vpc_security_group_ingress_rule" "production_database_apps" {
  count                        = var.enable_production_database ? 1 : 0
  security_group_id            = aws_security_group.production_database[0].id
  description                  = "Apps on the production hosts"
  ip_protocol                  = "tcp"
  from_port                    = local.production_database_port
  to_port                      = local.production_database_port
  referenced_security_group_id = one(module.production_pool[*].security_group_id)
}

resource "aws_vpc_security_group_ingress_rule" "production_database_hub" {
  count                        = var.enable_production_database ? 1 : 0
  security_group_id            = aws_security_group.production_database[0].id
  description                  = "The Hub, which administers it"
  ip_protocol                  = "tcp"
  from_port                    = local.production_database_port
  to_port                      = local.production_database_port
  referenced_security_group_id = aws_security_group.instance.id
}

resource "aws_db_parameter_group" "production_database" {
  count  = var.enable_production_database ? 1 : 0
  name   = "${local.production_database_name}-pg17"
  family = "postgres17"
  tags   = { Project = var.project_name }

  # Several common clients refuse the RDS certificate unless the app ships Amazon's
  # CA, so with TLS forced an app that works in its preview would fail here. TLS
  # stays available, and the Hub always uses it and checks the certificate.
  parameter {
    name  = "rds.force_ssl"
    value = "0"
  }

  # Extensions that reach other servers or AWS are left out: aws_s3, aws_lambda,
  # dblink, postgres_fdw, pg_cron.
  parameter {
    name         = "rds.allowed_extensions"
    value        = "btree_gin,btree_gist,citext,cube,earthdistance,fuzzystrmatch,hstore,intarray,ltree,pg_trgm,pgcrypto,tablefunc,unaccent,uuid-ossp,vector"
    apply_method = "pending-reboot"
  }

  # Per connection, in KiB: one query cannot fill the disk all apps share.
  parameter {
    name  = "temp_file_limit"
    value = "2097152"
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_db_instance" "production_database" {
  count = var.enable_production_database ? 1 : 0

  identifier                 = local.production_database_name
  engine                     = "postgres"
  engine_version             = "17"
  auto_minor_version_upgrade = true
  instance_class             = var.production_database_instance_class
  multi_az                   = var.production_database_multi_az

  allocated_storage     = var.production_database_storage.allocated
  max_allocated_storage = var.production_database_storage.max
  storage_type          = "gp3"
  storage_encrypted     = true

  # RDS makes the password, keeps it in Secrets Manager and changes it. It is in no
  # Terraform state and in no .env.
  username                    = "hub_admin"
  manage_master_user_password = true

  db_subnet_group_name   = aws_db_subnet_group.production_database[0].name
  vpc_security_group_ids = [aws_security_group.production_database[0].id]
  parameter_group_name   = aws_db_parameter_group.production_database[0].name
  publicly_accessible    = false
  port                   = local.production_database_port

  backup_retention_period = var.production_database_retention_days
  copy_tags_to_snapshot   = true

  # Turning enable_production_database off fails here on purpose. Whoever means it
  # turns this off first.
  deletion_protection       = true
  delete_automated_backups  = false
  skip_final_snapshot       = false
  final_snapshot_identifier = "${local.production_database_name}-final"

  # AgentHubCost: docs/deployment/production-costs.md.
  tags = {
    Name         = local.production_database_name
    Project      = var.project_name
    AgentHubCost = "production-database"
  }

  lifecycle {
    precondition {
      condition     = var.enable_production_pool && var.enable_instance_ssm
      error_message = "enable_production_database needs enable_production_pool, whose hosts the apps run on, and enable_instance_ssm, whose role carries the Hub's rights."
    }
    precondition {
      condition     = var.production_database_max_apps * var.production_database_app_storage_gib <= var.production_database_storage.max
      error_message = "production_database_storage.max is less than all apps may store together."
    }
    # Here and not in the variable: before Terraform 1.9 a variable's validation may
    # only refer to that variable.
    precondition {
      condition     = var.production_database_final_backup_days >= var.production_database_retention_days
      error_message = "production_database_final_backup_days must not be below production_database_retention_days: the instance's own backups still hold the data that long."
    }
  }
}

# Last backups of deleted projects.
resource "aws_s3_bucket" "production_database" {
  count  = var.enable_production_database ? 1 : 0
  bucket = local.production_database_bucket

  tags = {
    Name         = local.production_database_bucket
    Project      = var.project_name
    AgentHubCost = "production-database"
  }
}

resource "aws_s3_bucket_public_access_block" "production_database" {
  count                   = var.enable_production_database ? 1 : 0
  bucket                  = aws_s3_bucket.production_database[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "production_database" {
  count  = var.enable_production_database ? 1 : 0
  bucket = aws_s3_bucket.production_database[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# The Hub removes a backup when its time is up. This is for one it could not.
resource "aws_s3_bucket_lifecycle_configuration" "production_database" {
  count  = var.enable_production_database ? 1 : 0
  bucket = aws_s3_bucket.production_database[0].id
  rule {
    id     = "final-backups"
    status = "Enabled"
    filter {
      prefix = "final/"
    }
    expiration {
      days = var.production_database_final_backup_days + 7
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

resource "aws_iam_role_policy" "hub_production_database" {
  count = var.enable_production_database && var.enable_instance_ssm ? 1 : 0
  name  = "production-database"
  role  = aws_iam_role.ec2_ssm[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "Look"
        Effect   = "Allow"
        Action   = ["rds:DescribeDBInstances"]
        Resource = ["${local.production_database_arn}:db:*"]
      },
      {
        # Reads the live instance and creates a copy: IAM checks both, and the groups
        # the copy is put in.
        Sid    = "Copy"
        Effect = "Allow"
        Action = ["rds:RestoreDBInstanceToPointInTime"]
        Resource = [
          "${local.production_database_arn}:db:${local.production_database_name}",
          "${local.production_database_arn}:db:${local.production_database_copy_prefix}*",
          "${local.production_database_arn}:auto-backup:*",
          "${local.production_database_arn}:subgrp:${local.production_database_name}",
          "${local.production_database_arn}:pg:${local.production_database_name}-pg17",
          "${local.production_database_arn}:og:default:postgres-17",
        ]
      },
      {
        Sid    = "ChangeAndDeleteCopies"
        Effect = "Allow"
        Action = ["rds:AddTagsToResource", "rds:ModifyDBInstance", "rds:DeleteDBInstance"]
        Resource = [
          "${local.production_database_arn}:db:${local.production_database_copy_prefix}*",
        ]
      },
      {
        # A change of the password is also checked against the groups the copy is in.
        Sid    = "GroupsOfCopies"
        Effect = "Allow"
        Action = ["rds:ModifyDBInstance"]
        Resource = [
          "${local.production_database_arn}:subgrp:${local.production_database_name}",
          "${local.production_database_arn}:pg:${local.production_database_name}-pg17",
          "${local.production_database_arn}:og:default:postgres-17",
        ]
      },
      {
        Sid      = "AdminPassword"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [aws_db_instance.production_database[0].master_user_secret[0].secret_arn]
      },
      {
        Sid      = "FinalBackups"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:AbortMultipartUpload"]
        Resource = ["${aws_s3_bucket.production_database[0].arn}/final/*"]
      },
    ]
  })
}
