import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { major, minVersion, satisfies, subset } from 'semver';

/**
 * Regression guards for PR #272 (security: bump 20 dependencies).
 *
 * The original bump hand-edited package-lock.json version strings without
 * re-resolving the dependency graph, which left every install broken:
 *   - server: langsmith was forced to 0.6.0 at the top level even though
 *     @langchain/core@0.3.80 declares `langsmith: ^0.3.67`, so `npm ci`
 *     failed with "Missing: langsmith@0.3.87 from lock file".
 *   - client: vite was bumped to ^8 while @vitejs/plugin-react@4.7.0 only
 *     supports vite peers through ^7, so `npm ci` failed with ERESOLVE.
 *
 * The fix forces langsmith to a patched line via a real `overrides` entry
 * (the npm-supported way to bump a transitive dep past a parent's declared
 * range) and keeps client vite inside the React plugin's peer range. These
 * tests assert the security-critical invariants so a future lockfile
 * regeneration cannot silently revert them and reintroduce the advisories
 * or the broken install.
 */

const here = dirname(fileURLToPath(import.meta.url));

function readJson(relPath: string): any {
  return JSON.parse(readFileSync(join(here, relPath), 'utf8'));
}

/** Compare two `MAJOR.MINOR.PATCH` strings; returns <0, 0, or >0. */
function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10));
  const pb = b.split('.').map((n) => parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

describe('dependency security guards (PR #272)', () => {
  // langsmith advisories cleared only at >=0.6.0:
  //   GHSA-v34v-rq6j-cj6p (SSRF)            fixed in 0.4.6
  //   GHSA-fw9q-39r9-c252 (proto pollution) fixed in 0.5.18
  //   GHSA-rr7j-v2q5-chgv (redaction)       fixed in 0.5.19
  //   GHSA-3644-q5cj-c5c7 (prompt pull)     fixed in 0.6.0
  const LANGSMITH_MIN = '0.6.0';

  it('pins a langsmith override that clears the high-severity advisories', () => {
    const pkg = readJson('./package.json');
    expect(pkg.overrides, 'server/package.json must keep the langsmith override').toBeDefined();
    expect(pkg.overrides.langsmith, 'langsmith override must be present').toBeTruthy();

    // The override range must start at or above the patched floor. Strip any
    // leading range operator (^, ~, >=) before comparing the base version.
    const base = String(pkg.overrides.langsmith).replace(/^[^\d]*/, '');
    expect(
      compareSemver(base, LANGSMITH_MIN) >= 0,
      `langsmith override "${pkg.overrides.langsmith}" must be >= ${LANGSMITH_MIN}`,
    ).toBe(true);
  });

  it('resolves every langsmith copy in the lockfile to a patched version', () => {
    const lock = readJson('./package-lock.json');
    const entries = Object.entries(lock.packages as Record<string, { version?: string }>).filter(
      ([name]) => name === 'node_modules/langsmith' || name.endsWith('/node_modules/langsmith'),
    );
    expect(entries.length, 'expected at least one resolved langsmith entry').toBeGreaterThan(0);
    for (const [name, meta] of entries) {
      expect(meta.version, `${name} must have a resolved version`).toBeDefined();
      expect(
        compareSemver(meta.version as string, LANGSMITH_MIN) >= 0,
        `${name}@${meta.version} must be >= ${LANGSMITH_MIN}`,
      ).toBe(true);
    }
  });

  it('keeps client vite within the @vitejs/plugin-react peer range', () => {
    const lock = readJson('../client/package-lock.json');
    const vite = lock.packages['node_modules/vite']?.version as string | undefined;
    const plugin = lock.packages['node_modules/@vitejs/plugin-react']?.version as
      | string
      | undefined;
    expect(vite, 'client root vite must be resolved').toBeDefined();
    expect(plugin, '@vitejs/plugin-react must be resolved').toBeDefined();

    // plugin-react 4.x supports vite peers ^4 || ^5 || ^6 || ^7. If the plugin
    // is still on 4.x, the root vite major must not exceed 7 or `npm ci` breaks
    // with ERESOLVE (the exact failure that blocked this PR).
    const pluginMajor = parseInt((plugin as string).split('.')[0], 10);
    const viteMajor = parseInt((vite as string).split('.')[0], 10);
    if (pluginMajor === 4) {
      expect(
        viteMajor <= 7,
        `vite@${vite} exceeds @vitejs/plugin-react@${plugin} peer range (<=7)`,
      ).toBe(true);
    }
  });
});

/** Every workspace lockfile, paired with the manifest whose `overrides` govern it. */
const LOCKFILES = [
  { name: 'root', lock: '../package-lock.json', manifest: '../package.json' },
  { name: 'server', lock: './package-lock.json', manifest: './package.json' },
  { name: 'client', lock: '../client/package-lock.json', manifest: '../client/package.json' },
  { name: 'mobile', lock: '../mobile/package-lock.json', manifest: '../mobile/package.json' },
  { name: 'shared', lock: '../shared/package-lock.json', manifest: '../shared/package.json' },
] as const;

interface LockEntry {
  version?: string;
  link?: boolean;
  dev?: boolean;
  optional?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

function lockPackages(relPath: string): Record<string, LockEntry> {
  return (readJson(relPath).packages ?? {}) as Record<string, LockEntry>;
}

/** The bare package name for a lock key, e.g. `a/node_modules/b` -> `b`. */
function packageNameOf(lockKey: string): string {
  const i = lockKey.lastIndexOf('node_modules/');
  return i === -1 ? '' : lockKey.slice(i + 'node_modules/'.length);
}

/**
 * npm's nearest-ancestor resolution: a dependency of the package at `fromKey`
 * resolves to `<fromKey>/node_modules/<dep>` if present, otherwise we walk up
 * the nesting chain to the lockfile root.
 */
function resolveDependency(
  packages: Record<string, LockEntry>,
  fromKey: string,
  dep: string,
): string | null {
  let prefix = fromKey;
  for (;;) {
    const candidate = `${prefix ? `${prefix}/` : ''}node_modules/${dep}`;
    if (packages[candidate]) return candidate;
    if (!prefix) return null;
    const i = prefix.lastIndexOf('/node_modules/');
    prefix = i === -1 ? '' : prefix.slice(0, i);
  }
}

/** Specifiers that carry no comparable semver range. */
const NON_REGISTRY_SPEC = /^(npm:|file:|link:|git|https?:)/;

describe('dependency security guards (high-severity advisory floors)', () => {
  /**
   * Advisory floors cleared by the 22-finding audit fix. `line` narrows the
   * assertion to a single major when older majors are legitimately still in
   * the tree (see the brace-expansion note below).
   */
  const FLOORS: Array<{
    pkg: string;
    min: string;
    /**
     * Every advisory this floor enforces. When several advisories share one
     * patched version a single assertion covers them all, but they are still
     * listed individually so the test name and the failure message name each
     * one -- otherwise a failure points at one GHSA and silently drops the
     * others, leaving no trail back to what the floor is actually holding.
     */
    advisory: string | readonly string[];
    line?: string;
    only?: ReadonlyArray<(typeof LOCKFILES)[number]['name']>;
  }> = [
    // GHSA-6g55-p6wh-862q (8.5.12) + GHSA-r28c-9q8g-f849 (8.5.18): sourceMappingURL
    // path traversal / arbitrary .map file disclosure.
    { pkg: 'postcss', min: '8.5.18', advisory: 'GHSA-r28c-9q8g-f849' },
    // Host-confusion / SSRF in the URI parser, patched line by line: 3.1.3
    // (GHSA-4c8g-83qw-93j6), 3.1.4 (GHSA-v2hh-gcrm-f6hx), 3.1.5
    // (GHSA-7p8r-x3mc-p8w7, backslash authority introducer), and four more all
    // first patched on 3.1.6:
    //   GHSA-f65p-4m7j-42xc  SSRF via malformed IPv6 normalization
    //   GHSA-fph4-wmhf-6fwf  SSRF via repeated hostname percent-decoding
    //   GHSA-jqff-g426-hqxp  host confusion via percent-encoded scheme normalization
    //   GHSA-5jgf-p345-68v8  host confusion via skipped IDN canonicalization on
    //                        scheme-relative references
    // GHSA-hrr3-gc8f-f4qj (inconsistent host case normalization via
    // percent-encoded octets) followed on 3.1.8, which subsumes every earlier
    // fix. Every copy sits under `ajv`'s `fast-uri: ^3.0.1`, so each patch
    // re-resolves in range with no override.
    //
    // Four more first patched on 3.1.9, which subsumes 3.1.8:
    //   GHSA-w74x-v6f9-j3xg  scheme spoofing via percent-encoded scheme decoding
    //   GHSA-wjr9-j795-jxcr  host confusion via unchecked WHATWG host canonicalization
    //   GHSA-333x-w4r6-6crp  scheme injection via a first-segment colon in suffix refs
    //   GHSA-xhq7-xmqj-769h  improper path equivalence in relative-ref normalization
    {
      pkg: 'fast-uri',
      min: '3.1.9',
      advisory: [
        'GHSA-f65p-4m7j-42xc',
        'GHSA-fph4-wmhf-6fwf',
        'GHSA-jqff-g426-hqxp',
        'GHSA-5jgf-p345-68v8',
        'GHSA-hrr3-gc8f-f4qj',
        'GHSA-w74x-v6f9-j3xg',
        'GHSA-wjr9-j795-jxcr',
        'GHSA-333x-w4r6-6crp',
        'GHSA-xhq7-xmqj-769h',
      ],
    },
    // GHSA-v245-v573-v5vm: quadratic-complexity DoS in the `mailto:` validator.
    { pkg: 'linkify-it', min: '5.0.2', advisory: 'GHSA-v245-v573-v5vm' },
    // GHSA-7g7r-gx96-252g: uncontrolled AppImage search path.
    { pkg: 'app-builder-lib', min: '26.15.0', advisory: 'GHSA-7g7r-gx96-252g' },
    // GHSA-p2f4-r6v6-j797: cross-origin redirect leaks Authorization credentials.
    { pkg: 'builder-util-runtime', min: '9.7.0', advisory: 'GHSA-p2f4-r6v6-j797' },
    // GHSA-mh99-v99m-4gvg: unbounded expansion OOM. brace-expansion@3 dropped
    // the callable CJS/default export that minimatch 3/5/9 rely on, so the 1.x
    // and 2.x copies under those parents can never be forced onto the 5.x line
    // without breaking them at runtime (see the callability assertion below).
    // The fix instead rides the maintenance backports -- 1.1.18 and 2.1.4 both
    // carry the EXPANSION_MAX_LENGTH cap and both sit inside every declared
    // parent range (^1.1.7, ^2.0.1, ^2.0.2), so no override or parent bump is
    // needed. Each live line gets its own floor.
    //
    // The registry advisory still records the vulnerable range as `<=5.0.7`,
    // which predates the backports, so `npm audit` keeps reporting the 1.x/2.x
    // copies. That is stale advisory metadata, not an unpatched dependency --
    // the behavioural guard further down asserts the installed code is bounded.
    //
    // GHSA-rgw5-rvv9-x895 is the follow-up: the length cap above only measured
    // the *combined output*, so a pattern could still drive an unbounded
    // intermediate array before the cap ever applied. Its patched set is
    // (<1.1.18, <2.1.4, <3.0.6, <5.0.9), which the 1.x and 2.x backports
    // already satisfy at the versions pinned here -- only the 5.x floor moved.
    //
    // Three more DoS advisories were then patched on every live line at once:
    //   GHSA-6j4f-fj2g-mc7p  uncontrolled recursion in parseCommaParts
    //                        (1.1.19 / 2.1.5 / 5.0.10)
    //   GHSA-qhr7-859c-m2p7  uncontrolled recursion on nested brace groups
    //                        (1.1.20 / 2.1.6 / 5.0.11)
    //   GHSA-q2hr-2g5m-vwhr  quadratic-time '{a},b}' rewrite
    //                        (1.1.21 / 2.1.7 / 5.0.12)
    // The last patch on each line subsumes the other two. 1.1.21 and 2.1.7 stay
    // inside the minimatch parent ranges, and the 5.x copy is the exact-pinned
    // devDependency in root, server and mobile.
    ...(['1.1.21', '2.1.7', '5.0.12'] as const).map((min) => ({
      pkg: 'brace-expansion',
      min,
      advisory: [
        'GHSA-rgw5-rvv9-x895',
        'GHSA-6j4f-fj2g-mc7p',
        'GHSA-qhr7-859c-m2p7',
        'GHSA-q2hr-2g5m-vwhr',
      ],
      line: `${min.split('.')[0]}.x`,
    })),

    // --- 33-finding audit (electron / uuid / qs / protobufjs / hono / ...) ---

    // GHSA-4p4r-m79c-wq3v (39.8.3) response-header injection, GHSA-xwr5-m59h-vwqr
    // (39.8.4) nodeIntegrationInWorker scoping, GHSA-f3pv-wv63-48x8 +
    // GHSA-f37v-82c4-4x64 + GHSA-8x5q-pvf5-64mp (39.8.5). 39.8.5 clears all five.
    //
    // Four later advisories have no fix on the 39.x line (39 is out of support):
    //   GHSA-hq2x-r82h-9wj4  popups via OpenURLFromTab drop inherited sandbox (41.10.4)
    //   GHSA-j84w-jfhq-vhvj  file/http protocol handlers allow cross-origin reads (41.10.6)
    //   GHSA-gr2m-v5gq-v685  windows opened from a sandboxed document escape it (41.10.6)
    //   GHSA-9qh4-3jw8-366w  <webview> enables Node in Web Workers (41.10.6)
    // So the desktop shell moved 39 -> 41. The 40/41 breaking changes (renderer
    // clipboard deprecation, in-WebContents PDFs, cookie change causes, Linux
    // showHiddenFiles) touch nothing in electron/main.ts or preload.cjs, and
    // better-sqlite3 12.x supports the Node 24 ABI that Electron 41 embeds.
    //
    // Eight more advisories have no 41.x backport (41 is out of support); the
    // oldest patched line is 42, and 42.11.16 subsumes every 42.x fix:
    //   GHSA-98mx-cjp9-gchm  extension tabs.query leaks URLs/titles (42.11.1)
    //   GHSA-fw47-9c62-h3vw  HID/USB permission checks attributed to wrong origin (42.11.3)
    //   GHSA-2p8c-gr87-2676  SameSite not applied to windows opened from links (42.11.3)
    //   GHSA-997q-gvvc-jwmx  openExternal permission attributed to wrong origin (42.11.3)
    //   GHSA-h3v5-h239-pg29  macOS OSR trusts GPU-supplied frame geometry (42.11.6)
    //   GHSA-3qxv-5xgr-q7w9  frame subscription trusts GPU frame geometry (42.11.6)
    //   GHSA-x562-297c-g43g  pointer lock attributed to wrong frame (42.11.9)
    //   GHSA-jr5w-w6x2-84p9  compromised eMudhra intermediate certificates (42.11.16)
    // So the shell moved 41 -> 42. Electron 42 still embeds Node 24 (ABI 146,
    // which better-sqlite3 12.11.1 ships prebuilds for). Its breaking changes
    // (macOS UNNotification needs a signed app, OSR scale factor default,
    // binary downloaded on first run instead of postinstall, clearStorageData
    // quotas removed) touch no API electron/ calls; the notification change
    // only matters for unsigned local builds.
    {
      pkg: 'electron',
      min: '42.11.16',
      advisory: [
        'GHSA-f3pv-wv63-48x8',
        'GHSA-hq2x-r82h-9wj4',
        'GHSA-j84w-jfhq-vhvj',
        'GHSA-gr2m-v5gq-v685',
        'GHSA-9qh4-3jw8-366w',
        'GHSA-98mx-cjp9-gchm',
        'GHSA-fw47-9c62-h3vw',
        'GHSA-2p8c-gr87-2676',
        'GHSA-997q-gvvc-jwmx',
        'GHSA-h3v5-h239-pg29',
        'GHSA-3qxv-5xgr-q7w9',
        'GHSA-x562-297c-g43g',
        'GHSA-jr5w-w6x2-84p9',
      ],
    },
    // GHSA-w5hq-g745-h8pq: missing buffer bounds check in v3/v5/v6. Patched only
    // on the 11.x line, so mobile's xcode@3 (uuid ^7) and server's
    // @langchain/core (uuid ^10) both need the `uuid` override to reach it.
    { pkg: 'uuid', min: '11.1.1', advisory: 'GHSA-w5hq-g745-h8pq' },
    // GHSA-q8mj-m7cp-5q26 (6.15.2) qs.stringify TypeError crash on null entries
    // in comma-format arrays, then two more first patched on 6.16.0:
    //   GHSA-4mjr-xmp4-gh2g  DoS via an attacker-controlled isBuffer
    //   GHSA-x5fp-wj9c-mxmx  array-limit bypass via bracket-key comma parsing
    // The 6.16.0 floor subsumes 6.15.2. Root's copy sits under superagent's
    // `^6.14.1` and re-resolves in range, but server's express@4 / body-parser
    // pin `qs ~6.15.1` (`< 6.16.0`), so 6.16.0 is reachable there only through
    // the server `qs` override asserted in OVERRIDE_FLOORS below.
    // GHSA-6pq8-jhm2-2vcw (6.16.1) is a further comma-format stringify crash, on
    // elements with a non-callable own toString; 6.16.1 subsumes the rest.
    {
      pkg: 'qs',
      min: '6.16.1',
      advisory: ['GHSA-4mjr-xmp4-gh2g', 'GHSA-x5fp-wj9c-mxmx', 'GHSA-6pq8-jhm2-2vcw'],
    },
    // GHSA-f38q-mgvj-vph7 (7.6.3) property shadowing + GHSA-j3f2-48v5-ccww
    // (7.6.5) infinite loop in .proto option parsing.
    { pkg: 'protobufjs', min: '7.6.5', advisory: 'GHSA-j3f2-48v5-ccww' },
    // GHSA-q6x5-8v7m-xcrf: overlong UTF-8 decoding.
    { pkg: '@protobufjs/utf8', min: '1.1.1', advisory: 'GHSA-q6x5-8v7m-xcrf' },
    // GHSA-hvrm-45r6-mjfj (cross-request JSX context leak), GHSA-w62v-xxxg-mg59
    // (cx() escaping bypass), GHSA-xgm2-5f3f-mvvc (header de-dup drop), and
    // GHSA-8j4g-w8fx-2239 (4.12.34) quadratic backtracking in the hono/cors
    // preflight parser. The last one is behaviour-preserving on outputs, so it
    // gets the CPU-footprint guard further down as well as this floor.
    //
    // Three more first patched on 4.13.5:
    //   GHSA-gqvv-2mrq-wpjv  toSSG() still writes files outside the output dir
    //   GHSA-g6gw-c38x-mqfc  unbounded dot-notation nesting in parseBody() OOM
    //   GHSA-crvj-82cr-hjcx  query parser reads params after the URL fragment
    // All three cover `< 4.13.5` with no backport, so the floor is raised to
    // 4.13.5 (it subsumes the 4.12.34 fix). hono is transitive via
    // @hono/node-server (`^4`) and @modelcontextprotocol/sdk (`^4.11.4`), both
    // of which admit 4.13.x, so this is a plain re-resolve with no override.
    //
    // GHSA-5r4p-p66f-jhc7 (4.13.11): serveStatic decoded the request path a
    // second time, so encoded paths slipped past middleware scoped to static
    // routes. The floor moves to 4.13.11, which subsumes everything above.
    //
    // 4.13.16 closed five more: validator('form') skipped multipart bodies
    // with extra parameters (GHSA-4h7h-rv7c-7m2v), csrf() let hyperlink
    // auditing `text/ping` through (GHSA-46wx-v44x-9hh2), RegExpRouter skipped
    // wildcard middleware for some route sets (GHSA-h7mg-cq63-vhpq), mount()
    // forwarded paths past middleware scoped inside the prefix
    // (GHSA-4m76-xfj5-7975), and the css helper missed a split closing tag
    // (GHSA-3gg2-335m-rxc6). Both parents admit 4.13.x; plain re-resolve.
    {
      pkg: 'hono',
      min: '4.13.16',
      advisory: [
        'GHSA-8j4g-w8fx-2239',
        'GHSA-gqvv-2mrq-wpjv',
        'GHSA-g6gw-c38x-mqfc',
        'GHSA-crvj-82cr-hjcx',
        'GHSA-5r4p-p66f-jhc7',
        'GHSA-4h7h-rv7c-7m2v',
        'GHSA-46wx-v44x-9hh2',
        'GHSA-h7mg-cq63-vhpq',
        'GHSA-4m76-xfj5-7975',
        'GHSA-3gg2-335m-rxc6',
      ],
    },
    // GHSA-frvp-7c67-39w9: serve-static path traversal via encoded backslash.
    // The advisory covers `< 2.0.5` with no backport, so the whole 1.x line is
    // affected. Its sole consumer, @modelcontextprotocol/sdk, declares
    // `^1.19.9` even at its newest release, so 2.x is reachable only through
    // the server `@hono/node-server` override asserted below.
    // GHSA-rmxm-3fg6-px4f (2.1.3): serveStatic decoded the request path a
    // second time, so an encoded path could skip middleware mounted on the
    // static route. Range `>= 1.19.10, < 2.1.3`; it subsumes the 2.0.5 fix.
    // 2.1.6 fixed an unhandled ECONNRESET during an async WebSocket upgrade
    // that crashed the process (GHSA-qv5m-9pm6-hqp3) and backslashes parsed as
    // path separators, bypassing path rules at a reverse proxy
    // (GHSA-jpvv-r467-5p4w).
    {
      pkg: '@hono/node-server',
      min: '2.1.6',
      advisory: ['GHSA-rmxm-3fg6-px4f', 'GHSA-qv5m-9pm6-hqp3', 'GHSA-jpvv-r467-5p4w'],
    },
    // GHSA-r4q5-vmmm-2653 (1.16.0): Authorization header leaked across a
    // cross-domain redirect. 1.16.1 closed two more stripping gaps: array-form
    // headers skipped the cross-origin strip (GHSA-q3jh-wrc6-jgq8), and an
    // unescaped sensitiveHeaders regex let credential headers through
    // (GHSA-8r9p-f939-6h3c). 1.16.2 (GHSA-mrwp-f3q8-3g9p): a cross-realm
    // sensitiveHeaders array was discarded, and custom credential headers
    // followed redirects. Server only, via axios under @slack/bolt.
    {
      pkg: 'follow-redirects',
      min: '1.16.2',
      advisory: [
        'GHSA-r4q5-vmmm-2653',
        'GHSA-q3jh-wrc6-jgq8',
        'GHSA-8r9p-f939-6h3c',
        'GHSA-mrwp-f3q8-3g9p',
      ],
    },
    // GHSA-v2v4-37r5-5v8g (10.1.1): XSS in the Address6 HTML-emitting methods.
    // 10.5.1 then fixed two classifier gaps that let an address slip past an
    // SSRF / trust-boundary check: GHSA-2vr4-cq9g-pvrc (NAT64 local-use
    // 64:ff9b:1::/48 unrecognized) and GHSA-rpw4-54j3-4h4q (isLinkLocal() only
    // matched fe80::/64 instead of fe80::/10). GHSA-rxp7-6hxx-x8q5 (10.7.4):
    // Address6 matched a zone identifier in quadratic time before applying its
    // length limit, so one long string could stall the event loop.
    {
      pkg: 'ip-address',
      min: '10.7.4',
      advisory: [
        'GHSA-v2v4-37r5-5v8g',
        'GHSA-2vr4-cq9g-pvrc',
        'GHSA-rpw4-54j3-4h4q',
        'GHSA-rxp7-6hxx-x8q5',
      ],
    },
    // GHSA-v422-hmwv-36x6: an invalid `limit` silently disables size enforcement.
    // Patched separately on each supported line, and both lines are live here
    // (express@4 pulls 1.x, express@5 under @slack/bolt + MCP SDK pulls 2.x).
    // GHSA-27r3-jxmh-p828 (DoS via trailing bytes after a compressed body) then
    // raised both lines to 1.20.9 / 2.4.0. express@4 declares `~1.20.5` and
    // express@5 `^2.2.1`, so both re-resolve in range with no override.
    {
      pkg: 'body-parser',
      min: '1.20.9',
      advisory: ['GHSA-v422-hmwv-36x6', 'GHSA-27r3-jxmh-p828'],
      line: '1.x',
    },
    {
      pkg: 'body-parser',
      min: '2.4.0',
      advisory: ['GHSA-v422-hmwv-36x6', 'GHSA-27r3-jxmh-p828'],
      line: '2.x',
    },
    // GHSA-r292-9mhp-454m: uncatchable stack-overflow DoS via a crafted long-path tar.
    // GHSA-ph3c-p786-j4rp (non-finite PAX size) then raised it to 7.5.24, the
    // only one of the late-2026 tar advisories backported to 7.x; the rest are
    // contained below. node-gyp and app-builder-lib declare ^7.5.x.
    {
      pkg: 'tar',
      min: '7.5.24',
      advisory: ['GHSA-r292-9mhp-454m', 'GHSA-ph3c-p786-j4rp'],
    },
    // GHSA-c2j3-45gr-mqc4 (3.4.12): CUSTOM_ELEMENT_HANDLING bypasses
    // afterSanitizeElements. GHSA-55q2-fjhq-7xh7 (3.4.13) supersedes it: on the
    // IN_PLACE path a node detached by an uponSanitizeElement/beforeSanitizeElements
    // hook -- the documented `node.remove()` pattern -- was left un-neutralized,
    // so a queued resource handler on the detached subtree (`<img onerror>`,
    // `<video>` error, lazy `onload`, ...) still fired in page scope after
    // sanitize returned. 3.4.13 neutralizes the detached subtree inline. The
    // floor names the stricter constraint; the behavioural guard further down
    // asserts the installed code actually strips those handlers.
    // GHSA-p98j-92pf-mc4p (3.4.16): the same neutralization was wired only into
    // the before/upon hook sites, so a node removed by an afterSanitizeElements
    // or afterSanitizeAttributes hook kept its descendants' handlers armed.
    // 3.4.17 then fixed three more: GHSA-mrv2-3pqr-j5jr (a hook removing a
    // parent or sibling still left the detached subtree armed, an incomplete
    // fix for GHSA-p98j-92pf-mc4p), GHSA-cg2g-xh64-v4q7 (SAFE_FOR_TEMPLATES
    // split expressions survive in attached shadow roots) and
    // GHSA-c6gr-qvv4-5v3f (SMIL attributeName=href guard skipped under
    // application/xhtml+xml).
    {
      pkg: 'dompurify',
      min: '3.4.17',
      advisory: [
        'GHSA-55q2-fjhq-7xh7',
        'GHSA-p98j-92pf-mc4p',
        'GHSA-mrv2-3pqr-j5jr',
        'GHSA-cg2g-xh64-v4q7',
        'GHSA-c6gr-qvv4-5v3f',
      ],
    },
    // GHSA-4x5r-pxfx-6jf8: arbitrary file read via a sourceMappingURL comment.
    { pkg: '@babel/core', min: '7.29.6', advisory: 'GHSA-4x5r-pxfx-6jf8' },
    // GHSA-6vfc-qv3f-vr6c (12.3.2) + GHSA-6v5v-wf23-fmfq (>14.1.1, i.e. 14.2.0).
    // react-native-markdown-display@7 declares `markdown-it ^10.0.0` and has no
    // newer release, so mobile forces 14.x via an override. The renderer's call
    // surface is guarded by mobile/src/utils/markdownItRendererContract.test.ts.
    // GHSA-253c-mchw-3w2r (14.3.1): two quadratic paths under `linkify: true`;
    // the mobile override floor was raised to ^14.3.1 to match.
    // GHSA-vfgh-jcmw-g37q (14.3.3): quadratic inline-HTML parsing with
    // `html: true`; the override floor moved to ^14.3.3.
    {
      pkg: 'markdown-it',
      min: '14.3.3',
      advisory: ['GHSA-6v5v-wf23-fmfq', 'GHSA-253c-mchw-3w2r', 'GHSA-vfgh-jcmw-g37q'],
    },
    // GHSA-g7r4-m6w7-qqqr: arbitrary file read from the Windows dev server.
    // Scoped to `server`: the advisory covers the 0.27.x line that tsx pulled in,
    // and client's esbuild@0.25 (via vite@6) is outside the affected range.
    { pkg: 'esbuild', min: '0.28.1', advisory: 'GHSA-g7r4-m6w7-qqqr', only: ['server'] },

    // --- 17-finding audit (fast-uri / undici / hono) ---

    // Five advisories against undici, patched across both live lines:
    //   GHSA-m8rv-5g2x-5cg5  CRLF injection via a blob-like body `type`
    //   GHSA-v3r7-h72x-cjcm  cookie attribute injection via unsanitized domain
    //   GHSA-8xcm-r25x-g524  response desync via the retry interceptor
    //   GHSA-4cwx-7wf7-3272  cross-user disclosure + parse crash on degenerate
    //                        private cache directives          (7.x/8.x only)
    //   GHSA-jr45-8vmc-qm54  cross-user disclosure via whitespace around `=`
    //                        in Cache-Control directives        (7.x/8.x only)
    // The first three are patched on both 6.28.0 and 7.29.0; the last two never
    // affected the 6.x line. Both lines stay in the tree on purpose -- root's
    // node-gyp declares `^6.25.0` and mobile's @expo/cli `^6.18.2`, while jsdom
    // (root + client) declares `^7.24.5`. Every patched version sits inside its
    // parent's range, so this is a plain re-resolve with no override.
    //
    // GHSA-3wwx-pv8p-q78v (unhandled error in WebSocket permessage-deflate
    // decompression, DoS) raised both lines again: patched in 6.28.1 and 7.29.1.
    // Same plain re-resolve, still inside every parent's range.
    //
    // Three more raised both lines to 6.29.1 / 7.30.1, again in range:
    //   GHSA-xjj6-f33q-929c  unhandled error on excessive content-encodings (DoS)
    //   GHSA-4qv8-2p9j-2685  unbounded memory in the EventSource parser (DoS)
    //   GHSA-f72v-6w45-q472  SRI bypass via non-lowercase algorithm tokens (7.x only)
    {
      pkg: 'undici',
      min: '6.29.1',
      advisory: [
        'GHSA-8xcm-r25x-g524',
        'GHSA-3wwx-pv8p-q78v',
        'GHSA-xjj6-f33q-929c',
        'GHSA-4qv8-2p9j-2685',
      ],
      line: '6.x',
    },
    {
      pkg: 'undici',
      min: '7.30.1',
      advisory: [
        'GHSA-4cwx-7wf7-3272',
        'GHSA-3wwx-pv8p-q78v',
        'GHSA-xjj6-f33q-929c',
        'GHSA-4qv8-2p9j-2685',
        'GHSA-f72v-6w45-q472',
      ],
      line: '7.x',
    },

    // --- 10-finding audit (js-yaml / mermaid) ---

    // GHSA-5p4m-2wfm-xmqj (CVE-2026-59870): quadratic CPU consumption resolving
    // `!!omap`. The advisory patches each live line separately -- `>=3.0.0
    // <3.15.1` and `>=4.0.0 <4.3.1` -- because the 4.x fix was not backported,
    // so neither floor covers the other and both lines are in the tree. Every
    // declared parent range already admits its patched version (@eslint/eslintrc
    // and electron-builder want `^4.1.x`, gray-matter and
    // @istanbuljs/load-nyc-config want `^3.13.1`), so this is a plain
    // re-resolve with no override. Re-resolving also hoisted mobile's 4.x copy
    // out of @expo/xcpretty to the root, which the coherence check below
    // validates.
    //
    // GHSA-2883-xcg3-v3hh (CVE-2026-84375) is the follow-up: `maxTotalMergeKeys`
    // capped the number of merge keys but not the CPU spent on *empty* merge
    // sources, so a document of many `<<:` merges pointing at empty maps still
    // burned quadratic time. Patched per line as well -- `>=3.0.0 <3.15.2` ->
    // 3.15.2 and `>=4.0.0 <4.3.2` -> 4.3.2 -- and both patched versions sit
    // inside the same parent ranges, so this too is a plain re-resolve. The
    // floors are raised to the stricter GHSA-2883 constraint; it subsumes the
    // GHSA-5p4m fix on each line.
    {
      pkg: 'js-yaml',
      min: '3.15.2',
      advisory: ['GHSA-5p4m-2wfm-xmqj', 'GHSA-2883-xcg3-v3hh'],
      line: '3.x',
    },
    {
      pkg: 'js-yaml',
      min: '4.3.2',
      advisory: ['GHSA-5p4m-2wfm-xmqj', 'GHSA-2883-xcg3-v3hh'],
      line: '4.x',
    },
    // Five advisories against mermaid:
    //   GHSA-2v8p-3f2j-5mp7  infinite-loop DoS in XY charts
    //   GHSA-6x64-9x62-f2gx  CSS injection reaching the diagram's siblings
    //   GHSA-3rrr-jr9j-h3q3  prototype pollution in architecture diagrams
    //   GHSA-rhh3-jpg6-66xh  DoS in radar diagrams
    //   GHSA-c4c3-pg64-4m4v  prototype pollution via the configuration APIs
    // All five report the same `first_patched_version` on the 11.x line, so one
    // floor at 11.16.1 enforces every one of them -- any downgrade that
    // reintroduces any single advisory drops below 11.16.1 and fails here. They
    // are enumerated rather than collapsed to a representative ID so a failure
    // names the full set instead of stranding the other four.
    // (Three of them also have a 10.9.8 fix on the 10.x line, which is
    // unreachable here: client declares `mermaid: ^11.14.0`.)
    // Scoped to `client` -- it is the only surface that renders diagrams.
    {
      pkg: 'mermaid',
      min: '11.16.1',
      advisory: [
        'GHSA-2v8p-3f2j-5mp7',
        'GHSA-6x64-9x62-f2gx',
        'GHSA-3rrr-jr9j-h3q3',
        'GHSA-rhh3-jpg6-66xh',
        'GHSA-c4c3-pg64-4m4v',
      ],
      only: ['client'],
    },

    // --- 8-finding audit (nanoid / image-size / @ai-sdk/provider-utils) ---

    // GHSA-2v37-7h3g-55p8: a custom generator called with size 0 never
    // terminates. The sync generator appends a character and then tests
    // `id.length === size`, so the equality can never hold and the `while
    // (true)` loop spins forever on a live thread. Present in every workspace
    // via postcss (`nanoid: ^3.3.16`), and in mobile additionally via
    // @react-navigation (`^3.3.11`); every declared range already admits the
    // patch, so this is a plain re-resolve with no override.
    //
    // The floor names 3.3.17, the version the advisory patches. The lockfiles
    // actually resolved to 3.3.18, which additionally guards
    // `async/index.native.js` -- Metro reaches that file by platform extension
    // on mobile, and 3.3.17 left it returning a one-character id for size 0.
    // That is a correctness bug, not the DoS, so it does not raise the floor.
    { pkg: 'nanoid', min: '3.3.17', advisory: 'GHSA-2v37-7h3g-55p8', line: '3.x' },

    // --- 7-finding audit (fflate; extract-zip / image-size / provider-utils contained) ---

    // GHSA-px8p-9vwx-vf98 (CVE-2026-45820): fflate's unzipSync enters an
    // infinite loop on a malformed ZIP64 archive. The advisory patches each
    // live line separately -- `>=0.8.0 <0.8.3` -> 0.8.3 and `>=0.4.5 <0.4.9`
    // -> 0.4.9 -- and both lines are in the tree, so neither floor covers the
    // other. The 0.8.x copies (server via @smithy/middleware-compression, and
    // client's top-level via jspdf) resolve to 0.8.3; the 0.4.x copy (client's
    // @rrweb/packer, `fflate: ^0.4.4`) re-resolves in range to 0.4.9 with no
    // override. Server's parent pins `fflate: 0.8.1` exactly, so 0.8.3 is
    // reachable there only through the server `fflate` override asserted in
    // OVERRIDE_FLOORS below.
    { pkg: 'fflate', min: '0.8.3', advisory: 'GHSA-px8p-9vwx-vf98', line: '0.8.x' },
    { pkg: 'fflate', min: '0.4.9', advisory: 'GHSA-px8p-9vwx-vf98', line: '0.4.x' },

    // --- 20-finding audit (fast-uri / qs / @humanfs/node / @xmldom/xmldom) ---
    // (fast-uri and qs floors were raised above rather than added here.)

    // GHSA-p498-v437-472g: humanfs' recursive copy follows symlinked files and
    // reads data from outside the source tree. Root-only: it arrives solely via
    // eslint's `@humanfs/node: ^0.16.6`, a devDependency that never ships, and
    // 0.16.8 re-resolves in that range with no override.
    { pkg: '@humanfs/node', min: '0.16.8', advisory: 'GHSA-p498-v437-472g', only: ['root'] },
    // GHSA-6gmq-8vp8-gcm6: XML fragment injection via an invalid
    // EntityReference.nodeName during requireWellFormed serialization. Present
    // in root (via `plist`) and mobile (via `plist` / `@expo/plist`), both
    // declaring `@xmldom/xmldom: ^0.8.8`, so 0.8.15 re-resolves in range with no
    // override. 0.8.15 is the 0.8.x-line patch; the 0.9.x line patches at 0.9.12
    // but neither consumer's range admits 0.9.x.
    {
      pkg: '@xmldom/xmldom',
      min: '0.8.15',
      advisory: 'GHSA-6gmq-8vp8-gcm6',
      only: ['root', 'mobile'],
    },

    // --- 28-finding audit (js-yaml / nodemailer / vitest / hono /
    //     @ai-sdk/provider-utils; extract-zip & image-size contained) ---
    // (js-yaml and hono floors were raised above rather than added here.)

    // Four advisories against nodemailer, all first patched by 9.1.1:
    //   GHSA-2x7j-588g-ccc2  (high) quadratic addressparser DoS   (9.1.0)
    //   GHSA-cc9r-2j5m-2m83  recipient-domain validation bypass    (9.1.0)
    //   GHSA-wmmp-3585-3rmp  IDN/Punycode allow-list bypass        (9.1.0)
    //   GHSA-8m3c-c648-2xjj  resolveContent() disableFileAccess bypass (9.1.1)
    // 9.1.1 subsumes the 9.1.0 set.
    // GHSA-6vj9-mwq6-2f5v then followed: the process-global DNS cache reused a
    // TLS `servername` across transports (cross-tenant SMTP credential
    // disclosure), patched only on the 10.x line at 10.0.2. The server manifest
    // moved to `^10.0.12`; 10.0.0's only breaking change is Node >= 20.
    // Three addressparser flaws that turn display text into a recipient were
    // then patched on 10.1.4 (GHSA-85x2-q946-cp5h `>` in a quoted local part,
    // GHSA-m943-m63m-w62w `;` in a quoted string, GHSA-8c8m-p3m8-cjg8 nested
    // comments); the manifest moved to `^10.1.4`. Server-only.
    {
      pkg: 'nodemailer',
      min: '10.1.4',
      advisory: [
        'GHSA-85x2-q946-cp5h',
        'GHSA-m943-m63m-w62w',
        'GHSA-8c8m-p3m8-cjg8',
        'GHSA-6vj9-mwq6-2f5v',
        'GHSA-2x7j-588g-ccc2',
        'GHSA-cc9r-2j5m-2m83',
        'GHSA-wmmp-3585-3rmp',
        'GHSA-8m3c-c648-2xjj',
      ],
      only: ['server'],
    },
    // GHSA-82fw-gwwq-j7x9 (CVE-2026-84373): path traversal / arbitrary file read
    // via @vitest/mocker's redirect-mock resolution. Patched at 4.1.11 on the
    // 4.x line. vitest is a direct devDependency in every workspace (`^4.1.11`)
    // and @vitest/mocker rides it transitively, so both re-resolve in range with
    // no override. Both are dev-only (test tooling), never in a shipped artifact.
    // GHSA-qxg6-89mg-rqv8 (code injection via unauthenticated manual mock
    // registration) and GHSA-xp26-3454-mjgp (Windows backslash traversal past
    // the redirect allowlist) raised the floor to 4.1.12. Direct ranges are
    // `^4.1.12` so a fresh install cannot fall back.
    {
      pkg: 'vitest',
      min: '4.1.12',
      advisory: ['GHSA-82fw-gwwq-j7x9', 'GHSA-qxg6-89mg-rqv8', 'GHSA-xp26-3454-mjgp'],
    },
    {
      pkg: '@vitest/mocker',
      min: '4.1.12',
      advisory: ['GHSA-82fw-gwwq-j7x9', 'GHSA-qxg6-89mg-rqv8', 'GHSA-xp26-3454-mjgp'],
    },
    // GHSA-866g-f22w-33x8 (low): uncontrolled resource consumption in
    // `createJsonResponseHandler`, first patched at 3.0.28 on the 3.x line.
    // The first-party @ai-sdk family pins provider-utils to an exact 3.0.23, so
    // the fix is reachable only through the server override asserted in
    // OVERRIDE_FLOORS. The override is upper-bounded (<3.0.31): the undici-window
    // guard further down explains why, and asserts the ceiling. Server-only.
    {
      pkg: '@ai-sdk/provider-utils',
      min: '3.0.28',
      advisory: 'GHSA-866g-f22w-33x8',
      only: ['server'],
    },

    // --- 11-finding audit (axios; extract-zip & image-size contained) ---

    // Seven advisories against axios, all first patched by 1.20.0:
    //   GHSA-3pq3-5fj3-cg6v  HTTP/2 adapter bypasses DNS lookup / proxy controls
    //   GHSA-c29m-xwm3-cm6r  ReDoS in the data: URL parser
    //   GHSA-mghh-pgcx-3jjj  ReDoS in shouldBypassProxy via redirect Location
    //   GHSA-542g-h47m-68v8  unhandled 'error' on HTTP/2 session init (DoS)
    //   GHSA-x97p-jq2g-jp4f  prototype-pollution gadget in toFormData options
    //   GHSA-9fr6-4gfg-395g  prototype-pollution gadget overriding HTTP method
    //   GHSA-vh66-26gq-q6x8  prototype-pollution gadget in the fetch adapter
    // Server-only, via @slack/bolt (`^1.12.0`) and @slack/web-api (`^1.13.5`);
    // both ranges admit 1.20.0, so it re-resolves with no override.
    {
      pkg: 'axios',
      min: '1.20.0',
      advisory: [
        'GHSA-3pq3-5fj3-cg6v',
        'GHSA-c29m-xwm3-cm6r',
        'GHSA-mghh-pgcx-3jjj',
        'GHSA-542g-h47m-68v8',
        'GHSA-x97p-jq2g-jp4f',
        'GHSA-9fr6-4gfg-395g',
        'GHSA-vh66-26gq-q6x8',
      ],
      only: ['server'],
    },

    // --- 5-finding audit (basic-ftp; extract-zip & image-size contained) ---

    // Quadratic-time backtracking in the Unix directory-listing parser behind
    // Client.list(). Vulnerable `<= 6.2.0`, no 5.x backport. Server-only, via
    // stagehand -> puppeteer-core -> @puppeteer/browsers -> proxy-agent ->
    // pac-proxy-agent -> get-uri (`^5.0.2`), so it is held by an override.
    // 6.2.3: CR/LF in a password or resumed-download path threw an uncaught
    // exception (GHSA-r4jh-29pc-gfqr). 6.2.4: a `__proto__` fact name in an
    // MLSD listing crashed Client.list() (GHSA-5pm8-86m8-9m6r).
    {
      pkg: 'basic-ftp',
      min: '6.2.4',
      advisory: ['GHSA-c475-qrg2-pj4r', 'GHSA-r4jh-29pc-gfqr', 'GHSA-5pm8-86m8-9m6r'],
      only: ['server'],
    },

    // --- 22-finding audit (proxy-addr, compression, source-map-js, fast-copy) ---
    // Every one re-resolves inside its parents' declared ranges, so no override
    // holds them up: a lockfile regeneration is the only way back down.

    // IP spoofing: an IPv4-mapped IPv6 peer (`::ffff:a.b.c.d`) was matched
    // against an IPv4 trust subnet, so `req.ip` could be forged through
    // X-Forwarded-For. Express's `trust proxy` (set to 'loopback' in index.ts)
    // runs on it, and the per-IP auth rate limiters read `req.ip`.
    { pkg: 'proxy-addr', min: '2.0.8', advisory: 'GHSA-jqcg-44mw-7w3h', only: ['server'] },
    // Memory leak on premature response close. Mobile only, via @expo/cli's
    // dev server (`^1.7.4`).
    { pkg: 'compression', min: '1.8.2', advisory: 'GHSA-vc2v-76pw-4v95', only: ['mobile'] },
    // RSA PKCS#1 v1.5 verification accepted extra nested DigestAlgorithm
    // elements (signature forgery). The advisory still records `<= 1.4.0` with
    // `first_patched_version: null`, but 1.4.1 re-encodes the DigestInfo as
    // canonical DER and rejects anything else, which closes that path. Mobile
    // only, via @expo/cli -> @expo/code-signing-certificates (`^1.3.3`).
    // 1.4.3 then fixed the forge.http header ReDoS, two TLS client handshake
    // crashes, and Ed25519 accepting small-order public keys; `^1.3.3` admits
    // it, so no override is needed.
    {
      pkg: 'node-forge',
      min: '1.4.4',
      advisory:
        'GHSA-86w9-cpqp-85rv, GHSA-6cv4-p8m7-4r25, GHSA-j8rw-jp99-435v, GHSA-w4xr-hqv8-ch44, GHSA-6889-vf6x-f3g5, GHSA-w73w-hhm4-q25p',
      only: ['mobile'],
    },
    // Input sourcemap sourcesContent leaks into the output map. Mobile only,
    // via metro-minify-terser (`^5.15.0`), so no override is needed.
    { pkg: 'terser', min: '5.51.3', advisory: 'GHSA-6jpm-p5cq-9q44', only: ['mobile'] },
    // Event-loop DoS through indexed source-map section offsets. postcss and
    // css-tree consume it (`^1.2.1`) in every workspace.
    { pkg: 'source-map-js', min: '1.2.2', advisory: 'GHSA-68fv-2mgg-jv7q' },
    // Stack exhaustion copying deeply nested values. Server only, via
    // pino-pretty (`^4.0.0`).
    { pkg: 'fast-copy', min: '4.1.0', advisory: 'GHSA-jggr-w7fw-pc2j', only: ['server'] },

    // --- 17-finding audit (shell-quote, MCP SDK; the rest contained below) ---

    // quote() command injection via a line terminator in a token after a
    // `{ comment }` token. Root (concurrently, `^1.8.1`, dev) and mobile
    // (react-devtools-core, `^1.6.1`) both re-resolve in range.
    {
      pkg: 'shell-quote',
      min: '1.11.0',
      advisory: 'GHSA-pqg4-j6r4-53mv',
      only: ['root', 'mobile'],
    },
    // OAuth client could send credentials to an authorization server chosen by
    // the MCP server. Server only, via stagehand (`^1.17.2`) and @google/genai
    // (`^1.25.2`), both in range.
    {
      pkg: '@modelcontextprotocol/sdk',
      min: '1.31.0',
      advisory: 'GHSA-6qxp-vccf-f47h',
      only: ['server'],
    },
    // Arbitrary JavaScript execution when opening a malicious PDF
    // (>= 5.6.83, < 6.2.108). Direct client dependency for the attachment
    // viewer; the 6.x getDocument/getPage/render surface PdfPages uses is
    // unchanged, and the asset dirs pdfjsAssetsPlugin copies still ship.
    { pkg: 'pdfjs-dist', min: '6.2.108', advisory: 'GHSA-hq66-cqwq-w95j', only: ['client'] },
    // launch-editor flaws reached through the dev server's open-in-editor
    // endpoint: a Windows existsSync bypass, missing `%` escaping in
    // escapeCmdArgs(), and editor CLI flag injection. Patched per line; client
    // stays on vite 6 for @vitejs/plugin-react 4, everything else gets vite 8
    // through vitest. Dev-only everywhere.
    {
      pkg: 'vite',
      min: '8.2.4',
      advisory: ['GHSA-587h-7wmj-h5pm', 'GHSA-698v-4r3x-3vcv', 'GHSA-r825-w8mm-5pxw'],
      line: '8.x',
    },
    // 6.4.5 also closes a `server.fs.deny` bypass via query strings (= 6.4.4).
    {
      pkg: 'vite',
      min: '6.4.5',
      advisory: [
        'GHSA-587h-7wmj-h5pm',
        'GHSA-698v-4r3x-3vcv',
        'GHSA-r825-w8mm-5pxw',
        'GHSA-8g5g-mxqh-grgj',
      ],
      line: '6.x',
    },
    // Quadratic replacement of percent-encoded runs (<= 0.5.0). Mobile forces
    // it through an override under query-string 7; the CJS interop patch in
    // mobile/patches still applies to 0.5.1.
    {
      pkg: 'decode-uri-component',
      min: '0.5.1',
      advisory: 'GHSA-qr28-fpjm-wq7f',
      only: ['mobile'],
    },
    // A meta-refresh `content` carrying javascript:/data: URLs
    // (GHSA-cv27-6wvh-8x7j), a nonTextTags discard region closed early by an
    // implied end tag so <noscript> content rendered (GHSA-x3q4-9hxx-gx8m), and
    // a SMIL namespace-prefix bypass for javascript: URIs (GHSA-374f-7chj-9948).
    // Direct server dependency.
    {
      pkg: 'sanitize-html',
      min: '2.18.0',
      advisory: ['GHSA-cv27-6wvh-8x7j', 'GHSA-x3q4-9hxx-gx8m', 'GHSA-374f-7chj-9948'],
      only: ['server'],
    },

    // --- 40-finding audit (zod / body-parser / undici / fast-uri / nodemailer) ---

    // GHSA-mrhx-c7xc-m3w5: memory exhaustion validating oversized constrained
    // collections. Patched only at 4.6.6 (`< 4.6.6`, no 3.x backport). The
    // server's own zod moved to `^4.6.6`; zod-to-openapi and the @ai-sdk family
    // all admit 4.x. The 3.x copies that remain cannot take 4.x and are
    // contained by the zod 3.x guard further down, so this floor is scoped to
    // the 4.x line.
    { pkg: 'zod', min: '4.6.6', advisory: 'GHSA-mrhx-c7xc-m3w5', line: '4.x', only: ['server'] },

    // GHSA-37g9-w4hg-h9qr: memory exhaustion via unbounded automatic pong
    // responses. Patched per line: 8.23.0 and the 7.5.14 backport. The server
    // depends on ws directly; mobile's 7.x copy (metro, react-native dev
    // middleware) and 8.x copy (@expo/cli) re-resolved inside their ranges.
    { pkg: 'ws', min: '8.23.0', advisory: 'GHSA-37g9-w4hg-h9qr', line: '8.x' },
    { pkg: 'ws', min: '7.5.14', advisory: 'GHSA-37g9-w4hg-h9qr', line: '7.x' },

    // GHSA-ghv9-86vm-4v8m: command injection on Windows when spawning batch
    // files. Patched in 7.1.0; every parent declares `^7.0.x`, so the root,
    // server and mobile `cross-spawn` overrides only pin the floor explicitly.
    { pkg: 'cross-spawn', min: '7.1.0', advisory: 'GHSA-ghv9-86vm-4v8m' },

    // GHSA-3g3m-2fjr-6pw4: an AbortSignal that fires after the timeout no
    // longer stops the walk. 13.0.7 is the 13.x backport, which Expo's `^13`
    // admits; the mobile `glob` override holds it there. Server glob 10 has no
    // backport and is contained below.
    { pkg: 'glob', min: '13.0.7', advisory: 'GHSA-3g3m-2fjr-6pw4', line: '13.x', only: ['mobile'] },

    // GHSA-rj75-hqrm-r3gf: quadratic flat-selector parsing. Originally patched
    // only on 7.x; 6.1.5 is the 6.x backport. tailwindcss 3 and postcss-nested
    // declare `^6.1.x`, but @tailwindcss/typography pins exactly 6.0.10, so the
    // client `postcss-selector-parser` override is what lifts that copy.
    {
      pkg: 'postcss-selector-parser',
      min: '6.1.5',
      advisory: 'GHSA-rj75-hqrm-r3gf',
      only: ['client'],
    },
  ];

  for (const { pkg, min, advisory, line, only } of FLOORS) {
    const advisories = typeof advisory === 'string' ? [advisory] : advisory;
    const label = advisories.join(', ');
    it(`resolves every ${line ? `${line} ` : ''}${pkg} copy at or above ${min} (${label})`, () => {
      let checked = 0;
      for (const { name, lock } of LOCKFILES) {
        if (only && !only.includes(name)) continue;
        for (const [key, meta] of Object.entries(lockPackages(lock))) {
          if (packageNameOf(key) !== pkg || !meta.version) continue;
          if (line && !satisfies(meta.version, line)) continue;
          checked++;
          expect(
            compareSemver(meta.version, min) >= 0,
            `${name}: ${key}@${meta.version} is below the ${min} floor shared by ${advisories.length > 1 ? `${advisories.length} advisories: ` : ''}${label}`,
          ).toBe(true);
        }
      }
      expect(checked, `expected at least one ${pkg} entry across the lockfiles`).toBeGreaterThan(0);
    });
  }
});

/**
 * Behavioural guard for GHSA-mh99-v99m-4gvg (CVE-2026-14257), the one advisory
 * whose fix a version floor alone cannot express honestly.
 *
 * Two things have to hold at once and they pull in opposite directions:
 *
 *   1. Every resolved copy must actually bound expansion output. The bug is a
 *      pattern of chained brace groups whose *combined length* explodes while
 *      the result count stays under the pre-existing `EXPANSION_MAX` cap:
 *      `({a*20000,b*20000}) x 8` is an 0.8 MB pattern that expands to 41 MB on
 *      1.1.16 / 2.1.2 and is capped at 4 MB on 1.1.18 / 2.1.4 / 5.0.8. The
 *      registry advisory range (`<=5.0.7`) predates the 1.x/2.x backports and
 *      still flags them, so npm audit cannot settle this -- running the code
 *      can.
 *   2. Copies on the 1.x and 2.x lines must stay callable as a bare CJS export.
 *      minimatch 3/5/9 do `require('brace-expansion')(pattern)`, while 3.x
 *      onwards exports `{ expand }`. Forcing those copies to 5.x to satisfy the
 *      stale advisory range is the obvious "fix" and it breaks every glob in
 *      the tree at runtime with `expand is not a function`.
 *   3. Every resolved copy must also bound the *intermediate* arrays it builds
 *      on the way to that output (GHSA-rgw5-rvv9-x895). 5.0.8 concatenated each
 *      comma part's full sub-expansion into one array and only capped the
 *      result afterwards, so a 3.6 KB pattern could allocate hundreds of MB
 *      while returning a perfectly legal 1.8 MB. Output assertions cannot see
 *      that -- 5.0.8 and 5.0.9 return byte-identical results for it -- so the
 *      guard measures the footprint instead.
 *
 * Asserts only on copies whose on-disk version matches what the lockfile
 * resolved. A missing `node_modules` is a legitimate local state, and a *stale*
 * one is install drift rather than a lockfile defect -- this repo's own mobile
 * tree carries copies several patches behind its lock. Either way the lockfile
 * floors above are the authority on what ships; this block proves the code those
 * versions actually contain is bounded.
 */
describe('brace-expansion bounds expansion (GHSA-mh99-v99m-4gvg, GHSA-rgw5-rvv9-x895)', () => {
  const require_ = createRequire(import.meta.url);

  /** 0.8 MB of chained two-option groups: 256 results x 160 KB when unbounded. */
  const LENGTH_BOMB = `{${'a'.repeat(20000)},${'b'.repeat(20000)}}`.repeat(8);
  const UNBOUNDED_CHARS = 40_960_000;
  /** Patched lines cap at EXPANSION_MAX_LENGTH (4 MB); leave headroom for a re-tune. */
  const MAX_CHARS = 6_000_000;

  /**
   * Every `brace-expansion` copy that is installed at the version its lockfile
   * resolved. A version mismatch means the tree predates the lock, so the code
   * on disk says nothing about what a fresh `npm ci` would install.
   */
  function copiesMatchingLock(): Array<{
    workspace: string;
    key: string;
    dir: string;
    version: string;
  }> {
    const found: Array<{ workspace: string; key: string; dir: string; version: string }> = [];
    for (const { name, lock } of LOCKFILES) {
      const root = dirname(join(here, lock));
      for (const [key, meta] of Object.entries(lockPackages(lock))) {
        if (packageNameOf(key) !== 'brace-expansion' || !meta.version) continue;
        const manifest = join(root, key, 'package.json');
        if (!existsSync(manifest)) continue;
        const installed = (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string })
          .version;
        if (installed !== meta.version) continue;
        found.push({ workspace: name, key, dir: join(root, key), version: meta.version });
      }
    }
    return found;
  }

  /**
   * The callability invariant, asserted from the lockfile so it holds even when
   * nothing is installed and even if someone adds an `overrides` entry (which
   * would make the coherence check further down skip brace-expansion entirely).
   *
   * A consumer whose declared range admits a pre-3.x version calls the module
   * object directly. Resolving it onto 3.x+ swaps that for a named `expand`
   * export and every glob in the tree throws `expand is not a function`.
   */
  it('never resolves a pre-3.x consumer onto the named-export line', () => {
    const violations: string[] = [];
    let checked = 0;
    for (const { name, lock } of LOCKFILES) {
      const packages = lockPackages(lock);
      for (const [key, entry] of Object.entries(packages)) {
        const range = entry.dependencies?.['brace-expansion'];
        if (!range || NON_REGISTRY_SPEC.test(range)) continue;
        const floor = minVersion(range);
        if (!floor || major(floor.version) >= 3) continue; // consumer already on the named export
        checked++;
        const target = resolveDependency(packages, key, 'brace-expansion');
        const version = target ? packages[target]?.version : undefined;
        if (!version) continue;
        if (major(version) >= 3) {
          violations.push(
            `${name}: ${key || '(root)'} declares brace-expansion@${range} but resolved ${version}`,
          );
        }
      }
    }
    expect(checked, 'expected at least one pre-3.x brace-expansion consumer').toBeGreaterThan(0);
    expect(
      violations,
      'these consumers call brace-expansion as a bare function; 3.x+ only exports { expand }, ' +
        'so forcing them up to satisfy the stale GHSA-mh99-v99m-4gvg range breaks globbing at ' +
        'runtime. Use the 1.1.18 / 2.1.4 backports instead.',
    ).toEqual([]);
  });

  const copies = copiesMatchingLock();

  if (copies.length === 0) {
    it.skip('no brace-expansion copy is installed at its lockfile version (run npm ci --include=dev)', () => {});
  }

  for (const { workspace, key, dir, version } of copies) {
    it(`${workspace}: ${key}@${version} caps total expansion length`, () => {
      const mod = require_(dir) as unknown;
      const expand = (typeof mod === 'function' ? mod : (mod as { expand?: unknown }).expand) as (
        pattern: string,
      ) => string[];
      expect(typeof expand, `${key} exposes no callable expander`).toBe('function');

      // A neutered expander would trivially satisfy the length cap below.
      expect(expand('a{b,c}d'), `${key} no longer expands correctly`).toEqual(['abd', 'acd']);

      const chars = expand(LENGTH_BOMB).reduce((n, s) => n + s.length, 0);
      expect(
        chars,
        `${workspace}: ${key}@${version} expanded an 0.8 MB pattern to ${chars} chars ` +
          `(unbounded is ${UNBOUNDED_CHARS}); it is missing the CVE-2026-14257 length cap`,
      ).toBeLessThanOrEqual(MAX_CHARS);
    });

    if (satisfies(version, '1.x || 2.x')) {
      it(`${workspace}: ${key}@${version} stays callable as a bare CJS export`, () => {
        // minimatch 3/5/9 call the module object directly. Bumping these copies
        // onto the 3.x+ `{ expand }` shape to satisfy the stale advisory range
        // breaks every glob in the tree at runtime.
        expect(
          typeof require_(dir),
          `${key}@${version} must stay callable: its minimatch parent does ` +
            `require('brace-expansion')(pattern), which the 3.x+ named export breaks`,
        ).toBe('function');
      });
    }
  }

  /**
   * GHSA-rgw5-rvv9-x895: 5.0.8 walked every comma part of a group and appended
   * that part's *entire* sub-expansion to one array, checking the length cap
   * only once the whole array was built. 60 parts x ~100k short results is a
   * 3.6 KB pattern that allocates ~500 MB before returning the same 1.8 MB
   * 5.0.9 returns in ~95 MB, so the results are identical and only the
   * footprint separates them.
   *
   * Measured in a child process with a hard old-space cap rather than by
   * sampling `memoryUsage()` in-process: the intermediate is freed before
   * `expand` returns, so a post-hoc heap read sees nothing, and the vitest
   * worker's own heap would make any threshold depend on test ordering.
   *
   * 1.1.18, 2.1.4 and 5.0.9 all complete this in ~200 ms and still pass with
   * the cap as low as 64 MB, while 5.0.8 exhausts every cap from 128 MB up.
   * 128 MB therefore leaves 2x headroom on the patched side without landing
   * anywhere near the vulnerable side. The timeout only bounds the failing
   * path -- V8 GC-thrashes for well over a minute before conceding OOM -- and
   * a kill is reported as a failure just like a non-zero exit.
   */
  const HEAP_CAP_MB = 128;
  const CHILD_TIMEOUT_MS = 45_000;
  const PARTS_BOMB = `{${new Array(60).fill('{a,b}'.repeat(18)).join(',')}}`;
  const PARTS_BOMB_RESULTS = 100_000;

  /** One representative copy per distinct version -- the bomb costs ~1s a run. */
  const byVersion = new Map<string, (typeof copies)[number]>();
  for (const copy of copies) if (!byVersion.has(copy.version)) byVersion.set(copy.version, copy);

  for (const { workspace, key, dir, version } of byVersion.values()) {
    // Above the suite-wide 15 s testTimeout: a patched copy returns in ~200 ms,
    // but a vulnerable one has to be allowed to reach CHILD_TIMEOUT_MS so the
    // failure reads as "exhausted the heap" and not as a bare vitest timeout.
    it(`${workspace}: ${key}@${version} bounds intermediate expansion arrays`, () => {
      const child = spawnSync(
        process.execPath,
        [
          `--max-old-space-size=${HEAP_CAP_MB}`,
          '-e',
          `const m = require(${JSON.stringify(dir)});
           const expand = typeof m === 'function' ? m : m.expand;
           process.stdout.write('RESULTS=' + expand(process.env.BRACE_BOMB).length);`,
        ],
        {
          env: { ...process.env, BRACE_BOMB: PARTS_BOMB },
          encoding: 'utf8',
          timeout: CHILD_TIMEOUT_MS,
        },
      );

      const detail =
        `${workspace}: ${key}@${version} could not expand a ${PARTS_BOMB.length}-byte pattern ` +
        `within a ${HEAP_CAP_MB} MB heap; it is missing the GHSA-rgw5-rvv9-x895 intermediate-` +
        `array bound. exit=${child.status} signal=${child.signal} ` +
        `stderr=${(child.stderr || '').slice(-400)}`;

      expect(child.status, detail).toBe(0);
      // Guards the other direction: a copy that bailed out early would also fit
      // in the cap, so the run has to produce the full, correct result set.
      expect(child.stdout, detail).toBe(`RESULTS=${PARTS_BOMB_RESULTS}`);
    }, 60_000);
  }
});

/**
 * GHSA-8j4g-w8fx-2239: `hono/cors` reflects `Access-Control-Request-Headers` on
 * a preflight when `allowHeaders` is unset (the default), and parsed it with a
 * whitespace-tolerant regex whose backtracking is quadratic in the value's
 * length. A single OPTIONS request carrying one long whitespace run with no
 * delimiter burns seconds of CPU: measured on 4.12.32, 50 000 spaces takes
 * 2.7 s, 100 000 takes 8.5 s and 200 000 takes 39.5 s. 4.12.34 answers all
 * three in ~4 ms.
 *
 * Both versions return the *identical* reflected header, so no output
 * assertion can separate them -- the resource the fix bounds is CPU time. As
 * with the brace-expansion heap guard above, the reliable way to constrain
 * that is a child process under a hard timeout, which turns it into a binary
 * exit-code assertion instead of a flaky in-process wall-clock threshold.
 *
 * The whitespace has to sit *between* two tokens. A leading or trailing run is
 * stripped by the `Headers` constructor before the middleware ever sees it, so
 * `x-a<spaces>x-b` is the shape that actually reaches the parser.
 *
 * 200 000 spaces puts the patched path at ~0.24 s wall (including node boot)
 * and the vulnerable path at ~40 s, so a 10 s cap leaves ~40x headroom on the
 * patched side and still fires ~4x before the vulnerable side could finish.
 */
describe('hono/cors bounds preflight header parsing (GHSA-8j4g-w8fx-2239)', () => {
  const WHITESPACE_RUN = 200_000;
  const CHILD_TIMEOUT_MS = 10_000;
  /** `x-a` + the run + `x-b`, i.e. what the middleware must reflect back. */
  const EXPECTED_ALLOW_LENGTH = WHITESPACE_RUN + 6;

  /**
   * Every `hono` copy installed at the version its lockfile resolved. A
   * mismatch means the tree predates the lock, so the code on disk says
   * nothing about what a fresh `npm ci` would install.
   */
  const copies: Array<{ workspace: string; key: string; cwd: string; version: string }> = [];
  for (const { name, lock } of LOCKFILES) {
    const root = dirname(join(here, lock));
    for (const [key, meta] of Object.entries(lockPackages(lock))) {
      if (packageNameOf(key) !== 'hono' || !meta.version) continue;
      const manifest = join(root, key, 'package.json');
      if (!existsSync(manifest)) continue;
      const installed = (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string })
        .version;
      if (installed !== meta.version) continue;
      // Resolve from the parent of the copy's own `node_modules` so the bare
      // specifier below can only land on this copy, not a hoisted sibling.
      const cwd = join(root, key.slice(0, key.lastIndexOf('node_modules/')) || '.');
      copies.push({ workspace: name, key, cwd, version: meta.version });
    }
  }

  if (copies.length === 0) {
    it.skip('no hono copy is installed at its lockfile version (run npm ci --include=dev)', () => {});
  }

  for (const { workspace, key, cwd, version } of copies) {
    // Above the suite-wide 15 s testTimeout: a vulnerable copy has to be
    // allowed to run into CHILD_TIMEOUT_MS so the failure reads as "the
    // preflight parse never returned" and not as a bare vitest timeout.
    it(`${workspace}: ${key}@${version} answers a whitespace-padded preflight promptly`, () => {
      const child = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { Hono } = await import('hono');
           const { cors } = await import('hono/cors');
           const app = new Hono();
           app.use('*', cors());
           app.get('/probe', (c) => c.text('ok'));
           const headers = new Headers({
             Origin: 'https://example.test',
             'Access-Control-Request-Method': 'GET',
           });
           headers.set(
             'Access-Control-Request-Headers',
             'x-a' + ' '.repeat(${WHITESPACE_RUN}) + 'x-b',
           );
           const res = await app.request('/probe', { method: 'OPTIONS', headers });
           process.stdout.write(
             'ALLOW=' + String(res.headers.get('access-control-allow-headers') ?? '').length,
           );`,
        ],
        { cwd, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS },
      );

      const detail =
        `${workspace}: ${key}@${version} did not answer a preflight carrying a ` +
        `${WHITESPACE_RUN}-space run within ${CHILD_TIMEOUT_MS} ms; it is missing the ` +
        `GHSA-8j4g-w8fx-2239 fix for quadratic backtracking in the Access-Control-Request-` +
        `Headers parser. exit=${child.status} signal=${child.signal} ` +
        `stderr=${(child.stderr || '').slice(-400)}`;

      expect(child.status, detail).toBe(0);
      // Guards the other direction: a middleware that stopped reflecting the
      // requested headers would also finish inside the timeout.
      expect(child.stdout, detail).toBe(`ALLOW=${EXPECTED_ALLOW_LENGTH}`);
    }, 30_000);
  }
});

/**
 * GHSA-55q2-fjhq-7xh7: on the IN_PLACE path DOMPurify treated a node detached
 * by a sanitize hook as "already gone" and returned early, leaving the caller
 * holding a live subtree with its event-handler attributes intact. The caller
 * built that tree in the real document, so an `<img onerror>` in it is already
 * armed and fires in page scope once sanitize returns -- even though the
 * handler never reached the sanitized tree. `node.remove()` inside
 * `uponSanitizeElement` is the pattern DOMPurify's own docs recommend for
 * dropping an element, so this is reachable from documented usage.
 *
 * The floor above proves a version string; this proves the installed code
 * strips the handler. Mutation-checked: 3.4.12 leaves `onerror="alert(1)"` on
 * the detached `<img>`, 3.4.13 returns null for it.
 *
 * Both the sanitized output and `DOMPurify.removed` look identical on the two
 * versions -- the detached subtree is the only place the difference shows --
 * so the assertion has to reach into the node the hook kept a reference to.
 */
describe('dompurify neutralizes hook-detached IN_PLACE subtrees (GHSA-55q2-fjhq-7xh7, GHSA-p98j-92pf-mc4p)', () => {
  /**
   * Every hook site that may detach a node. 3.4.13 covered the first two
   * (GHSA-55q2-fjhq-7xh7); the after* sites were only closed in 3.4.16
   * (GHSA-p98j-92pf-mc4p). Mutation-checked: 3.4.13 leaves `onerror` armed for
   * both after* hooks, 3.4.16 strips it for all four.
   */
  const HOOKS = [
    { hook: 'uponSanitizeElement', advisory: 'GHSA-55q2-fjhq-7xh7' },
    { hook: 'beforeSanitizeElements', advisory: 'GHSA-55q2-fjhq-7xh7' },
    { hook: 'afterSanitizeElements', advisory: 'GHSA-p98j-92pf-mc4p' },
    { hook: 'afterSanitizeAttributes', advisory: 'GHSA-p98j-92pf-mc4p' },
  ] as const;

  const require_ = createRequire(import.meta.url);

  /** Minimal surface of the two untyped modules this guard drives. */
  interface JsdomModule {
    JSDOM: new (html: string) => { window: { document: Document } };
  }
  interface PurifyInstance {
    addHook: (event: string, cb: (node: Element) => void) => void;
    sanitize: (node: Element, cfg: Record<string, unknown>) => unknown;
  }

  /**
   * `jsdom` is declared by the repo root and by `client`, never by `server`, so
   * resolve it through `createRequire` (node's own upward walk) rather than a
   * static import -- server has no `@types/jsdom` and the specifier would not
   * typecheck.
   */
  let jsdom: JsdomModule | null = null;
  try {
    jsdom = require_('jsdom') as JsdomModule;
  } catch {
    jsdom = null;
  }

  /**
   * Every `dompurify` copy installed at the version its lockfile resolved. A
   * mismatch means the tree predates the lock, so the code on disk says
   * nothing about what a fresh `npm ci` would install.
   */
  const copies: Array<{ workspace: string; key: string; dir: string; version: string }> = [];
  for (const { name, lock } of LOCKFILES) {
    const root = dirname(join(here, lock));
    for (const [key, meta] of Object.entries(lockPackages(lock))) {
      if (packageNameOf(key) !== 'dompurify' || !meta.version) continue;
      const manifest = join(root, key, 'package.json');
      if (!existsSync(manifest)) continue;
      const installed = (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string })
        .version;
      if (installed !== meta.version) continue;
      copies.push({ workspace: name, key, dir: join(root, key), version: meta.version });
    }
  }

  if (copies.length === 0) {
    it.skip('no dompurify copy is installed at its lockfile version (run npm ci --include=dev)', () => {});
  } else if (!jsdom) {
    it.skip('jsdom is not installed, so the DOM guard cannot run (run npm ci --include=dev)', () => {});
  }

  for (const { workspace, key, dir, version } of jsdom ? copies : [])
    for (const { hook, advisory } of HOOKS) {
      it(`${workspace}: ${key}@${version} strips handlers from a subtree detached in ${hook}`, () => {
        const { JSDOM } = jsdom!;
        const createDOMPurify = require_(dir) as (win: unknown) => PurifyInstance;

        const dom = new JSDOM('<!doctype html><body></body>');
        const purify = createDOMPurify(dom.window);

        let detached: Element | null = null;
        purify.addHook(hook, (node) => {
          if (node.nodeName === 'SECTION') {
            detached = node;
            node.remove();
          }
        });

        const root = dom.window.document.createElement('div');
        root.innerHTML = '<section><img src=x onerror="alert(1)"></section>';
        dom.window.document.body.appendChild(root);

        purify.sanitize(root, { IN_PLACE: true });

        const subtree = detached as Element | null;
        expect(subtree, `${key} hook never saw the <section> to detach`).not.toBeNull();
        const img = subtree!.querySelector('img');
        // Asserts the fix did not simply empty the subtree -- a neutralized
        // <img> must still be there, just disarmed.
        expect(img, `${key} detached subtree lost its <img>`).not.toBeNull();
        expect(
          img!.getAttribute('onerror'),
          `${key}@${version} left onerror armed on a subtree detached by an ` +
            `${hook} hook during IN_PLACE sanitize; it is missing the ${advisory} fix.`,
        ).toBeNull();
      });
    }
});

/**
 * GHSA-2v37-7h3g-55p8: `customAlphabet(alphabet, n)(0)` never returns. The
 * generator appends a character to `id` before testing `id.length === size`,
 * so with `size === 0` the equality is unreachable and the enclosing
 * `while (true)` spins forever. It is a synchronous loop on whatever thread
 * called it, so one such call wedges a whole event loop -- there is no partial
 * result and no recovery short of killing the process. 3.3.17 short-circuits
 * with `if (size <= 0) return ''`.
 *
 * A size that reaches a generator from request data is the reachable shape
 * here, and 0 is exactly what an absent or coerced field lands on.
 *
 * The floor above proves a version string; this proves the installed code
 * terminates. Measured in a child process under a hard timeout rather than
 * in-process: a vulnerable copy never yields, so an in-process call would hang
 * the vitest worker itself and report as a bare suite timeout with no pointer
 * to the advisory.
 *
 * Both live entry points are exercised. `index.cjs` is what server-side
 * requires resolve, and `index.browser.js` is what the `browser` (client) and
 * `react-native` (mobile) export conditions resolve -- they carry separate
 * copies of the loop. Mutation-checked: on 3.3.16 both hang until the timeout
 * kills the child; on 3.3.18 both return `''` in ~50 ms.
 */
describe('nanoid terminates on a zero-size custom generator (GHSA-2v37-7h3g-55p8)', () => {
  const CHILD_TIMEOUT_MS = 10_000;
  const ALPHABET = 'abcdef';
  const DEFAULT_SIZE = 10;

  /**
   * Every `nanoid` copy installed at the version its lockfile resolved. A
   * mismatch means the tree predates the lock, so the code on disk says
   * nothing about what a fresh `npm ci` would install.
   *
   * Scoped to the 3.x line: 4.x/5.x drop the `async/` subpath and ship a
   * different file layout, so the entry points probed below would not exist.
   */
  const copies: Array<{ workspace: string; key: string; dir: string; version: string }> = [];
  for (const { name, lock } of LOCKFILES) {
    const root = dirname(join(here, lock));
    for (const [key, meta] of Object.entries(lockPackages(lock))) {
      if (packageNameOf(key) !== 'nanoid' || !meta.version) continue;
      if (!satisfies(meta.version, '3.x')) continue;
      const manifest = join(root, key, 'package.json');
      if (!existsSync(manifest)) continue;
      const installed = (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string })
        .version;
      if (installed !== meta.version) continue;
      copies.push({ workspace: name, key, dir: join(root, key), version: meta.version });
    }
  }

  if (copies.length === 0) {
    it.skip('no nanoid 3.x copy is installed at its lockfile version (run npm ci --include=dev)', () => {});
  }

  /** One representative copy per distinct version -- each run boots a node. */
  const byVersion = new Map<string, (typeof copies)[number]>();
  for (const copy of copies) if (!byVersion.has(copy.version)) byVersion.set(copy.version, copy);

  for (const { workspace, key, dir, version } of byVersion.values()) {
    // Above the suite-wide 15 s testTimeout: a patched copy answers in ~50 ms,
    // but a vulnerable one has to be allowed to reach CHILD_TIMEOUT_MS so the
    // failure reads as "the generator never returned" and not as a bare vitest
    // timeout.
    it(`${workspace}: ${key}@${version} returns from a zero-size custom generator`, () => {
      const child = spawnSync(
        process.execPath,
        [
          '-e',
          `const { join } = require('node:path');
           const { pathToFileURL } = require('node:url');
           const dir = ${JSON.stringify(dir)};
           const alphabet = ${JSON.stringify(ALPHABET)};
           const size = ${DEFAULT_SIZE};
           (async () => {
             const cjs = require(join(dir, 'index.cjs'));
             const browser = await import(pathToFileURL(join(dir, 'index.browser.js')).href);
             process.stdout.write('RESULT=' + JSON.stringify({
               cjsZero: cjs.customAlphabet(alphabet, size)(0),
               cjsNormal: cjs.customAlphabet(alphabet, size)().length,
               browserZero: browser.customAlphabet(alphabet, size)(0),
               browserNormal: browser.customAlphabet(alphabet, size)().length,
             }));
           })();`,
        ],
        { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS },
      );

      const detail =
        `${workspace}: ${key}@${version} did not return from ` +
        `customAlphabet(${JSON.stringify(ALPHABET)}, ${DEFAULT_SIZE})(0) within ` +
        `${CHILD_TIMEOUT_MS} ms; it is missing the GHSA-2v37-7h3g-55p8 zero-size guard. ` +
        `exit=${child.status} signal=${child.signal} stderr=${(child.stderr || '').slice(-400)}`;

      expect(child.status, detail).toBe(0);
      expect(child.stdout.startsWith('RESULT='), detail).toBe(true);

      const result = JSON.parse(child.stdout.slice('RESULT='.length)) as Record<string, unknown>;
      expect(result.cjsZero, detail).toBe('');
      expect(result.browserZero, detail).toBe('');
      // Guards the other direction: a generator neutered to always return ''
      // would satisfy the assertions above, so it still has to produce ids.
      expect(result.cjsNormal, `${key}@${version} no longer generates ids`).toBe(DEFAULT_SIZE);
      expect(result.browserNormal, `${key}@${version} no longer generates ids`).toBe(DEFAULT_SIZE);
    }, 60_000);
  }
});

/**
 * Overrides that are the *only* thing holding a package above its advisory
 * floor. Each of these sits above the range its parent declares, so dropping
 * the override lets a plain `npm install` re-resolve back into the vulnerable
 * line without any lockfile edit looking suspicious. The floor assertions
 * above catch that only after someone re-resolves; these catch the intent
 * being removed.
 */
describe('proxy-addr keeps IPv4-mapped peers out of non-mapped IPv6 trust subnets (GHSA-jqcg-44mw-7w3h)', () => {
  /**
   * 2.0.7 converted an IPv4 (or `::ffff:`-mapped) peer to its mapped IPv6 form
   * and matched it against any IPv6 trust subnet, so `::/64` -- which covers
   * the all-zero prefix of `::ffff:a.b.c.d` -- trusted every IPv4 client and
   * let it forge `req.ip` through X-Forwarded-For. 2.0.8 only lets an IPv6
   * subnet span IPv4 when its prefix covers the `::ffff:` marker (>= /96).
   *
   * Same on-disk-matches-lock rule as the nanoid guard above.
   */
  const require_ = createRequire(import.meta.url);
  const copies: Array<{ workspace: string; key: string; dir: string; version: string }> = [];
  for (const { name, lock } of LOCKFILES) {
    const root = dirname(join(here, lock));
    for (const [key, meta] of Object.entries(lockPackages(lock))) {
      if (packageNameOf(key) !== 'proxy-addr' || !meta.version) continue;
      const manifest = join(root, key, 'package.json');
      if (!existsSync(manifest)) continue;
      const installed = (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string })
        .version;
      if (installed !== meta.version) continue;
      copies.push({ workspace: name, key, dir: join(root, key), version: meta.version });
    }
  }

  if (copies.length === 0) {
    it.skip('no proxy-addr copy is installed at its lockfile version (run npm ci --include=dev)', () => {});
  }

  for (const { workspace, key, dir, version } of copies) {
    it(`${workspace}: ${key}@${version} ignores X-Forwarded-For from a mapped peer under ::/64`, () => {
      const proxyaddr = require_(dir) as {
        (req: unknown, trust: string): string;
        compile(trust: string): (addr: string, i: number) => boolean;
      };
      const req = {
        socket: { remoteAddress: '::ffff:10.0.0.1' },
        headers: { 'x-forwarded-for': '6.6.6.6' },
      };

      expect(proxyaddr.compile('::/64')('10.0.0.1', 0)).toBe(false);
      expect(proxyaddr(req, '::/64')).toBe('::ffff:10.0.0.1');
      // The topology index.ts actually runs: a mapped loopback nginx hop must
      // still be trusted, or every client collapses onto one rate-limit bucket.
      expect(proxyaddr.compile('loopback')('::ffff:127.0.0.1', 0)).toBe(true);
      expect(
        proxyaddr(
          {
            socket: { remoteAddress: '::ffff:127.0.0.1' },
            headers: { 'x-forwarded-for': '6.6.6.6' },
          },
          'loopback',
        ),
      ).toBe('6.6.6.6');
    });
  }
});

describe('override-backed advisory floors', () => {
  const OVERRIDE_FLOORS: Array<{
    manifest: (typeof LOCKFILES)[number]['name'];
    pkg: string;
    min: string;
    advisory: string;
    parentRange: string;
  }> = [
    {
      manifest: 'server',
      pkg: '@ai-sdk/provider-utils',
      min: '3.0.28',
      advisory: 'GHSA-866g-f22w-33x8',
      // The first-party `ai` / `@ai-sdk/*` family pins provider-utils to an
      // exact version (3.0.23), so without the override npm keeps the
      // vulnerable 3.0.23 in place. See the undici-window note below for why
      // the override is upper-bounded at <3.0.31 rather than an open `^3.0.28`.
      parentRange: '3.0.23',
    },
    {
      manifest: 'server',
      pkg: '@hono/node-server',
      min: '2.1.6',
      advisory: 'GHSA-jpvv-r467-5p4w',
      // @modelcontextprotocol/sdk declares `^1.19.9 || ^2.0.5` (>= 1.31), which
      // still admits a vulnerable 1.x; the override keeps the 2.x floor explicit.
      parentRange: '^1.19.9 || ^2.0.5',
    },
    {
      manifest: 'server',
      pkg: 'qs',
      min: '6.16.1',
      advisory: 'GHSA-6pq8-jhm2-2vcw',
      // express@4 and its body-parser pin `qs ~6.15.1` (`< 6.16.0`), so without
      // the override npm re-resolves the top-level copy back to 6.15.x, inside
      // the GHSA-4mjr-xmp4-gh2g / GHSA-x5fp-wj9c-mxmx range.
      parentRange: '~6.15.1',
    },
    {
      manifest: 'server',
      pkg: 'fflate',
      min: '0.8.3',
      advisory: 'GHSA-px8p-9vwx-vf98',
      // @smithy/middleware-compression pins `fflate: 0.8.1` exactly, so without
      // the override npm re-resolves back to 0.8.1, inside the vulnerable
      // `>=0.8.0 <0.8.3` range.
      parentRange: '0.8.1',
    },
    {
      manifest: 'server',
      pkg: 'basic-ftp',
      min: '6.2.4',
      advisory: 'GHSA-5pm8-86m8-9m6r',
      // get-uri 6.x (under pac-proxy-agent) declares `^5.0.2` and the fix only
      // exists on 6.x. The 6.0 break (separate transfer hosts refused by
      // default) is a hardening get-uri never relies on; it only calls
      // access/lastMod/list/downloadTo/close, whose typings are unchanged.
      parentRange: '^5.0.2',
    },
    {
      manifest: 'client',
      pkg: 'postcss-selector-parser',
      min: '6.1.5',
      advisory: 'GHSA-rj75-hqrm-r3gf',
      // @tailwindcss/typography pins `postcss-selector-parser: 6.0.10` exactly,
      // even in its newest release, so without the override that copy stays
      // inside the vulnerable `< 6.1.5` range.
      parentRange: '6.0.10',
    },
  ];

  for (const { manifest, pkg, min, advisory, parentRange } of OVERRIDE_FLOORS) {
    it(`${manifest}: keeps the ${pkg} override above the ${advisory} floor`, () => {
      const entry = LOCKFILES.find((l) => l.name === manifest);
      expect(entry, `unknown manifest ${manifest}`).toBeDefined();
      const overrides = (readJson(entry!.manifest).overrides ?? {}) as Record<string, string>;
      const range = overrides[pkg];

      expect(
        range,
        `${manifest}/package.json must keep the "${pkg}" override; its parent declares ` +
          `${parentRange}, so removing it re-resolves into the ${advisory} range`,
      ).toBeTruthy();

      const base = String(range).replace(/^[^\d]*/, '');
      expect(
        compareSemver(base, min) >= 0,
        `${manifest} override "${pkg}": "${range}" must be >= ${min} (${advisory})`,
      ).toBe(true);
    });
  }
});

