import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { CHILD_MAY_INHERIT, childEnvFromHub } from './child-env.js';
import { isLiveHubSetting } from './second-hub.js';

/** The database service as written. `ops/terraform/tests` plans it against mocked providers. */
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => readFileSync(join(REPO, rel), 'utf8');
const root = read('ops/terraform/production-database.tf');
const variables = read('ops/terraform/variables-production-database.tf');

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

describe('the database service in Terraform', () => {
  it('is off by default, with everything behind the one variable', () => {
    expect(block(variables, 'variable "enable_production_database"')).toMatch(
      /default\s*=\s*false/,
    );
    const headers = [...root.matchAll(/^(resource .*) \{$/gm)].map((m) => m[1]!);
    expect(headers.length).toBeGreaterThan(10);
    for (const header of headers) {
      expect(block(root, header), header).toMatch(/count\s*=\s*var\.enable_production_database/);
    }
    expect(read('ops/terraform/environments/prod/prod.tfvars')).not.toContain(
      'enable_production_database',
    );
  });

  it('lets in the production hosts and the Hub, by security group, and nobody else', () => {
    const rules = [...root.matchAll(/^resource "aws_vpc_security_group_(\w+)_rule" "(\w+)" \{$/gm)];
    // No egress rule either: the instance calls nobody.
    expect(rules.map((m) => m[1])).toEqual(['ingress', 'ingress']);
    const sources = rules.map((m) => {
      const rule = block(root, `resource "aws_vpc_security_group_ingress_rule" "${m[2]}"`);
      expect(rule).not.toMatch(/cidr/);
      expect(rule).toMatch(/from_port\s*=\s*local\.production_database_port/);
      expect(rule).toMatch(/to_port\s*=\s*local\.production_database_port/);
      return /referenced_security_group_id = (.+)/.exec(rule)![1];
    });
    expect(sources).toEqual([
      'one(module.production_pool[*].security_group_id)',
      'aws_security_group.instance.id',
    ]);
    const group = block(root, 'resource "aws_security_group" "production_database"');
    expect(group).not.toMatch(/ingress|egress/);
  });

  it('gives runners, which run pull request and QA environments, no group it lets in', () => {
    const runners = read('ops/terraform/modules/finalize-runners/main.tf');
    // Their own group, not that of the Hub or of the production hosts.
    const groups = [...runners.matchAll(/vpc_security_group_ids\s*=\s*(.+)/g)].map((m) => m[1]);
    expect(groups).toEqual(['[aws_security_group.runner.id]']);
    for (const src of [runners, read('ops/terraform/finalize-runners.tf')]) {
      expect(src).not.toMatch(/production_(database|pool)/);
    }
  });

  it('has no route out, no public address, and opens the pool only to its own subnets', () => {
    expect(block(root, 'resource "aws_route_table" "production_database"')).not.toMatch(/route \{/);
    const instance = block(root, 'resource "aws_db_instance" "production_database"');
    expect(instance).toMatch(/publicly_accessible\s*=\s*false/);
    expect(instance).toMatch(/storage_encrypted\s*=\s*true/);
    expect(instance).toMatch(/deletion_protection\s*=\s*true/);
    expect(instance).toMatch(/skip_final_snapshot\s*=\s*false/);
    expect(root).toMatch(
      /production_database_destinations = var\.enable_production_database \? \[\s+for cidr in var\.production_database_subnet_cidr_blocks/,
    );
    expect(read('ops/terraform/production-pool.tf')).toMatch(
      /allowed_private_destinations = concat\(\s+local\.production_database_destinations,/,
    );
  });

  it('keeps the admin password out of state, plans and the .env', () => {
    const instance = block(root, 'resource "aws_db_instance" "production_database"');
    expect(instance).toMatch(/manage_master_user_password\s*=\s*true/);
    expect(root).not.toMatch(/random_password|\bpassword\s*=/);
  });

  it('lets the Hub change and delete temporary copies only', () => {
    const iam = block(root, 'resource "aws_iam_role_policy" "hub_production_database"');
    const statements = iam.split(/Sid\s+=/).slice(1);
    const may = (action: string) => statements.filter((s) => s.includes(`"${action}"`));
    expect(iam).not.toMatch(/rds:\*|s3:\*|DeleteDBSnapshot|DeleteDBInstanceAutomatedBackup/);
    for (const action of ['rds:DeleteDBInstance', 'rds:ModifyDBInstance']) {
      for (const statement of may(action)) {
        const instances = [...statement.matchAll(/:db:([^"]+)"/g)].map((m) => m[1]);
        expect(instances.every((r) => r === '${local.production_database_copy_prefix}*')).toBe(
          true,
        );
      }
    }
    expect(may('rds:DeleteDBInstance')).toHaveLength(1);
    expect(root).toContain(
      'production_database_copy_prefix = "${local.production_database_name}-restore-"',
    );
    // The name the Hub gives them.
    expect(read('server/preview/production-database-cloud.ts')).toContain('`${instance}-restore-`');
  });

  it('allows no extension that reaches another server or AWS', () => {
    const allowed = /rds\.allowed_extensions"\s+value\s+= "([^"]+)"/.exec(root)![1]!.split(',');
    for (const name of [
      'dblink',
      'postgres_fdw',
      'aws_s3',
      'aws_lambda',
      'aws_commons',
      'pg_cron',
    ]) {
      expect(allowed).not.toContain(name);
    }
  });
});

it('the settings stay with the live Hub, and hold no secret', () => {
  const names = [...root.matchAll(/"(AGENT_HUB_PRODUCTION_DATABASE_[A-Z_]+)=/g)].map((m) => m[1]!);
  expect(names).toHaveLength(11);
  const env = childEnvFromHub(Object.fromEntries(names.map((n) => [n, 'x'])));
  const managed = read('ops/terraform/locals-agent-hub.tf');
  for (const name of names) {
    expect(isLiveHubSetting(name), name).toBe(true);
    expect(CHILD_MAY_INHERIT, name).not.toHaveProperty(name);
    expect(env, name).not.toHaveProperty(name);
    // The release sync leaves out keys that look like secrets, and brings only listed ones.
    expect(name).not.toMatch(/KEY|TOKEN|PASSWORD|SECRET/);
    expect(managed).toContain(`"${name}",`);
  }
});

it('the image has client tools of the version of the server', () => {
  const dockerfile = read('server/Dockerfile');
  const major = /engine_version\s+= "(\d+)"/.exec(root)![1];
  expect(dockerfile).toContain(`postgresql-client-${major}`);
  const ca = /CA_FILE = '([^']+)'/.exec(read('server/preview/production-database-server.ts'))![1]!;
  expect(dockerfile).toContain(ca);
});
