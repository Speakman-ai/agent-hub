# AWS OIDC Setup for GitHub Actions Releases

GitHub Actions reaches AWS **without long-lived access keys**: workflows use
GitHub's OIDC identity provider to assume IAM roles scoped to this repository.
This page covers the release upload role, `agent-hub-github-actions-deploy`,
and the release bucket it writes to. Both live in the prod account (us-east-2)
and are managed by Terraform in `ops/terraform/release-bucket.tf`, applied by
the `terraform-apply` job of `release-all.yml`.

## Release bucket

The bucket is named `agent-hub-releases-<ACCOUNT_ID>`. The name embeds the
account id, so it is not committed anywhere in the repo: it comes from the
`AGENT_HUB_RELEASE_BUCKET` GitHub Variable, which the release jobs upload to and
the Terraform job passes in as `release_bucket_name`.

| Prefix         | Contents                                                                                              | Access      |
| -------------- | ----------------------------------------------------------------------------------------------------- | ----------- |
| `v<version>/`  | macOS DMGs and update zips, Windows installer, Linux AppImage and deb, blockmaps                      | public read |
| `desktop/`     | the electron-updater feed under `desktop/stable/`: `latest-mac.yml`, `latest.yml`, `latest-linux.yml` | public read |
| `code-server/` | our code-server editor builds, checksums and `manifest.json`                                          | public read |
| anything else  | (nothing is written elsewhere)                                                                        | private     |

Settings, as Terraform defines them:

- SSE-S3 (`AES256`) default encryption, bucket keys off.
- Object ownership `BucketOwnerEnforced`, so ACLs are disabled.
- Public access block: `BlockPublicAcls` and `IgnorePublicAcls` on;
  `BlockPublicPolicy` and `RestrictPublicBuckets` off, which the public-read
  bucket policy needs.
- Bucket policy: `PublicReadReleaseArtifacts` allows anonymous `s3:GetObject`
  on `v*`, `desktop/*` and `code-server/*`; `DenyInsecureTransport` denies
  every request without TLS.

Installed desktop apps read the update feed and the installers over public
HTTPS without credentials. Before building, the release scripts write
`desktop/stable/.publish-check` and fetch it over public HTTPS; if either step
fails, the job stops and the error names the missing permission or bucket
policy. The feed files are always written last.

**Releases published before the move to this account stay where they were**,
in the bucket `agent-hub-prod-releases` in the previous AWS account. They were
not copied, and this account cannot read that bucket. Desktop apps installed
from those releases check the old feed for updates until they are reinstalled
from a release in the new bucket.

## The upload role

`agent-hub-github-actions-deploy` is assumed by `release-all.yml` (`build-mac`),
`desktop-installers.yml` (Windows and Linux), `release-prod.yml` (`build-mac`)
and `editor-build.yml`.

### Trust policy

Only this repository's `main` branch and tags may assume it. Max session
duration is 6 hours, enough for the longest editor build.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
        },
        "StringLike": {
          "token.actions.githubusercontent.com:sub": [
            "repo:Speakman-ai/agent-hub:ref:refs/heads/main",
            "repo:Speakman-ai/agent-hub:ref:refs/tags/*"
          ]
        }
      }
    }
  ]
}
```

The OIDC provider is the account's `token.actions.githubusercontent.com`
provider (`aws_iam_openid_connect_provider.github` in `ops/terraform/github-oidc.tf`).

### Permissions (inline policy `release-bucket-upload`)

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListReleaseBucket",
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:GetBucketLocation"],
      "Resource": "arn:aws:s3:::agent-hub-releases-<ACCOUNT_ID>"
    },
    {
      "Sid": "UploadReleaseArtifacts",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:AbortMultipartUpload"],
      "Resource": "arn:aws:s3:::agent-hub-releases-<ACCOUNT_ID>/*"
    }
  ]
}
```

`s3:ListBucket` is needed: `editor-build.yml` lists the revision's prefix to
refuse republishing, and without it S3 answers a missing key with `403` instead
of `404`. There is no `s3:DeleteObject`, so a release job cannot remove an
earlier release, and no access to any other bucket.

