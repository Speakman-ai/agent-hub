import vm from 'vm';

export function run(expr: string) {
  // ruleid: js-eval-dynamic
  eval(expr);
  // ruleid: js-eval-dynamic
  const f = new Function('a', 'return ' + expr);
  // ruleid: js-eval-dynamic
  vm.runInNewContext(expr, {});
  // ok: js-eval-dynamic
  eval('1 + 1');
  // ok: js-eval-dynamic
  const g = new Function('a', 'return a * 2');
  return [f, g];
}
