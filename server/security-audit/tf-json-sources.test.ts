import '../test/setup.js';
import { describe, expect, it } from 'vitest';
import { DISABLED_MODULE_SOURCE, neutralizeTerraformSources } from './hcl-module-sources.js';
import { neutralizeTerraformJsonSources } from './tf-json-sources.js';

const lineOf = (text: string, needle: string): number =>
  text.slice(0, text.indexOf(needle)).split('\n').length;

const RESOURCE_ONLY = `{
  "resource": {
    "aws_s3_bucket": {
      "b": {
        "bucket": "x"
      }
    }
  }
}
`;

describe('neutralizeTerraformJsonSources', () => {
  it('returns a resource-only document byte for byte', () => {
    expect(neutralizeTerraformJsonSources(RESOURCE_ONLY)).toBe(RESOURCE_ONLY);
  });

  it('rewrites only the source values and keeps every line where it was', () => {
    const input = `{
  "module": {
    "a": {
      "source": "git::ssh://git@127.0.0.1/r.git",
      "count": 1
    },
    "b": [{ "source": "./local" }],
    "c": {
      "source": {
        "not": "a string"
      }
    }
  },
  "resource": {
    "aws_s3_bucket": {
      "b": { "bucket": "x" }
    }
  }
}
`;
    const out = neutralizeTerraformJsonSources(input);
    expect(out.split('\n')).toHaveLength(input.split('\n').length);
    expect(lineOf(out, '"aws_s3_bucket"')).toBe(lineOf(input, '"aws_s3_bucket"'));
    expect(lineOf(out, '"count"')).toBe(lineOf(input, '"count"'));
    expect(out).not.toContain('127.0.0.1');
    expect(out).toContain('"source": "./local"');
    const doc = JSON.parse(out);
    expect(doc.module.a.source).toBe(DISABLED_MODULE_SOURCE);
    expect(doc.module.c.source).toBe(DISABLED_MODULE_SOURCE);
  });

  it('rewrites every duplicate and escaped source key, which a parsed map would hide', () => {
    const input =
      '{"module":{"m":{"source":"./x","sour\\u0063e":"hashicorp/a/b","source":"http://127.0.0.1/z"}}}';
    const out = neutralizeTerraformJsonSources(input);
    expect(out).not.toContain('hashicorp');
    expect(out).not.toContain('127.0.0.1');
    expect(out).toContain('"source":"./x"');
  });

  it('handles module lists and rejects JSON it cannot parse', () => {
    const out = neutralizeTerraformJsonSources(
      '[{"module":[{"a":{"source":"x/y/z"}},{"b":[{"source":"s3::https://b/x.zip"}]}]}]',
    );
    expect(out).not.toMatch(/x\/y\/z|s3::/);
    for (const bad of ['{not json', '{"a":1,}', '{"a":1} x', "{'a':1}"]) {
      expect(() => neutralizeTerraformJsonSources(bad)).toThrow();
    }
  });
});

describe('neutralizeTerraformSources line positions', () => {
  it('keeps later lines in place when a multi-line value is rewritten', () => {
    const input = [
      'module "a" {',
      '  source = (',
      '    "git::ssh://git@127.0.0.1/r.git"',
      '  )',
      '}',
      'module "b" {',
      '  source = <<EOT',
      'http://127.0.0.1/z',
      'EOT',
      '}',
      'resource "aws_s3_bucket" "b" {',
      '  bucket = "x"',
      '}',
      '',
    ].join('\n');
    const result = neutralizeTerraformSources(input);
    if (!result.ok) throw new Error(result.message);
    expect(result.text.split('\n')).toHaveLength(input.split('\n').length);
    expect(lineOf(result.text, 'resource "aws_s3_bucket"')).toBe(11);
    expect(lineOf(result.text, 'module "b"')).toBe(6);
    expect(result.text).not.toContain('127.0.0.1');
  });
});
