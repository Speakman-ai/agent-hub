/**
 * What is known about each Docker image the workflows build, for the static check
 * (release-images.test.ts) and for the Finalize job that really builds the smaller
 * ones (build-changed-images.ts). A workflow image missing here fails the first.
 */
import type { ImageCheck } from './image-build-inputs.js';

/** What the Finalize job builds after a change to a file the image uses. */
export type FinalizeBuild =
  | 'whole'
  | {
      /** Files that say how the image is built: after a change to one, all of it. */
      wholeFor: string[];
      /** After any other change: one stage, or nothing and why. */
      otherwise: { stage: string } | { leftOut: string };
    };

export const RELEASE_IMAGES: Record<string, ImageCheck & { finalizeBuild: FinalizeBuild }> = {
  'server/Dockerfile': {
    programs: [
      'client/src/main.tsx',
      'client/vite.config.ts',
      'scripts/check-native-modules.mjs',
      'server/docker/install-chromedriver.sh',
      'server/docker/install-muse.sh',
      'server/index.ts',
      'server/scripts/prune-onnxruntime.mjs',
    ],
    generated: ['/usr/local/bin/gitleaks'],
    finalizeBuild: {
      wholeFor: [
        '.dockerignore',
        'scripts/check-native-modules.mjs',
        'server/Dockerfile',
        'server/docker/install-chromedriver.sh',
        'server/docker/install-muse.sh',
        'server/scripts/prune-onnxruntime.mjs',
      ],
      otherwise: {
        leftOut: 'nearly every change touches it and it takes over 5 minutes',
      },
    },
  },
  'server/finalize/runner/Dockerfile': {
    programs: ['server/finalize/runner-agent-cli.ts', 'server/finalize/runner/entrypoint.sh'],
    notNeeded: {
      'server/git-exec-helper.mjs': 'only the Hub turns the git helper on (enableGitHelper)',
    },
    // The stage takes about 40 seconds, the whole image over 4 minutes.
    finalizeBuild: {
      wholeFor: [
        'server/docker/install-chromedriver.sh',
        'server/finalize/runner/Dockerfile',
        'server/finalize/runner/entrypoint.sh',
      ],
      // About 40 seconds, where the whole image takes over 4 minutes.
      otherwise: { stage: 'runner-agent-build' },
    },
  },
  'server/desktop/image/Dockerfile': {
    programs: [
      'server/desktop/control-daemon.ts',
      'server/desktop/image/entrypoint.sh',
      'server/desktop/image/install-desktop.sh',
    ],
    finalizeBuild: 'whole',
  },
  'ops/edge/Dockerfile': {
    programs: ['server/visit-counter/counter-main.ts'],
    generated: ['/usr/bin/caddy'],
    finalizeBuild: 'whole',
  },
  'ops/mail-relay/Dockerfile': {
    programs: ['server/mail-relay/relay-main.ts'],
    finalizeBuild: 'whole',
  },
};
