import '../test/setup.js';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  DISABLED_MODULE_SOURCE,
  ScanTreeError,
  buildScanTree,
  isWorkflowPath,
  neutralizeTerraformJsonSources,
  neutralizeTerraformSources,
  type ScanTreeEngine,
} from './scan-tree.js';

function rewrite(text: string): string {
  const result = neutralizeTerraformSources(text);
  if (!result.ok) throw new Error(result.message);
  return result.text;
}

function exportTree(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'scan-tree-src-'));
  mkdirSync(path.join(dir, 'infra'));
  writeFileSync(path.join(dir, 'app.py'), 'print(1)\n');
  writeFileSync(path.join(dir, '.gitleaksignore'), 'app.py:generic-api-key:1\n');
  writeFileSync(path.join(dir, '.semgrepignore'), '*\n');
  writeFileSync(path.join(dir, 'trivy.yaml'), 'severity: [LOW]\n');
  writeFileSync(path.join(dir, '.trivyignore'), 'DS-0002\n');
  writeFileSync(path.join(dir, 'infra', 'Dockerfile'), '# trivy:ignore:DS-0001\nFROM ubuntu\n');
  writeFileSync(
    path.join(dir, 'infra', 'main.tf'),
    'module "a" {\n  source = "git::http://127.0.0.1:1/r.git"\n}\nmodule "b" {\n  source = "./local"\n}\n',
  );
  writeFileSync(
    path.join(dir, 'infra', 'm.tf.json'),
    JSON.stringify({ module: { a: { source: 'hashicorp/consul/aws' }, b: { source: '../x' } } }),
  );
  writeFileSync('/tmp/scan-tree-outside-secret', 'outside\n');
  symlinkSync('/tmp/scan-tree-outside-secret', path.join(dir, 'escape'));
  symlinkSync('app.py', path.join(dir, 'alias.py'));
  return dir;
}

async function build(engine: ScanTreeEngine, src: string): Promise<string> {
  const dest = mkdtempSync(path.join(os.tmpdir(), `scan-tree-${engine}-`));
  await buildScanTree(engine, src, dest);
  return dest;
}

const read = (dir: string, rel: string): string => readFileSync(path.join(dir, rel), 'utf8');

describe('buildScanTree', () => {
  it('drops symlinks for every engine, so nothing outside the tree is read', async () => {
    const src = exportTree();
    for (const engine of ['gitleaks', 'opengrep', 'trivy'] as const) {
      const dest = await build(engine, src);
      expect(existsSync(path.join(dest, 'escape'))).toBe(false);
      expect(existsSync(path.join(dest, 'alias.py'))).toBe(false);
      expect(read(dest, 'app.py')).toBe('print(1)\n');
    }
  });

  it('empties each engine’s own ignore files', async () => {
    const src = exportTree();
    expect(read(await build('gitleaks', src), '.gitleaksignore')).toBe('');
    expect(read(await build('opengrep', src), '.semgrepignore')).toBe('');
    const trivy = await build('trivy', src);
    expect(read(trivy, 'trivy.yaml')).toBe('');
    expect(read(trivy, '.trivyignore')).toBe('');
  });

  it('rewrites Trivy inline ignores and remote module sources in a private copy', async () => {
    const src = exportTree();
    const dest = await build('trivy', src);
    expect(read(dest, 'infra/Dockerfile')).not.toMatch(/trivy:ignore/i);
    const tf = read(dest, 'infra/main.tf');
    expect(tf).not.toContain('git::');
    expect(tf).toContain(`source = "${DISABLED_MODULE_SOURCE}"`);
    expect(tf).toContain('source = "./local"');
    const json = JSON.parse(read(dest, 'infra/m.tf.json'));
    expect(json.module.a.source).toBe(DISABLED_MODULE_SOURCE);
    expect(json.module.b.source).toBe('../x');
    // The export is untouched; unchanged files are hard links to it.
    expect(read(src, 'infra/main.tf')).toContain('git::http://127.0.0.1:1/r.git');
    expect(read(src, '.gitleaksignore')).toContain('generic-api-key');
    expect(statSync(path.join(dest, 'app.py')).ino).toBe(statSync(path.join(src, 'app.py')).ino);
  });
});

