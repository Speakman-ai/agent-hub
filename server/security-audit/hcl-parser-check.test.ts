import '../test/setup.js';
import { describe, expect, it } from 'vitest';
import { checkModuleSourcesWithHclParser } from './hcl-parser-check.js';

const check = (text: string) => checkModuleSourcesWithHclParser('main.tf', text);

describe('checkModuleSourcesWithHclParser', () => {
  it('passes local module sources and source keys outside module blocks', async () => {
    await expect(
      check(
        'module "a" {\n  source = "./a"\n  tags = { source = "http://x" }\n}\n' +
          'module "b" { source = "../b" }\n' +
          'locals {\n  source = {\n    source = "remote"\n  }\n}\n',
      ),
    ).resolves.toEqual({ ok: true });
  });

  it('fails remote, expression and comment-hidden sources', async () => {
    for (const text of [
      'module "a" {\n  source = "hashicorp/consul/aws"\n}\n',
      'module "a" {\n  source = var.src\n}\n',
      'module "a" {\n  source /* c */ = "git::ssh://git@127.0.0.1/r.git"\n}\n',
      'module café { source = "http://127.0.0.1/x" }\n',
    ]) {
      await expect(check(text)).resolves.toMatchObject({ ok: false });
    }
  });

  it('sees through the nested-heredoc file that once fooled the lexer', async () => {
    const text =
      'locals {\n  x = <<OUTER\n${<<INNER\nOUTER\n{{{\nINNER\n}\nOUTER\n}\n' +
      'module "m" { source = "http://127.0.0.1:1234/m.zip" }\n';
    await expect(check(text)).resolves.toMatchObject({ ok: false });
  });

  it('fails a file the parser rejects', async () => {
    await expect(check('module "a" {\n')).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining('HCL parser rejected'),
    });
  });
});
