/**
 * Reuses Docker layers between environments, which otherwise start with an
 * empty inner Docker and rebuild every image.
 *
 *   1. Before `compose build`, one archive is downloaded and unpacked.
 *   2. The build runs with an override that adds it as `cache_from`. If that
 *      fails, the plain build runs instead.
 *   3. Once the environment is ready, its layers are exported and uploaded in
 *      the background, replacing the archive.
 *
 * There is one archive per org and project, in the bucket behind the ci.yaml
 * `cache:` feature (environment-layer-cache-store.ts). Every branch of a project
 * reads and writes it: a branch can put layers in it that another branch then
 * uses, the same trust as the CI cache. Projects never share one.
 *
 * The export goes to an empty directory, so an archive only ever holds the
 * layers of one build and does not grow. An upload replaces the object as a
 * whole: when several environments save at once the last one wins. Blobs are
 * checked against their digests before use.
 *
 * Secrets: a service whose build is given one is not saved (see
 * environment-layer-cache-script.ts), and the export builds a fresh copy of the
 * commit, never the checkout, which the running app may have written to. A
 * service whose build reads local files outside that copy is not saved either.
 *
 * Exporting needs BuildKit on the containerd image store, which the runner
 * entrypoint turns on for {@link CONTAINERD_IMAGE_STORE_ENV}. With an image that
 * does not know the variable everything here is skipped.
 *
 * Restoring is limited by the disk: runners have gp3's baseline of 125 MB/s, and
 * the Docker daemon writes the layers it uses once more. So the archive is
 * unpacked in memory when enough is free, and an upload is streamed.
 *
 * All files and mounts are the container's own and go away with it.
 * Nothing here can fail a boot, and nothing is a reason to delay a teardown.
 * Part of the runner-agent bundle: no Hub imports.
 */
import { LAYER_CACHE_OVERRIDE_SCRIPT } from './environment-layer-cache-script.js';
import type { EnvironmentExec } from './runner-environment-common.js';

/** Present on a spec when the Hub has somewhere to keep layers. */
export interface EnvironmentLayerCacheSpec {
  /** Presigned download, null when nothing has been saved yet. */
  restoreUrl: string | null;
}

/** Container env that asks the runner entrypoint for the containerd image store. */
export const CONTAINERD_IMAGE_STORE_ENV = { AGENT_HUB_RUNNER_IMAGE_STORE: 'containerd' };

/** Inside the container. */
const DEFAULT_DIR = '/tmp/agent-hub-layer-cache';
const SCRIPT_TAG = 'AGENT_HUB_LAYER_CACHE_EOF';

/** Printed by the restore step when the build can use saved layers. */
export const LAYERS_RESTORED = '[layer cache] restored';

/** A slower download than this is abandoned: rebuilding would be about as fast. */
export const RESTORE_MAX_SECONDS = 120;
const RESTORE_CHECK_SECONDS = 60;
export const RESTORE_DEADLINE_MS = (RESTORE_MAX_SECONDS + RESTORE_CHECK_SECONDS + 30) * 1000;

/** S3's limit for one PUT. */
const MAX_ARCHIVE_MIB = 5 * 1024;
/** Room for the largest export, with enough left for the app. */
const SAVE_MIN_FREE_MIB = 10 * 1024;
/** Memory that must be free to unpack the archive there. */
const RESTORE_IN_MEMORY_MIN_MIB = 8 * 1024;
const SAVE_BUILD_SECONDS = 10 * 60;
const SAVE_UPLOAD_SECONDS = 10 * 60;
const SAVE_DEADLINE_MS = (SAVE_BUILD_SECONDS + SAVE_UPLOAD_SECONDS + 5 * 60) * 1000;

const HAS_CONTAINERD_STORE = `docker info -f '{{.DriverStatus}}' 2>/dev/null | grep -q io.containerd.snapshotter`;

const say = (text: string): string => `echo "[layer cache] ${text}"`;

/**
 * Sets up the directory and unpacks the archive. Always exits 0, and prints
 * {@link LAYERS_RESTORED} only when a complete, verified copy is in place.
 */
