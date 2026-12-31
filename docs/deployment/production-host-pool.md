# Production host pool

Machines that run the public apps of self-running projects and nothing else. Off by default, in two places:

1. Terraform: `enable_production_pool` creates the network, an empty Auto Scaling group and the Hub's right to size it (`ops/terraform/production-pool.tf`).
2. The Hub: `productionPoolEnabled` in `PATCH /api/config`, changed by an Owner signed in to Agent Hub. An agent or an API key gets 403.

With either one off the Hub starts no machine. Turning the Hub setting off later leaves running apps where they are and still ends machines that hold no app.

## How an app runs

`server/preview/production-environment.ts` starts, lists and stops apps; `production-environment-supervisor.ts` keeps them running.

1. **Place.** `reserveProductionSlot` reserves the app's size first, so a full or switched-off pool refuses at once with its reason.
2. **Build.** A `production_build` job on the CI fleet checks out a commit of the default branch (see below), reads the compose file named by the `preview` block of `deploy.yaml` with the variables of the `production` environment, builds the images and uploads them as one archive to the artifacts bucket (`production-apps/`). Nothing is built on a production machine. The newest three archives per project are kept, and those of running apps.
3. **Start.** The machine the app was placed on takes a `production_app` job, loads the archive and starts one container per service (`server/finalize/runner-agent-production.ts`). That agent has no code path for any other job.
4. **Watch.** Every ten seconds the machine reports each app and gets back which ones to remove. It restarts a container that ends by itself, also while the Hub is down: at once, then after 5, 15, 30 and 60 seconds. After that the app is `unhealthy`, its logs are kept and the project's owner gets one notice. Ten minutes of running reset the count.

After a Hub restart the next report shows the apps running, and nothing is started or built. When a machine is lost, the pool places the app elsewhere and it starts there from the archive.

The variables of an app are stored encrypted. The job rows hold none: they are filled in when a runner takes the job.

### Which commit may run

`server/preview/production-source.ts` reads the default branch and its commits from the project's repository on Agent Hub, or from the remote itself, for every build. The project's checkout is not asked: it can have another branch out, or commits nobody pushed. A commit that is not on the default branch is refused, whoever names it. So is every build while the default branch cannot be determined.

### Secrets in output

Each instance keeps an encrypted list of the secrets its build and its starts were given (`production-redaction.ts`). What it prints is masked with that list and with the secrets stored now, so a value stays masked after it was rotated or deleted, also in a version that is started again. The output of build and start jobs is masked the same way before the Hub stores it, line by line. The list is removed with the logs. Anything new that shows output of an app has to pass it through `redactProductionOutput`. An instance from before these lists has every variable of its plan masked, because which ones were secret is not known.

### What production refuses that a pull request environment runs

A pull request environment runs the compose file as it is, in a throwaway Docker of its own. Production shares a machine, so `production-app-plan.ts` refuses these with the service and the setting named: `privileged`, `network_mode`, `pid`, `ipc`, `uts`, `userns_mode`, `cap_add`, `devices`, `security_opt`, `sysctls`, `runtime`, bind mounts, the Docker socket, published host ports, external or non-bridge networks, a volume shared by two services, more than one copy of a service, an empty `entrypoint` or `command` that leaves the image's default to run, and any setting it does not know.

A `healthcheck` works as in compose: `disable: true` or `test: [NONE]` turns the image's own check off, and timings without a `test` change that check's timings. A test list has to begin with `CMD`, `CMD-SHELL` or `NONE`. It decides when dependent services start; the health path of the `preview` block and the `health` block of `deploy.yaml` decide whether the app is live.

The services share the app's one size: a service with `cpus`, `mem_limit` or `deploy.resources.limits` gets that, and the others split the rest evenly.

The `steps` of the `preview` block are not run, because they usually load example data. The page names them.

### Data

The app's own PostgreSQL database is in `docs/deployment/production-database.md`. A database in the compose file has no durable storage. Volume paths an image declares are memory, other named volumes are the container's own disk, and both are gone when the app is started again or moved. The page says so for each such service.

### Reaching an app