describe('buildScanTree: zizmor', () => {
  function actionsExport(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'scan-tree-gha-'));
    mkdirSync(path.join(dir, '.github', 'workflows', 'sub'), { recursive: true });
    const wf =
      'on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: echo ${{ github.event.issue.title }} # zizmor: ignore[template-injection]\n';
    writeFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), wf);
    writeFileSync(path.join(dir, '.github', 'workflows', 'rel.yaml'), 'on: push # ZIZMOR:ignore\n');
    writeFileSync(path.join(dir, '.github', 'workflows', 'sub', 'x.yml'), 'on: push\n');
    writeFileSync(
      path.join(dir, '.github', 'zizmor.yml'),
      'rules:\n  unpinned-uses:\n    disable: true\n',
    );
    writeFileSync(path.join(dir, 'zizmor.yml'), 'rules: {}\n');
    writeFileSync(path.join(dir, '.gitignore'), '.github/\n');
    writeFileSync(path.join(dir, '.ignore'), '*\n');
    writeFileSync(path.join(dir, 'compose.yml'), 'services: {}\n');
    symlinkSync('ci.yml', path.join(dir, '.github', 'workflows', 'alias.yml'));
    return dir;
  }

  it('holds only workflow files: no zizmor config, ignore files or other YAML', async () => {
    const src = actionsExport();
    const dest = await build('zizmor', src);
    const listing = (rel: string) => readdirSync(path.join(dest, rel)).sort();
    expect(listing('.')).toEqual(['.github']);
    expect(listing('.github')).toEqual(['workflows']);
    expect(listing('.github/workflows')).toEqual(['ci.yml', 'rel.yaml']);
  });

  it('rewrites zizmor ignore comments without moving any offset', async () => {
    const src = actionsExport();
    const dest = await build('zizmor', src);
    const ci = read(dest, '.github/workflows/ci.yml');
    expect(ci).not.toMatch(/zizmor:\s*ignore/i);
    expect(ci).toContain('# zizmor_ ignore[template-injection]');
    expect(ci.length).toBe(read(src, '.github/workflows/ci.yml').length);
    expect(read(dest, '.github/workflows/rel.yaml')).toBe('on: push # ZIZMOR_ignore\n');
    expect(read(src, '.github/workflows/ci.yml')).toContain('zizmor: ignore');
  });

  it('matches only top-level .yml/.yaml files in .github/workflows', () => {
    expect(isWorkflowPath('.github/workflows/ci.yml')).toBe(true);
    expect(isWorkflowPath('.github/workflows/ci.YAML')).toBe(true);
    expect(isWorkflowPath('.github/workflows/sub/ci.yml')).toBe(false);
    expect(isWorkflowPath('.github/workflows/README.md')).toBe(false);
    expect(isWorkflowPath('ci/.github/workflows/ci.yml')).toBe(false);
    expect(isWorkflowPath('.github/dependabot.yml')).toBe(false);
  });
});

