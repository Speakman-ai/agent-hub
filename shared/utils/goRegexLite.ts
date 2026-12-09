/**
 * A subset of Go's regexp syntax (the RE2 gitleaks uses), parsed and run
 * here with Go's semantics, for validating allowlist patterns before
 * gitleaks sees them. Matching is a Pike VM over a compiled program, so the
 * time is linear in program size times input length whatever the pattern:
 * nothing backtracks, unlike JavaScript's RegExp.
 *
 * Syntax outside the subset is refused rather than guessed at (Unicode
 * classes, POSIX classes, \Q...\E, octal escapes, ...).
 *
 * This is a first pass and the editor's feedback, not the security gate: a
 * copy of Go's semantics can drift from Go. The server has gitleaks itself
 * compile and test every entry before a scan uses it
 * (`server/security-audit/scanners/allowlist-gitleaks.ts`).
 */

type Test = (cp: number) => boolean;
type AssertKind = 'bot' | 'eot' | 'bol' | 'eol' | 'wb' | 'nwb';

type Node =
  | { t: 'empty' }
  | { t: 'char'; test: Test }
  | { t: 'assert'; kind: AssertKind }
  | { t: 'cat'; items: Node[] }
  | { t: 'alt'; items: Node[] }
  | { t: 'rep'; sub: Node; min: number; max: number };

type Inst =
  | { op: 'char'; test: Test }
  | { op: 'assert'; kind: AssertKind }
  | { op: 'split'; x: number; y: number }
  | { op: 'jmp'; x: number }
  | { op: 'match' };

export interface GoRegex {
  test(input: string): boolean;
}

/** Same cap as Go's repeat count. */
const MAX_REPEAT = 1000;
/** Program size cap: keeps validation cheap for nested repeats. */
const MAX_PROGRAM = 5000;

class Refused extends Error {}

interface Flags {
  i: boolean;
  m: boolean;
  s: boolean;
}

