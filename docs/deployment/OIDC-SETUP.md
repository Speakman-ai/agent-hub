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
`desktop-installers.yml` (Windows and Linux) and `editor-build.yml`.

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

The role has **no EC2 or SSM permissions**. The ECR rollout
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

## GitHub repo variables and secrets

Settings → Secrets and variables → Actions.

### Repository variables (plaintext)

| Name                       | Value                                                                | Required                                         | Notes                                                                                                                                            |
| -------------------------- | -------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AWS_DEPLOY_ROLE_ARN`      | `arn:aws:iam::<ACCOUNT_ID>:role/agent-hub-github-actions-deploy`     | yes                                              | The release upload role (`release_deploy_role_arn` output).                                                                                      |
| `AGENT_HUB_RELEASE_BUCKET` | `agent-hub-releases-<ACCOUNT_ID>`                                    | yes                                              | Release bucket (`release_bucket_name` output). The release scripts have no default and stop when it is unset; the Terraform job requires it too. |
| `AGENT_HUB_RELEASE_REGION` | `us-east-2`                                                          | optional (defaults to `us-east-2`)               | Region of the release bucket.                                                                                                                    |
| `VITE_RELEASE_BUCKET_BASE` | `https://agent-hub-releases-<ACCOUNT_ID>.s3.us-east-2.amazonaws.com` | optional                                         | Built into the web client by the image build (`ecr-publish-rollout-docker-dev.yml`) for the Hub's desktop download link. Unset hides the link.   |
| `ECR_REGISTRY`             | `public.ecr.aws/<alias>`                                             | optional (defaults to `public.ecr.aws/h9t4v7h0`) | Registry the images are pushed to and the Hub and runner fleet pull from. See [ecr-registry-cutover.md](ecr-registry-cutover.md).                |
| `ECR_PUSH_ROLE_ARN`        | `arn:aws:iam::<ACCOUNT_ID>:role/agent-hub-ci-ecr-push`               | yes, to publish images                           | Push role in the account that owns `ECR_REGISTRY` (`github_oidc_role_arn` output).                                                               |
| `ECR_MIRROR_REGISTRY`      | `public.ecr.aws/<alias>`                                             | optional, unset by default                       | Dual publish during a registry move: every pushed image is also copied here.                                                                     |
| `ECR_MIRROR_PUSH_ROLE_ARN` | `arn:aws:iam::<ACCOUNT_ID>:role/agent-hub-ci-ecr-push`               | with `ECR_MIRROR_REGISTRY`                       | Push role in the account that owns `ECR_MIRROR_REGISTRY`.                                                                                        |
| `AWS_REGION`               | `us-east-2`                                                          | optional (defaults to `us-east-2`)               | Region for the AWS calls in the release and rollout workflows.                                                                                   |

### Repository secrets

| Name          | Required                  | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RELEASE_PAT` | yes (for release-all.yml) | A **fine-grained personal access token** (or GitHub App installation token) scoped to `Speakman-ai/agent-hub` with `Contents: Read and write` permission. Used by the `release` job to push the version-bump commit + tag and to call `gh release create`. We require a PAT (instead of the default `GITHUB_TOKEN`) for two reasons: (1) `GITHUB_TOKEN` pushes cannot bypass branch protection on `main`, which blocks the version-bump commit; and (2) commits pushed with `GITHUB_TOKEN` do not re-trigger workflows, so CI would never run against the `chore(release): vX.Y.Z` commit. |

**We picked a PAT over a GitHub App** for initial simplicity. When we add more
automated repo mutations, migrate to a GitHub App (e.g. `actions/create-github-app-token@v1`)
and remove `RELEASE_PAT`.

## Removed pm2 deploy workflows

`deploy-dev.yml`, `deploy-prod-2.yml` and `release-prod.yml` rolled tagged
releases to pm2 EC2 hosts (`agent-hub-server`, `agent-hub-prod`,
`agent-hub-prod-2`) over SSM in the previous AWS account. They never ran from
this repository and stopped working when `AWS_DEPLOY_ROLE_ARN` moved to the
upload-only role, so they were removed. Releases and the Hub rollout go through
`release-all.yml` and `ecr-publish-rollout-docker-dev.yml`; git history has the
old workflows.
