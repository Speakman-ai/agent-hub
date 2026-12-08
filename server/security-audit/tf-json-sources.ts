/**
 * Neutralizes remote module sources in Terraform JSON syntax (`.tf.json`,
 * `.tofu.json`) by editing source ranges in place, so every other byte, and
 * every line number Trivy reports, stays as in the repo. A small strict JSON
 * parser records where each value sits; duplicate keys are all visited (a map
 * would keep only one of them).
 */

import { DISABLED_MODULE_SOURCE, lineKeepingReplacement } from './hcl-module-sources.js';

export class TfJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TfJsonError';
  }
}

type Node =
  | { kind: 'object'; start: number; end: number; members: Array<{ key: string; value: Node }> }
  | { kind: 'array'; start: number; end: number; items: Node[] }
  | { kind: 'string'; start: number; end: number; value: string }
  | { kind: 'other'; start: number; end: number };

class Parser {
  private i = 0;

  constructor(private readonly text: string) {}

  parseDocument(): Node {
    this.skipSpace();
    const node = this.parseValue();
    this.skipSpace();
    if (this.i !== this.text.length) this.fail('unexpected trailing content');
    return node;
  }

  private fail(message: string): never {
    throw new TfJsonError(`${message} at offset ${this.i}`);
  }

  private skipSpace(): void {
    while (this.i < this.text.length && ' \t\n\r'.includes(this.text[this.i]!)) this.i += 1;
  }

  private parseValue(): Node {
    const c = this.text[this.i];
    if (c === '{') return this.parseObject();
    if (c === '[') return this.parseArray();
    if (c === '"') return this.parseString();
    const m = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(
      this.text.slice(this.i, this.i + 400),
    );
    if (!m) this.fail('unexpected token');
    const start = this.i;
    this.i += m[0].length;
    return { kind: 'other', start, end: this.i };
  }

  private parseString(): Node & { kind: 'string' } {
    const start = this.i;
    let j = this.i + 1;
    while (j < this.text.length && this.text[j] !== '"') {
      // Raw control characters are not allowed in JSON strings.
      if (this.text.charCodeAt(j) < 0x20) this.fail('invalid string');
      j += this.text[j] === '\\' ? 2 : 1;
    }
    if (j >= this.text.length) this.fail('unterminated string');
    this.i = j + 1;
    let value: string;
    try {
      value = JSON.parse(this.text.slice(start, this.i)) as string;
    } catch {
      this.fail('invalid string');
    }
    return { kind: 'string', start, end: this.i, value };
  }

  private parseObject(): Node {
    const start = this.i;
    this.i += 1;
    const members: Array<{ key: string; value: Node }> = [];
    this.skipSpace();
    if (this.text[this.i] === '}') {
      this.i += 1;
      return { kind: 'object', start, end: this.i, members };
    }
    for (;;) {
      this.skipSpace();
      if (this.text[this.i] !== '"') this.fail('expected a key');
      const key = this.parseString().value;
      this.skipSpace();
      if (this.text[this.i] !== ':') this.fail('expected ":"');
      this.i += 1;
      this.skipSpace();
      members.push({ key, value: this.parseValue() });
      this.skipSpace();
      if (this.text[this.i] === ',') {
        this.i += 1;
        continue;
      }
      if (this.text[this.i] === '}') {
        this.i += 1;
        return { kind: 'object', start, end: this.i, members };
      }
      this.fail('expected "," or "}"');
    }
  }

  private parseArray(): Node {
    const start = this.i;
    this.i += 1;
    const items: Node[] = [];
    this.skipSpace();
    if (this.text[this.i] === ']') {
      this.i += 1;
      return { kind: 'array', start, end: this.i, items };
    }
    for (;;) {
      this.skipSpace();
      items.push(this.parseValue());
      this.skipSpace();
      if (this.text[this.i] === ',') {
        this.i += 1;
        continue;
      }
      if (this.text[this.i] === ']') {
        this.i += 1;
        return { kind: 'array', start, end: this.i, items };
      }
      this.fail('expected "," or "]"');
    }
  }
}

/** Objects in `node`, or in it when it is an array of objects (HCL JSON allows both). */
function objectsOf(node: Node): Array<Node & { kind: 'object' }> {
  if (node.kind === 'object') return [node];
  if (node.kind === 'array') return node.items.flatMap(objectsOf);
  return [];
}

function isLocal(node: Node): boolean {
  return node.kind === 'string' && /^\.\.?\//.test(node.value);
}

/** The rewritten text, or the input unchanged when no source needs it. Throws {@link TfJsonError}. */
export function neutralizeTerraformJsonSources(text: string): string {
  // The parser above is a subset of JSON; JSON.parse rejects anything else.
  try {
    JSON.parse(text);
  } catch {
    throw new TfJsonError('Terraform JSON file does not parse');
  }
  const root = new Parser(text).parseDocument();
  const ranges: Array<{ start: number; end: number }> = [];
  for (const body of objectsOf(root)) {
    for (const top of body.members) {
      if (top.key !== 'module') continue;
      for (const modules of objectsOf(top.value)) {
        for (const mod of modules.members) {
          for (const block of objectsOf(mod.value)) {
            for (const attr of block.members) {
              if (attr.key === 'source' && !isLocal(attr.value)) {
                ranges.push({ start: attr.value.start, end: attr.value.end });
              }
            }
          }
          // A module given as a non-object (or array of non-objects) is not
          // valid Terraform; still make sure no string in it can be a source.
          if (objectsOf(mod.value).length === 0 && mod.value.kind !== 'other') {
            ranges.push({ start: mod.value.start, end: mod.value.end });
          }
        }
      }
    }
  }
  let out = text;
  for (const r of ranges.sort((a, b) => b.start - a.start)) {
    out =
      out.slice(0, r.start) +
      lineKeepingReplacement(out.slice(r.start, r.end), JSON.stringify(DISABLED_MODULE_SOURCE)) +
      out.slice(r.end);
  }
  return out;
}
