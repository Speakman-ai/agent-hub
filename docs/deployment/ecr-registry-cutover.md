# Moving the public image registry

How to move the Agent Hub images (server, Finalize runner, desktop) from one
ECR Public registry to another without taking the Hub or Finalize CI down. It
was written for the move from `public.ecr.aws/h9t4v7h0` (the old vendor
account) to `public.ecr.aws/d7m7x6k6` (the agenthub account, where everything
else for this project lives), but every step works for any pair of registries.

Run it by hand, or with the product owner's go-ahead. Nothing here deletes the
old registry or its images; rolling back is always "switch the Variables back
and roll again".

## How the registry is chosen

Every ECR Public account has its own alias, so the registry is part of each
image URI. One value names it everywhere:

| Where                                                        | Reads                                                                                                                                                      | Set by                                                                              |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Image push (`ecr-publish-rollout-docker-dev.yml`)            | `vars.ECR_REGISTRY`, role `vars.ECR_PUSH_ROLE_ARN`                                                                                                         | GitHub Variables                                                                    |
| Dual publish (same workflow)                                 | `vars.ECR_MIRROR_REGISTRY`, role `vars.ECR_MIRROR_PUSH_ROLE_ARN`                                                                                           | GitHub Variables, unset by default                                                  |
| Hub host (`/usr/local/bin/agenthub-server-run.sh`)           | `/etc/agent-hub/image-registry`, then the URI baked at first boot                                                                                          | The rollout step writes the file from `vars.ECR_REGISTRY` when that Variable is set |
| In-box and fleet Finalize job containers                     | `FINALIZE_RUNNER_IMAGE_UBUNTU_24_04` on the Hub container                                                                                                  | The Hub run script, from the runner image it pulled                                 |
| Runner fleet (ECS task definition, launch template pre-pull) | Terraform `agent_hub_image_registry`                                                                                                                       | `release-all.yml` passes `vars.ECR_REGISTRY` as `TF_VAR_agent_hub_image_registry`   |
| Fleet AMI bake (`bake-finalize-runner-ami.yml`)              | `vars.ECR_REGISTRY`                                                                                                                                        | GitHub Variable                                                                     |
| Terraform outputs, local scripts                             | `agent_hub_image_registry`, else `ecr_public_registry_alias`; `ECR_REGISTRY` env for `scripts/push-image.sh` and `ops/scripts/bake-finalize-runner-ami.sh` | -                                                                                   |

When `ECR_REGISTRY` is unset, everything falls back to `public.ecr.aws/h9t4v7h0`,
the vendor default for people running the open-source project.
`server/ecr-registry-cutover.test.ts` fails if any code or config names a
different default.

The rollout writes `/etc/agent-hub/image-registry` only when `ECR_REGISTRY` is
set, and never removes it. Unsetting the Variable therefore leaves the Hub on
whatever registry was written last; to go back, set the Variable to the old
registry explicitly.

## What runs today (checked 2026-12-04)

- **Hub host** (tag `Name=agenthub-sandbox`): the run script was written at
  first boot with `public.ecr.aws/h9t4v7h0/agent-hub:main`, `…/agent-hub-finalize-runner:main`
  and `…/agent-hub-desktop:main`, and swaps the tag from `/etc/agent-hub/image-tag`
  (the release tag of the last rollout). It has no registry override yet; the
  first rollout with `ECR_REGISTRY` set adds it.
- **Runner fleet**: ECS service `agenthub-finalize-runner-agent` on cluster
  `agenthub-finalize-runner` runs task definition `agenthub-finalize-runner-agent`
  with image `public.ecr.aws/h9t4v7h0/agent-hub-finalize-runner:<release tag>`.
  The launch template pre-pulls the same image at boot; the Auto Scaling group
  uses its `$Latest` version.
- **New registry**: the agenthub account's registry exists with default alias
  `d7m7x6k6` and no repositories yet.
- **Push role**: `agent-hub-ci-ecr-push` in the agenthub account (the role
  `DOCKER_DEPLOY_ROLE_ARN` already names) trusts this repo's `main` branch,
  tags and environments, and its policy already allows pushes to
  `agent-hub`, `agent-hub-finalize-runner` and `agent-hub-desktop` in its own
  account. Creating the repos is all it needs. No new role.

## Risks to keep in mind

- **A release during the switch.** Releases are the only thing that publishes
  and rolls (`release-all.yml`). Do not cut one between swapping the Variables
  and verifying, unless the release is how you roll (step 3).