export function buildLayerCacheRestoreCommand(dir = DEFAULT_DIR): string {
  return `set +e
rm -rf ${dir}; mkdir -p -m 700 ${dir}; mkdir ${dir}/saved
if ! ${HAS_CONTAINERD_STORE}; then
  ${say('this runner image cannot export layers; building without it')}
  exit 0
fi
cat > ${dir}/override.cjs <<'${SCRIPT_TAG}'
${LAYER_CACHE_OVERRIDE_SCRIPT}${SCRIPT_TAG}
git rev-parse HEAD > ${dir}/head
stat -c %a .git/refs | tail -c 4 > ${dir}/dir-mode
if [ -z "\${AH_LAYER_CACHE_URL:-}" ]; then
  ${say('nothing saved for this project yet')}
  exit 0
fi
started=$SECONDS
free=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo)
if [ "\${free:-0}" -ge ${RESTORE_IN_MEMORY_MIN_MIB} ]; then
  sudo -n mount -t tmpfs -o size=${MAX_ARCHIVE_MIB}m,mode=0700,uid=$(id -u) tmpfs ${dir}/saved 2>/dev/null
fi
drop() { sudo -n umount ${dir}/saved 2>/dev/null; rm -rf ${dir}/saved; }
if ! curl -fsS --connect-timeout 10 --max-time ${RESTORE_MAX_SECONDS} --speed-limit 5242880 --speed-time 15 "$AH_LAYER_CACHE_URL" | tar -x -C ${dir}/saved; then
  drop
  ${say('download failed or was too slow; building without it')}
  exit 0
fi
if ! (cd ${dir}/saved/blobs/sha256 && [ -s ../../index.json ] &&
  ls | awk '{print $1 "  " $1}' | timeout ${RESTORE_CHECK_SECONDS} sha256sum -c --status); then
  drop
  ${say('the saved layers are damaged; building without them')}
  exit 0
fi
touch ${dir}/restored
echo "${LAYERS_RESTORED} $(du -sm ${dir}/saved | cut -f1) MiB in $((SECONDS - started))s"
`;
}

/** `compose build` from the restored layers, or without them when there are none or it fails. */
export function buildLayerCachedBuildCommand(dir = DEFAULT_DIR): string {
  return `set +e
if [ -f ${dir}/restored ] && docker compose config --format json | node ${dir}/override.cjs from ${dir}/saved ${dir}/from.yml; then
  COMPOSE_FILE="$COMPOSE_FILE:${dir}/from.yml" docker compose build && exit 0
  ${say('the build with saved layers failed; building without them')}
fi
docker compose build`;
}

/**
 * Exits 0 when two exports hold the same: the same blobs, and the same cache
 * manifest under each service's tag. A service can be renamed or added without
 * changing a blob, and a build only imports a tag the index has. The rest of
 * index.json is ignored: the order is that of the exports finishing. Anything
 * unreadable makes it exit non-zero. No single quotes, it is passed in them.
 */
const SAME_EXPORT_SCRIPT = `
const fs = require("node:fs");
const contents = (dir) => {
  const tags = JSON.parse(fs.readFileSync(dir + "/index.json", "utf8"))
    .manifests.map((m) => [(m.annotations || {})["org.opencontainers.image.ref.name"], m.digest])
    .filter(([tag]) => tag);
  if (!tags.length || !tags.every(([, digest]) => digest)) throw new Error("no usable index");
  return JSON.stringify([tags.sort(), fs.readdirSync(dir + "/blobs/sha256").sort()]);
};
const [a, b] = process.argv.slice(1);
process.exit(contents(a) === contents(b) ? 0 : 1);
`;

/**
 * Export the layers of the running stack's images and upload them. They are all
 * still in BuildKit's own cache or in the restored archive, so nothing is
 * rebuilt. Always exits 0.
 */
