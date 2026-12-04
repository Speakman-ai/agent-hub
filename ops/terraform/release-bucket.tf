# ──────────────────────────────────────────────────────────────────────────────
# Release bucket + the GitHub Actions role that uploads to it.
#
# The bucket holds everything the desktop app and the Code mode editor download:
#   v<version>/      desktop installers, update zips and blockmaps
#   desktop/stable/  the electron-updater feed (latest-mac.yml, latest.yml,
#                    latest-linux.yml), always written last by the release jobs
#   code-server/     our code-server editor builds and their manifest
# Those three prefixes are public-read; nothing else in the bucket is.
#
# The release workflows (release-all.yml, release-prod.yml,
# desktop-installers.yml, editor-build.yml) assume the role through the
# AWS_DEPLOY_ROLE_ARN GitHub Variable and upload to the bucket named by the
# AGENT_HUB_RELEASE_BUCKET GitHub Variable. The Terraform job feeds that same
# Variable in as release_bucket_name, so the bucket Terraform manages is the
# bucket the release jobs write to. Compare the release_deploy_role_arn output
# with AWS_DEPLOY_ROLE_ARN.
#
# Both resources were first created by hand and are adopted with the import
# blocks below (Terraform >= 1.7 for for_each on import). The adopting plan
# changes no setting and replaces nothing; it only retags both resources
# ManagedBy=terraform (they were tagged manual-pending-terraform-import).
# Once they are in state the import blocks are no-ops.
# ──────────────────────────────────────────────────────────────────────────────

locals {
  release_bucket_enabled = var.manage_release_bucket && var.manage_github_oidc_role
  release_bucket_name    = trimspace(var.release_bucket_name)
  release_bucket_arn     = "arn:aws:s3:::${local.release_bucket_name}"
  release_import         = local.release_bucket_enabled ? toset(["this"]) : toset([])

  # Project keeps the value the resources were created with, so adopting them
  # changes one tag: ManagedBy, from the hand-created marker to terraform.
  release_tags = {
    Project   = "agent-hub"
    ManagedBy = "terraform"
  }
}

resource "aws_s3_bucket" "releases" {
  count  = local.release_bucket_enabled ? 1 : 0
  bucket = local.release_bucket_name

  tags = merge(local.release_tags, { Purpose = "desktop-and-editor-releases" })

  lifecycle {
    precondition {
      condition     = length(local.release_bucket_name) > 0
      error_message = "manage_release_bucket = true needs release_bucket_name (the AGENT_HUB_RELEASE_BUCKET GitHub Variable in CI, TF_VAR_release_bucket_name locally)."
    }
  }
}

resource "aws_s3_bucket_ownership_controls" "releases" {
  count  = local.release_bucket_enabled ? 1 : 0
  bucket = aws_s3_bucket.releases[0].id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# ACLs stay blocked. Public bucket policies must be allowed, or the public-read
# statement below would be rejected (BlockPublicPolicy) or ignored
# (RestrictPublicBuckets).
resource "aws_s3_bucket_public_access_block" "releases" {
  count                   = local.release_bucket_enabled ? 1 : 0
  bucket                  = aws_s3_bucket.releases[0].id
  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = false
  restrict_public_buckets = false
}

resource "aws_s3_bucket_server_side_encryption_configuration" "releases" {
  count  = local.release_bucket_enabled ? 1 : 0
  bucket = aws_s3_bucket.releases[0].id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = false
  }
}

resource "aws_s3_bucket_policy" "releases" {
  count  = local.release_bucket_enabled ? 1 : 0
  bucket = aws_s3_bucket.releases[0].id

  # Applied after the public access block so S3 accepts a public policy.
  depends_on = [aws_s3_bucket_public_access_block.releases]

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "PublicReadReleaseArtifacts"
        Effect    = "Allow"
        Principal = "*"
        Action    = "s3:GetObject"
        Resource = [
          "${local.release_bucket_arn}/v*",
          "${local.release_bucket_arn}/desktop/*",
          "${local.release_bucket_arn}/code-server/*",
        ]
      },
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [local.release_bucket_arn, "${local.release_bucket_arn}/*"]
        Condition = {
          Bool = { "aws:SecureTransport" = "false" }
        }
      },
    ]
  })
}