- **Hub instance stop and start.** The first release Terraform apply after
  `ECR_REGISTRY` names a new registry changes the Hub instance's rendered user
  data. AWS applies a user-data change by stopping and starting the instance:
  expect a few minutes of Hub downtime at that apply, the same as any other
  user-data change. The data volume and root disk are kept, so the Hub comes
  back on the registry in `/etc/agent-hub/image-registry`. Plan the release
  for a quiet time.
- **Pull limits.** ECR Public allows 1 unauthenticated pull per second and
  500 GB a month per source; authenticated pulls get 10 per second, and pulls
  to ECS or EC2 in AWS are capped at 10 per second. The Hub and runner hosts
  pull without logging in today, as they do from the old registry, so the
  limits are unchanged. A fleet scale-out of many hosts at once is the case
  most likely to hit the per-second limit; the run script and the pre-pull
  retry.
- **Cached images on runner hosts.** Running hosts hold the runner image under
  the old name. After the switch the Hub hands out the new name, so a host
  pulls it on its next job. The layers are the same digests, so that is a
  manifest fetch, not a full download.
- **Pull on every Hub restart.** The Hub pulls the server, runner and desktop
  images on every start and refuses to start if the server image will not
  pull. The new registry must hold the tag in `/etc/agent-hub/image-tag`
  before the Hub points at it (step 2 makes sure of that).
- **Mirror failures hold the rollout.** With dual publish on, a failed copy
  fails the push job, which skips the Hub rollout. That is on purpose: the two
  registries must hold the same tags. Unset `ECR_MIRROR_REGISTRY` to publish to
  the primary alone.

## Step 0: make the mechanism visible, with no change

1. Write down the current values of the GitHub Variables `ECR_REGISTRY` and
   `ECR_PUSH_ROLE_ARN`. Rollback needs them.
2. If `ECR_REGISTRY` is unset, set it to `public.ecr.aws/h9t4v7h0` (the value
   everything already uses).
3. At the next release, check the Hub host over SSM:
   `grep -c /etc/agent-hub/image-registry /usr/local/bin/agenthub-server-run.sh`
   prints `1` and `cat /etc/agent-hub/image-registry` prints the old registry.
   The release Terraform plan shows no image change.

## Step 1: preconditions

1. Terraform has created the repos. `manage_ecr_public_repositories = true` is
   in `environments/prod/prod.tfvars`, so the release Terraform apply after
   this change merges creates them. Check with the agenthub profile:

   ```sh
   aws ecr-public describe-repositories --region us-east-1 \
     --query 'repositories[].repositoryUri'
   ```

   It lists `public.ecr.aws/d7m7x6k6/agent-hub`, `…/agent-hub-finalize-runner`
   and `…/agent-hub-desktop`. `terraform output ecr_public_managed_registry_uri`
   prints `public.ecr.aws/d7m7x6k6`.

2. The push role works. Step 2's first run proves it: it pushes to the new
   registry only after the old one has succeeded.

## Step 2: dual publish

1. Set GitHub Variables:
   - `ECR_MIRROR_REGISTRY` = `public.ecr.aws/d7m7x6k6`
   - `ECR_MIRROR_PUSH_ROLE_ARN` = the ARN of `agent-hub-ci-ecr-push` in the
     agenthub account (the same value as `DOCKER_DEPLOY_ROLE_ARN`)
2. Run **Actions → Push agent-hub image to ECR Public** on `main` with rollout
   off. The job summary
   gains a "Mirrored to public.ecr.aws/d7m7x6k6" section listing the tags.
   Every release from now on publishes to both.
3. Seed the tags that were published before dual publish started: the release
   tag the Hub runs (`cat /etc/agent-hub/image-tag` on the host) and the tag in
   the fleet's task definition (usually the same). Log in to the new registry
   with the agenthub profile and copy each repo:

   ```sh
   aws ecr-public get-login-password --region us-east-1 \
     | docker login --username AWS --password-stdin public.ecr.aws
   for repo in agent-hub agent-hub-finalize-runner agent-hub-desktop; do
     ops/scripts/ecr-public-copy-images.sh \
       --from public.ecr.aws/h9t4v7h0 --to public.ecr.aws/d7m7x6k6 \
       --repo "$repo" --source v2.31.296
   done
   ```

   The script copies by manifest, without rebuilding, and fails unless the new
   tag has the same digest as the old one. Old releases are not copied: a
   rollback to an old release keeps using the old registry, which stays.

