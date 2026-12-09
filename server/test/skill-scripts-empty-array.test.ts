import { spawn } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

// macOS ships bash 3.2, where `set -u` treats "${arr[@]}" of an empty array as
// an unbound variable and the script dies. Bash 4.4+ (Linux CI) does not, so
// the runtime test below only reproduces on a Mac; the source scan catches it
// everywhere.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = path.join(__dirname, '..', 'default-skills');
const AH_API = path.join(SKILLS_DIR, 'agent-hub', 'scripts', 'ah-api.sh');

function shellScripts(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...shellScripts(full));
    else if (name.endsWith('.sh')) out.push(full);
  }
  return out;
}

// A quoted whole-array expansion not already behind the `${arr[@]+...}` guard.
const UNGUARDED_ARRAY = /(?<!\+)"\$\{[A-Za-z_][A-Za-z0-9_]*\[@\]\}"/;

describe('bundled skill scripts under bash 3.2 set -u', () => {
  it('expand arrays with the ${arr[@]+"${arr[@]}"} guard', () => {
    const offenders: string[] = [];
    for (const file of shellScripts(SKILLS_DIR)) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (UNGUARDED_ARRAY.test(line)) {
            offenders.push(`${path.relative(SKILLS_DIR, file)}:${i + 1}: ${line.trim()}`);
          }
        });
    }
    expect(offenders).toEqual([]);
  });

  it('ah-api.sh sends a request with no API key under bash -u', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'ah-api-empty-auth-'));
    const seen: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers['x-api-key'] as string | undefined);
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as AddressInfo;
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        AGENT_HUB_URL: `http://127.0.0.1:${port}`,
        AGENT_HUB_API_KEY: '',
        AGENT_HUB_DATA_DIR: '',
        AGENT_HUB_SESSION_ID: '',
      };
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve) => {
          const child = spawn('bash', ['-u', AH_API, 'GET', '/api/health'], { env });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (c) => (stdout += c.toString()));
          child.stderr.on('data', (c) => (stderr += c.toString()));
          child.on('close', (code) => resolve({ code, stdout, stderr }));
        },
      );
      expect(result.stderr).not.toMatch(/unbound variable/);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain('"ok":true');
      expect(seen).toEqual([undefined]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(home, { recursive: true, force: true });
    }
  });
});
