import { describe, it, expect } from 'vitest';
import {
  parseAllowlist,
  serializeAllowlist,
  parseAllowlistFromBackend,
} from './authorAllowlist.js';

describe('parseAllowlist', () => {
  it('splits on commas and trims', () => {
    expect(parseAllowlist('acme, alice, bob')).toEqual(['acme', 'alice', 'bob']);
  });

  it('drops empty / whitespace-only entries', () => {
    expect(parseAllowlist('acme, , alice,,, bob  ')).toEqual(['acme', 'alice', 'bob']);
  });

  it('dedupes case-insensitively, preserving first-occurrence casing', () => {
    expect(parseAllowlist('acme, Acme, alice, Alice')).toEqual(['acme', 'alice']);
  });

  it('returns empty array for empty string', () => {
    expect(parseAllowlist('')).toEqual([]);
  });

  it('returns empty array for non-string input', () => {
    expect(parseAllowlist(null)).toEqual([]);
    expect(parseAllowlist(undefined)).toEqual([]);
    expect(parseAllowlist(42)).toEqual([]);
  });
});

describe('serializeAllowlist', () => {
  it('joins with ", "', () => {
    expect(serializeAllowlist(['acme', 'alice'])).toBe('acme, alice');
  });

  it('returns empty string for empty array', () => {
    expect(serializeAllowlist([])).toBe('');
  });

  it('drops non-string and empty entries', () => {
    expect(serializeAllowlist(['acme', '', null, 'alice', '   '])).toBe('acme, alice');
  });

  it('returns empty string for non-array input', () => {
    expect(serializeAllowlist(null)).toBe('');
    expect(serializeAllowlist('acme')).toBe('');
  });
});

describe('parseAllowlistFromBackend', () => {
  it('parses a JSON string array', () => {
    expect(parseAllowlistFromBackend('["acme","alice"]')).toEqual(['acme', 'alice']);
  });

  it('returns empty array for empty / null / undefined', () => {
    expect(parseAllowlistFromBackend('')).toEqual([]);
    expect(parseAllowlistFromBackend(null)).toEqual([]);
    expect(parseAllowlistFromBackend(undefined)).toEqual([]);
  });

  it('tolerates malformed JSON (returns [])', () => {
    expect(parseAllowlistFromBackend('{not json')).toEqual([]);
  });

  it('returns [] for JSON that is not an array', () => {
    expect(parseAllowlistFromBackend('"acme"')).toEqual([]);
    expect(parseAllowlistFromBackend('{"login":"acme"}')).toEqual([]);
  });

  it('accepts an already-parsed array pass-through', () => {
    expect(parseAllowlistFromBackend(['acme', 'alice'])).toEqual(['acme', 'alice']);
  });

  it('filters non-string entries', () => {
    expect(parseAllowlistFromBackend('["acme",42,null]')).toEqual(['acme']);
  });
});