/**
 * Advisories with **no published fix at any released version**. Each vulnerable
 * range below covers every version the registry has ever published, so there is
 * nothing to upgrade *to* -- `first_patched_version` is `null` upstream, not
 * merely undiscovered. Per the convention in
 * `security-bump-prs-hand-edited-lockfiles-break-installs`, these deliberately
 * get **no `FLOORS` entry**: a floor naming a version that does not exist fails
 * immediately, and a floor at the current version passes forever and hides the
 * day a real patch ships.
 *
 * What is guarded here instead is the *reachability argument* that justifies
 * carrying each one. Accepting an unfixable advisory is only defensible while
 * the vulnerable code stays on the path we assessed; if a future dependency
 * change pulls the same package into a new consumer, the justification is void
 * and nobody would otherwise notice. These assertions fail in that case and
 * force the note to be re-derived rather than re-read.
 */
describe('unpatched advisories (containment guards)', () => {
  /**
   * `dependents` is the exhaustive set of packages allowed to pull this copy in.
   * `flags` records the install-class fields the risk assessment leans on.
   */
  const CONTAINED: Array<{
    workspace: (typeof LOCKFILES)[number]['name'];
    pkg: string;
    advisory: string[];
    vulnerableRange: string;
    dependents: string[];
    flags?: { dev?: boolean; optional?: boolean };
    why: string;
  }> = [
    // Vulnerable range `<= 2.0.1`; 2.0.1 is the newest version extract-zip has
    // ever published. Two advisories of the same shape -- symlink path traversal
    // while unpacking a zip (GHSA-jmr9-qjv8-65gv arbitrary write,
    // GHSA-7pqw-9j4j-h8q3 arbitrary file write via symlink entries) -- both
    // `first_patched_version: null`, so there is nothing to upgrade to. Only
    // exploitable by an archive an attacker controls.
    //
    // Escaping it needs a parent that drops the dependency outright:
    // `@puppeteer/browsers` 3.x swapped to `modern-tar` (rejected below), and
    // electron 41.10.x moved to `@electron-internal/extract-zip`, which is how
    // root got rid of its copy (asserted after this loop).
    {
      workspace: 'server',
      pkg: 'extract-zip',
      advisory: ['GHSA-jmr9-qjv8-65gv', 'GHSA-7pqw-9j4j-h8q3'],
      vulnerableRange: '<= 2.0.1',
      dependents: ['@puppeteer/browsers'],
      // Optional throughout: @browserbasehq/stagehand -> puppeteer-core ->
      // @puppeteer/browsers, used only to unpack a browser build downloaded
      // from Chrome for Testing. The ReAct browser tool runs on Playwright.
      flags: { optional: true },
      why: 'puppeteer-core pins @puppeteer/browsers at exactly 2.3.0 (an override to the 3.x line that drops extract-zip breaks that pin), 22.15.0 is the top of the 22.x line stagehand accepts, and the only clean escape is stagehand 3 -> 4, which replaces the whole browser backend',
    },
    // Memory exhaustion validating oversized constrained collections. Patched
    // only on zod 4.6.6 with no 3.x backport. @expo/cli declares `zod ^3.25.76`
    // and imports the 3.x API, so an override across the major would break the
    // dev CLI. It validates the project's own app config and dev-server
    // messages on the developer's machine; nothing ships in the app bundle.
    {
      workspace: 'mobile',
      pkg: 'zod',
      advisory: ['GHSA-mrhx-c7xc-m3w5'],
      vulnerableRange: '< 4.6.6',
      dependents: ['@expo/cli'],
      why: 'the fix is only on zod 4 and @expo/cli declares ^3.25.76; the only consumer is the local Expo dev CLI validating first-party config',
    },
    // Stack exhaustion on deeply nested brace patterns. Vulnerable `<= 3.0.3`;
    // 3.0.3 is the newest braces release and `first_patched_version` is null.
    // The input is a glob pattern, and every pattern reaching braces comes from
    // build config committed to this repo, never from a request.
    {
      workspace: 'client',
      pkg: 'braces',
      advisory: ['GHSA-vfj7-8cjw-p6xm'],
      vulnerableRange: '<= 3.0.3',
      dependents: ['chokidar', 'micromatch'],
      // tailwindcss / fast-glob content scanning at build time.
      flags: { dev: true },
      why: 'no braces release fixes it; it only expands the Tailwind content globs from the client build config, and the copy is dev-only',
    },
    {
      workspace: 'mobile',
      pkg: 'braces',
      advisory: ['GHSA-vfj7-8cjw-p6xm'],
      vulnerableRange: '<= 3.0.3',
      // micromatch is reached through metro-file-map, jest-haste-map and
      // patch-package: bundler, test and install tooling, none of which ships in
      // the app bundle. Not flagged dev because expo declares metro as a runtime
      // dependency.
      dependents: ['micromatch'],
      why: 'no braces release fixes it; micromatch only matches the watcher/ignore globs from metro, jest and patch-package config committed to this repo',
    },
    // max-stale handling can serve a cached response across users. Vulnerable
    // `<= 4.2.0`; 4.2.0 is the newest release and `first_patched_version` is
    // null. Reached only through electron-builder's @electron/get -> got ->
    // cacheable-request, which downloads Electron release archives at package
    // time: one user, public artifacts, no shared cache.
    {
      workspace: 'root',
      pkg: 'http-cache-semantics',
      advisory: ['GHSA-ch52-4w7c-c8xp'],
      vulnerableRange: '<= 4.2.0',
      dependents: ['cacheable-request'],
      flags: { dev: true },
      why: 'no http-cache-semantics release fixes it; the only consumer caches public Electron downloads for a single packaging user, so there is no second user to leak a response to',
    },
    // DoS through an unbounded precision specifier (`%.999999999f`). Vulnerable
    // through 1.1.3, the newest release; `first_patched_version` is null. The
    // precision lives in the *format string*, and every consumer here passes
    // format strings hardcoded in its own source, never request data.
    {
      workspace: 'server',
      pkg: 'sprintf-js',
      advisory: ['GHSA-hp3w-g68c-fv3c'],
      vulnerableRange: '<= 1.1.3',
      // argparse 1.x (via js-yaml 3 and mammoth's CLI) formats its own help and
      // error messages with it.
      dependents: ['argparse'],
      why: 'no sprintf-js release fixes it; argparse 1.x only formats its own hardcoded help/error templates, so no caller-controlled format string reaches it',
    },
    {
      workspace: 'root',
      pkg: 'sprintf-js',
      advisory: ['GHSA-hp3w-g68c-fv3c'],
      vulnerableRange: '<= 1.1.3',
      // electron-builder -> @electron/get -> global-agent -> roarr logger.
      dependents: ['roarr'],
      flags: { dev: true, optional: true },
      why: 'no sprintf-js release fixes it; the roarr logger formats its own log templates during Electron packaging, and the copy is dev-only and optional',
    },
    // Low severity: an *existing* prototype pollution elsewhere can bypass
    // KaTeX's `trust` restrictions. Patched in 0.18.2. Mermaid 11 declares
    // `^0.16.x`; mermaid 12.2 moved to `^0.18.0`, so the exit is a mermaid
    // major upgrade rather than an override across two minor-as-major 0.x
    // lines. Not exploitable on its own: it requires a separate pollution
    // primitive.
    {
      workspace: 'client',
      pkg: 'katex',
      advisory: ['GHSA-238p-pmpm-9mq7'],
      vulnerableRange: '< 0.18.2',
      dependents: ['mermaid'],
      why: 'the fix is on katex 0.18 and mermaid 11 declares ^0.16.x (only the mermaid 12 major reaches 0.18); the advisory is low severity and needs a pre-existing prototype pollution to matter, so forcing 0.18 under mermaid is the riskier change',
    },
    // Low severity: mergeObject() can return an object whose prototype is
    // poisoned by a `__proto__` key in the source. Vulnerable `>= 4.2.0,
    // <= 4.3.1`; 4.3.1 (2023) is the newest release and
    // `first_patched_version` is null. Only reachable by merging attacker
    // JSON, and neither consumer below does that.
    {
      workspace: 'server',
      pkg: 'deepmerge',
      advisory: ['GHSA-gcqx-w48m-w2h4'],
      vulnerableRange: '>= 4.2.0, <= 4.3.1',
      // The server imports stagehand for types only (the zod guard below
      // fails if that changes), so this copy is never loaded.
      dependents: ['@browserbasehq/stagehand'],
      why: 'no deepmerge release fixes it; stagehand is a types-only import on the server, so its option merging never runs',
    },
    {
      workspace: 'mobile',
      pkg: 'deepmerge',
      advisory: ['GHSA-gcqx-w48m-w2h4'],
      vulnerableRange: '>= 4.2.0, <= 4.3.1',
      // @expo/config merges app.json / app.config.* from this repo when the
      // Expo CLI or prebuild reads the project config; nothing ships in the
      // app bundle.
      dependents: ['@expo/config'],
      why: 'no deepmerge release fixes it; @expo/config only merges the app config committed to this repo, at dev/build time',
    },
    // Patched but incompatible. GHSA-g3hv-75wg-m249 (globparts amplification
    // DoS) is fixed only in minimatch 11.0.1 and GHSA-3g3m-2fjr-6pw4 (an
    // AbortSignal that fires after the timeout no longer stops the walk) in
    // glob 14.0.2 and the 13.0.7 backport. Both majors shipped together on
    // 2026-10-27 as a rewrite (minimatch 11 matches through
    // @isaacs/nonrecursive-glob-match); minimatch has no backport to any legacy
    // line, glob none below 13, and every consumer below declares an older
    // major: ^3 (eslint, also calling the CJS export as a function), ^5, ^9,
    // ^10, ^13. The minimatch DoS needs an attacker-chosen pattern and the glob
    // one needs a caller passing `signal`; every pattern here is hardcoded in
    // tooling or in this repo's own config, and no caller passes a signal.
    // GHSA-c859-jr93-m5j4 (minimatch.escape() output not matching the literal)
    // is fixed only in minimatch 11.0.8, so it shares these entries; nothing in
    // this repo calls minimatch.escape().
    {
      workspace: 'root',
      pkg: 'minimatch',
      advisory: ['GHSA-g3hv-75wg-m249', 'GHSA-c859-jr93-m5j4'],
      vulnerableRange: '< 11.0.1',
      // eslint, typescript-eslint and electron-builder tooling.
      dependents: [
        '@electron/asar',
        '@electron/universal',
        '@eslint/config-array',
        '@eslint/eslintrc',
        '@typescript-eslint/typescript-estree',
        'app-builder-lib',
        'dir-compare',
        'eslint',
        'eslint-plugin-react',
        'filelist',
        'glob',
      ],
      flags: { dev: true },
      why: 'the fix is only on the days-old minimatch 11 rewrite and eslint, typescript-eslint and electron-builder declare ^3/^5/^9/^10; dev-only lint and packaging globs from committed config',
    },
    {
      workspace: 'server',
      pkg: 'minimatch',
      advisory: ['GHSA-g3hv-75wg-m249', 'GHSA-c859-jr93-m5j4'],
      vulnerableRange: '< 11.0.1',
      // glob 10 (archiver-utils, rimraf) and readdir-glob (archiver). The
      // instance backup only calls archive.file() with fixed paths, never
      // archive.glob() / directory(), so no pattern reaches the matcher.
      dependents: ['glob', 'readdir-glob'],
      why: 'the fix is only on minimatch 11 and glob 10 / readdir-glob declare ^9 / ^5; no request data is ever used as a pattern',
    },
    {
      workspace: 'server',
      pkg: 'glob',
      advisory: ['GHSA-3g3m-2fjr-6pw4'],
      vulnerableRange: '>= 9.0.0, < 13.0.7',
      // archiver-utils (archiver) and rimraf (gaxios). Neither passes an
      // AbortSignal, so there is no cancellation to bypass.
      dependents: ['archiver-utils', 'rimraf'],
      why: 'the fix is only on glob 13.0.7 / 14.0.2 and archiver-utils / rimraf declare ^10; no caller passes the AbortSignal the advisory is about',
    },
    {
      workspace: 'mobile',
      pkg: 'minimatch',
      advisory: ['GHSA-g3hv-75wg-m249', 'GHSA-c859-jr93-m5j4'],
      vulnerableRange: '< 11.0.1',
      // Expo CLI/config tooling; matches globs from Expo itself and this
      // repo's app config on the developer machine. Nothing ships in the app.
      dependents: ['@expo/fingerprint', 'glob'],
      why: 'the fix is only on minimatch 11 and glob 13 / @expo/fingerprint declare ^10; patterns come from Expo tooling and committed config',
    },
    // Patched but incompatible. Thirteen node-tar advisories (PAX header
    // parsing, symlink containment escapes, extraction deadlocks and DoS) are
    // fixed only in tar 8, a rewrite to promises and web streams that drops
    // callbacks, Node streams and the `sync` option. node-gyp (`^7.5.4`) and
    // app-builder-lib (`^7.5.7`) call the 7.x stream API, so an override would
    // install and then break native rebuilds and Electron packaging. Both
    // only extract archives they download themselves (Node headers, Electron
    // and builder binaries); no user-supplied tarball reaches either.
    {
      workspace: 'root',
      pkg: 'tar',
      advisory: [
        'GHSA-wpwg-r92p-fjjh',
        'GHSA-7c32-79xj-j3jp',
        'GHSA-rgjp-p5j7-w36x',
        'GHSA-98v3-7xjr-fg83',
        'GHSA-6wwr-g865-f46r',
        'GHSA-25mm-r35j-6hgm',
        'GHSA-ffhw-4r4q-5cwv',
        'GHSA-hqgx-p3r3-2cfg',
        'GHSA-qv2w-fc3h-pm27',
        'GHSA-3wwj-8j6r-q339',
        'GHSA-mpg7-vg3p-wc3m',
        'GHSA-72fp-85cc-g945',
        'GHSA-mhqm-9wj8-w7r4',
        'GHSA-jmj2-9c5q-vw73',
        'GHSA-gvrf-jx37-rjv5',
        'GHSA-4pf9-5fpx-xmr6',
        'GHSA-p96f-8xj2-g85p',
      ],
      vulnerableRange: '< 8.0.2',
      dependents: ['app-builder-lib', 'node-gyp'],
      flags: { dev: true },
      why: 'the fixes are only on the tar 8 rewrite (promises/web streams, no callbacks or Node streams) and node-gyp / app-builder-lib declare ^7.5.x; dev-only extraction of archives those tools download themselves',
    },
    // GHSA-3g3m-2fjr-6pw4 is fixed on the 13.0.7 backport (floor above), but
    // GHSA-qxr8-q827-836c (`ignore` patterns skip the braceExpandMax limit) is
    // fixed only on glob 14.0.6. Exploiting it needs an attacker-chosen ignore
    // pattern; Expo's ignore lists are hardcoded or come from committed config.
    {
      workspace: 'mobile',
      pkg: 'glob',
      advisory: ['GHSA-qxr8-q827-836c'],
      vulnerableRange: '< 14.0.6',
      dependents: [
        '@expo/cli',
        '@expo/config',
        '@expo/config-plugins',
        '@expo/fingerprint',
        '@expo/metro-config',
      ],
      why: 'the ignore-pattern fix is only on glob 14 and every Expo package declares ^13; dev/build-time tooling whose ignore patterns come from Expo and committed config',
    },
    // ReDoS through single-branch repeated extglobs (`+(*)`, `+(*a)`), which
    // analyzeRepeatedExtglob skips. Vulnerable `<= 4.0.7`; 4.0.7 is the newest
    // picomatch release and `first_patched_version` is null, covering both the
    // 2.x and 4.x lines. Exploiting it needs an attacker-chosen glob; every
    // pattern below comes from bundler, test-runner, lint-staged or watcher
    // config committed to this repo. The server never imports picomatch or
    // anything that matches request data against a glob.
    {
      workspace: 'root',
      pkg: 'picomatch',
      advisory: ['GHSA-fc5q-39xc-vjpf'],
      vulnerableRange: '<= 4.0.7',
      dependents: ['fdir', 'lint-staged', 'tinyglobby', 'vite', 'vitest'],
      flags: { dev: true },
      why: 'no picomatch release fixes it; vite, vitest, lint-staged and tinyglobby only match globs from committed tooling config, and the copy is dev-only',
    },
    {
      workspace: 'server',
      pkg: 'picomatch',
      advisory: ['GHSA-fc5q-39xc-vjpf'],
      vulnerableRange: '<= 4.0.7',
      dependents: ['fdir', 'tinyglobby', 'vite', 'vitest'],
      flags: { dev: true },
      why: 'no picomatch release fixes it; only the vitest/vite test toolchain uses it, the copy is dev-only, and no server code passes request data as a glob',
    },
    {
      workspace: 'shared',
      pkg: 'picomatch',
      advisory: ['GHSA-fc5q-39xc-vjpf'],
      vulnerableRange: '<= 4.0.7',
      dependents: ['fdir', 'tinyglobby', 'vite', 'vitest'],
      flags: { dev: true },
      why: 'no picomatch release fixes it; only the vitest/vite test toolchain uses it and the copy is dev-only',
    },
    {
      workspace: 'client',
      pkg: 'picomatch',
      advisory: ['GHSA-fc5q-39xc-vjpf'],
      vulnerableRange: '<= 4.0.7',
      // 2.x via anymatch / micromatch / readdirp (chokidar, Tailwind content
      // scanning); 4.x via vite, vitest and tinyglobby.
      dependents: ['anymatch', 'fdir', 'micromatch', 'readdirp', 'tinyglobby', 'vite', 'vitest'],
      flags: { dev: true },
      why: 'no picomatch release fixes it; build and test tooling matching globs from committed config, and every copy is dev-only',
    },
    {
      workspace: 'mobile',
      pkg: 'picomatch',
      advisory: ['GHSA-fc5q-39xc-vjpf'],
      vulnerableRange: '<= 4.0.7',
      // Expo CLI, metro-config and metro's file map / jest-util watcher
      // matching on the developer machine. Not flagged dev because expo
      // declares these as runtime dependencies, but none of it ships in the
      // app bundle.
      dependents: [
        '@expo/cli',
        '@expo/metro-config',
        'fdir',
        'jest-util',
        'micromatch',
        'tinyglobby',
        'vite',
        'vitest',
      ],
      why: 'no picomatch release fixes it; Expo, metro and jest tooling match globs from Expo itself and committed config at dev/build time',
    },
  ];

  // Unfixed advisories a workspace used to carry under a containment note and
  // has since shed. They must not come back: there is still no patched
  // release, so a new copy would need a fresh accepted-risk review.
  const SHED: Array<{ workspace: string; pkg: string; advisory: string[]; how: string }> = [
    {
      workspace: 'mobile',
      pkg: 'image-size',
      advisory: ['GHSA-5p2g-fcmc-qvqq', 'GHSA-w3rx-r6r6-pgpr'],
      how: 'the Expo SDK 57 upgrade moved metro past its image-size dependency',
    },
    {
      workspace: 'mobile',
      pkg: 'sprintf-js',
      advisory: ['GHSA-hp3w-g68c-fv3c'],
      how: 'the Expo SDK 57 upgrade dropped the jest / js-yaml 3 / argparse 1 chain that pulled it in',
    },
  ];

  for (const { workspace, pkg, advisory, how } of SHED) {
    it(`${workspace}: ${pkg} stays out of the tree (${advisory.join(', ')})`, () => {
      const entry = LOCKFILES.find((l) => l.name === workspace);
      expect(entry, `unknown workspace ${workspace}`).toBeDefined();
      const copies = Object.keys(lockPackages(entry!.lock)).filter(
        (key) => packageNameOf(key) === pkg,
      );
      expect(
        copies,
        `${workspace}: ${pkg} has no patched release (${advisory.join(', ')}) and was removed when ` +
          `${how}. Bringing it back needs a new accepted-risk note in CONTAINED.`,
      ).toEqual([]);
    });
  }

  for (const { workspace, pkg, advisory, vulnerableRange, dependents, flags, why } of CONTAINED) {
    const label = advisory.join(', ');

    it(`${workspace}: ${pkg} stays confined to ${dependents.join(', ')} (${label})`, () => {
      const entry = LOCKFILES.find((l) => l.name === workspace);
      expect(entry, `unknown workspace ${workspace}`).toBeDefined();
      const packages = lockPackages(entry!.lock);

      const actual = new Set<string>();
      for (const [key, meta] of Object.entries(packages)) {
        const declared = {
          ...(meta.dependencies ?? {}),
          ...(meta.optionalDependencies ?? {}),
          ...(meta.peerDependencies ?? {}),
        };
        if (declared[pkg]) actual.add(packageNameOf(key) || '<root>');
      }

      expect(
        [...actual].sort(),
        `${workspace}: ${pkg} has no published fix (${label}, vulnerable ${vulnerableRange}); ` +
          `carrying it is only justified while ${dependents.join(', ')} is its sole consumer. ` +
          `A new consumer means the accepted-risk note must be re-derived. Context: ${why}`,
      ).toEqual([...dependents].sort());
    });

    if (flags) {
      it(`${workspace}: every ${pkg} copy stays ${Object.keys(flags).join('/')} (${label})`, () => {
        const entry = LOCKFILES.find((l) => l.name === workspace);
        const packages = lockPackages(entry!.lock);
        let checked = 0;

        for (const [key, meta] of Object.entries(packages)) {
          if (packageNameOf(key) !== pkg || !meta.version) continue;
          checked++;
          for (const [flag, want] of Object.entries(flags)) {
            expect(
              meta[flag as 'dev' | 'optional'] === true,
              `${workspace}: ${key}@${meta.version} must stay "${flag}: ${want}" -- ` +
                `${pkg} carries the unfixed ${label}, and the risk assessment rests on it ` +
                `never entering the production graph`,
            ).toBe(true);
          }
        }

        expect(checked, `expected at least one ${pkg} entry in ${workspace}`).toBeGreaterThan(0);
      });
    }
  }

  /**
   * GHSA-mrhx-c7xc-m3w5 is patched only on zod 4.6.6. The server's own copy is
   * on 4.x and floored above, but three 3.x copies remain nested under parents
   * that import the 3.x API and declare 3.x-only ranges:
   *
   *   @langchain/core 0.3 (`^3.25.32`) and @langchain/openai 0.4 (`^3.22.4`),
   *     both pulled in by @browserbasehq/stagehand, plus the nested `openai`
   *   chromium-bidi (exactly `3.23.8`), optional, via puppeteer-core
   *
   * Forcing zod 4 under them breaks their schema code. None of it runs: the
   * server imports stagehand for types only, so neither langchain nor
   * puppeteer is ever loaded. This guard pins the set of packages that resolve
   * to a vulnerable copy, so a new consumer (or a runtime stagehand import
   * that makes these reachable) forces the note to be re-derived.
   */
  it('server: zod copies below 4.6.6 stay confined to stagehand internals (GHSA-mrhx-c7xc-m3w5)', () => {
    const packages = lockPackages(LOCKFILES.find((l) => l.name === 'server')!.lock);
    const consumers = new Set<string>();
    for (const [key, meta] of Object.entries(packages)) {
      const declared = {
        ...(meta.dependencies ?? {}),
        ...(meta.optionalDependencies ?? {}),
        ...(meta.peerDependencies ?? {}),
      };
      if (!declared.zod) continue;
      const resolved = resolveDependency(packages, key, 'zod');
      const version = resolved ? packages[resolved]?.version : undefined;
      if (version && compareSemver(version, '4.6.6') < 0) consumers.add(key);
    }
    expect(
      [...consumers].sort(),
      'a new package resolves to a zod copy below 4.6.6 (GHSA-mrhx-c7xc-m3w5, no 3.x fix); ' +
        'the accepted-risk note only covers stagehand-internal consumers the server never loads',
    ).toEqual(
      [
        'node_modules/@langchain/core',
        'node_modules/@langchain/openai',
        'node_modules/@langchain/openai/node_modules/openai',
        'node_modules/chromium-bidi',
      ].sort(),
    );

    const listed = spawnSync('git', ['grep', '-l', '@browserbasehq/stagehand', '--', '*.ts'], {
      cwd: here,
      encoding: 'utf8',
    });
    const runtimeLoad = /(\bfrom|\bimport\s*\(|\brequire\s*\()\s*['"]@browserbasehq\/stagehand/;
    const runtimeImports = listed.stdout
      .split('\n')
      .filter((f) => f && !/\.test\.ts$/.test(f))
      .filter((f) =>
        runtimeLoad.test(
          readFileSync(join(here, f), 'utf8').replace(
            /import\s+type\s[^;]*?from\s*['"][^'"]+['"]/g,
            '',
          ),
        ),
      );
    expect(
      runtimeImports,
      'the server now loads stagehand at runtime, which makes its zod 3.x copies reachable ' +
        '(GHSA-mrhx-c7xc-m3w5); re-assess before shipping',
    ).toEqual([]);
  });

  it('root: electron no longer pulls in extract-zip (GHSA-jmr9-qjv8-65gv, GHSA-7pqw-9j4j-h8q3)', () => {
    const packages = lockPackages(LOCKFILES.find((l) => l.name === 'root')!.lock);
    const copies = Object.keys(packages).filter((key) => packageNameOf(key) === 'extract-zip');
    expect(
      copies,
      'electron >= 41.10 unpacks its release archive with @electron-internal/extract-zip; a ' +
        'returning extract-zip copy carries the unfixed symlink advisories and needs a containment entry',
    ).toEqual([]);
  });

  /**
   * GHSA-fw47-9c62-h3vw (medium): for `hid` / `usb` checks made from an iframe,
   * `session.setPermissionCheckHandler` receives the top-level frame's origin.
   * Patched on 42.11.3, which is a major away from the desktop shell's 41.x.
   * The 42 major also moves macOS notifications to UNNotification, which needs
   * a properly signed app, and the default DMG is ad-hoc signed, so the bump
   * risks silently dropping desktop notifications and is not one to take
   * unreviewed.
   *
   * The advisory only reaches apps that install a permission *check* handler
   * with origin logic AND delegate `hid`/`usb` to an iframe. The shell installs
   * only a permission *request* handler (media), and the client never grants
   * `allow="hid"` / `allow="usb"`. These scans keep that true until the bump.
   */
  it('electron: hid/usb permission checks stay unreachable (GHSA-fw47-9c62-h3vw)', () => {
    const root = join(here, '..');
    const listSources = (dir: string, exts: RegExp): string[] => {
      const out = spawnSync('git', ['ls-files', '-z', dir], { cwd: root, encoding: 'utf8' });
      expect(out.status, `git ls-files ${dir} failed: ${out.stderr}`).toBe(0);
      return out.stdout
        .split('\0')
        .filter((f) => exts.test(f) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(f));
    };

    const shell = listSources('electron', /\.[cm]?[jt]s$/);
    expect(shell.length, 'expected electron/ sources').toBeGreaterThan(0);
    const shellHandlers =
      /setPermissionCheckHandler|setDevicePermissionHandler|select-hid-device|select-usb-device/;
    const shellHits = shell.filter((f) => shellHandlers.test(readFileSync(join(root, f), 'utf8')));
    expect(
      shellHits,
      'the desktop shell now handles hid/usb permission checks, which electron < 42.11.3 attributes ' +
        'to the wrong origin for iframes (GHSA-fw47-9c62-h3vw). Bump electron to >= 42.11.3 first.',
    ).toEqual([]);

    const client = listSources('client/src', /\.[jt]sx?$/);
    expect(client.length, 'expected client sources').toBeGreaterThan(0);
    const delegation = /\ballow\s*=\s*[{"'`][^\n]*\b(hid|usb)\b/;
    const clientHits = client.filter((f) => delegation.test(readFileSync(join(root, f), 'utf8')));
    expect(
      clientHits,
      'an iframe now delegates hid/usb, which electron < 42.11.3 checks against the top-level ' +
        'origin (GHSA-fw47-9c62-h3vw). Bump electron to >= 42.11.3 first.',
    ).toEqual([]);
  });

  /**
   * Six more Electron advisories fixed only on 42.x, deferred with the same
   * Electron 42 bump as GHSA-fw47-9c62-h3vw above. Each needs a shell feature
   * the desktop app does not use, so these scans fail the moment one appears:
   *
   *   GHSA-x562-297c-g43g  pointer lock attributed to the wrong frame (42.11.9)
   *   GHSA-997q-gvvc-jwmx  openExternal attributed to the wrong origin (42.11.3)
   *     Both only matter to a permission handler that decides by origin. The
   *     media handler never reads the requesting origin or URL.
   *   GHSA-2p8c-gr87-2676  SameSite skipped for windows opened from links (42.11.3)
   *     Every setWindowOpenHandler returns `deny` and opens http(s) externally.
   *   GHSA-98mx-cjp9-gchm  extension tabs.query leaks tab URLs (42.11.1)
   *     No extensions are loaded.
   *   GHSA-h3v5-h239-pg29  macOS off-screen rendering trusts GPU geometry (42.11.6)
   *   GHSA-3qxv-5xgr-q7w9  frame subscription trusts GPU geometry (42.11.6)
   *     No offscreen windows and no beginFrameSubscription.
   */
  it('electron: origin-sensitive permission, link-window, extension and OSR paths stay unreachable', () => {
    const root = join(here, '..');
    const out = spawnSync('git', ['ls-files', '-z', 'electron'], { cwd: root, encoding: 'utf8' });
    expect(out.status, `git ls-files electron failed: ${out.stderr}`).toBe(0);
    const shell = out.stdout
      .split('\0')
      .filter((f) => /\.[cm]?[jt]s$/.test(f) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(f));
    expect(shell.length, 'expected electron/ sources').toBeGreaterThan(0);
    const sources = shell.map((f) => [f, readFileSync(join(root, f), 'utf8')] as const);

    const preconditions: Array<{ pattern: RegExp; advisory: string }> = [
      {
        pattern: /requestingOrigin|requestingUrl|securityOrigin|embeddingOrigin/,
        advisory:
          'a permission handler now reads the requesting origin, which electron < 42.11.9 can ' +
          'misattribute for pointer lock and openExternal (GHSA-x562-297c-g43g, GHSA-997q-gvvc-jwmx)',
      },
      {
        pattern: /action\s*:\s*['"`]allow['"`]/,
        advisory:
          'a window-open handler now allows a child window, which electron < 42.11.3 opens ' +
          'without SameSite cookie restrictions (GHSA-2p8c-gr87-2676)',
      },
      {
        pattern: /loadExtension|\.extensions\b/,
        advisory:
          'the shell now loads extensions, whose tabs.query leaks tab URLs on electron < 42.11.1 ' +
          '(GHSA-98mx-cjp9-gchm)',
      },
      {
        pattern: /offscreen|beginFrameSubscription/,
        advisory:
          'the shell now uses off-screen rendering or frame subscription, which trust GPU frame ' +
          'geometry on electron < 42.11.6 (GHSA-h3v5-h239-pg29, GHSA-3qxv-5xgr-q7w9)',
      },
    ];
    for (const { pattern, advisory } of preconditions) {
      const hits = sources.filter(([, text]) => pattern.test(text)).map(([f]) => f);
      expect(hits, `${advisory}. Bump electron to >= 42.11.9 first.`).toEqual([]);
    }
  });

  /**
   * GHSA-866g-f22w-33x8 (low): uncontrolled resource consumption in
   * `createJsonResponseHandler`. The reachable sink parses responses from
   * configured, trusted LLM provider endpoints, not attacker-controlled hosts.
   *
   * FIXED via an upper-bounded override -- but the bound is the whole point, so
   * it gets its own guard rather than a bare FLOORS floor. Two facts pull
   * against each other:
   *
   *   1. The advisory is first patched at **3.0.28** on the 3.x line. The
   *      first-party `ai` / `@ai-sdk/*` family pins provider-utils to an *exact*
   *      version (3.0.23), so a plain re-resolve leaves 3.0.23 in place; the fix
   *      is reachable only through the server `@ai-sdk/provider-utils` override.
   *   2. From **3.0.31** onward the package intermittently declares a hard
   *      runtime dependency on `undici@^5.29.0` (present in 3.0.31-33, 3.0.35+;
   *      absent in 3.0.28-30 and, oddly, 3.0.34). undici 5.29.0 is the top of
   *      the 5.x line and is affected by three *unpatched-on-5.x* HIGH
   *      advisories -- GHSA-vxpw-j846-p89q (WebSocket fragment-count DoS),
   *      GHSA-vrm6-8vpv-qv8q (permessage-deflate memory exhaustion),
   *      GHSA-v9p9-hfj2-hcw8 (WebSocket unhandled exception) -- all first patched
   *      only on undici 6.x. So an open `^3.0.28` override would clear one LOW
   *      advisory and import three HIGH ones.
   *
   * The override is therefore bounded to the contiguous undici-free patched
   * window `>=3.0.28 <3.0.31` (resolves to 3.0.30). 3.0.34 is also undici-free
   * but is an island between undici-carrying releases, so the ceiling stays at
   * the clean run rather than reaching for it. The FLOORS entry above asserts
   * the >=3.0.28 patch; the guard below asserts the <3.0.31 ceiling AND that no
   * `undici` node exists in the server tree -- the two together are what keep
   * the fix from silently regressing into the undici-carrying line.
   *
   * The `pins exactly` assertion records the fact that makes the override
   * necessary in the first place: if the first-party family ever stops pinning
   * exactly, a plain bump becomes possible and the override can be revisited.
   *
   * Not asserted: that every consumer's *range* stays inside the advisory. It
   * does not, and should not be forced to -- the third-party
   * `ollama-ai-provider-v2` declares `^3.0.17`, which formally admits 3.1.0+.
   */
  it('server: @ai-sdk/provider-utils stays in the undici-free patched window (>=3.0.28 <3.0.31)', () => {
    const packages = lockPackages('./package-lock.json');

    const copies = Object.entries(packages).filter(
      ([key, meta]) => packageNameOf(key) === '@ai-sdk/provider-utils' && meta.version,
    );
    expect(
      copies.length,
      'expected at least one @ai-sdk/provider-utils copy in the server lockfile',
    ).toBeGreaterThan(0);
    for (const [key, meta] of copies) {
      expect(
        satisfies(meta.version as string, '>=3.0.28 <3.0.31'),
        `${key}@${meta.version} is outside the undici-free patched window >=3.0.28 <3.0.31 ` +
          `(>=3.0.28 clears GHSA-866g-f22w-33x8; <3.0.31 keeps the undici@5.x HIGH advisories ` +
          `GHSA-vxpw-j846-p89q / GHSA-vrm6-8vpv-qv8q / GHSA-v9p9-hfj2-hcw8 out of the tree)`,
      ).toBe(true);
    }

    // The upper bound only matters because the undici-carrying releases pull a
    // vulnerable transport in. Assert the outcome directly: no undici anywhere
    // in the server tree. If a re-resolve ever lands provider-utils on an
    // undici-carrying version this fails here as well as on the version window.
    const undici = Object.keys(packages).filter((k) => packageNameOf(k) === 'undici');
    expect(
      undici,
      'undici appeared in the server tree; @ai-sdk/provider-utils >=3.0.31 pulls undici@^5.29.0, ' +
        'which carries unpatched-on-5.x HIGH advisories. Keep the override below 3.0.31.',
    ).toEqual([]);
  });

  it('server: the first-party @ai-sdk family pins @ai-sdk/provider-utils exactly', () => {
    const packages = lockPackages('./package-lock.json');
    const ranged: string[] = [];
    let pinned = 0;

    for (const [key, meta] of Object.entries(packages)) {
      const name = packageNameOf(key);
      if (name !== 'ai' && !name.startsWith('@ai-sdk/')) continue;
      const spec = meta.dependencies?.['@ai-sdk/provider-utils'];
      if (!spec || NON_REGISTRY_SPEC.test(spec)) continue;
      if (/^\d+\.\d+\.\d+$/.test(spec)) pinned++;
      else ranged.push(`${name} -> ${spec}`);
    }

    expect(pinned, 'expected first-party @ai-sdk consumers in the server lockfile').toBeGreaterThan(
      0,
    );
    expect(
      ranged.sort(),
      'these first-party @ai-sdk packages no longer pin @ai-sdk/provider-utils exactly; an overrides ' +
        'entry may now be safe where it previously broke the stack at runtime',
    ).toEqual([]);
  });
});

/**
 * A dependency bump can quietly move the Node line out from under us: a new
 * major may raise `engines.node`, or narrow it with an upper bound, which
 * surfaces as an install-time engine failure under `engine-strict` or as a
 * runtime incompatibility on a deploy target long after the PR that moved it.
 * The lockfile records each dependency's `engines.node`, so the check is exact
 * rather than a spot audit of the packages someone thought to look at.
 *
 * The assertion is containment: every Node version the declared range admits
 * must satisfy the dependency, since we can ship or deploy on any of them.
 *
 * `server` must declare a range because it is the deployed runtime and carries
 * the `overrides` that force packages past their parents' declared ranges.
 */
/**
 * `<X.Y.Z` written by hand admits `X.Y.Z-0` once a range is reasoned about
 * prerelease-inclusively, while the `^`/`~`/`x` forms a dependency is far more
 * likely to publish desugar to an upper bound that stops at `<X.Y.Z-0`. Left
 * alone that mismatch makes `>=22.14.0 <23.0.0` look wider than `^22.12.0` and
 * reports a violation on a range that in fact covers us. Pinning the bound to
 * `-0` states the thing the manifest already means: `<23.0.0` excludes Node 23,
 * prereleases included.
 */
function excludeBoundaryPrereleases(range: string): string {
  return range.replace(/<(?!=)\s*(\d+\.\d+\.\d+)(?![-+\w.])/g, '<$1-0');
}

/**
 * Does every Node version we claim to support satisfy `required`?
 *
 * Containment, not a floor probe: a dependency range with an upper bound (say
 * `>=20 <22.16`) accepts our lowest supported Node and still rejects versions
 * further up our own range, so testing the floor alone passes a dependency we
 * would break on after a routine Node patch upgrade.
 */
function declaredRangeCoveredBy(declared: string, required: string): boolean {
  return subset(excludeBoundaryPrereleases(declared), required, { includePrerelease: true });
}

describe('declared Node engines cover every dependency', () => {
  const MUST_DECLARE_ENGINES: ReadonlyArray<(typeof LOCKFILES)[number]['name']> = ['server'];

  for (const name of MUST_DECLARE_ENGINES) {
    it(`${name}: declares an engines.node range`, () => {
      const entry = LOCKFILES.find((l) => l.name === name);
      expect(entry, `unknown manifest ${name}`).toBeDefined();
      const declared = readJson(entry!.manifest).engines?.node as string | undefined;
      expect(
        declared,
        `${name}/package.json must declare "engines.node" so the supported Node line is ` +
          `machine-checked against what its dependencies require`,
      ).toBeTruthy();
    });
  }

  for (const { name, lock, manifest } of LOCKFILES) {
    it(`${name}: every supported Node version satisfies every dependency's engines.node`, () => {
      const declared = readJson(manifest).engines?.node as string | undefined;
      if (!declared) return; // covered by MUST_DECLARE_ENGINES for the surfaces that need it

      expect(
        () => minVersion(declared),
        `${name}: "${declared}" is not a parseable range`,
      ).not.toThrow();

      const violations: string[] = [];
      let checked = 0;
      for (const [key, meta] of Object.entries(lockPackages(lock))) {
        const required = (meta as { engines?: { node?: string } }).engines?.node;
        if (!required) continue;
        checked++;
        // A malformed range from a published package must not silently pass.
        let covered: boolean;
        try {
          covered = declaredRangeCoveredBy(declared, required);
        } catch {
          violations.push(`${key} declares an unparseable engines.node "${required}"`);
          continue;
        }
        if (!covered) violations.push(`${key} requires node "${required}"`);
      }

      expect(checked, `expected ${name} lockfile entries to record engines.node`).toBeGreaterThan(
        0,
      );
      expect(
        violations,
        `${name}: "${declared}" admits Node versions these dependencies reject. Either narrow ` +
          `engines.node across the repo (package.json, .nvmrc, Dockerfiles, CI node-version) ` +
          `or pick dependency versions that cover the whole declared line.`,
      ).toEqual([]);
    });
  }

  // The containment semantics above are the entire point of the guard, so pin
  // them directly rather than inferring them from whatever the tree resolves to
  // today -- a lockfile that happens to hold no upper-bounded range would let a
  // floor-only regression sit here undetected.
  describe('range containment semantics', () => {
    const DECLARED = '>=22.14.0 <23.0.0';

    it.each([
      ['>=20.0.0', true, 'an open lower bound above our floor'],
      ['^20.19.0 || >=22.12.0', true, 'a union whose upper arm is open'],
      ['^20.19.0 || ^22.12.0 || >=24.0.0', true, 'a union arm that brackets our whole range'],
      ['20.x || 22.x || 23.x || 24.x', true, 'x-ranges covering our major'],
      ['>=22.14.0 <23.0.0', true, 'the identical range'],
      ['>=20 <22.16', false, 'an upper bound inside our range'],
      ['>=24.0.0', false, 'a floor above our whole range'],
      ['^20.0.0', false, 'a major we do not run'],
      ['>=22.20.0', false, 'a floor above ours but inside our range'],
    ])('%s -> %s (%s)', (required, expected) => {
      expect(declaredRangeCoveredBy(DECLARED, required as string)).toBe(expected);
    });
  });
});

/**
 * Structural guard against the hand-edited-lockfile failure mode.
 *
 * The audit fix uncovered a lock entry that a previous automated bump had
 * edited in place: `mobile` recorded
 * `node_modules/markdown-it/node_modules/linkify-it` at version 5.0.1 (with
 * 5.0.1's tarball + integrity) while markdown-it@10 declares `linkify-it:
 * ^2.0.0`, and the entry still carried linkify-it 2.x's dependency block
 * (`uc.micro: ^1.0.1`, where real 5.0.1 needs `^2.0.0`). The version string had
 * been rewritten without re-resolving the graph, so the lockfile no longer
 * described an installable tree.
 *
 * A resolved version may legitimately fall outside a parent's declared range,
 * but only when an `overrides` entry deliberately forces it. Anything else is
 * drift, and that is exactly what this asserts.
 */
describe('lockfile coherence (no hand-edited version strings)', () => {
  /** Top-level `overrides` keys, with any `name@range` suffix stripped. */
  function overriddenPackages(manifestPath: string): Set<string> {
    const overrides = (readJson(manifestPath).overrides ?? {}) as Record<string, unknown>;
    return new Set(
      Object.keys(overrides).map((key) => {
        const at = key.lastIndexOf('@');
        return at > 0 ? key.slice(0, at) : key;
      }),
    );
  }

  for (const { name, lock, manifest } of LOCKFILES) {
    it(`${name}: every resolved version satisfies its parent's range or is overridden`, () => {
      const packages = lockPackages(lock);
      const overridden = overriddenPackages(manifest);
      const violations: string[] = [];

      for (const [key, entry] of Object.entries(packages)) {
        if (entry.link) continue;
        const declared = { ...entry.dependencies, ...entry.optionalDependencies };
        for (const [dep, range] of Object.entries(declared)) {
          // Aliases and non-registry specifiers carry no comparable range.
          if (NON_REGISTRY_SPEC.test(range)) continue;
          if (overridden.has(dep)) continue;
          const target = resolveDependency(packages, key, dep);
          const version = target ? packages[target]?.version : undefined;
          if (!version) continue;
          if (!satisfies(version, range)) {
            violations.push(`${key || '(root)'} wants ${dep}@${range} but resolved ${version}`);
          }
        }
      }

      expect(violations, `${name}/package-lock.json is incoherent`).toEqual([]);
    });
  }
});
