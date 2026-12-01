---- MODULE Counter ----
(* Toolchain smoke test: a bounded counter that wraps around. It exists so
   verify:formal always has one real model to run; it models no product code. *)
EXTENDS Naturals

CONSTANT Max

VARIABLES count, phase

vars == <<count, phase>>

Init == count = 0 /\ phase = "idle"

Increment == count < Max /\ count' = count + 1 /\ phase' = "busy"

Reset == count = Max /\ count' = 0 /\ phase' = "idle"

Next == Increment \/ Reset

Spec == Init /\ [][Next]_vars

\* TypeOK: every variable holds a value of its declared type.
TypeOK == count \in 0..Max /\ phase \in {"idle", "busy"}

\* InBounds: the counter never goes past Max.
InBounds == count <= Max

(* Mutation: a step that forgets the bound. Only the expect-fail config uses it. *)
UncheckedIncrement == count' = count + 1 /\ phase' = "busy"

BuggyNext == UncheckedIncrement \/ Reset
====
