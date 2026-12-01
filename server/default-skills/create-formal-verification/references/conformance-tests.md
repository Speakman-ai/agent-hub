# Conformance tests

A conformance test runs the **real code** under generated operations and
checks the model's invariants, by the same names, after every step. Together
with a replay of TLC's counterexample, it tells a model bug from a code bug:

| TLC                | Conformance | Next step                                                                                                                                                                                                                                |
| ------------------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fails              | passes      | Undecided: sampling may have missed the interleaving. Replay the trace against the real code as a deterministic test. A step the code can't take means a model error; if every step happens, it is a bug, and the replay stays as a test |
| passes             | fails       | The code: a change broke a rule the model still proves                                                                                                                                                                                   |
| fails              | fails       | A real bug. File a card with both traces                                                                                                                                                                                                 |
| expect-fail passes | any         | A mutation no longer does anything; the model lost coverage                                                                                                                                                                              |

## Shape (TypeScript, fast-check)

```ts
import fc from 'fast-check';

const FC_SEED = Number(process.env.FC_SEED ?? 42);

it('OneLiveWorkerPerCard holds under racing claims', async () => {
  await fc.assert(
    fc.asyncProperty(fc.scheduler(), fc.array(opArb, { maxLength: 12 }), async (s, ops) => {
      const db = freshTestDb(); // real persistence
      // apply(db, op, s) is the real code, with each awaited boundary
      // (database, git, HTTP) wrapped so it parks on s first.
      const claims = ops.map((op) => s.schedule(Promise.resolve()).then(() => apply(db, op, s)));
      // waitFor keeps releasing tasks until every claim settles, including
      // boundaries reached only after real async work. Counting the queue
      // instead stops early when it is briefly empty, and the test hangs.
      const settled = await s.waitFor(Promise.allSettled(claims), async (step) => {
        await step(); // the scheduler picks the order
        checkInvariants(db); // after every step, same names as the model
      });
      // A refusal the code is meant to give (the card is already claimed) is
      // fine; any other rejection is a failure.
      for (const r of settled) {
        if (r.status === 'rejected' && !isExpectedRefusal(r.reason)) throw r.reason;
      }
      // If nothing succeeded, the invariants held on an untouched state.
      if (ops.length > 0 && !settled.some((r) => r.status === 'fulfilled')) {
        throw new Error('no operation succeeded, so the run checked nothing');
      }
      checkInvariants(db);
    }),
    { seed: FC_SEED, numRuns: 200 },
  );
});
```

To let the scheduler interleave _inside_ a function, wrap the awaited calls it
makes (database, git, HTTP) so each one parks on the scheduler first
(`await s.schedule(Promise.resolve())` before the call). Always drive the
scheduler with `waitFor` on the operations' own promises, never by looping
while `s.count() > 0`. Mock only
the boundary you must (the network, a CLI); keep the logic under test real.

## Rules

- Fixed seed in CI, overridable (`FC_SEED`, `FC_PATH`) to replay a failure.
- Check after every step. A violation that heals by the end is still a bug.
- Never swallow an operation's error. List the refusals the code is meant to
  give (`isExpectedRefusal`) and rethrow everything else; if every operation
  throws before writing, the invariants hold on an empty state and prove
  nothing. The template fails a run where no operation succeeded.
- Name the checks exactly as the model's invariants so a failure maps 1:1.
- A behavior that breaks an invariant in today's code: keep it in the test,
  mark it as an expected failure linked to the bug card. Never drop it.
