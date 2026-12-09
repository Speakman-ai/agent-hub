/**
 * IAM posture: root user, console users without MFA, stale access keys and
 * the account password policy.
 *
 * The first four rules read one IAM credential report, which carries root
 * MFA, root keys, per-user MFA and key age and last use in a single CSV, so
 * they cost one Generate/Get pair per scan between them. IAM is global, so
 * none of this iterates regions.
 */

import {
  GenerateCredentialReportCommand,
  GetAccountPasswordPolicyCommand,
  GetCredentialReportCommand,
} from '@aws-sdk/client-iam';
import {
  CloudCallError,
  DAY_MS,
  isNamedError,
  type CloudCheck,
  type CloudCheckContext,
} from './types.js';

export interface CredentialReportRow {
  user: string;
  arn: string;
  [column: string]: string;
}

const ROOT_USER = '<root_account>';
/** CIS: keys rotated within 90 days; the brief's unused window is the same. */
export const KEY_MAX_AGE_DAYS = 90;
/** Polls of GenerateCredentialReport before giving up. AWS usually needs a few seconds. */
const REPORT_POLLS = 10;
const REPORT_POLL_MS = 2000;

/** Columns every rule reading the credential report depends on. */
export const CREDENTIAL_REPORT_COLUMNS = [
  'user',
  'arn',
  'password_enabled',
  'mfa_active',
  'access_key_1_active',
  'access_key_1_last_rotated',
  'access_key_1_last_used_date',
  'access_key_2_active',
  'access_key_2_last_rotated',
  'access_key_2_last_used_date',
] as const;

/** The report did not have the shape the rules read. Fails the rules, not the scan. */
export class CredentialReportFormatError extends Error {
  override name = 'CredentialReportFormatError';
}

/**
 * Split CSV text into records (RFC 4180: quoted fields, `""` escapes, commas
 * and line breaks inside quotes). IAM user names may contain commas, so a
 * plain split would shift every later column of that user's row.
 */
export function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else {
        field += ch;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      record.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      record.push(field);
      field = '';
      if (record.length > 1 || record[0] !== '') records.push(record);
      record = [];
      if (ch === '\r' && text[i + 1] === '\n') i++;
    } else {
      field += ch;
    }
    i++;
  }
  if (quoted) throw new CredentialReportFormatError('unterminated quoted field');
  record.push(field);
  if (record.length > 1 || record[0] !== '') records.push(record);
  return records;
}

/**
 * Parse the credential report. Throws {@link CredentialReportFormatError}
 * when the report is empty, a column the rules read is missing, a row has the
 * wrong field count, or the root row is absent (AWS always includes it). A
 * malformed report then marks the rules not evaluated instead of reading as
 * an account with nothing wrong, which would let the sweep close real findings.
 */
export function parseCredentialReport(csv: string): CredentialReportRow[] {
  const records = parseCsv(csv);
  if (records.length === 0) throw new CredentialReportFormatError('empty report');
  const header = records[0];
  const missing = CREDENTIAL_REPORT_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length > 0) {
    throw new CredentialReportFormatError(`missing columns: ${missing.join(', ')}`);
  }
  const rows = records.slice(1).map((cells, n) => {
    if (cells.length !== header.length) {
      throw new CredentialReportFormatError(
        `row ${n + 1} has ${cells.length} fields, header has ${header.length}`,
      );
    }
    const row: Record<string, string> = {};
    header.forEach((h, i) => {
      row[h] = cells[i];
    });
    return row as CredentialReportRow;
  });
  if (!rows.some((r) => r.user === ROOT_USER)) {
    throw new CredentialReportFormatError('no root account row');
  }
  return rows;
}

class CredentialReportNotReady extends Error {
  override name = 'CredentialReportNotReady';
}

export function getCredentialReport(ctx: CloudCheckContext): Promise<CredentialReportRow[]> {
  return ctx.memo('iam:credential-report', async () => {
    const iam = ctx.clients.iam();
    let ready = false;
    for (let i = 0; i < REPORT_POLLS && !ready; i++) {
      const out = await ctx.call('iam:GenerateCredentialReport', () =>
        iam.send(new GenerateCredentialReportCommand({})),
      );
      ready = out.State === 'COMPLETE';
      if (!ready) await ctx.sleep(REPORT_POLL_MS);
    }
    if (!ready) {
      throw new CloudCallError('iam:GenerateCredentialReport', new CredentialReportNotReady());
    }
    const report = await ctx.call('iam:GetCredentialReport', () =>
      iam.send(new GetCredentialReportCommand({})),
    );
    const content = report.Content;
    if (content === undefined) {
      throw new CloudCallError(
        'iam:GetCredentialReport',
        new CredentialReportFormatError('report has no content'),
      );
    }
    const csv = typeof content === 'string' ? content : Buffer.from(content).toString('utf-8');
    try {
      return parseCredentialReport(csv);
    } catch (err) {
      throw new CloudCallError('iam:GetCredentialReport', err);
    }
  });
}

