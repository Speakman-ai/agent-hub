#!/usr/bin/env node
// Command-line front end for lib.mjs, called by the shell scripts and the
// GitHub workflow. Run with no arguments for usage.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  statSync,
  appendFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EditorBuildError,
  PATCH_SUBDIR,
  appendSeries,
  artifactName,
  assertPrefixFree,
  assertRevisionBumped,
  buildManifest,
  buildVersion,
  findTarget,
  noticeText,
  parseManifest,
  parsePin,
  publicBaseUrl,
  releasePrefix,
  renderReleaseTs,
  renderSummary,
  validatePatchDir,
  verifyTag,
} from './lib.mjs';
import { checkRelease, checkSource } from './removed.mjs';
import {
  githubClient,
  hubBoardClient,
  renderReportText,
  runBump,
  runWeeklyCheck,
} from './bump.mjs';

export const EDITOR_BUILD_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const USAGE = `usage: editor-build.mjs <command> [args]

  validate                        check upstream.json and the patch series
  env                             print the pin as KEY=value lines (for GITHUB_ENV or eval)
  verify-tag                      fail unless the pinned tag resolves to the pinned commit
  stage <code-server-dir>         copy our patches into its patches/${PATCH_SUBDIR}/ and append them to its series
  notice <file>                   write NOTICE-AGENT-HUB
  artifact-name <target>          tarball name for a target
  record <target> <tarball> <out> write the { target, name, sha256, size } record for a built tarball
  check-bump <base-upstream.json|-> <changed>
                                  fail if the pin or patches changed (changed=1) without a new revision
  check-prefix <existing-count>   fail if the revision's bucket prefix already holds objects
  manifest <records-dir> <out>    combine the records into manifest.json (bucket from AGENT_HUB_RELEASE_BUCKET/REGION)
  release-ts <manifest.json>      print CODE_SERVER_VERSION and CODE_SERVER_ASSETS for electron/code-server-release.ts
  summary <manifest.json>         print the markdown summary table
  check-source <code-server-dir>  fail if a patched checkout still has UI our patches remove
  check-release <release-dir>     fail if a built release has it back, or lacks our names and build version
  bump <tag|latest> [--write] [--json <file>]
                                  fetch that release into a scratch directory, apply upstream's series and
                                  ours, report each patch (clean, offset, fuzz, fails), security flags and
                                  the removed-UI check. --write refreshes offset patches and moves
                                  upstream.json, only when everything passed. Exit 1 when not ready.
  weekly-check [--json <file>]    if upstream has a newer release, report on it and create or update the one
                                  open bump card (AGENT_HUB_URL, AGENT_HUB_BUMP_API_KEY, AGENT_HUB_BUMP_PROJECT)
`;

// No default bucket: its name embeds the AWS account id, which stays out of
// the repo. CI sets AGENT_HUB_RELEASE_BUCKET from the GitHub Variable.
const DEFAULT_REGION = 'us-east-2';

function releaseBucket(env) {
  const bucket = env.AGENT_HUB_RELEASE_BUCKET?.trim();
  if (!bucket) {
    throw new EditorBuildError(
      'AGENT_HUB_RELEASE_BUCKET is not set. Set it to the release bucket name (in CI, the AGENT_HUB_RELEASE_BUCKET GitHub Variable).',
    );
  }
  return bucket;
}

function loadPin(dir) {
  return parsePin(readFileSync(join(dir, 'upstream.json'), 'utf8'));
}

function loadSeries(dir) {
  const patchesDir = join(dir, 'patches');
  const files = readdirSync(patchesDir).filter((f) => f !== 'series' && f !== 'README.md');
  return validatePatchDir(readFileSync(join(patchesDir, 'series'), 'utf8'), files, (n) =>
    readFileSync(join(patchesDir, n), 'utf8'),
  );
}

function loadValidSeries(dir) {
  const { names, errors } = loadSeries(dir);
  if (errors.length > 0) throw new EditorBuildError(errors.join('\n'));
  return names;
}

function sha256File(path) {
  return new Promise((res, rej) => {
    const h = createHash('sha256');
    createReadStream(path)
      .on('error', rej)
      .on('data', (c) => h.update(c))
      .on('end', () => res(h.digest('hex')));
  });
}

