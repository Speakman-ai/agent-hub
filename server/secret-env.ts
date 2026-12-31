/**
 * Which values in an environment are secret, and taking them out of output.
 * Leaf module: the runner agent bundles it.
 */
import { createSecretRedactor } from './deploy/secret-redaction.js';

const SECRET_NAME =
  /token|secret|passw|passphrase|passcode|credential|api_?key|_key$|private_?key|(^|_)(auth|pass|pat|dsn|cookie)$|webhook_url$/i;
/** Names that match above and hold a place or a label. */
const NOT_SECRET_NAME =
  /_(path|file|dir|sock|uri|endpoint|name|id|ttl|count)$|(?<!webhook)_url$|^GOOGLE_APPLICATION_CREDENTIALS$/i;

/**
 * Shorter values are left alone: `test` or `1` as a password would take ordinary
 * words out of the output that failure detection reads.
 */
const MIN_LENGTH = 8;
const MIN_DECLARED_LENGTH = 6;

/** `postgres`, `changeme`: more likely a word of the log than a secret in it. */
const isPlainWord = (value: string): boolean => value.length < 16 && /^[A-Za-z]+$/.test(value);

export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name) && !NOT_SECRET_NAME.test(name);
}

const AUTHORIZATION = /\b(?:basic|bearer)\s+([\w+/=.~-]+)/gi;

function urlPasswords(value: string): string[] {
  const found: string[] = [];
  for (const m of value.matchAll(/:\/\/[^\s/:@]*:([^\s/@]+)@/g)) {
    found.push(m[1]!);
    try {
      found.push(decodeURIComponent(m[1]!));
    } catch {
      // Not encoded. The value as it stands is in the list.
    }
  }
  return found;
}

/**
 * The secrets in `env`, judged by name. `declared` lists names somebody marked as
 * secret, which count whatever they are called. A value of several lines is
 * returned line by line, because output is masked one line at a time.
 */
export function secretValuesFromEnv(
  env: NodeJS.ProcessEnv,
  declared: ReadonlySet<string> = new Set(),
): string[] {
  const values = new Set<string>();
  const add = (value: string, isDeclared: boolean): void => {
    const lines = value.split(/\r?\n/).map((line) => line.trim());
    const min = isDeclared && lines.length === 1 ? MIN_DECLARED_LENGTH : MIN_LENGTH;
    for (const line of lines) {
      if (line.length >= min && (isDeclared || !isPlainWord(line))) values.add(line);
    }
  };
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    const isDeclared = declared.has(name);
    if (isDeclared || isSecretName(name)) add(value, isDeclared);
    // These are secrets whatever the variable is called.
    for (const password of urlPasswords(value)) add(password, false);
    for (const m of value.matchAll(AUTHORIZATION)) add(m[1]!, true);
  }
  return [...values];
}

export type Redact = (text: string) => string;

export function envRedactor(env: NodeJS.ProcessEnv, declared?: ReadonlySet<string>): Redact {
  return createSecretRedactor(secretValuesFromEnv(env, declared));
}

/**
 * Masks output that arrives in pieces. The end of a piece is held back while it
 * could be the start of a secret, so call `flush` when the output is over.
 */
export function createStreamRedactor(values: readonly string[]): {
  push(text: string): string;
  flush(): string;
} {
  const redact = createSecretRedactor(values);
  const longest = values.reduce((n, v) => Math.max(n, v.length), 0);
  let held = '';
  const heldFrom = (text: string): number => {
    for (let at = Math.max(0, text.length - longest + 1); at < text.length; at++) {
      const end = text.slice(at);
      if (values.some((v) => v.length > end.length && v.startsWith(end))) return at;
    }
    return text.length;
  };
  return {
    push(text) {
      const masked = redact(held + text);
      const at = heldFrom(masked);
      held = masked.slice(at);
      return masked.slice(0, at);
    },
    flush() {
      const rest = held;
      held = '';
      return rest;
    },
  };
}

/** `write` with the secrets masked, per stream. Call `end` when the output is over. */
export function maskedOutput(
  values: readonly string[],
  write: (stream: 'stdout' | 'stderr', data: string) => void,
): { write: (stream: 'stdout' | 'stderr', data: string) => void; end: () => void } {
  if (values.length === 0) return { write, end: () => {} };
  const streams = {
    stdout: createStreamRedactor(values),
    stderr: createStreamRedactor(values),
  };
  return {
    write(stream, data) {
      const text = streams[stream].push(data);
      if (text) write(stream, text);
    },
    end() {
      for (const stream of ['stdout', 'stderr'] as const) {
        const text = streams[stream].flush();
        if (text) write(stream, text);
      }
    },
  };
}

/**
 * How the command that starts a job container begins. Runner agents and Hubs of
 * earlier releases put it, values included, in the error of a failed start.
 */
export const CONTAINER_START_COMMAND = 'docker run -d --privileged';
const VARIABLE = / -e ([A-Za-z_]\w*)=/g;
const COMMAND_END =
  / (?:--init )?\S+ (?:timeout -s KILL \d+ )?\/usr\/local\/bin\/runner-entrypoint\.sh/;

/**
 * Take the values of all variables out of container start commands in `text`.
 * `onValue` is told each value that is there in full. The text is often cut off in
 * the middle of a value; that one is removed up to the end of its line.
 */
export function maskStartCommandValues(
  text: string,
  onValue: (name: string, value: string) => void = () => {},
): string {
  if (!text.includes(CONTAINER_START_COMMAND)) return text;
  const [before, ...commands] = text.split(CONTAINER_START_COMMAND);
  return [before, ...commands.map((c) => maskOneCommand(c, onValue))].join(CONTAINER_START_COMMAND);
}

function maskOneCommand(command: string, onValue: (name: string, value: string) => void): string {
  const commandEnd = COMMAND_END.exec(command)?.index;
  const variables = [...command.slice(0, commandEnd).matchAll(VARIABLE)];
  let out = '';
  let copied = 0;
  variables.forEach((m, i) => {
    const start = m.index + m[0].length;
    const next = variables[i + 1]?.index ?? commandEnd;
    let end = next;
    if (end === undefined) {
      const rest = command.slice(start);
      const key = /^-----BEGIN [\s\S]*?(?:-----END [^\n]*|$)/.exec(rest);
      const line = rest.indexOf('\n');
      end = start + (key ? key[0].length : line < 0 ? rest.length : line);
    }
    const value = command.slice(start, end);
    if (next !== undefined) onValue(m[1]!, value);
    out += command.slice(copied, start) + (value && '***');
    copied = end;
  });
  return out + command.slice(copied);
}
