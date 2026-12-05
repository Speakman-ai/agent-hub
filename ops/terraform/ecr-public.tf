# ECR Public repositories for Agent Hub images.
#
# Every account gets its own registry alias (`public.ecr.aws/<alias>`), so the
# registry an image lives in is part of its pull URI. One value names the
# registry everywhere:
#
#   - CI:        the ECR_REGISTRY GitHub Variable (push target, rollout, bake,
#                and the fleet image passed to the release Terraform apply).
#   - Terraform: var.agent_hub_image_registry, which release-all.yml fills from
#                that same Variable. It rewrites the registry part of the Hub,
#                runner and desktop image URIs (locals-agent-hub.tf).
#   - Hub host:  /etc/agent-hub/image-registry, written by the rollout step from
#                that same Variable (agenthub-server-run.sh reads it on start).
#
# Moving to another registry is a variable change plus a roll, not a code
# change. Runbook: docs/deployment/ecr-registry-cutover.md.
#
# Repository management is opt-in (var.manage_ecr_public_repositories) and set
# in exactly one stack per account: the prod stack owns the repos in its own
# account. Repos are shared infrastructure, so they carry prevent_destroy and
# never force_destroy: a `terraform destroy` of the stack must not delete the
# images every host and runner pulls.
#
# Registries created by hand before this file managed them (the vendor default
# `h9t4v7h0` is one) are left alone. Create repos in an unmanaged account with:
#
#   AWS_PROFILE=<account> aws ecr-public create-repository \
#     --region us-east-1 --repository-name agent-hub
#   (repeat for agent-hub-finalize-runner and agent-hub-desktop)
#
# Pushes go through the GitHub OIDC role in github-oidc.tf, whose policy already
# names these three repo ARNs in the caller account, so creating the repos is
# all the push role needs.

locals {
  ecr_public_repositories = var.manage_ecr_public_repositories ? {
    (var.ecr_public_repo_name) = {
      description = "Agent Hub server image: the self-hosted Hub (API, web client, agent CLIs)."
      about_text  = "Agent Hub server. Pull `:main` for the latest build or `:vX.Y.Z` for a release."
    }
    (var.ecr_public_finalize_runner_repo_name) = {
      description = "Agent Hub Finalize CI runner (ubuntu-24.04, Docker-in-Docker)."
      about_text  = "Runner image for Agent Hub Finalize CI jobs. Tagged in lockstep with agent-hub."
    }
    (var.ecr_public_desktop_repo_name) = {
      description = "Agent Hub agent desktop (Xvfb, openbox, Chromium, control daemon)."
      about_text  = "Desktop image for the Agent Hub computer tool. Tagged in lockstep with agent-hub."
    }
  } : {}

  # Registry these repos live in. AWS assigns the alias, so it is read back
  # from the server repo's URI instead of being configured.
  ecr_public_managed_registry_uri = (
    var.manage_ecr_public_repositories
    ? trimsuffix(aws_ecrpublic_repository.images[var.ecr_public_repo_name].repository_uri, "/${var.ecr_public_repo_name}")
    : null
  )
}

resource "aws_ecrpublic_repository" "images" {
  for_each = local.ecr_public_repositories
  provider = aws.ecr_public

  repository_name = each.key

  catalog_data {
    description       = each.value.description
    about_text        = each.value.about_text
    architectures     = ["x86-64"]
    operating_systems = ["Linux"]
  }

  tags = {
    Name      = each.key
    Project   = var.project_name
    ManagedBy = "terraform"
  }

  lifecycle {
    prevent_destroy = true
  }
}

output "ecr_public_managed_registry_uri" {
  description = "Registry base of the repos this stack manages (public.ecr.aws/<alias>). Set the ECR_REGISTRY GitHub Variable to this value to publish and pull from it. Null when manage_ecr_public_repositories is false."
  value       = local.ecr_public_managed_registry_uri
}

output "ecr_public_repository_uri" {
  description = "Pull URI for the Agent Hub container image, e.g. public.ecr.aws/h9t4v7h0/agent-hub"
  value       = "${local.ecr_public_registry_base}/${var.ecr_public_repo_name}"
}

output "ecr_public_finalize_runner_repository_uri" {
  description = "Pull URI for the Finalize DinD runner image, e.g. public.ecr.aws/h9t4v7h0/agent-hub-finalize-runner"
  value       = "${local.ecr_public_registry_base}/${var.ecr_public_finalize_runner_repo_name}"
}

output "ecr_public_image_uri_main" {
  description = "Default image URI consumed by the EC2 bootstrap (tag = main)."
  value       = "${local.ecr_public_registry_base}/${var.ecr_public_repo_name}:main"
}

output "ecr_public_finalize_runner_image_uri_main" {
  description = "Default Finalize runner image URI (tag = main, pushed in lockstep with agent-hub)."
  value       = "${local.ecr_public_registry_base}/${var.ecr_public_finalize_runner_repo_name}:main"
}

output "ecr_public_desktop_repository_uri" {
  description = "Pull URI for the agent desktop image, e.g. public.ecr.aws/h9t4v7h0/agent-hub-desktop"
  value       = "${local.ecr_public_registry_base}/${var.ecr_public_desktop_repo_name}"
}
