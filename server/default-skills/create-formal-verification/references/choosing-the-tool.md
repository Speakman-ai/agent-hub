# Choosing the tool

Ask what the rule is about, then pick the cheapest tool that answers it.

## Event ordering: TLA+ with TLC

Use a model checker when the bug needs a particular order of events: two
requests racing, a tick running while a person acts, a crash between two
writes, a retry after a partial success. TLC explores every order of the
model's actions up to the bounds you set, which is the case tests miss.

A model is a small description of the design, so it can drift from the code.
Two things keep it honest: a **conformance test** that runs the real code
against the same invariant names (see conformance-tests.md), and a
**covers.json** that reruns the model when covered code changes.

TLA+ works for any language: the model describes the design, not the syntax.

## Every input to one function: a checker on the real code

When the rule is about one function's behavior on all inputs (no overflow, no
out-of-bounds, a sorted structure stays sorted), prefer a tool that checks the
real code:

| Language               | Checker                             | Notes                                                              |
| ---------------------- | ----------------------------------- | ------------------------------------------------------------------ |
| Rust                   | Kani                                | Bounded model checking of `#[kani::proof]` harnesses; `cargo kani` |
| C / C++                | CBMC                                | Bounded; needs loop unwinding bounds                               |
| Java                   | JBMC, or OpenJML for annotated code | Heavier setup; often property tests are the better trade           |
| Go, Python, TypeScript | none in common use                  | Use property-based tests                                           |

Say what the bound is: Kani and CBMC prove the property up to the unwinding
bound, not for every size.

## Everything else: property-based tests

When no checker runs on the code, generate inputs against the real code:

| Language                | Library           | Stateful / concurrency support                                                  |
| ----------------------- | ----------------- | ------------------------------------------------------------------------------- |
| TypeScript / JavaScript | fast-check        | `fc.commands` for operation sequences, `fc.scheduler()` for async interleavings |
| Python                  | Hypothesis        | `RuleBasedStateMachine` for operation sequences                                 |
| Rust                    | proptest          | `proptest-state-machine`                                                        |
| Java / Kotlin           | jqwik             | `ActionChain` / stateful properties                                             |
| Go                      | rapid (or gopter) | `rapid.StateMachine` style via `t.Repeat`                                       |

These **sample**: a pass means no counterexample in N runs at seed S, not a
proof. Say that in the README and the hand-off. Raise N for a local soak, pin
the seed in CI, and always keep a mutation check that shows the property can
fail.

## Writing the property-based fallback

1. Name the invariant exactly as you would in a model (`NoDoubleCharge`).
2. Generate operation sequences, not just single inputs. Most costly bugs are
   in the second or third step.
3. Check the invariant after **every** step, not only at the end.
4. For async code, let the test decide which pending promise resumes next
   (fast-check's scheduler). Real timing never hits the narrow window.
5. Show it failing: break the guard on a scratch edit, watch the property
   fail with a shrunk counterexample, revert. Write the shrunk sequence into
   the README as the evidence the check works.

Python example:

```python
import tempfile
import hypothesis.strategies as st
from hypothesis import settings
from hypothesis.stateful import RuleBasedStateMachine, rule, invariant, initialize

class Claims(RuleBasedStateMachine):
    @initialize()
    def setup(self):
        self.queue = JobQueue(tempfile.mktemp(suffix=".db"))  # the real code

    @rule(worker=st.sampled_from(["a", "b"]))
    def claim(self, worker):
        self.queue.claim_next(worker)

    @rule()
    def crash_and_restart(self):
        self.queue = JobQueue.reopen(self.queue.path)

    @invariant()
    def one_worker_per_job(self):
        assert all(len(ws) <= 1 for ws in self.queue.workers_by_job().values())

Claims.TestCase.settings = settings(derandomize=True, max_examples=500)
TestClaims = Claims.TestCase
```