const NL = 10;
const isDigit: Test = (c) => c >= 48 && c <= 57;
const isWord: Test = (c) => isDigit(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isSpace: Test = (c) => c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
const not =
  (t: Test): Test =>
  (c) =>
    !t(c);

const lower = (c: number) => String.fromCodePoint(c).toLowerCase().codePointAt(0) ?? c;
const upper = (c: number) => String.fromCodePoint(c).toUpperCase().codePointAt(0) ?? c;
const fold =
  (t: Test): Test =>
  (c) =>
    t(c) || t(lower(c)) || t(upper(c));

function isAlnum(ch: string | undefined): boolean {
  return ch !== undefined && /^[0-9A-Za-z]$/.test(ch);
}

class Parser {
  private pos = 0;
  constructor(private readonly src: string[]) {}

  private peek(off = 0): string | undefined {
    return this.src[this.pos + off];
  }

  parse(): Node {
    const flags: Flags = { i: false, m: false, s: false };
    const node = this.parseAlt(flags);
    if (this.pos < this.src.length) throw new Refused('has an unmatched )');
    return node;
  }

  private parseAlt(flags: Flags): Node {
    const items = [this.parseSeq(flags)];
    while (this.peek() === '|') {
      this.pos++;
      items.push(this.parseSeq(flags));
    }
    return items.length === 1 ? items[0] : { t: 'alt', items };
  }

  private parseSeq(flags: Flags): Node {
    const items: Node[] = [];
    for (;;) {
      const ch = this.peek();
      if (ch === undefined || ch === '|' || ch === ')') break;
      const atom = this.parseAtom(flags);
      if (atom === null) continue;
      items.push(this.parseQuantifiers(atom));
    }
    if (items.length === 0) return { t: 'empty' };
    return items.length === 1 ? items[0] : { t: 'cat', items };
  }

  /** `{n}`, `{n,}` or `{n,m}` at the cursor, else null (then `{` is literal, as in Go). */
  private repeatAt(): { min: number; max: number; len: number } | null {
    const rest = this.src.slice(this.pos, this.pos + 16).join('');
    const m = /^\{(\d+)(,(\d*))?\}/.exec(rest);
    if (!m) return null;
    const min = Number(m[1]);
    const max = m[2] === undefined ? min : m[3] === '' ? -1 : Number(m[3]);
    if (min > MAX_REPEAT || max > MAX_REPEAT || (max !== -1 && max < min)) {
      throw new Refused(`has a repeat count over ${MAX_REPEAT} or out of order`);
    }
    return { min, max, len: Array.from(m[0]).length };
  }

  private parseQuantifiers(atom: Node): Node {
    const ch = this.peek();
    let min: number;
    let max: number;
    if (ch === '*' || ch === '+' || ch === '?') {
      min = ch === '+' ? 1 : 0;
      max = ch === '?' ? 1 : -1;
      this.pos++;
    } else {
      const rep = ch === '{' ? this.repeatAt() : null;
      if (!rep) return atom;
      ({ min, max } = rep);
      this.pos += rep.len;
    }
    if (this.peek() === '?') this.pos++; // lazy: same set of matches
    const next = this.peek();
    if (next === '*' || next === '+' || next === '?' || (next === '{' && this.repeatAt())) {
      throw new Refused('has a nested repetition operator');
    }
    // Assertions keep their repeat: `\B?` and `\B{0}` are optional in Go.
    return { t: 'rep', sub: atom, min, max };
  }

  private parseAtom(flags: Flags): Node | null {
    const ch = this.peek() as string;
    if (ch === '*' || ch === '+' || ch === '?' || (ch === '{' && this.repeatAt())) {
      throw new Refused('has a repetition operator with nothing to repeat');
    }
    this.pos++;
    if (ch === '(') return this.parseGroup(flags);
    if (ch === '[') return this.parseClass(flags);
    if (ch === '.') return { t: 'char', test: flags.s ? () => true : (c) => c !== NL };
    if (ch === '^') return { t: 'assert', kind: flags.m ? 'bol' : 'bot' };
    if (ch === '$') return { t: 'assert', kind: flags.m ? 'eol' : 'eot' };
    if (ch === '\\') return this.parseEscape(flags);
    return this.literal(ch.codePointAt(0) as number, flags);
  }

  private literal(cp: number, flags: Flags): Node {
    const test: Test = (c) => c === cp;
    return { t: 'char', test: flags.i ? fold(test) : test };
  }

  private parseGroup(outer: Flags): Node | null {
    const flags: Flags = { ...outer };
    if (this.peek() === '?') {
      this.pos++;
      const rest = this.src.slice(this.pos, this.pos + 40).join('');
      if (/^(=|!|<=|<!)/.test(rest)) throw new Refused('uses a lookaround (not in RE2)');
      const named = /^P?<[A-Za-z_][A-Za-z0-9_]*>/.exec(rest);
      const inline = /^([imsU]*)(?:-([imsU]*))?([:)])/.exec(rest);
      if (named) {
        this.pos += named[0].length;
      } else if (inline && (inline[1] || inline[2] !== undefined)) {
        for (const f of inline[1]) if (f !== 'U') flags[f as keyof Flags] = true;
        for (const f of inline[2] ?? '') if (f !== 'U') flags[f as keyof Flags] = false;
        this.pos += inline[0].length;
        if (inline[3] === ')') {
          // `(?i)` changes the flags for the rest of the enclosing group.
          Object.assign(outer, flags);
          return null;
        }
      } else if (rest.startsWith(':')) {
        this.pos++;
      } else {
        throw new Refused('has a group syntax this check does not support');
      }
    }
    const node = this.parseAlt(flags);
    if (this.peek() !== ')') throw new Refused('has an unclosed (');
    this.pos++;
    return node;
  }

  /** An escape outside a class: a test, an assertion or a literal. */
  private parseEscape(flags: Flags): Node {
    const ch = this.peek();
    if (ch === 'A') return this.advance({ t: 'assert', kind: 'bot' });
    if (ch === 'z') return this.advance({ t: 'assert', kind: 'eot' });
    if (ch === 'b') return this.advance({ t: 'assert', kind: 'wb' });
    if (ch === 'B') return this.advance({ t: 'assert', kind: 'nwb' });
    const test = this.escapeTest();
    return { t: 'char', test: flags.i ? fold(test) : test };
  }

  private advance(node: Node): Node {
    this.pos++;
    return node;
  }

  /** The escape at the cursor as a character test (consumes it). */
  private escapeTest(): Test {
    const ch = this.peek();
    if (ch === undefined) throw new Refused('ends with a backslash');
    this.pos++;
    const perl: Record<string, Test> = {
      d: isDigit,
      D: not(isDigit),
      w: isWord,
      W: not(isWord),
      s: isSpace,
      S: not(isSpace),
    };
    if (perl[ch]) return perl[ch];
    const ctrl: Record<string, number> = { n: 10, t: 9, r: 13, f: 12, v: 11, a: 7 };
    if (ctrl[ch] !== undefined) {
      const cp = ctrl[ch];
      return (c) => c === cp;
    }
    if (ch === 'x') {
      const cp = this.hexAfterX();
      return (c) => c === cp;
    }
    if (isAlnum(ch)) throw new Refused(`uses \\${ch}, which this check does not support`);
    const cp = ch.codePointAt(0) as number;
    return (c) => c === cp;
  }

  /** The code point of a `\xHH` or `\x{H...}` escape, cursor just past the `x`. */
  private hexAfterX(): number {
    const rest = this.src.slice(this.pos, this.pos + 12).join('');
    const m = /^(?:\{([0-9A-Fa-f]{1,6})\}|([0-9A-Fa-f]{2}))/.exec(rest);
    if (!m) throw new Refused('has an invalid \\x escape');
    const cp = parseInt(m[1] ?? m[2], 16);
    if (cp > 0x10ffff) throw new Refused('has an invalid \\x escape');
    this.pos += m[0].length;
    return cp;
  }

  private parseClass(flags: Flags): Node {
    let negate = false;
    if (this.peek() === '^') {
      negate = true;
      this.pos++;
    }
    const tests: Test[] = [];
    let first = true;
    for (;;) {
      const ch = this.peek();
      if (ch === undefined) throw new Refused('has an unclosed [');
      if (ch === ']' && !first) {
        this.pos++;
        break;
      }
      first = false;
      if (ch === '[' && this.peek(1) === ':') {
        throw new Refused('uses a POSIX class, which this check does not support');
      }
      const lo = this.classChar();
      if (typeof lo !== 'number') {
        if (this.peek() === '-' && this.peek(1) !== undefined && this.peek(1) !== ']') {
          throw new Refused('has an invalid class range');
        }
        tests.push(lo);
        continue;
      }
      if (this.peek() === '-' && this.peek(1) !== undefined && this.peek(1) !== ']') {
        this.pos++;
        const hi = this.classChar();
        if (typeof hi !== 'number' || hi < lo) throw new Refused('has an invalid class range');
        tests.push((c) => c >= lo && c <= hi);
      } else {
        tests.push((c) => c === lo);
      }
    }
    let test: Test = (c) => tests.some((t) => t(c));
    if (flags.i) test = fold(test);
    if (negate) {
      const inner = test;
      test = (c) => !inner(c);
    }
    return { t: 'char', test };
  }

  /** One class member: a code point, or a test for `\d` and the like. */
  private classChar(): number | Test {
    const ch = this.peek() as string;
    this.pos++;
    if (ch !== '\\') return ch.codePointAt(0) as number;
    const esc = this.peek();
    if (esc !== undefined && !isAlnum(esc)) {
      this.pos++;
      return esc.codePointAt(0) as number;
    }
    const ctrl: Record<string, number> = { n: 10, t: 9, r: 13, f: 12, v: 11, a: 7 };
    if (esc !== undefined && ctrl[esc] !== undefined) {
      this.pos++;
      return ctrl[esc];
    }
    // A hex escape is a code point, so it can bound a range.
    if (esc === 'x') {
      this.pos++;
      return this.hexAfterX();
    }
    return this.escapeTest();
  }
}

