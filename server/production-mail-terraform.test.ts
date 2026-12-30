/**
 * The mail relay as written in Terraform: who reaches it, and what it may do.
 * `ops/terraform/tests/production-mail.tftest.hcl` plans it against mocked providers.
 */
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { CHILD_MAY_INHERIT, childEnvFromHub } from './child-env.js';
import { HUB_SECRET_SETTINGS } from './hub-credentials.js';
import { DEFAULT_MAIL_LIMITS } from './preview/production-email-settings.js';
import { isLiveHubSetting } from './second-hub.js';

const TF = join(dirname(fileURLToPath(import.meta.url)), '..', 'ops', 'terraform');
const read = (rel: string): string => readFileSync(join(TF, rel), 'utf8');
const root = read('production-mail.tf');
const relay = read('modules/production-mail/main.tf');
const userData = read('modules/production-mail/user-data.sh.tftpl');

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
const headers = (src: string) =>
  [...src.matchAll(/^((?:resource|data|module) .*) \{$/gm)].map((m) => m[1]!);
/** One statement of the relay's rights. */
const statement = (sid: string): string => {
  const at = relay.search(new RegExp(`Sid\\s*=\\s*"${sid}"`));
  expect(at, sid).toBeGreaterThan(0);
  return relay.slice(at, relay.indexOf('},', at));
};

describe('the mail relay in Terraform', () => {
  it('is off by default, with everything behind the one variable', () => {
    expect(block(root, 'variable "enable_production_mail"')).toMatch(/default\s*=\s*false/);
    expect(headers(root).length).toBeGreaterThan(10);
    for (const header of headers(root)) {
      expect(block(root, header), header).toMatch(
        /(count|for_each)\s*=\s*var\.enable_production_mail/,
      );
    }
    for (const local of ['hub_env', 'destinations']) {
      expect(root).toMatch(
        new RegExp(`production_mail_${local} = var\\.enable_production_mail \\? \\[`),
      );
    }
    expect(read('environments/prod/prod.tfvars')).not.toContain('enable_production_mail');
  });

  it('opens one address and port to the apps, in the firewall and network of their hosts', () => {
    expect(root).toMatch(
      /\{ cidr = "\$\{local\.production_mail_address\}\/32", port = local\.production_mail_ports\.apps \}/,
    );
    expect(root).toContain('production_mail_ports   = { apps = 8025, unsubscribe = 8026 }');
    expect(read('production-pool.tf')).toMatch(
      /allowed_private_destinations = concat\(\s+local\.production_database_destinations,\s+local\.production_mail_destinations,\s+\)/,
    );
    const firewall = read('modules/production-pool/firewall.nft.tftpl');
    expect(firewall).toContain('ip daddr ${d.cidr} tcp dport ${d.port} accept');
    expect(firewall.indexOf('tcp dport ${d.port}')).toBeLessThan(
      firewall.indexOf('ip daddr @private4 drop'),
    );
  });

  it('lets each caller in on its own port, and nobody else', () => {
    const ingress = headers(relay).filter((h) => h.includes('ingress_rule'));
    expect(ingress).toHaveLength(1);
    const rule = block(relay, ingress[0]!);
    expect(rule).toMatch(/referenced_security_group_id = each\.value\.group/);
    expect(rule).not.toMatch(/cidr/);
    const callers = block(relay, '  callers =');
    expect(callers).toMatch(/group = var\.pool_security_group_id, port = var\.ports\.apps/);
    expect(callers).toMatch(/group = var\.edge_security_group_id, port = var\.ports\.unsubscribe/);
    // The edge reaches the port for links alone, before its own rule that denies the VPC.
    for (const name of ['production_edge_to_mail', 'production_edge_mail_answers']) {
      const acl = block(root, `resource "aws_network_acl_rule" "${name}"`);
      expect(Number(/rule_number\s*=\s*(\d+)/.exec(acl)![1])).toBeLessThan(100);
      expect(acl).toContain('"${local.production_mail_address}/32"');
    }
    expect(
      block(root, 'resource "aws_vpc_security_group_egress_rule" "production_edge_to_mail"'),
    ).toMatch(/to_port\s*=\s*local\.production_mail_ports\.unsubscribe/);
  });

  it('reaches nothing else in the VPC, the Hub included', () => {
    const rule = block(relay, 'resource "aws_network_acl_rule" "vpc_denied"');
    expect(rule).toMatch(/rule_action\s*=\s*"deny"/);
    expect(rule).toMatch(/for_each\s*=\s*local\.directions/);
    expect(relay).toContain('directions = { in = false, out = true }');
    const egress = headers(relay).filter((h) => h.includes('egress_rule'));
    expect(egress).toHaveLength(1);
    expect(block(relay, egress[0]!)).toMatch(/to_port\s*=\s*443/);
  });

  it('is the only one that may use the mail service, and never as the Hub', () => {
    expect(statement('Send')).toContain('["ses:SendEmail"]');
    expect(statement('NeverAsTheHub')).toMatch(/Effect\s*=\s*"Deny"\s+Action\s*=\s*\["ses:\*"\]/);
    expect(root).toMatch(/protected_domains = local\.production_edge_foreign_domains/);
    // Neither the Hub's role nor another machine's.
    expect(root).not.toMatch(/aws_iam|ec2_ssm/);
    for (const file of [
      ...['production-pool.tf', 'production-edge.tf', 'modules/production-pool/main.tf'],
      ...['modules/production-edge/main.tf', 'ssm-iam.tf'],
    ]) {
      expect(read(file), file).not.toMatch(/"ses:/);
    }
  });

  it('takes bounces and complaints only from the mail service', () => {
    const topic = block(relay, 'resource "aws_sns_topic_policy" "events"');
    expect(topic).toContain('Service = "ses.amazonaws.com"');
    expect(topic).toContain('"AWS:SourceArn"');
    const queue = block(relay, 'resource "aws_sqs_queue_policy" "events"');
    expect(queue).toContain('"aws:SourceArn" = aws_sns_topic.events.arn');
    const events = block(
      relay,
      'resource "aws_sesv2_configuration_set_event_destination" "events"',
    );
    expect(events).toMatch(/enabled\s*=\s*true/);
    expect(events).toContain('["BOUNCE", "COMPLAINT", "DELIVERY", "REJECT"]');
  });

  it('keeps the lists and the queue when the machine is replaced', () => {
    const disk = block(relay, 'resource "aws_ebs_volume" "state"');
    expect(disk).toMatch(/encrypted\s*=\s*true/);
    expect(disk).not.toContain('aws_instance');
    expect(userData).toMatch(/blkid "\$disk" .* \|\| mkfs\.xfs/);
    expect(userData).toContain('AssertPathIsMountPoint=/var/lib/agent-hub-mail');
  });

  it('runs with no rights on the machine, and gets its token in a file', () => {
    for (const flag of ['--user 1000:1000', '--read-only', '--cap-drop ALL', 'no-new-privileges']) {
      expect(userData).toContain(flag);
    }
    expect(userData).not.toMatch(/docker\.sock|--privileged/);
    expect(userData).toContain('MAIL_TOKEN_FILE=/run/relay-token');
    expect(userData).not.toMatch(/MAIL_TOKEN=/);
  });

  it('gives the Hub the limits it would take anyway', () => {
    const fallback = (name: string) =>
      Number(/default\s*=\s*(\d+)/.exec(block(root, `variable "${name}"`))![1]);
    expect({
      transactionalPerDay: fallback('production_mail_daily_limit'),
      announcementsPerDay: fallback('production_mail_announcement_limit'),
    }).toEqual(DEFAULT_MAIL_LIMITS);
  });

  it.each(['pool', 'database', 'edge', 'mail'])(
    'lets the release sync own every setting of the %s but its secrets',
    (part) => {
      // A setting that is missing there fails the plan once the part is turned on.
      const locals = read('locals-agent-hub.tf');
      const at = locals.indexOf('hub_env_managed_key_inventory = [');
      const owned = [...locals.slice(at, locals.indexOf(']', at)).matchAll(/"([A-Z0-9_]+)"/g)];
      const secret = new RegExp(/hub_env_secret_key_regex = "(.*)"/.exec(locals)![1]!);
      const names = [...read(`production-${part}.tf`).matchAll(/"(AGENT_HUB_[A-Z0-9_]+)=/g)];
      expect(names.length).toBeGreaterThan(3);
      for (const [, name] of names) {
        expect(
          owned.some((o) => o[1] === name),
          name,
        ).toBe(!secret.test(name!));
      }
    },
  );

  it('has settings that no session, preview or second Hub gets', () => {
    const names = [...root.matchAll(/"(AGENT_HUB_[A-Z0-9_]+)=/g)].map((m) => m[1]!);
    expect(names).toHaveLength(5);
    const env = childEnvFromHub(Object.fromEntries(names.map((n) => [n, 'x'])));
    for (const name of names) {
      expect(isLiveHubSetting(name), name).toBe(true);
      expect(CHILD_MAY_INHERIT, name).not.toHaveProperty(name);
      expect(env, name).not.toHaveProperty(name);
    }
    expect(HUB_SECRET_SETTINGS).toContain('AGENT_HUB_PRODUCTION_MAIL_TOKEN');
  });
});
