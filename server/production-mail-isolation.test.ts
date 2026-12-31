import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

describe("the owner's Gmail", () => {
  it('is not reachable from the code that sends app mail', () => {
    const server = import.meta.dirname;
    const own = [
      ...readdirSync(path.join(server, 'mail-relay')).map((f) => `mail-relay/${f}`),
      ...readdirSync(path.join(server, 'preview'))
        .filter((f) => /^(production-email|mail-sink)/.test(f))
        .map((f) => `preview/${f}`),
      ...['routes/production-email.ts', 'routes/production-mail-relay.ts', 'routes/mail-sink.ts'],
    ].filter((f) => !f.includes('.test.'));
    expect(own.length).toBeGreaterThan(14);
    for (const file of own) {
      const source = readFileSync(path.join(server, file), 'utf8');
      const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]!);
      expect(imports.filter((i) => /google|gmail|email-delivery|smtp|nodemailer/i.test(i))).toEqual(
        [],
      );
      // The relay is a program of its own: nothing of the Hub is in it.
      if (file.startsWith('mail-relay/')) {
        expect(
          imports.filter((i) => i.startsWith('../')),
          file,
        ).toEqual([]);
      }
      expect(source, file).not.toMatch(/googleapis|gmail\.send|google-scopes/);
    }
  });
});
