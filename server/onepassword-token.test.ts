import { describe, it, expect } from 'vitest';
import {
  describeOnePasswordToken,
  isOnePasswordServiceAccountToken,
  maskOnePasswordToken,
} from './onepassword-token.js';

const encode = (obj: unknown) => `ops_${Buffer.from(JSON.stringify(obj)).toString('base64url')}`;

describe('isOnePasswordServiceAccountToken', () => {
  it('accepts ops_ tokens with a base64url payload', () => {
    expect(isOnePasswordServiceAccountToken(encode({ signInAddress: 'my.1password.com' }))).toBe(
      true,
    );
    expect(isOnePasswordServiceAccountToken(`  ${encode({ a: 'b'.repeat(20) })}\n`)).toBe(true);
  });

  it('rejects other prefixes, short tokens and bad characters', () => {
    expect(isOnePasswordServiceAccountToken('ghp_abcdefghijklmnopqrstuvwxyz')).toBe(false);
    expect(isOnePasswordServiceAccountToken('ops_abc')).toBe(false);
    expect(isOnePasswordServiceAccountToken('ops_abcdefghijklmnop qrstuvwxyz')).toBe(false);
    expect(isOnePasswordServiceAccountToken('')).toBe(false);
  });
});

describe('describeOnePasswordToken', () => {
  it('reads signInAddress and email from the payload', () => {
    expect(
      describeOnePasswordToken(
        encode({ signInAddress: 'team.1password.com', email: 'sa@example.com', secretKey: 'x' }),
      ),
    ).toEqual({ signInAddress: 'team.1password.com', email: 'sa@example.com' });
  });

  it('returns nulls for undecodable or non-ops tokens', () => {
    const empty = { signInAddress: null, email: null };
    expect(describeOnePasswordToken('ops_!!!notbase64')).toEqual(empty);
    expect(describeOnePasswordToken(encode(['array']))).toEqual(empty);
    expect(describeOnePasswordToken(encode({ email: 42 }))).toEqual(empty);
    expect(describeOnePasswordToken('ghp_x')).toEqual(empty);
  });
});

describe('maskOnePasswordToken', () => {
  it('keeps only the prefix and four characters', () => {
    expect(maskOnePasswordToken('ops_abcdefghijkl')).toBe('ops_abcd…');
    expect(maskOnePasswordToken(null)).toBeNull();
    expect(maskOnePasswordToken('  ')).toBeNull();
  });
});