The role has **no EC2 or SSM permissions**. The manual pm2 rollout workflows
that resolve instances and run `ssm:SendCommand` with `AWS_DEPLOY_ROLE_ARN`
(`deploy-dev.yml`, `deploy-prod-2.yml` and the `deploy-prod-1` job of
`release-prod.yml`) cannot deploy with it. The ECR rollout
(`ecr-publish-rollout-docker-dev.yml`) uses its own role,
`agent-hub-ci-ecr-push`, defined in `ops/terraform/github-oidc.tf` and
`ops/terraform/iam-ci-ssm-deploy.tf`.

### Checking Terraform against the GitHub Variables

`terraform output` in `ops/terraform` prints:

| Output                           | Must equal GitHub Variable |
| -------------------------------- | -------------------------- |
| `release_bucket_name`            | `AGENT_HUB_RELEASE_BUCKET` |
| `release_deploy_role_arn`        | `AWS_DEPLOY_ROLE_ARN`      |
| `release_bucket_public_base_url` | `VITE_RELEASE_BUCKET_BASE` |

The Terraform job passes `AWS_DEPLOY_ROLE_ARN` in as
`expected_release_deploy_role_arn`; a check prints a warning in the plan when
it names another role.

## pm2 hosts: SSM-managed instances

Each of the three EC2 instances must:

- Have the **SSM Agent** installed and running (Amazon Linux 2/2023 and recent
  Ubuntu AMIs ship with it; otherwise install per the AWS docs).
- Have an **instance profile** attached whose role includes the
  `AmazonSSMManagedInstanceCore` managed policy (so the SSM Agent can register
  with SSM).
- Be tagged `Name=agent-hub-server`, `Name=agent-hub-prod`, or
  `Name=agent-hub-prod-2` exactly. The workflows resolve instance IDs by this
  tag and fail if zero or multiple matches are found.

Verify with:

```sh
aws ssm describe-instance-information \
  --filters "Key=tag:Name,Values=agent-hub-server,agent-hub-prod,agent-hub-prod-2" \
  --query 'InstanceInformationList[].[InstanceId,Name,PingStatus]' \
  --output table
```

All three should show `PingStatus=Online`.

## GitHub repo variables and secrets

Settings → Secrets and variables → Actions.

### Repository variables (plaintext)

| Name                       | Value                                                                | Required                                          | Notes                                                                                                                                            |
| -------------------------- | -------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AWS_DEPLOY_ROLE_ARN`      | `arn:aws:iam::<ACCOUNT_ID>:role/agent-hub-github-actions-deploy`     | yes                                               | The release upload role (`release_deploy_role_arn` output).                                                                                      |
| `AGENT_HUB_RELEASE_BUCKET` | `agent-hub-releases-<ACCOUNT_ID>`                                    | yes                                               | Release bucket (`release_bucket_name` output). The release scripts have no default and stop when it is unset; the Terraform job requires it too. |
| `AGENT_HUB_RELEASE_REGION` | `us-east-2`                                                          | optional (defaults to `us-east-2`)                | Region of the release bucket.                                                                                                                    |
| `VITE_RELEASE_BUCKET_BASE` | `https://agent-hub-releases-<ACCOUNT_ID>.s3.us-east-2.amazonaws.com` | optional                                          | Built into the web client by the image build (`ecr-publish-rollout-docker-dev.yml`) for the Hub's desktop download link. Unset hides the link.   |
| `ECR_REGISTRY`             | `public.ecr.aws/<alias>`                                             | optional (defaults to `public.ecr.aws/h9t4v7h0`)  | Registry the images are pushed to and the Hub and runner fleet pull from. See [ecr-registry-cutover.md](ecr-registry-cutover.md).                |
| `ECR_PUSH_ROLE_ARN`        | `arn:aws:iam::<ACCOUNT_ID>:role/agent-hub-ci-ecr-push`               | yes, to publish images                            | Push role in the account that owns `ECR_REGISTRY` (`github_oidc_role_arn` output).                                                               |
| `ECR_MIRROR_REGISTRY`      | `public.ecr.aws/<alias>`                                             | optional, unset by default                        | Dual publish during a registry move: every pushed image is also copied here.                                                                     |
| `ECR_MIRROR_PUSH_ROLE_ARN` | `arn:aws:iam::<ACCOUNT_ID>:role/agent-hub-ci-ecr-push`               | with `ECR_MIRROR_REGISTRY`                        | Push role in the account that owns `ECR_MIRROR_REGISTRY`.                                                                                        |
| `AWS_REGION`               | `us-east-2`                                                          | optional (defaults to `us-east-2`)                | Override if instances move regions.                                                                                                              |
| `DEPLOY_PATH`              | `/home/agenthub/agent-hub`                                           | optional (defaults to `/home/agenthub/agent-hub`) | Absolute path to the checkout on each EC2 instance. Set to `/home/ubuntu/agent-hub` or whatever applies if different.                            |

