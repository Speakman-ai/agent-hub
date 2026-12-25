/**
 * Writes the compose override that points builds at the layer cache. Plain
 * CommonJS kept as a string, because it runs in the environment container.
 *
 * Usage: `docker compose config --format json | node override.cjs from|to <dir> <out>`
 *   - `from`: import what `<dir>` holds for each service
 *   - `to`: export every service's layers into `<dir>`; prints their names
 * Exits 3 when no service qualifies.
 *
 * All services share one directory, each under its own tag, so layers they have
 * in common are stored once.
 *
 * Build arguments end up in the image history and in cached layers, and a
 * mounted secret can be copied into one. So a service is left out when its
 * build is given any project secret (by name or by value), a secret or SSH
 * mount, or another service that is left out. AH_LAYER_CACHE_SECRETS names the
 * environment variables that hold secrets. Values are never printed.
 *
 * An export runs in a clean copy of the commit. A service that reads local files
 * from anywhere else (an absolute path, a symlink out of the copy) is left out
 * too: the running app may have written secrets there.
 */
export const LAYER_CACHE_OVERRIDE_SCRIPT = String.raw`'use strict';
const fs = require('node:fs');
const path = require('node:path');
const [mode, dir, out] = process.argv.slice(2);
const services = JSON.parse(fs.readFileSync(0, 'utf8')).services || {};
const secretNames = (process.env.AH_LAYER_CACHE_SECRETS || '').split(',').filter(Boolean);
const secretValues = secretNames.map((n) => (process.env[n] || '').trim()).filter(Boolean);

// Any occurrence counts, however short the secret: a needless match only costs
// the cache. Compose itself puts the project directory in front of paths.
const projectDir = process.cwd();
const isSecret = (text) => {
  const given = text.startsWith(projectDir + '/') ? text.slice(projectDir.length) : text;
  return secretValues.some((s) => given.includes(s));
};
const holdsSecret = (value) => {
  if (value === null || value === undefined) return false;
  if (typeof value !== 'object') return isSecret(String(value));
  return Object.entries(value).some(([key, v]) => holdsSecret(v) || isSecret(key));
};
const size = (list) => (list ? Object.keys(list).length : 0);

const inCommit = (file) => {
  try {
    const rel = path.relative(fs.realpathSync(projectDir), fs.realpathSync(file));
    return rel !== '..' && !rel.startsWith('../');
  } catch {
    return false;
  }
};
// Compose prints local paths as absolute ones. Anything unknown counts as local.
const isRemote = (source) => /^(docker-image|https?|git|ssh):\/\/|^git@/.test(source);
const readsOutside = (build) => {
  const context = String(build.context || projectDir);
  const dockerfile = String(build.dockerfile || 'Dockerfile');
  if (isRemote(context)) {
    if (!build.dockerfile_inline && path.isAbsolute(dockerfile)) return true;
  } else {
    if (!inCommit(context)) return true;
    if (!build.dockerfile_inline && !inCommit(path.resolve(context, dockerfile))) return true;
  }
  return Object.values(build.additional_contexts || {})
    .map(String)
    .some((c) => !c.startsWith('service:') && !isRemote(c) && !inCommit(c));
};

const unsafe = new Map();
for (const [name, { build }] of Object.entries(services)) {
  if (!build) continue;
  const args = build.args || {};
  unsafe.set(
    name,
    size(build.secrets) > 0 ||
      size(build.ssh) > 0 ||
      Object.keys(args).some((arg) => secretNames.includes(arg)) ||
      holdsSecret(build) ||
      (mode === 'to' && readsOutside(build)),
  );
}
for (let changed = true; changed; ) {
  changed = false;
  for (const [name, bad] of unsafe) {
    if (bad) continue;
    const contexts = Object.values(services[name].build.additional_contexts || {}).map(String);
    if (contexts.some((c) => c.startsWith('service:') && unsafe.get(c.slice(8)) !== false)) {
      unsafe.set(name, true);
      changed = true;
    }
  }
}

let saved = null;
if (mode === 'from') {
  const index = JSON.parse(fs.readFileSync(dir + '/index.json', 'utf8'));
  saved = new Set(
    index.manifests.map((m) => (m.annotations || {})['org.opencontainers.image.ref.name']),
  );
}
const names = [];
for (const [name, bad] of unsafe) {
  if (bad) {
    if (mode === 'to') {
      console.error('[layer cache] ' + name + ' is not saved: its build is given a secret or reads files outside the commit');
    }
  } else if (!services[name].build.no_cache && (!saved || saved.has(name))) {
    names.push(name);
  }
}
if (!names.length) process.exit(3);

// !override: the project's own cache_to must not run a second time.
const entry = (name) =>
  mode === 'from'
    ? 'cache_from: [' + JSON.stringify('type=local,src=' + dir + ',tag=' + name) + ']'
    : 'cache_to: !override [' +
      JSON.stringify('type=local,dest=' + dir + ',mode=max,compression=zstd,tag=' + name) + ']';
fs.writeFileSync(
  out,
  'services:\n' +
    names.map((n) => '  ' + JSON.stringify(n) + ':\n    build:\n      ' + entry(n) + '\n').join(''),
);
if (mode === 'to') console.log(names.join('\n'));
`;
