/** Taking the passwords of QA test accounts out of text. Leaf module. */

/**
 * Replace every occurrence of a substituted secret with `***`. Short
 * passwords are redacted too, even though that can mangle unrelated text in
 * the observation: a garbled observation is better than a leaked password.
 */
export function redactQaSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
    if (s) out = out.split(s).join('***');
  }
  return out;
}

/** `redactQaSecrets` for every string in a JSON-like value. */
export function redactQaSecretsDeep<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === 'string') return redactQaSecrets(value, secrets) as T;
  if (Array.isArray(value)) return value.map((v) => redactQaSecretsDeep(v, secrets)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactQaSecretsDeep(v, secrets);
    }
    return out as T;
  }
  return value;
}