4. Check both registries serve the same digests (no login needed):

   ```sh
   for ref in agent-hub:main agent-hub:v2.31.296 agent-hub-finalize-runner:v2.31.296; do
     for reg in public.ecr.aws/h9t4v7h0 public.ecr.aws/d7m7x6k6; do
       printf '%s/%s ' "$reg" "$ref"
       docker buildx imagetools inspect --format '{{json .Manifest}}' "$reg/$ref" \
         | grep -oE 'sha256:[a-f0-9]{64}' | head -1
     done
   done
   ```

## Step 3: switch pulls

Do this when no release is running and none will start until step 4 is done.

1. Swap the GitHub Variables in one sitting:
   - `ECR_REGISTRY` = `public.ecr.aws/d7m7x6k6`
   - `ECR_PUSH_ROLE_ARN` = the agenthub account's `agent-hub-ci-ecr-push` ARN
   - `ECR_MIRROR_REGISTRY` = `public.ecr.aws/h9t4v7h0`
   - `ECR_MIRROR_PUSH_ROLE_ARN` = the old `ECR_PUSH_ROLE_ARN` value from step 0

   Nothing pulls differently yet; this only changes what the next run does.
   From here the new registry is primary and the old one keeps getting every
   image, so rolling back stays a Variable change.

2. Cut a release (**Actions → Release**). In order, it:
   - pushes the release tag to the new registry and copies it to the old one;
   - rolls the Hub: writes `/etc/agent-hub/image-registry`, restarts, and
     asserts the running container is the digest just pushed to the new
     registry;
   - bakes the fleet AMI from the new registry;
   - applies Terraform with `agent_hub_image_registry` = the new registry. The
     plan changes the runner task definition (new revision, which ECS rolls
     out), the fleet launch template (new version, used by new hosts), and the
     Hub instance's user data (stop and start, see Risks).

   To move the Hub alone first, skip the release and use SSM on the Hub host
   (the override is in place since step 0):

   ```sh
   printf 'public.ecr.aws/d7m7x6k6\n' | sudo tee /etc/agent-hub/image-registry
   sudo systemctl restart agenthub-server
   ```

   The fleet then follows at the next release.

### Verify

Hub, over SSM on the Hub host:

```sh
sudo docker inspect agenthub-server --format '{{.Config.Image}}'
sudo docker inspect agenthub-server --format '{{range .Config.Env}}{{println .}}{{end}}' \
  | grep -E 'FINALIZE_RUNNER_IMAGE_UBUNTU_24_04|AGENT_HUB_DESKTOP_IMAGE'
curl -fsS http://127.0.0.1:3051/api/health
```

Healthy: all three images start with `public.ecr.aws/d7m7x6k6/`, and the
health endpoint answers. In the release run, the rollout step ends with
`OK: agenthub-server is running the just-pushed image.`

Fleet, with the agenthub profile in us-east-2:

```sh
aws ecs describe-services --cluster agenthub-finalize-runner \
  --services agenthub-finalize-runner-agent \
  --query 'services[0].deployments[].{td:taskDefinition,status:rolloutState,running:runningCount}'
aws ecs describe-task-definition --task-definition agenthub-finalize-runner-agent \
  --query 'taskDefinition.containerDefinitions[0].image'
```

Healthy: one `COMPLETED` deployment on the new revision, whose image starts
with `public.ecr.aws/d7m7x6k6/`. Then run Finalize on any session and see the
jobs pass.

## Rollback

At any step, roll back by pointing the Variables at the old registry and
rolling again. The old registry has every image throughout.

- **During step 2:** unset `ECR_MIRROR_REGISTRY` and `ECR_MIRROR_PUSH_ROLE_ARN`.
  Nothing pulled from the new registry.
- **During or after step 3:** set `ECR_REGISTRY` and `ECR_PUSH_ROLE_ARN` back to
  the step 0 values and `ECR_MIRROR_*` to the new registry (or unset them),
  then cut a release. For a fast Hub-only rollback, write the old registry to
  `/etc/agent-hub/image-registry` over SSM and restart `agenthub-server`; the
  next release then moves the fleet back.

## Step 4: finish

After at least one release has rolled from the new registry and Finalize runs
pass:

1. Unset `ECR_MIRROR_REGISTRY` and `ECR_MIRROR_PUSH_ROLE_ARN`. Releases now
   publish to the new registry only.
2. Leave the old registry, its images and its push role in place. Old release
   tags and anyone pulling the vendor default still use it, and this project
   does not delete resources in the old account.
3. Optional, as a separate change: point the vendor default at the new
   registry (`ecr_public_registry_alias`, the `vars.ECR_REGISTRY || '…'`
   fallbacks in the workflows, `agent_hub_image_uri` in `prod.tfvars`, the
   script defaults). `server/ecr-registry-cutover.test.ts` lists every place and
   fails until they agree.