Visitors come through the [production edge](production-edge.md), a machine of its own. Each start of an app gets one port from 20000 to 29999 on the machine's private address, for the service that answers visitors. With the edge set up, the network lets the edge connect to those ports; nothing else gets into a machine, the Hub included, and without the edge nothing does. The machine's agent checks the health path from beside the app. `listProductionInstances` gives the machine and the address on it.

## Sizes and room

`server/preview/production-app-size.ts` is the only list of sizes.

| Size            | CPU | Memory | Disk   |
| --------------- | --- | ------ | ------ |
| small (default) | 0.5 | 1 GiB  | 10 GiB |
| medium          | 1   | 2 GiB  | 20 GiB |
| large           | 2   | 4 GiB  | 40 GiB |

A size is reserved in full, so a machine is never overbooked. The default machine (`c7i.xlarge`, 160 GiB disk of which 60 GiB is kept for images) offers 3.5 CPU, 6.5 GiB and 100 GiB: six small apps, limited by memory.

A deploy needs the size of its app a second time until the new version is verified ([deploys](production-deploy.md)), so leave that much free.

An app goes to the fullest machine with room. When none has room the Hub starts one, up to `productionPoolMaxHosts` and never above Terraform's `production_pool_max_hosts`. At the limit the app is refused with `production_pool_full`, and the Hub's Owners get one notification until there has been room again. A machine that has held no app for 15 minutes is ended. One that has an app never is. A machine whose agent has been silent for five minutes gets no new apps until it is heard again, and the Owners are told if apps are on it. When a machine is lost, Auto Scaling replaces it; its apps move to another machine with room or wait for the new one. Each machine reports what it offers, so one that comes back smaller keeps only the apps that fit. The others get another machine, or wait for room while the Owners are told.

All machines are in one availability zone, so an outage of that zone takes the apps down.

## What each layer is for

The machines run code agents wrote and serve strangers. Each layer assumes the one inside it failed.

| Layer                                                                                                                  | Where                                        | What it stops                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Container limits                                                                                                       | `production-app-container.ts`                | An app starving its neighbours of CPU, memory, disk or processes                                                                                        |
| No privileged mode, host mounts, Docker socket or host network; few capabilities; no new privileges                    | `production-app-container.ts`                | An app taking over the machine                                                                                                                          |
| One Docker network per app, traffic between containers off                                                             | `production-app-container.ts`, `daemon.json` | An app reaching another app                                                                                                                             |
| Firewall for all container traffic: private, link-local and VPC addresses and the machine itself are dropped, IPv6 too | `firewall.nft.tftpl`                         | An app reaching instance metadata, the Hub, another app through a published port, or a service on the machine. It does not depend on Docker's own rules |
| Metadata tokens required, one network hop                                                                              | `aws_launch_template.host`                   | A container getting the machine's AWS role if the firewall were gone                                                                                    |
| Machine role reads one secret (its registration token) and allows SSM                                                  | `aws_iam_role.host`                          | Someone with root on a machine using AWS                                                                                                                |
| Subnet of its own whose network ACL denies the whole VPC, both ways                                                    | `aws_network_acl.pool`                       | Someone with root on a machine reaching the Hub, its registry mirror, a CI runner or a database                                                         |
| Security group with no inbound rule but the edge's, for the ports of apps                                              | `aws_security_group.pool`                    | Reaching a machine from the internet or from another machine of the pool                                                                                |
| Its own registration token and queue class; `production_app` jobs only                                                 | `runner-auth.ts`, `runner-queue.ts`          | A production machine taking a CI job with its secrets, or an app landing on a CI runner                                                                 |

Disk limits need Docker's `overlay2` driver on XFS mounted with `pquota`, so `/var/lib/docker` is a disk of its own set up that way, and the containerd image store is off. Docker refuses to start a container with a disk limit it cannot enforce. Volumes an image declares would escape the limit and become memory-backed instead.

What stays open: a person with root on one machine holds the pool's token and could register as another machine of the pool. That gives access to other production apps, not to the Hub or CI.

