/**
 * Second, independent check of a Terraform file before Trivy reads it:
 * HashiCorp's own HCL parser (hashicorp/hcl v2, the parser Trivy uses,
 * compiled to WebAssembly in @cdktf/hcl2json) reads the file, and every
 * `module` block's `source` must be a local `./` or `../` path. The rewrite in
 * `hcl-module-sources.ts` uses a hand-written lexer; a gap in it would make
 * the two disagree, and that disagreement fails the scan instead of reaching
 * Trivy's module getters. A file the parser rejects fails too.
 */

type Hcl2Json = typeof import('@cdktf/hcl2json');

let loaded: Promise<Hcl2Json> | null = null;

/** The package starts its WebAssembly runtime on import, so load it on first use only. */
function hcl2json(): Promise<Hcl2Json> {
  loaded ??= import('@cdktf/hcl2json');
  return loaded;
}

export type HclCheckResult = { ok: true } | { ok: false; message: string };

/** Block bodies under a block-type key: label maps nest until arrays of bodies. */
function bodiesOf(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) {
    return value.filter(
      (v): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v),
    );
  }
  if (value && typeof value === 'object') return Object.values(value).flatMap(bodiesOf);
  return [];
}

/**
 * Expressions come back as `${...}` strings, so anything but a literal that
 * starts with `./` or `../` fails here, as it would be fetched by Trivy.
 */
function isLocalSource(value: unknown): boolean {
  return typeof value === 'string' && /^\.\.?\//.test(value);
}

export async function checkModuleSourcesWithHclParser(
  fileName: string,
  text: string,
): Promise<HclCheckResult> {
  let doc: Record<string, unknown>;
  try {
    const { parse } = await hcl2json();
    doc = (await parse(fileName, text)) as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `HCL parser rejected the file: ${msg.split('\n')[0]}` };
  }
  for (const body of bodiesOf(doc.module)) {
    if ('source' in body && !isLocalSource(body.source)) {
      return { ok: false, message: 'HCL parser found a module source that is not a local path' };
    }
  }
  return { ok: true };
}