/**
 * Go refuses a pattern whose nested repeat counts multiply past 1000, each
 * count being the max when bounded, else the min (`*`, `+`, `?` count 1).
 */
function checkRepeatNesting(node: Node, outer = 1): void {
  if (node.t === 'rep') {
    const count = node.max === -1 ? Math.max(node.min, 1) : Math.max(node.max, 1);
    const total = outer * count;
    if (total > MAX_REPEAT) throw new Refused(`has nested repeat counts over ${MAX_REPEAT}`);
    checkRepeatNesting(node.sub, total);
  } else if (node.t === 'cat' || node.t === 'alt') {
    for (const item of node.items) checkRepeatNesting(item, outer);
  }
}

function compile(node: Node): Inst[] {
  const prog: Inst[] = [];
  const push = (inst: Inst) => {
    if (prog.length >= MAX_PROGRAM) throw new Refused('is too complex to check');
    prog.push(inst);
    return prog.length - 1;
  };
  const emit = (n: Node): void => {
    switch (n.t) {
      case 'empty':
        return;
      case 'char':
        push({ op: 'char', test: n.test });
        return;
      case 'assert':
        push({ op: 'assert', kind: n.kind });
        return;
      case 'cat':
        n.items.forEach(emit);
        return;
      case 'alt': {
        const jumps: number[] = [];
        n.items.forEach((item, i) => {
          if (i < n.items.length - 1) {
            const split = push({ op: 'split', x: 0, y: 0 });
            (prog[split] as { x: number }).x = split + 1;
            emit(item);
            jumps.push(push({ op: 'jmp', x: 0 }));
            (prog[split] as { y: number }).y = prog.length;
          } else {
            emit(item);
          }
        });
        for (const j of jumps) (prog[j] as { x: number }).x = prog.length;
        return;
      }
      case 'rep': {
        for (let i = 0; i < n.min; i++) emit(n.sub);
        if (n.max === -1) {
          const split = push({ op: 'split', x: 0, y: 0 });
          (prog[split] as { x: number }).x = split + 1;
          emit(n.sub);
          push({ op: 'jmp', x: split });
          (prog[split] as { y: number }).y = prog.length;
          return;
        }
        const splits: number[] = [];
        for (let i = n.min; i < n.max; i++) {
          const split = push({ op: 'split', x: 0, y: 0 });
          (prog[split] as { x: number }).x = split + 1;
          splits.push(split);
          emit(n.sub);
        }
        for (const s of splits) (prog[s] as { y: number }).y = prog.length;
        return;
      }
    }
  };
  emit(node);
  push({ op: 'match' });
  return prog;
}