resource "aws_iam_role" "release_deploy" {
  count = local.release_bucket_enabled ? 1 : 0

  name                 = var.release_deploy_role_name
  description          = "GitHub Actions: upload desktop and editor release artifacts to ${local.release_bucket_name}"
  path                 = "/"
  max_session_duration = 21600

  # Releases run from main (editor builds, manual dispatch) and from version
  # tags (release-all.yml checks out the tag). No environment or PR subjects.
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Federated = local.github_oidc_provider_arn }
        Action    = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          }
          StringLike = {
            "token.actions.githubusercontent.com:sub" = [
              "repo:${var.github_repo_owner}/${var.github_repo_name}:ref:refs/heads/main",
              "repo:${var.github_repo_owner}/${var.github_repo_name}:ref:refs/tags/*",
            ]
          }
        }
      }
    ]
  })

  tags = local.release_tags
}

# Upload only. ListBucket lets `aws s3 cp` and the release scripts check what is
# already published; there is no DeleteObject, so a release job cannot remove
# an earlier release.
resource "aws_iam_role_policy" "release_deploy" {
  count = local.release_bucket_enabled ? 1 : 0

  name = "release-bucket-upload"
  role = aws_iam_role.release_deploy[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ListReleaseBucket"
        Effect   = "Allow"
        Action   = ["s3:ListBucket", "s3:GetBucketLocation"]
        Resource = local.release_bucket_arn
      },
      {
        Sid      = "UploadReleaseArtifacts"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:GetObject", "s3:AbortMultipartUpload"]
        Resource = "${local.release_bucket_arn}/*"
      },
    ]
  })
}

import {
  for_each = local.release_import
  to       = aws_s3_bucket.releases[0]
  id       = local.release_bucket_name
}

import {
  for_each = local.release_import
  to       = aws_s3_bucket_ownership_controls.releases[0]
  id       = local.release_bucket_name
}

import {
  for_each = local.release_import
  to       = aws_s3_bucket_public_access_block.releases[0]
  id       = local.release_bucket_name
}

import {
  for_each = local.release_import
  to       = aws_s3_bucket_server_side_encryption_configuration.releases[0]
  id       = local.release_bucket_name
}

import {
  for_each = local.release_import
  to       = aws_s3_bucket_policy.releases[0]
  id       = local.release_bucket_name
}

import {
  for_each = local.release_import
  to       = aws_iam_role.release_deploy[0]
  id       = var.release_deploy_role_name
}

import {
  for_each = local.release_import
  to       = aws_iam_role_policy.release_deploy[0]
  id       = "${var.release_deploy_role_name}:release-bucket-upload"
}

check "release_deploy_role_matches_github_variable" {
  assert {
    # Conditional, not ||: Terraform evaluates both sides of ||, and the role
    # index does not exist when the release bucket is not managed here.
    condition = (
      local.release_bucket_enabled && trimspace(var.expected_release_deploy_role_arn) != ""
      ? trimspace(var.expected_release_deploy_role_arn) == aws_iam_role.release_deploy[0].arn
      : true
    )
    error_message = "The AWS_DEPLOY_ROLE_ARN GitHub Variable does not name the release role Terraform manages (see the release_deploy_role_arn output). Release jobs would upload with a different role."
  }
}

output "release_bucket_name" {
  description = "Release bucket. Must equal the AGENT_HUB_RELEASE_BUCKET GitHub Variable."
  value       = local.release_bucket_enabled ? aws_s3_bucket.releases[0].id : null
}

output "release_bucket_public_base_url" {
  description = "Public HTTPS base of the release bucket. Set the VITE_RELEASE_BUCKET_BASE GitHub Variable to this value."
  value       = local.release_bucket_enabled ? "https://${aws_s3_bucket.releases[0].id}.s3.${aws_s3_bucket.releases[0].region}.amazonaws.com" : null
}

output "release_deploy_role_arn" {
  description = "Role the release workflows assume. Must equal the AWS_DEPLOY_ROLE_ARN GitHub Variable."
  value       = local.release_bucket_enabled ? aws_iam_role.release_deploy[0].arn : null
}