DNS from apps goes to public resolvers, because the VPC's resolver is a private address. AWS databases still resolve. Apps reach two services in the VPC this way, each at its own address and port only: their [database](production-database.md) and the [mail relay](production-mail.md). To let apps reach one, add its range (at most a /24) and port to `allowed_private_destinations` of the module; that opens the firewall and the network ACL for it together.

## Checking a machine

Every machine proves its own isolation at each boot before it accepts apps: `ops/terraform/modules/production-pool/host-check.sh`. If a line fails, the agent does not register and the Hub reports that the machine did not start. To run it by hand, open a shell with SSM Session Manager and run:

```bash
sudo agent-hub-pool-check
```

It starts two small apps and expects `ok` on every line: the internet is reached; instance metadata, the Hub's loopback and private address, the other app and the machine itself are refused; too much disk is refused; a container that takes more memory than its size is killed while the other app keeps answering.

### Checking an app the Hub runs

The boot check uses containers of its own. This one looks at what the Hub really started. It needs a person, two throwaway self-running projects and a Hub with the pool on:

1. In each project open Deployments, press **Start latest commit** under **Production app** and wait for **Live**. `GET /api/projects/<id>/production` gives the `instanceId`, and Settings, Running environments the machine.
2. Open a shell on that machine with SSM Session Manager and run the check for the first app:

   ```bash
   sudo agent-hub-pool-check app <instanceId> --use-up-memory
   ```

   Expect `ok` on every line: no privileged mode, mounts, devices or published ports other than the one for the edge; memory and CPU limited; the internet is reached; instance metadata, the Hub's loopback and private address and the other app are refused; using up the memory is stopped by the limit while the other app goes on. A `FAILED` for exit 126 or 127 in the memory step means that the image has no shell or no `tail`; use one that does.

3. `sudo docker kill` a container of the app. The page shows **Starting** and then **Live** again, with one restart.
4. End the machine in the EC2 console. Both apps come back on another one, and no build runs.
5. Delete one of the projects. Its containers go away within half a minute, and its place on the machine is free: `docker ps` no longer lists it, and another app fits.

`journalctl -u agent-hub-pool-agent` shows why a machine did not register.

## Turning it on

1. Check the account's On-Demand vCPU quota for `production_pool_max_hosts` machines.
2. Set `enable_production_pool = true` and apply. `terraform init -backend=false && terraform test` in `ops/terraform` plans it both ways with no account.
3. On a Hub that already runs, the release sync brings the non-secret settings. Add `AGENT_HUB_PRODUCTION_POOL_TOKEN` to its `.env` from the secret `agent-hub/<project>-production-pool-token` and restart it, as for the fleet token.
4. Turn on `productionPoolEnabled`.

What the pool costs each project is in `docs/deployment/production-costs.md`.

A settings screen should show the switch, the host limit with Terraform's ceiling, and the machines with their state and what is reserved on each (`listProductionHosts`).

## Sources

Read on 2026-12-30.

- [docker run, `--storage-opt`](https://docs.docker.com/reference/cli/docker/container/run/): on overlay2 the size works only on XFS with `pquota`
- [containerd image store](https://docs.docker.com/engine/storage/containerd/): the default on fresh installs since Docker 29
- [Docker with nftables](https://docs.docker.com/engine/network/firewall-nftables/): own rules go in own tables; a drop is final, an accept is not
- [Bridge networks](https://docs.docker.com/engine/network/drivers/bridge/): `enable_icc`
- [Docker DNS](https://docs.docker.com/engine/network/): `--dns` requests leave from the container's own network
- [Metadata options](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-IMDS-new-instances.html): the hop limit can default to 2, so it is set
- [Network ACLs](https://docs.aws.amazon.com/vpc/latest/userguide/vpc-network-acls.html): rules in order, stateless, at the subnet's edge; they do not filter metadata or Amazon DNS
- [Security group rules](https://docs.aws.amazon.com/vpc/latest/userguide/security-group-rules.html): allow only, which is why the VPC is denied by an ACL
- [TerminateInstanceInAutoScalingGroup](https://docs.aws.amazon.com/autoscaling/ec2/APIReference/API_TerminateInstanceInAutoScalingGroup.html)