function assertHolds(kind: AssertKind, input: number[], pos: number): boolean {
  const before = pos > 0 ? input[pos - 1] : undefined;
  const after = pos < input.length ? input[pos] : undefined;
  switch (kind) {
    case 'bot':
      return pos === 0;
    case 'eot':
      return pos === input.length;
    case 'bol':
      return pos === 0 || before === NL;
    case 'eol':
      return pos === input.length || after === NL;
    case 'wb':
    case 'nwb': {
      const boundary =
        (before !== undefined && isWord(before)) !== (after !== undefined && isWord(after));
      return kind === 'wb' ? boundary : !boundary;
    }
  }
}

/** Unanchored search, as `regexp.MatchString` does. */
function search(prog: Inst[], input: number[]): boolean {
  let current: number[] = [];
  const add = (list: number[], seen: Set<number>, pc: number, pos: number): boolean => {
    const stack = [pc];
    while (stack.length) {
      const p = stack.pop() as number;
      if (seen.has(p)) continue;
      seen.add(p);
      const inst = prog[p];
      if (inst.op === 'match') return true;
      if (inst.op === 'jmp') stack.push(inst.x);
      else if (inst.op === 'split') stack.push(inst.y, inst.x);
      else if (inst.op === 'assert') {
        if (assertHolds(inst.kind, input, pos)) stack.push(p + 1);
      } else list.push(p);
    }
    return false;
  };
  for (let pos = 0; pos <= input.length; pos++) {
    const next: number[] = [];
    const seen = new Set<number>();
    for (const pc of current) {
      if (add(next, seen, pc, pos)) return true;
    }
    if (add(next, seen, 0, pos)) return true;
    if (pos === input.length) break;
    const cp = input[pos];
    current = next.filter((pc) => (prog[pc] as { test: Test }).test(cp)).map((pc) => pc + 1);
  }
  return false;
}

/** Compile `pattern` with Go semantics, or say why it is refused. */
export function compileGoRegex(
  pattern: string,
): { ok: true; re: GoRegex } | { ok: false; error: string } {
  try {
    const ast = new Parser(Array.from(pattern)).parse();
    checkRepeatNesting(ast);
    const prog = compile(ast);
    return {
      ok: true,
      re: {
        test: (input) =>
          search(
            prog,
            Array.from(input, (ch) => ch.codePointAt(0) as number),
          ),
      },
    };
  } catch (err) {
    if (err instanceof Refused) return { ok: false, error: err.message };
    throw err;
  }
}
