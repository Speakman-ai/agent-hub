import { afterEach, describe, expect, it } from 'vitest';
import { pairingHeaders, setPairingTokenFromApiKey, withPairing } from './pairing';

describe('mobile pairing', () => {
  afterEach(() => setPairingTokenFromApiKey(null));

  it('sends a pairing token from the API key field as the pairing header', () => {
    setPairingTokenFromApiKey('ahpair_abc');
    expect(pairingHeaders()).toEqual({ 'x-agent-hub-pairing': 'ahpair_abc' });
    expect(withPairing('ws://10.0.0.5:3051?token=jwt')).toBe(
      'ws://10.0.0.5:3051?token=jwt&pairing=ahpair_abc',
    );
  });

  it('ignores an ordinary API key', () => {
    setPairingTokenFromApiKey('ahub_userkey');
    expect(pairingHeaders()).toEqual({});
    expect(withPairing('ws://h')).toBe('ws://h');
  });
});
