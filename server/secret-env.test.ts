import { describe, expect, it } from 'vitest';
import {
  createStreamRedactor,
  envRedactor,
  maskStartCommandValues,
  maskedOutput,
  secretValuesFromEnv,
} from './secret-env.js';

describe('secretValuesFromEnv', () => {
  it('takes values by the name of the variable', () => {
    const env = {
      GH_TOKEN: 'fake-gh-value-1',
      STRIPE_API_KEY: 'fake-stripe-2',
      DB_PASSWORD: 'fake-db-pass-3',
      AWS_SHARED_CREDENTIALS_FILE: '/home/runner/.aws/credentials',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      TOKEN_URL: 'https://auth.example.com/token',
      GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
      PATH: '/usr/local/bin:/usr/bin',
    };
    expect(secretValuesFromEnv(env)).toEqual([
      'fake-gh-value-1',
      'fake-stripe-2',
      'fake-db-pass-3',
    ]);
  });

  it('leaves values alone that are words of ordinary output, unless declared secret', () => {
    const env = { POSTGRES_PASSWORD: 'postgres', API_TOKEN: 'test', PLAIN: 'acmecorp' };
    expect(secretValuesFromEnv(env)).toEqual([]);
    expect(secretValuesFromEnv(env, new Set(['PLAIN', 'API_TOKEN']))).toEqual(['acmecorp']);
  });

  it('finds passwords in URLs and authorization headers', () => {
    expect(
      secretValuesFromEnv({
        DATABASE_URL: 'postgres://app:fake%2Fpass-9@db/app',
        GIT_CONFIG_VALUE_0: 'Authorization: basic ZmFrZTpmYWtl',
      }),
    ).toEqual(['fake%2Fpass-9', 'fake/pass-9', 'ZmFrZTpmYWtl']);
  });

  it('masks each line of a value of several lines', () => {
    const redact = envRedactor({ DEPLOY_PRIVATE_KEY: '-----BEGIN KEY-----\nFAKEKEYLINE1\nab\n' });
    expect(redact('got FAKEKEYLINE1 and ab')).toBe('got *** and ab');
  });
});

describe('createStreamRedactor', () => {
  it('masks a secret that arrives in pieces and loses nothing', () => {
    const secret = 'fake-secret-value';
    const text = `a ${secret} b fake-sec c ${secret}`;
    for (let size = 1; size <= text.length; size++) {
      const r = createStreamRedactor([secret]);
      let out = '';
      for (let i = 0; i < text.length; i += size) out += r.push(text.slice(i, i + size));
      out += r.flush();
      expect(out).toBe('a *** b fake-sec c ***');
    }
  });

  it('keeps stdout and stderr apart', () => {
    const got: string[] = [];
    const out = maskedOutput(['fake-secret'], (stream, data) => got.push(`${stream}:${data}`));
    out.write('stdout', 'x fake-');
    out.write('stderr', 'secret\n');
    out.write('stdout', 'secret\n');
    out.end();
    expect(got).toEqual(['stdout:x ', 'stderr:secret\n', 'stdout:***\n']);
  });
});

describe('maskStartCommandValues', () => {
  const start = 'docker run -d --privileged --cgroupns=host --name c';
  const end = 'img /usr/local/bin/runner-entrypoint.sh daemon';

  it('masks every value and keeps the rest', () => {
    const seen: Record<string, string> = {};
    const text = `failed: ${start} -e A=one two -e B=l1\nl2 -e C= -w /x --init ${end}\ndocker: boom -e D=1`;
    expect(maskStartCommandValues(text, (n, v) => (seen[n] = v))).toBe(
      `failed: ${start} -e A=*** -e B=*** -e C=*** --init ${end}\ndocker: boom -e D=1`,
    );
    expect(seen).toEqual({ A: 'one two', B: 'l1\nl2', C: ' -w /x' });
  });

  it('masks a value the text ends in the middle of, and does not report it', () => {
    const seen: string[] = [];
    expect(
      maskStartCommandValues(`${start} -e A=one -e GH_TOKEN=fake-cut\nnext line`, (n) =>
        seen.push(n),
      ),
    ).toBe(`${start} -e A=*** -e GH_TOKEN=***\nnext line`);
    expect(seen).toEqual(['A']);
    expect(maskStartCommandValues(`${start} -e K=-----BEGIN X-----\nFAKELINE`)).toBe(
      `${start} -e K=***`,
    );
  });

  it('leaves other docker commands alone', () => {
    const text = 'docker run -e FOO=bar image';
    expect(maskStartCommandValues(text)).toBe(text);
  });
});