const REPORT_ACTIONS = ['iam:GenerateCredentialReport', 'iam:GetCredentialReport'];

function rootRow(rows: CredentialReportRow[]): CredentialReportRow | undefined {
  return rows.find((r) => r.user === ROOT_USER);
}

export const rootMfaCheck: CloudCheck = {
  id: 'aws.iam.root-mfa',
  title: 'Root user has no MFA',
  severity: 'critical',
  controls: ['CIS-AWS-1.5', 'SOC2-CC6.1'],
  requiredActions: REPORT_ACTIONS,
  async run(ctx, report) {
    const root = rootRow(await getCredentialReport(ctx));
    if (!root || root.mfa_active !== 'false') return;
    report.finding({
      region: null,
      resource: root.arn,
      title: `Root user of account ${ctx.accountId} has no MFA`,
      description:
        'The IAM credential report shows mfa_active=false for the root user. Anyone with the root password controls the whole account. ' +
        'Fix: sign in as root, open IAM > Security credentials and assign an MFA device (a hardware key for production accounts).',
    });
  },
};

export const rootAccessKeysCheck: CloudCheck = {
  id: 'aws.iam.root-access-keys',
  title: 'Root user has active access keys',
  severity: 'critical',
  controls: ['CIS-AWS-1.4', 'SOC2-CC6.1'],
  requiredActions: REPORT_ACTIONS,
  async run(ctx, report) {
    const root = rootRow(await getCredentialReport(ctx));
    if (!root) return;
    const active = ['1', '2'].filter((n) => root[`access_key_${n}_active`] === 'true');
    if (active.length === 0) return;
    report.finding({
      region: null,
      resource: root.arn,
      title: `Root user of account ${ctx.accountId} has ${active.length} active access key(s)`,
      description:
        'The IAM credential report shows an active access key on the root user. A root key cannot be limited by any policy. ' +
        'Fix: sign in as root, open IAM > Security credentials, deactivate and delete the root access keys, and use IAM roles instead.',
    });
  },
};

export const userMfaCheck: CloudCheck = {
  id: 'aws.iam.user-console-no-mfa',
  title: 'IAM user with console access and no MFA',
  severity: 'high',
  controls: ['CIS-AWS-1.10', 'SOC2-CC6.1'],
  requiredActions: REPORT_ACTIONS,
  async run(ctx, report) {
    for (const row of await getCredentialReport(ctx)) {
      if (row.user === ROOT_USER) continue;
      if (row.password_enabled !== 'true' || row.mfa_active !== 'false') continue;
      report.finding({
        region: null,
        resource: row.arn,
        title: `IAM user ${row.user} can sign in to the console without MFA`,
        description:
          `User ${row.user} has a console password and no MFA device. ` +
          `Fix: assign an MFA device (IAM > Users > ${row.user} > Security credentials), or remove the console password with ` +
          `\`aws iam delete-login-profile --user-name ${row.user}\` if the user does not need the console.`,
      });
    }
  },
};

