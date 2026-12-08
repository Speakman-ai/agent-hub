import '../test/setup.js';
import { describe, expect, it } from 'vitest';
import {
  DISABLED_MODULE_SOURCE,
  hasOnlyLocalSources,
  neutralizeTerraformSources,
} from './hcl-module-sources.js';

function rewrite(text: string): string {
  const result = neutralizeTerraformSources(text);
  if (!result.ok) throw new Error(result.message);
  return result.text;
}

const REMOTE = 'http://127.0.0.1:1234/mod.zip';

describe('neutralizeTerraformSources', () => {
  // Every one of these is a remote source Trivy would fetch if left alone.
  const remote: Array<[string, string]> = [
    ['plain', `module "m" {\n  source = "${REMOTE}"\n}\n`],
    ['block comment before =', `module "m" {\n  source /* c */ = "${REMOTE}"\n}\n`],
    ['block comment after =', `module "m" {\n  source = /* c */ "${REMOTE}"\n}\n`],
    ['multi-line block comment', `module "m" {\n  source /* a\n b */ = "${REMOTE}"\n}\n`],
    ['comment glued to name', `module "m" {\n  /**/source/**/=/**/"${REMOTE}"\n}\n`],
    ['one-line block', `module "m" { source = "${REMOTE}" }\n`],
    ['tabs', `module "m" {\n\tsource\t=\t"${REMOTE}"\n}\n`],
    ['registry', 'module "m" {\n  source = "hashicorp/consul/aws"\n}\n'],
    ['ssh', 'module "m" {\n  source = "git::ssh://git@127.0.0.1/x.git"\n}\n'],
    ['expression', 'module "m" {\n  source = var.src\n}\n'],
    ['template', 'module "m" {\n  source = "${var.scheme}://127.0.0.1/x"\n}\n'],
    ['local then conditional', `module "m" {\n  source = "./a" == "" ? "./a" : "${REMOTE}"\n}\n`],
    ['parenthesized', `module "m" {\n  source = (\n    "${REMOTE}"\n  )\n}\n`],
    ['heredoc', `module "m" {\n  source = <<EOT\n${REMOTE}\nEOT\n}\n`],
    ['empty value', `module "m" {\n  source =\n  "${REMOTE}"\n}\n`],
    ['CRLF', `module "m" {\r\n  source = "${REMOTE}"\r\n}\r\n`],
  ];

  for (const [name, input] of remote) {
    it(`removes a remote source: ${name}`, () => {
      const out = rewrite(input);
      expect(out).not.toContain('127.0.0.1');
      expect(out).not.toContain('hashicorp/consul');
      expect(hasOnlyLocalSources(out)).toBe(true);
      expect(out).toContain(DISABLED_MODULE_SOURCE);
    });
  }

  it('keeps local sources and unrelated text byte for byte', () => {
    const input = [
      'module "a" {',
      '  source = "./modules/a" # local',
      '}',
      'module "b" { source = "../b" }',
      'resource "x" "y" {',
      '  data_source = "remote"',
      '  note = "source = \\"http://x\\""',
      '  desc = <<EOT',
      'source = "http://inside-heredoc"',
      'EOT',
      '  ok = var.x.source == "a"',
      '}',
      '',
    ].join('\n');
    expect(rewrite(input)).toBe(input);
  });

  it('does not treat strings, comments or heredocs as attributes', () => {
    expect(hasOnlyLocalSources('# source = "http://x"\n// source = "http://x"\n')).toBe(true);
    expect(hasOnlyLocalSources('a = "${ "source = http://x" }"\n')).toBe(true);
  });

  it('leaves nested source keys alone and keeps the rest of the file', () => {
    const input = [
      'locals {',
      '  source = {',
      '    source = "remote"',
      '  }',
      '}',
      'resource "aws_s3_bucket" "b" {',
      '  bucket = "x"',
      '}',
      '',
    ].join('\n');
    expect(rewrite(input)).toBe(input);
  });

  it('rewrites only the direct source of each module block', () => {
    const input = [
      'module "a" {',
      `  source = "${REMOTE}"`,
      '  tags = {',
      '    source = "kept"',
      '  }',
      '  other = source',
      '}',
      `module "b" { source = "hashicorp/x/aws" }`,
      'resource "aws_s3_bucket" "b" {',
      '  source = "not-a-module"',
      '}',
      '',
    ].join('\n');
    const expected = input
      .replace(`"${REMOTE}"`, `"${DISABLED_MODULE_SOURCE}"`)
      .replace('"hashicorp/x/aws"', `"${DISABLED_MODULE_SOURCE}"`);
    expect(rewrite(input)).toBe(expected);
  });

  it('is not fooled by a module attribute or a module word in an expression', () => {
    const input = 'x = {\n  module = { source = "a" }\n}\ny = module.z.source\n';
    expect(rewrite(input)).toBe(input);
  });

  it('reads Unicode identifiers the way HCL does', () => {
    const out = rewrite('module café { source = "http://127.0.0.1:1234/mod.zip" }\n');
    expect(out).toBe(`module café { source = "${DISABLED_MODULE_SOURCE}" }\n`);
    expect(() => hasOnlyLocalSources(out)).not.toThrow();
  });

  it('reports a failure, not a pass, for input it cannot lex', () => {
    for (const bad of [
      'module "a" { source = "x" } @\n',
      'a = "unterminated\n',
      'a = 1 \u2028\n',
    ]) {
      expect(neutralizeTerraformSources(bad)).toMatchObject({ ok: false });
    }
  });

  it('finds the closing heredoc marker only outside interpolations (nested heredocs)', () => {
    const input =
      'locals {\n  x = <<OUTER\n${<<INNER\nOUTER\n{{{\nINNER\n}\nOUTER\n}\n' +
      'module "m" { source = "http://127.0.0.1:1234/m.zip" }\n';
    const out = rewrite(input);
    expect(out).not.toContain('127.0.0.1');
    expect(out).toContain(`module "m" { source = "${DISABLED_MODULE_SOURCE}" }`);
    expect(out.slice(0, out.indexOf('module "m"'))).toBe(
      input.slice(0, input.indexOf('module "m"')),
    );
  });

  it('handles directives and escapes inside heredocs', () => {
    const input =
      'locals {\n  y = <<-EOT\n  %{ if true }$${not}%%{not}${"EOT"}%{ endif }\n  EOT\n}\n' +
      'module "m" {\n  source = "hashicorp/a/b"\n}\n';
    expect(rewrite(input)).not.toContain('hashicorp');
  });
});