### Repository secrets

| Name          | Required                   | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RELEASE_PAT` | yes (for release-prod.yml) | A **fine-grained personal access token** (or GitHub App installation token) scoped to `Speakman-ai/agent-hub` with `Contents: Read and write` permission. Used by the `release` job to push the version-bump commit + tag and to call `gh release create`. We require a PAT (instead of the default `GITHUB_TOKEN`) for two reasons: (1) `GITHUB_TOKEN` pushes cannot bypass branch protection on `main`, which blocks the version-bump commit; and (2) commits pushed with `GITHUB_TOKEN` do not re-trigger workflows, so CI would never run against the `chore(release): vX.Y.Z` commit. A known side effect of using a PAT is that the bump commit _does_ re-trigger CI, which in turn would fire `deploy-dev.yml` via `workflow_run`. To prevent every prod release from also force-deploying dev, `deploy-dev.yml` explicitly skips commits whose message starts with `chore(release):`. |

**We picked a PAT over a GitHub App** for initial simplicity. When we add more
automated repo mutations, migrate to a GitHub App (e.g. `actions/create-github-app-token@v1`)
and remove `RELEASE_PAT`.

## First-deploy smoke test

1. In GitHub, run **Release & Deploy Prod** with `bump=patch` (or push a dummy
   commit to `main` to kick off **Deploy Dev** via the `workflow_run` trigger).
2. Watch the job logs. Each step logs the resolved instance ID, the SSM
   CommandId, and polls status every 10 seconds.
3. On success, hit `https://<host>/api/health` to confirm the new version is live.

## Runbook

### Rollout halted at prod-1

If `deploy-prod-1` fails, `deploy-prod-2` never runs (GitHub Actions `needs:`
halts on failure). The halt step emits a step summary explaining the failure.

**Recovery path:**

1. Inspect the failure in the job logs (stdout/stderr are dumped automatically).
2. Manually `ssh` to `agent-hub-prod` (via SSM Session Manager or bastion) and
   inspect `pm2 logs agent-hub`, `git status`, and `/api/health` directly.
3. Options:
   - **Roll forward**: fix the bug, cut a new patch release, re-run this
     workflow. prod-1 will deploy again; if healthy, prod-2 follows.
   - **Roll back**: SSH to prod-1 and `git checkout <previous-tag>`, then
     `pm2 restart agent-hub`. Do the same on prod-2 if it was already updated.
   - **Skip prod-1 for now**: re-run this workflow with only the `deploy-prod-2`
     job (Actions → re-run jobs → specific). Only do this if you've confirmed
     prod-1 is intentionally drained or removed from the load balancer.
4. After recovery, update the kanban "Incidents" column with a postmortem.

### Deploy-dev silently skipped

Because `deploy-dev.yml` is triggered by the CI workflow's `completed` event
and gated on `conclusion == 'success'`, a failed CI run produces a
`deploy-dev` run with status "Skipped". This is intentional — it's not an
error, it's the guard doing its job. Check the CI run for the actual failure.

### Wrong instance count

If `resolve` fails with "Expected exactly 1 running instance", either:

- The Name tag is missing/misspelled on the target instance, or
- Multiple instances share the tag (common after a blue/green test).

Fix by re-tagging and re-running the workflow.
