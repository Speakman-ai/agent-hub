import { describe, it, expect } from 'vitest';
import {
  parseAllowlist,
  serializeAllowlist,
  parseAllowlistFromBackend,
} from './authorAllowlist.js';

describe('parseAllowlist', () => {
  it('returns [] for non-string input', () => {
    expect(parseAllowlist(null)).toEqual([]);
    expect(parseAllowlist(undefined)).toEqual([]);
    expect(parseAllowlist(123)).toEqual([]);
    expect(parseAllowlist([])).toEqual([]);
  });

  it('splits by comma and trims entries', () => {
    expect(parseAllowlist('acme, alice, bob')).toEqual(['acme', 'alice', 'bob']);
  });

  it('drops empty / whitespace-only entries', () => {
    expect(parseAllowlist('acme, ,  , alice')).toEqual(['acme', 'alice']);
    expect(parseAllowlist('')).toEqual([]);
  });

  it('dedupes case-insensitively, keeping the first occurrence casing', () => {
    expect(parseAllowlist('Acme, alice, ACME, Alice')).toEqual(['Acme', 'alice']);
  });
});

describe('serializeAllowlist', () => {
  it('joins with ", "', () => {
    expect(serializeAllowlist(['acme', 'alice'])).toBe('acme, alice');
  });

  it('returns "" for empty array', () => {
    expect(serializeAllowlist([])).toBe('');
  });

  it('returns "" for non-array input', () => {
    expect(serializeAllowlist(null)).toBe('');
    expect(serializeAllowlist('acme')).toBe('');
    expect(serializeAllowlist(undefined)).toBe('');
  });

  it('drops non-string / empty entries defensively', () => {
    expect(serializeAllowlist(['acme', '', '   ', null, 42, 'alice'])).toBe('acme, alice');
  });
});

describe('parseAllowlistFromBackend', () => {
  it('returns [] for null / empty', () => {
    expect(parseAllowlistFromBackend(null)).toEqual([]);
    expect(parseAllowlistFromBackend(undefined)).toEqual([]);
    expect(parseAllowlistFromBackend('')).toEqual([]);
  });

  it('parses a JSON string array', () => {
    expect(parseAllowlistFromBackend('["acme","alice"]')).toEqual(['acme', 'alice']);
  });

  it('passes through an already-array value and filters non-strings', () => {
    expect(parseAllowlistFromBackend(['acme', 42, 'alice', null])).toEqual(['acme', 'alice']);
  });

  it('returns [] for malformed JSON (never throws)', () => {
    expect(parseAllowlistFromBackend('not json')).toEqual([]);
    expect(parseAllowlistFromBackend('{"not":"array"}')).toEqual([]);
  });

  it('returns [] for non-string non-array values', () => {
    expect(parseAllowlistFromBackend(42)).toEqual([]);
    expect(parseAllowlistFromBackend({})).toEqual([]);
  });
});
