#!/usr/bin/env node
// Turn raw TLC `-tool` output into a verdict and a readable counterexample.
// Use it when TLC was run by hand or by another tool; verify-formal.mjs
// already prints this for every failing config.
//
//   java -cp tla2tools.jar tlc2.TLC -tool -config M.cfg M.tla > out.txt; echo $? > code.txt
//   node print-trace.mjs out.txt --exit-code "$(cat code.txt)"
//   node print-trace.mjs --json < out.txt          parsed result as JSON
//
// Without --exit-code the verdict is judged as if TLC exited non-zero when it
// reported a violation and 0 otherwise. Exit 0 on a pass, 1 on a violation
// or TLC error, 2 on bad arguments. Format: references/trace-format.md.

import { readFileSync } from 'node:fs';

import { formatTrace, parseTlcMessages, parseTlcOutput } from './formal-lib.mjs';

const argv = process.argv.slice(2);
let file = null;
let exitCode;
let json = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--json') json = true;
  else if (a === '--exit-code') {
    const v = argv[++i];
    if (!/^-?\d+$/.test(v ?? '')) {
      console.error('--exit-code needs an integer');
      process.exit(2);
    }
    exitCode = Number(v);
  } else if (!a.startsWith('--') && file === null) file = a;
  else {
    console.error(`Unknown argument: ${a}`);
    process.exit(2);
  }
}

const output = readFileSync(file ?? 0, 'utf8');
if (exitCode === undefined) {
  const violationCodes = new Set([2104, 2107, 2110, 2112, 2114, 2116]);
  exitCode = parseTlcMessages(output).some((m) => violationCodes.has(m.code)) ? 1 : 0;
}
const result = parseTlcOutput(output, exitCode);

if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const what = result.violated ? `${result.kind} ${result.violated}` : result.kind;
  console.log(`${result.kind === 'pass' ? 'PASS' : 'FAIL'} ${what}: ${result.summary}`);
  if (result.trace.length > 0 || result.unparsedTrace.length > 0) {
    console.log(result.kind === 'error' ? 'Trace up to the TLC error:' : 'Counterexample:');
    console.log(formatTrace(result.trace, result.ending, result.unparsedTrace));
  }
  for (const e of result.errors) console.log(e.replace(/^/gm, '  '));
}
process.exitCode = result.kind === 'pass' ? 0 : 1;
