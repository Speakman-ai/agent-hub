import { describe, expect, it } from 'vitest';
import { parseDeployConfig } from './deploy-config.js';
import { migrateToDocument, parseMigrateConfig } from './deploy-migrate.js';
import { environmentToDocument } from './deploy-settings-store.js';

const parse = (raw: unknown, hosting: unknown = 'hub') =>
  parseMigrateConfig(raw, hosting, 'production');

describe('migrate', () => {
  it('reads the command with its defaults, and writes the same block back', () => {
    expect(parse({ run: 'npm run migrate' })).toEqual({
      ...{ run: 'npm run migrate', service: null, timeoutMinutes: 10 },
    });
    const full = parse({ run: './migrate.sh', service: 'api', timeout_minutes: 30 })!;
    expect(full).toEqual({ run: './migrate.sh', service: 'api', timeoutMinutes: 30 });
    expect(parse(migrateToDocument(full))).toEqual(full);
    expect(parse(undefined)).toBeNull();
    expect(parse(null, undefined)).toBeNull();
  });

  it('stays when the environment is opened and saved in the settings', () => {
    const env = parseDeployConfig(`
version: 1
environments:
  production:
    hosting: hub
    migrate: { run: npm run migrate }
`).environments.get('production')!;
    expect(environmentToDocument(env)).toEqual({
      ...{ approval: false, hosting: 'hub' },
      migrate: { run: 'npm run migrate', timeout_minutes: 10 },
    });
  });

  it.each([
    ['npm run migrate', /must be a mapping/],
    [{}, /"migrate.run" is required/],
    [{ run: ' ' }, /"migrate.run" is required/],
    [{ run: 'x', image: 'y' }, /unknown key "image"/],
    [{ run: 'x', service: 3 }, /must name a compose service/],
    [{ run: 'x', timeout_minutes: 0 }, /from 1 to 60/],
    [{ run: 'x', timeout_minutes: 1.5 }, /from 1 to 60/],
  ])('refuses %j', (raw, message) => {
    expect(() => parse(raw)).toThrow(message);
  });

  it('is refused where nothing would run it, instead of being passed over', () => {
    expect(() =>
      parseDeployConfig(`
version: 1
environments:
  production:
    migrate: { run: npm run migrate }
    steps: [{ run: ./deploy.sh }]
`),
    ).toThrow(/"migrate" needs "hosting: hub"/);
  });
});