describe('buildScanTree: Terraform the lexer must not miss', () => {
  async function trivyTree(files: Record<string, string | Buffer>): Promise<string> {
    const src = mkdtempSync(path.join(os.tmpdir(), 'scan-tree-tf-'));
    for (const [name, content] of Object.entries(files))
      writeFileSync(path.join(src, name), content);
    const dest = mkdtempSync(path.join(os.tmpdir(), 'scan-tree-tf-dest-'));
    await buildScanTree('trivy', src, dest);
    return dest;
  }

  it('rewrites sources in modules with Unicode labels and keeps the rest', async () => {
    const tf =
      'module café { source = "http://127.0.0.1:1234/mod.zip" }\n' +
      'module "日本" {\n  source = "git::ssh://git@127.0.0.1/r.git"\n}\n' +
      'resource "aws_s3_bucket" "bücket" {\n  bucket = "naïve"\n}\n';
    const out = read(await trivyTree({ 'main.tf': tf }), 'main.tf');
    expect(out).not.toContain('127.0.0.1');
    expect(out.match(new RegExp(DISABLED_MODULE_SOURCE.replace(/\./g, '\\.'), 'g'))).toHaveLength(
      2,
    );
    expect(out).toContain('resource "aws_s3_bucket" "bücket" {\n  bucket = "naïve"\n}\n');
  });

  it('fails the tree on syntax it cannot classify instead of passing it through', async () => {
    const bad = [
      'module "a" {\n  source\u00a0= "http://127.0.0.1/x"\n}\n', // NBSP is not HCL whitespace
      'module "a" {\n  source = "http://127.0.0.1/x\n}\n', // unterminated string
      'module "a" {\n  source = <<EOT\nhttp://127.0.0.1/x\n}\n', // unterminated heredoc
      '/* module "a" { source = "x" }\n', // unterminated comment
      'module "a" @ {\n  source = "http://127.0.0.1/x"\n}\n',
      'module "a"\n{\n  source = "http://127.0.0.1/x"\n}\n',
    ];
    for (const tf of bad) {
      await expect(trivyTree({ 'main.tf': tf })).rejects.toBeInstanceOf(ScanTreeError);
    }
  });

  it('fails the tree on a Terraform file that is not UTF-8', async () => {
    const latin1 = Buffer.from('module "caf\xe9" {\n  source = "x/y/z"\n}\n', 'latin1');
    await expect(trivyTree({ 'main.tf': latin1 })).rejects.toThrow(/UTF-8/);
  });
});

describe('neutralizeTerraformSources', () => {
  it('keeps only quoted local paths', () => {
    const cases: Array<[string, boolean]> = [
      ['source = "./mod"', true],
      ['source = "../mod"', true],
      ['source = "hashicorp/consul/aws"', false],
      ['source = "git::ssh://git@127.0.0.1/x.git"', false],
      ['source = "s3::https://bucket/x.zip"', false],
      ['source = var.module_source', false],
      ['source = "./${var.x}"', true],
      ['source = <<EOT\nhttp://x\nEOT', false],
      ['source =', false],
    ];
    for (const [line, kept] of cases) {
      const out = rewrite(`module "m" {\n  ${line}\n}\n`);
      if (kept) expect(out).toContain(line);
      else {
        expect(out).toContain(DISABLED_MODULE_SOURCE);
        expect(out).not.toContain(line.replace(/^source\s*=\s*/, '').trim() || '\u0000');
      }
    }
  });

  it('handles one-line blocks and leaves similar names alone', () => {
    expect(rewrite('module "m" { source = "github.com/a/b" }')).toBe(
      `module "m" { source = "${DISABLED_MODULE_SOURCE}" }`,
    );
    const resource = 'resource "x" "y" {\n  data_source = "remote"\n}\n';
    expect(rewrite(resource)).toBe(resource);
  });
});

describe('neutralizeTerraformJsonSources', () => {
  it('handles module arrays, non-string sources and invalid JSON', () => {
    const out = JSON.parse(
      neutralizeTerraformJsonSources(
        JSON.stringify({ module: [{ a: { source: 'x/y/z' } }, { b: [{ source: { e: 1 } }] }] }),
      ),
    );
    expect(out.module[0].a.source).toBe(DISABLED_MODULE_SOURCE);
    expect(out.module[1].b[0].source).toBe(DISABLED_MODULE_SOURCE);
    expect(() => neutralizeTerraformJsonSources('{not json')).toThrow(/does not parse/);
  });
});