export function buildLayerCacheSaveCommand(dir = DEFAULT_DIR): string {
  const giveUp = (why: string): string => `{ ${say(`${why}; not saved`)}; exit 0; }`;
  return `set +e
[ -f ${dir}/override.cjs ] || exit 0
exec 9> ${dir}/lock; flock -n 9 || exit 0
cleanup() {
  sudo -n umount ${dir}/saved 2>/dev/null
  rm -rf ${dir}/saved ${dir}/restored ${dir}/new ${dir}/src ${dir}/index ${dir}/bake.json
}
trap cleanup EXIT
started=$SECONDS
free=$(df --output=avail -BM ${dir} | tail -1 | tr -dc 0-9)
[ "\${free:-0}" -ge ${SAVE_MIN_FREE_MIB} ] || ${giveUp('too little disk space')}
mkdir ${dir}/src
# File modes are part of BuildKit's cache keys, so the copy needs the checkout's.
mode=$(cat ${dir}/dir-mode)
umask "$(printf %03o $((0777 ^ 0\${mode:-755})))"
export GIT_INDEX_FILE=${dir}/index
git read-tree "$(cat ${dir}/head)" && git checkout-index -a --prefix=${dir}/src/ || ${giveUp('could not copy the commit')}
unset GIT_INDEX_FILE
cd ${dir}/src
services=$(docker compose config --format json | node ${dir}/override.cjs to ${dir}/new ${dir}/to.yml) || ${giveUp('no image qualifies')}
files="$COMPOSE_FILE:${dir}/to.yml"
[ ! -f ${dir}/from.yml ] || files="$files:${dir}/from.yml"
COMPOSE_FILE="$files" docker compose build --print $services > ${dir}/bake.json || ${giveUp('could not read the build')}
if ! timeout ${SAVE_BUILD_SECONDS} docker buildx bake --progress plain -f ${dir}/bake.json --allow=fs.read=${dir} --allow=fs.write=${dir} --set '*.output=type=cacheonly' > ${dir}/save.log 2>&1; then
  tail -n 5 ${dir}/save.log
  ${giveUp('the export failed')}
fi
if grep -qE '^#[0-9]+ [0-9]+\\.[0-9]+ ' ${dir}/save.log; then
  ${say('some layers were not in the build cache and were built again')}
fi
if [ -f ${dir}/restored ] && node -e '${SAME_EXPORT_SCRIPT}' ${dir}/new ${dir}/saved 2>/dev/null; then
  ${say('layers are unchanged')}
  exit 0
fi
size=$(du -sm ${dir}/new | cut -f1)
[ "$size" -lt ${MAX_ARCHIVE_MIB} ] || ${giveUp('$size MiB is over the upload limit')}
pack() { nice -n 19 tar -cf - -C ${dir}/new index.json oci-layout blobs; }
# S3 needs the length up front.
bytes=$(pack | wc -c) || ${giveUp('could not read the export')}
code=$(pack | curl -sS --connect-timeout 20 --max-time ${SAVE_UPLOAD_SECONDS} --speed-limit 1048576 --speed-time 60 -X PUT -H 'Content-Type: application/octet-stream' -H "Content-Length: $bytes" -H 'Transfer-Encoding:' -H 'Expect:' -T - -o /dev/null -w '%{http_code}' "$AH_LAYER_CACHE_URL")
case "$code" in
  2??) ${say('saved $size MiB in $((SECONDS - started))s')} ;;
  *) ${say('upload failed (HTTP $code); not saved')} ;;
esac
exit 0`;
}

/** Env for the commands above: which variables hold secrets, and the presigned URL. */
export function layerCacheEnv(
  secrets: Record<string, string>,
  url?: string | null,
): Record<string, string> {
  return {
    AH_LAYER_CACHE_SECRETS: Object.keys(secrets).join(','),
    ...(url ? { AH_LAYER_CACHE_URL: url } : {}),
  };
}

/**
 * Save the layers of a ready environment. Never rejects. Aborting `signal`
 * returns at once; what still runs in the container ends with it.
 */
export async function saveEnvironmentLayers(args: {
  exec: EnvironmentExec;
  /** What the environment's compose commands run with. */
  env: Record<string, string>;
  /** The project's secrets, as given to the environment. */
  secrets: Record<string, string>;
  /** Presigned upload. */
  url: string;
  phase: number;
  log: (line: string) => void;
  signal: AbortSignal;
}): Promise<void> {
  try {
    const res = await args.exec(buildLayerCacheSaveCommand(), {
      env: { ...args.env, ...layerCacheEnv(args.secrets, args.url) },
      phase: args.phase,
      deadlineMs: SAVE_DEADLINE_MS,
      signal: args.signal,
    });
    if (!args.signal.aborted && res.exitCode !== 0) args.log('[layer cache] not saved');
  } catch (err) {
    if (args.signal.aborted) return;
    args.log(`[layer cache] not saved: ${err instanceof Error ? err.message : String(err)}`);
  }
}