function parseDate(value: string | undefined): number | null {
  if (!value || value === 'N/A' || value === 'no_information' || value === 'not_supported') {
    return null;
  }
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

export const accessKeyAgeCheck: CloudCheck = {
  id: 'aws.iam.access-key-stale',
  title: 'Access key older than 90 days or unused for 90 days',
  severity: 'medium',
  controls: ['CIS-AWS-1.14', 'SOC2-CC6.1'],
  requiredActions: REPORT_ACTIONS,
  async run(ctx, report) {
    const limit = ctx.now - KEY_MAX_AGE_DAYS * DAY_MS;
    for (const row of await getCredentialReport(ctx)) {
      // Root keys are their own critical rule.
      if (row.user === ROOT_USER) continue;
      for (const n of ['1', '2']) {
        if (row[`access_key_${n}_active`] !== 'true') continue;
        const rotated = parseDate(row[`access_key_${n}_last_rotated`]);
        const used = parseDate(row[`access_key_${n}_last_used_date`]);
        const lastActivity = used ?? rotated;
        const unused = lastActivity !== null && lastActivity < limit;
        const old = rotated !== null && rotated < limit;
        if (!unused && !old) continue;
        const days = (t: number) => Math.floor((ctx.now - t) / DAY_MS);
        const facts = [
          old && rotated !== null ? `created or rotated ${days(rotated)} days ago` : null,
          unused && lastActivity !== null
            ? used === null
              ? 'never used'
              : `last used ${days(used)} days ago`
            : null,
        ].filter(Boolean);
        report.finding({
          region: null,
          resource: `${row.arn}/access-key-${n}`,
          title: `Access key ${n} of IAM user ${row.user} is ${unused ? 'unused' : 'old'}`,
          description:
            `Active access key ${n} of ${row.user}: ${facts.join(', ')}. ` +
            'Fix: rotate it (create a new key, switch callers, deactivate and delete the old one), or delete it if nothing uses it. ' +
            `\`aws iam list-access-keys --user-name ${row.user}\` shows the key ids.`,
          // CIS 1.12 is the unused-credentials rule; 1.14 is rotation.
          controls: [
            ...(old ? ['CIS-AWS-1.14'] : []),
            ...(unused ? ['CIS-AWS-1.12'] : []),
            'SOC2-CC6.1',
          ],
        });
      }
    }
  },
};

/** CIS 1.8 minimum password length. */
export const MIN_PASSWORD_LENGTH = 14;
/** CIS 1.9 / Security Hub IAM.16: passwords remembered to prevent reuse. */
export const MIN_PASSWORD_REUSE_PREVENTION = 24;

export const passwordPolicyCheck: CloudCheck = {
  id: 'aws.iam.password-policy-weak',
  title: 'Account password policy is missing or weak',
  severity: 'medium',
  controls: ['CIS-AWS-1.8', 'CIS-AWS-1.9', 'SOC2-CC6.1'],
  requiredActions: ['iam:GetAccountPasswordPolicy'],
  async run(ctx, report) {
    const resource = `arn:${ctx.partition}:iam::${ctx.accountId}:account-password-policy`;
    let policy;
    try {
      const out = await ctx.call('iam:GetAccountPasswordPolicy', () =>
        ctx.clients.iam().send(new GetAccountPasswordPolicyCommand({})),
      );
      policy = out.PasswordPolicy;
    } catch (err) {
      const cause = err instanceof CloudCallError ? err.cause : err;
      if (!isNamedError(cause, 'NoSuchEntityException', 'NoSuchEntity')) throw err;
    }
    if (!policy) {
      report.finding({
        region: null,
        resource,
        title: `Account ${ctx.accountId} has no IAM password policy`,
        description:
          'No account password policy is set, so IAM users can have any password. ' +
          `Fix: \`aws iam update-account-password-policy --minimum-password-length ${MIN_PASSWORD_LENGTH} --password-reuse-prevention ${MIN_PASSWORD_REUSE_PREVENTION}\` or set it in IAM > Account settings.`,
      });
      return;
    }
    const shortLength = (policy.MinimumPasswordLength ?? 0) < MIN_PASSWORD_LENGTH;
    // CIS 1.9 and Security Hub IAM.16 expect the last 24 passwords remembered.
    const noReuse = (policy.PasswordReusePrevention ?? 0) < MIN_PASSWORD_REUSE_PREVENTION;
    if (!shortLength && !noReuse) return;
    const problems = [
      shortLength
        ? `minimum length is ${policy.MinimumPasswordLength ?? 0} (needs ${MIN_PASSWORD_LENGTH})`
        : null,
      noReuse
        ? policy.PasswordReusePrevention
          ? `only the last ${policy.PasswordReusePrevention} password(s) are remembered (needs ${MIN_PASSWORD_REUSE_PREVENTION})`
          : 'password reuse is not prevented'
        : null,
    ].filter(Boolean);
    report.finding({
      region: null,
      resource,
      title: `Account ${ctx.accountId} password policy is weak`,
      description:
        `The account password policy: ${problems.join('; ')}. ` +
        'Fix: IAM > Account settings > Password policy, or `aws iam update-account-password-policy` with ' +
        `--minimum-password-length ${MIN_PASSWORD_LENGTH} and --password-reuse-prevention ${MIN_PASSWORD_REUSE_PREVENTION} (keep your other settings).`,
      controls: [
        ...(shortLength ? ['CIS-AWS-1.8'] : []),
        ...(noReuse ? ['CIS-AWS-1.9'] : []),
        'SOC2-CC6.1',
      ],
    });
  },
};

export const IAM_CHECKS: CloudCheck[] = [
  rootMfaCheck,
  rootAccessKeysCheck,
  userMfaCheck,
  accessKeyAgeCheck,
  passwordPolicyCheck,
];
