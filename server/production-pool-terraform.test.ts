import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { CHILD_MAY_INHERIT, childEnvFromHub } from './child-env.js';
import { isLiveHubSetting } from './second-hub.js';

/**
 * The isolation of production hosts, as written. `ops/terraform/tests` plans it
 * against mocked providers, and `host-check.sh` proves it on a real host.
 */
const TF = join(dirname(fileURLToPath(import.meta.url)), '..', 'ops', 'terraform');
const read = (rel: string): string => readFileSync(join(TF, rel), 'utf8');
const root = read('production-pool.tf');
const pool = read('modules/production-pool/main.tf');
const userData = read('modules/production-pool/user-data.sh.tftpl');
const firewall = read('modules/production-pool/firewall.nft.tftpl');
const agent = read('modules/production-pool/agent.sh');

function block(src: string, header: string): string {
  const start = src.indexOf(`${header} {`);
  expect(start, `missing ${header}`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${header}`);
}

describe('the pool in Terraform', () => {
  it('is off by default, with everything behind the one variable', () => {
    expect(block(read('variables.tf'), 'variable "enable_production_pool"')).toMatch(
      /default\s*=\s*false/,
    );
    const headers = [...root.matchAll(/^((?:resource|data|module) .*) \{$/gm)].map((m) => m[1]);
    expect(headers.length).toBeGreaterThan(4);
    for (const header of headers) {
      expect(block(root, header), header).toMatch(/count\s*=\s*var\.enable_production_pool/);
    }
    expect(root).toMatch(/production_pool_hub_env = var\.enable_production_pool \? \[/);
    expect(read('environments/prod/prod.tfvars')).not.toContain('enable_production_pool');
  });

  it('starts empty and cannot grow past the maximum', () => {
    const asg = block(pool, 'resource "aws_autoscaling_group" "pool"');
    expect(asg).toMatch(/min_size\s*=\s*0/);
    expect(asg).toMatch(/max_size\s*=\s*var\.max_hosts/);
    expect(asg).toMatch(/protect_from_scale_in\s*=\s*true/);
  });

  it('has its own subnet, whose network ACL denies the whole VPC before allowing the internet', () => {
    const denied = block(pool, 'resource "aws_network_acl_rule" "vpc_denied"');
    const allowed = block(pool, 'resource "aws_network_acl_rule" "internet_allowed"');
    expect(denied).toMatch(/in = false, out = true/);
    expect(denied).toMatch(/rule_action\s*=\s*"deny"/);
    expect(denied).toMatch(/protocol\s*=\s*"-1"/);
    expect(denied).toMatch(/cidr_block\s*=\s*var\.vpc_cidr_block/);
    const order = (b: string) => Number(/rule_number\s*=\s*(\d+)/.exec(b)![1]);
    expect(order(denied)).toBeLessThan(order(allowed));
    expect(root).toMatch(/vpc_cidr_block\s*=\s*aws_vpc\.main\.cidr_block/);
    expect(pool).toMatch(/vpc_zone_identifier\s*=\s*\[aws_subnet\.pool\.id\]/);
  });

  it('lets nothing in', () => {
    expect(pool).not.toMatch(/ingress/);
    expect(block(pool, 'resource "aws_launch_template" "host"')).toMatch(
      /vpc_security_group_ids\s*=\s*\[aws_security_group\.pool\.id\]/,
    );
  });

  it('keeps instance metadata one hop away and token-only', () => {
    const metadata = block(pool, 'metadata_options');
    expect(metadata).toMatch(/http_tokens\s*=\s*"required"/);
    expect(metadata).toMatch(/http_put_response_hop_limit\s*=\s*1\b/);
  });

  it('gives a host the right to read its own token and no other', () => {
    expect(block(pool, 'resource "aws_iam_role_policy" "token"')).toContain(
      '[var.token_secret_arn]',
    );
    const policies = [...pool.matchAll(/policy_arn = "([^"]+)"/g)].map((m) => m[1]);
    expect(policies).toEqual(['arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore']);
  });

  it('gives the Hub the size of this group only', () => {
    const iam = block(root, 'resource "aws_iam_role_policy" "hub_production_pool"');
    expect(iam).toContain('autoScalingGroupName/${local.production_pool_name}"');
    expect(iam).not.toMatch(/ec2:|iam:|UpdateAutoScalingGroup/);
  });
});

describe('the host', () => {
  it('drops private destinations and the host itself for every container bridge', () => {
    for (const range of ['169.254.0.0/16', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']) {
      expect(firewall).toContain(range);
    }
    expect(firewall).toContain('${vpc_cidr}');
    for (const chain of ['forward', 'input']) {
      const rules = block(firewall, `chain ${chain}`);
      expect(rules).toContain('iifname "docker0" jump');
      expect(rules).toContain('iifname "br-*" jump');
    }
    expect(block(firewall, 'chain from_app')).toMatch(
      /nfproto ipv6 drop\s+ip daddr @private4 drop/,
    );
    expect(block(firewall, 'chain to_host')).toMatch(/drop\s+\}$/);
  });

  it('starts Docker only behind the firewall and on a disk with quotas', () => {
    expect(userData).toMatch(/Requires=agent-hub-pool-firewall\.service\nAfter=/);
    expect(userData).toContain('AssertPathIsMountPoint=/var/lib/docker');
    expect(userData).toMatch(/\/var\/lib\/docker xfs defaults,pquota/);
    const daemon = /daemon\.json <<'JSON'\n([\s\S]*?)\nJSON/.exec(userData)![1];
    expect(JSON.parse(daemon)).toMatchObject({
      'storage-driver': 'overlay2',
      features: { 'containerd-snapshotter': false },
      icc: false,
      ipv6: false,
      'no-new-privileges': true,
    });
  });

  it('registers for apps only after its own check passed', () => {
    const check = agent.indexOf('/usr/local/sbin/agent-hub-pool-check');
    expect(agent).toContain('set -euo pipefail');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(agent.indexOf('exec docker run'));
    expect(agent).not.toContain('--privileged');
  });
});

it('the settings stay with the live Hub', () => {
  const names = [...root.matchAll(/"(AGENT_HUB_PRODUCTION_POOL_[A-Z_]+)=/g)].map((m) => m[1]);
  expect(names).toHaveLength(7);
  const env = childEnvFromHub(Object.fromEntries(names.map((n) => [n, 'x'])));
  for (const name of names) {
    expect(isLiveHubSetting(name), name).toBe(true);
    expect(CHILD_MAY_INHERIT, name).not.toHaveProperty(name);
    expect(env, name).not.toHaveProperty(name);
  }
});