function gitRunner(args) {
  return new Promise((res, rej) => {
    execFile('git', args, { timeout: 60_000 }, (err, stdout, stderr) => {
      if (err)
        rej(new EditorBuildError(`git ${args[0]} failed: ${String(stderr || err.message).trim()}`));
      else res(String(stdout));
    });
  });
}

/**
 * Run one command. `io` carries the side effects so tests can drive it:
 * `out`/`err` print, `env` is the environment, `dir` is editor-build/,
 * `runGit` replaces git.
 */
export async function main(argv, io = {}) {
  const out = io.out ?? ((s) => process.stdout.write(s));
  const err = io.err ?? ((s) => process.stderr.write(s));
  const env = io.env ?? process.env;
  const dir = io.dir ?? EDITOR_BUILD_DIR;
  const runGit = io.runGit ?? gitRunner;
  const [cmd, ...rest] = argv;
  const flags = { write: false, json: null };
  const args = [];
  if (cmd === 'bump' || cmd === 'weekly-check') {
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--write' && cmd === 'bump') flags.write = true;
      else if (rest[i] === '--json') flags.json = rest[++i] ?? '';
      else args.push(rest[i]);
    }
  } else {
    args.push(...rest);
  }
  const fetchImpl = io.fetchImpl ?? globalThis.fetch;
  const github = () =>
    io.github ??
    githubClient(loadPin(dir).repository, {
      fetchImpl,
      token: env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || undefined,
    });
  const bumpIo = () => ({
    dir,
    github: github(),
    fetchSource: io.fetchSource,
    applyGit: io.applyGit,
    checkRemoved: io.checkRemoved ?? checkSource,
    scratchRoot: io.scratchRoot,
    log: (line) => err(`${line}\n`),
  });
  const writeJson = (value) => {
    if (flags.json) writeFileSync(flags.json, `${JSON.stringify(value, null, 2)}\n`);
  };
  const need = (n) => {
    if (args.length !== n) throw new EditorBuildError(`${cmd} takes ${n} argument(s).\n\n${USAGE}`);
  };
  try {
    switch (cmd) {
      case 'validate': {
        need(0);
        const pin = loadPin(dir);
        const names = loadValidSeries(dir);
        out(
          `ok: ${pin.repository} ${pin.tag} (${pin.commit}), build ${buildVersion(pin)}, ${names.length} patch(es)\n`,
        );
        return 0;
      }
      case 'env': {
        need(0);
        const pin = loadPin(dir);
        out(
          [
            `UPSTREAM_REPOSITORY=${pin.repository}`,
            `UPSTREAM_TAG=${pin.tag}`,
            `UPSTREAM_COMMIT=${pin.commit}`,
            `UPSTREAM_VERSION=${pin.upstreamVersion}`,
            `BUILD_REVISION=${pin.revision}`,
            `BUILD_VERSION=${buildVersion(pin)}`,
            `RELEASE_PREFIX=${releasePrefix(pin)}`,
            '',
          ].join('\n'),
        );
        return 0;
      }
      case 'verify-tag': {
        need(0);
        const pin = loadPin(dir);
        await verifyTag(pin, runGit);
        out(`ok: ${pin.tag} resolves to ${pin.commit}\n`);
        return 0;
      }
      case 'stage': {
        need(1);
        const names = loadValidSeries(dir);
        const target = resolve(args[0]);
        const seriesPath = join(target, 'patches', 'series');
        const next = appendSeries(readFileSync(seriesPath, 'utf8'), names);
        mkdirSync(join(target, 'patches', PATCH_SUBDIR), { recursive: true });
        for (const n of names) {
          copyFileSync(join(dir, 'patches', n), join(target, 'patches', PATCH_SUBDIR, n));
        }
        writeFileSync(seriesPath, next);
        out(`staged ${names.length} patch(es) after upstream's series in ${seriesPath}\n`);
        return 0;
      }
      case 'notice': {
        need(1);
        writeFileSync(args[0], noticeText(loadPin(dir), loadValidSeries(dir)));
        return 0;
      }
      case 'artifact-name': {
        need(1);
        out(`${artifactName(loadPin(dir), args[0])}\n`);
        return 0;
      }
      case 'record': {
        need(3);
        const pin = loadPin(dir);
        const target = findTarget(args[0]).id;
        const name = artifactName(pin, target);
        if (basename(args[1]) !== name) {
          throw new EditorBuildError(`Tarball is named ${basename(args[1])}, expected ${name}.`);
        }
        const record = {
          target,
          name,
          sha256: await sha256File(args[1]),
          size: statSync(args[1]).size,
        };
        writeFileSync(args[2], `${JSON.stringify(record, null, 2)}\n`);
        out(`${record.sha256}  ${name}\n`);
        return 0;
      }
      case 'check-bump': {
        need(2);
        const head = loadPin(dir);
        const base = args[0] === '-' ? null : parsePin(readFileSync(args[0], 'utf8'));
        assertRevisionBumped(base, head, args[1] === '1');
        out(`ok: build ${buildVersion(head)}\n`);
        return 0;
      }
      case 'check-prefix': {
        need(1);
        const pin = loadPin(dir);
        const n = Number(args[0]);
        if (!Number.isInteger(n) || n < 0)
          throw new EditorBuildError(`'${args[0]}' is not an object count.`);
        assertPrefixFree(pin, n);
        out(`ok: ${releasePrefix(pin)} is unused\n`);
        return 0;
      }
      case 'manifest': {
        need(2);
        const pin = loadPin(dir);
        const records = readdirSync(args[0])
          .filter((f) => f.endsWith('.json'))
          .sort()
          .map((f) => JSON.parse(readFileSync(join(args[0], f), 'utf8')));
        const bucket = releaseBucket(env);
        const region = env.AGENT_HUB_RELEASE_REGION?.trim() || DEFAULT_REGION;
        const manifest = buildManifest(pin, records, publicBaseUrl(bucket, region));
        writeFileSync(args[1], `${JSON.stringify(manifest, null, 2)}\n`);
        return 0;
      }
      case 'release-ts': {
        need(1);
        out(renderReleaseTs(parseManifest(readFileSync(args[0], 'utf8'))));
        return 0;
      }
      case 'summary': {
        need(1);
        out(renderSummary(parseManifest(readFileSync(args[0], 'utf8'))));
        return 0;
      }
      case 'check-source':
      case 'check-release': {
        need(1);
        const { problems, scanned } =
          cmd === 'check-source'
            ? checkSource(resolve(args[0]))
            : checkRelease(resolve(args[0]), buildVersion(loadPin(dir)));
        if (problems.length > 0) {
          throw new EditorBuildError(
            `${problems.length} removed-UI problem(s) in ${args[0]}:\n  ${problems.join('\n  ')}`,
          );
        }
        out(`ok: no removed UI found in ${scanned} file(s) under ${args[0]}\n`);
        return 0;
      }
      case 'bump': {
        need(1);
        if (flags.json === '') throw new EditorBuildError('--json needs a file name.');
        const { report, written, exitCode } = await runBump(
          { target: args[0], write: flags.write },
          bumpIo(),
        );
        writeJson(report);
        out(renderReportText(report));
        if (flags.write) {
          out(
            written
              ? `\nwrote upstream.json: ${report.written.tag} (${report.written.commit}), revision ${report.written.revision}` +
                  (report.written.refreshed.length > 0
                    ? `; refreshed ${report.written.refreshed.join(', ')}`
                    : '') +
                  '\n'
              : exitCode === 0
                ? '\nnothing written: the pin is already at this release\n'
                : '\nnothing written: the bump is not ready\n',
          );
        }
        return exitCode;
      }
      case 'weekly-check': {
        need(0);
        const url = env.AGENT_HUB_URL?.trim();
        const apiKey = env.AGENT_HUB_BUMP_API_KEY?.trim();
        const hub =
          io.hub ??
          (url && apiKey
            ? hubBoardClient({
                url,
                apiKey,
                projectId: env.AGENT_HUB_BUMP_PROJECT?.trim() || 'agent-hub',
                fetchImpl,
              })
            : null);
        const summaryPath = env.GITHUB_STEP_SUMMARY;
        const result = await runWeeklyCheck({
          ...bumpIo(),
          hub,
          summary: (md) => {
            if (summaryPath) appendFileSync(summaryPath, md);
            else out(md);
          },
        });
        writeJson({ action: result.action, cardId: result.cardId ?? null, report: result.report });
        if (result.report && summaryPath) out(renderReportText(result.report));
        out(`card: ${result.action}${result.cardId ? ` ${result.cardId}` : ''}\n`);
        return result.exitCode;
      }
      default:
        err(USAGE);
        return 2;
    }
  } catch (e) {
    if (e instanceof EditorBuildError) {
      err(`editor-build: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
