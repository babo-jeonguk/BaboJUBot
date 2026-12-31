# Coding Standards

Use these questions when writing and reviewing product code, tests, CI workflows and development scripts. Automated checks cover mechanical rules.

## Change

### Build what is needed

**Does the change add anything that nothing uses?**

Write what you need and no more, but when you write it, do it right. A function, option, or record exists because the product uses it.

Trace each addition to an actual consumer outside its own tests. Whether the issue asked for it is a question for the spec review.

### Fix the cause

**Would another valid input, caller or event order break the fix?**

Derive the fix from the contract, in the layer that owns the violated invariant.

Check which other inputs and callers share the failure condition. Verify that the fix covers the full failure condition and every occurrence of the same root cause across the codebase.

### Finish the replacement

**Does the change leave two ways to do the same thing?**

A change that supersedes code migrates every caller and removes the old path. Reading older stored data is compatibility, not an old path. A refactor preserves behavior, including defaults and failure paths.

Search for what the change made unused or contradictory, in code, tests and documentation.

### Keep what others rely on

**Can the change break a consumer or stored data that already exists?**

Keep formats additive and normalize older representations on read. An incompatible change comes with a clear migration path.

Check both upgrade and rollback. Verify that older supported readers interpret new writes correctly.

## Design

### One rule, one place

**Would changing one policy require synchronized edits?**

Each policy, invariant and state transition has one owner. Callers supply facts and use the owner's decision. Sharing a constant alone leaves that risk intact.

Trace all entry points that make the same decision. Look for an existing owner before adding a new one, and extend behavior through it. Flag independent interpretations that can drift, including copies hidden behind different names.

### One source of truth

**Does the change keep a second copy of live state?**

Keep only one source of truth, and don't replicate live state. Compute from the source at use.

Where a copy is unavoidable, identify what invalidates it and check every path that changes the original.

### Deep modules

**Does a caller need to know how another module works inside?**

Put substantial behavior behind a small, explicit interface. Each module should be self-contained and should not know about other features. Dependencies point inward: infrastructure and UI may depend on domain contracts; domain code must not depend on them.

Apply the deletion test. If deleting a layer only removes forwarding code, delete it. If it concentrates complexity that would otherwise spread across callers, keep it. Check the change against the [architecture](../architecture/architecture.md).

### Decisions apart from effects

**Can a decision change without a change in its stated inputs?**

Keep policy deterministic. Pass state, time and other decision inputs explicitly. Wire real implementations at the application boundary. A helper that silently falls back to ambient state defeats that separation.

Follow each decision back to everything it reads.

### Types carry what is known

**Does the code rely on a fact that no type or check has established?**

A value from outside the type system is unknown until the boundary that receives it has checked it, and from there its type travels with it. Express function preconditions in types and force the caller to provide them. Keep a check and the code that relies on it together, because non-local code properties degrade under change.

Require evidence for each assumption about type or presence.

### Readable intent

**Would a reader who trusts the names and the call path be misled?**

Prefer explicit code over convention-based magic. The next reader should be able to follow the call path. Use the product vocabulary consistently.

Consult [GLOSSARY.md](../../GLOSSARY.md) for the canonical meaning before introducing a synonym.

### Earned dependencies

**Does a new dependency cost more than the work it removes?**

Add a package only when it removes meaningful risk or work, not to save a few lines.

Every new direct package needs a reason in the PR or commit message: what it replaces, its maintenance status, its license, and its security surface.

## Runtime

### Lifetime and ownership

**Can work or a resource outlive the caller that started it?**

Every resource and asynchronous operation needs an owner from acquisition through release. Partial startup, cancellation and normal shutdown must release everything acquired. A timeout ends a wait, not the work.

Trace the work that can still finish afterward. Only work that still owns the current decision may publish a result.

### Safe state changes

**Can the state change between the decision and the write?**

Identify the subject of a change, the state it assumes and the point where it takes effect. Enforce the preconditions where the write is accepted.

Check what can change while work is pending. Reject writes that can affect a replacement, erase an unrelated edit or apply a stale decision.

### Uncertain outcomes

**Could incomplete evidence authorize a retry or establish success?**

Require a defined outcome when success is unknown. A new identifier cannot make an old side effect safe to repeat. Missing history cannot prove non-delivery.

For external effects, trace interruption and replay on both sides of the call. Flag recovery that can repeat an effect or discard newer work.

### Recovery from observation

**Does correctness depend on having seen every event?**

The system must operate correctly given the desired state and the current observed state, regardless of how many intermediate state updates may have been missed.

Explain what survives a crash between steps and how reopening or retrying recovers.

### Everything has a limit

**Can input, load or time make this grow without bound?**

Put a limit on everything. Violations are then detected sooner rather than later. The cost of an operation should be proportional to the number of objects intentionally operated upon.

Name the limit and what happens when it is reached.

## Failure

### Errors are classified

**Can a failure look like absence, cancellation or success?**

Give distinct failure conditions distinguishable types or codes. Keep absence, malformed or unsupported data, failed verification and confirmed rejection distinct wherever they require different outcomes. Preserve the subject and cause as structured data. Preserve every independent failure when joining work.

Limit a handler to the work whose failures it understands. Propagate failures to the owner that decides what to do.

### Honest diagnosis

**Would whoever sees this failure be misled or unable to act?**

Name only the causes you confirmed, because one code for a confirmed and an unconfirmed cause makes an unknown failure read as a known one. Error text must say what failed and what the reader can do next.

Make decisions from structured outcomes. Wording changes in a human-readable diagnostic must not change behavior.

### Authority from evidence

**Can an operation proceed when the check that guards it did not complete?**

Trace permission to act back to the evidence for this subject and this request.

Flag fallbacks that broaden authority or expose data beyond the purpose for which it was obtained. Include logs, failure reports and persistent state in that review.

## Tests

### Prove the outcome

**Could the test pass without the behavior it claims to prove?**

A test should fail when the promised outcome breaks.

Establish that the action under test produced the observed result. Rule out preexisting state and later actions that could produce the same evidence.

Exercise server behavior through the real route and validate the response against its public contract. Prove the assertion goes red when the behavior breaks.

### Behavior over structure

**Would the test break in a refactor that keeps the behavior?**

Test through the interface callers use.

Assert exact wording or representation only when callers depend on it. Count internal calls only when the count protects a specific cost or side effect.

### Independent expectations

**Could the code be wrong and the test still agree with it?**

An expectation derived the way the code derives it passes by construction and can never disagree with the code.

Trace each expected value to a source other than the decision under test.

### Doubles match reality

**Can the double behave in a way the real dependency does not?**

A fake must preserve the response shape and failure behavior the caller relies on. Replace only what the unit under test calls, because a double in its own place tests the double.

Validate doubles against documented or captured external behavior, including failure and release. Keep the real boundary in the test when the double would otherwise implement the behavior being checked.

### Both sides of the boundary

**Would a broken failure path go unnoticed?**

Test not only with valid data but also with invalid data, and as valid data becomes invalid.

Identify which rejection, failure and boundary cases the change affects, and find the test for each.

**Test organization boundaries and approvals at public entrypoints:** Verify refusal through HTTP routes and organization tools, not internal helper functions alone. Give a new entrypoint its own line in the refusal table of its kind ([owner routes](../../apps/server/test/owner-refusals.test.ts), [organization tools](../../apps/server/test/tool-refusals.test.ts)), because no other test fails when its handler forgets the organization or the stage.

### Same commit, same result

**Would a slower machine or a different order change the verdict?**

Let events decide the verdict and let time only bound the wait. Shared state across tests makes outcomes depend on execution order and concurrency.

For every wait, ask what a much slower machine would change. The answer must be only the duration.

### Checks keep their strength

**Does a changed check tell apart less than the old one?**

A changed assertion still tells apart everything the old one did, because a looser one hides the defect that made it fail. Suppressing a warning merely to pass is prohibited. A skipped check cannot count as passing evidence.

Require a stated reason for every check that was removed, skipped, suppressed or relaxed.

### Tests earn their place

**Would every defect still be caught if this test were removed?**

Each new or strengthened check must fail on a plausible defect that the existing suite would miss, and pass on correct behavior.

Extend the closest test when its scenario can expose the defect. Add a separate case only when the gap requires a different scenario.

### Test code stays simple

**Does the test code need tests of its own?**

Keep fixtures small. Before testing a helper, simplify it or use an existing tool. Test a helper separately only when a defect could silently invalidate independent checks.

Remove checks that only confirm the fixture was built as written.

## Test Data

Build complete, type-checked fixtures. Narrow a dependency to what the caller uses. Give an unexpected call a named failure so a broken fake cannot pass as the refusal under test.

For invalid input, break one property at the boundary that receives it. Seed legacy database states through SQL when current writers cannot produce them.

## Time

Control the clock that decides the outcome. Let a separate deadline report a stall. Use one named tier per test and derive the reporting limit from the longest healthy chain of waits. Budget cleanup separately. Preserve failures that arrive after the deadline.

## Ordering

Wait for the event that proves an action finished before asserting an absence. Attach listeners before triggering work and wait for both process exit and stream completion.

Make races observable. Hold each participant at a gate or use `queuedOn` to confirm contention on the same row before releasing it. Exercise the real integration as well.

## Isolation

Run each case alone by name and in any order. Give it its own environment, ports, folders and database. Restore shared settings and module doubles even on failure. Check lazy imports when spreading Vitest setup configs.

On the shared E2E server, select the Organization by ID and scope queries to the test’s records. Use `isolated-server` for global counts, empty states or a fixed server clock.

## Cleanup

Register resources with the test owner before work can escape. Use `owner.gate` for waits that teardown must release and `owner.end` to finish cleanup even when setup or assertions fail. Trace every `awaitedLater` promise to an await on each exit path.

Have `routeWork` settle and detach Playwright handlers before the page closes. Preserve failures from handlers and cleanup alongside the original failure.

## UI

Scope locators to the relevant region and record. Verify the exact navigation target. Use retrying web assertions through helpers and wait for the current action’s result before measuring layout. Check visual invariants on each relevant frame.

## OS Differences

Declare required capabilities explicitly. Exercise each platform-specific branch on its target OS. A missing prerequisite must be visible in the result.

## CI Configuration

Check the machine-readable counts of executed, passed and skipped cases. Require explicit flags for external capabilities. Limit retries to transient download or installation failures.

## Fixing Failing Tests

Find the cause and check for the same defect elsewhere. Justify a timeout change from the operation’s limits. Preserve the distinctions the failing assertion exposed.

## Product Code

Apply these principles to development scripts and agent tooling too.

### Access and authority

Fail closed when identity, Organization scope or approval cannot be verified. Share request-independent policy inputs at one boundary. Validate external values before narrowing their types and reuse the lists and predicates in `@babojubot/contracts`.

Trace dynamic keys to their source. For external keys, use a `Map` or enforce own-property semantics on both reads and writes.

For mutable or untrusted paths, inspect and operate on the same handle through `@babojubot/files`. Account for the interval before a consumer such as SQLite opens a path again.

### Process and resource ownership

Use `@babojubot/process` for commands and process trees. Carry one absolute deadline through all stages. Confirm liveness and termination through the supervisor or a bound connection. A PID, a missing folder or lost contact cannot establish the outcome.

Register each resource in the same synchronous turn that acquires it and account for acquisitions still pending when closing starts. Attempt every independent cleanup, preserve all causes and confirm dependent work has stopped before removing its files.

Serialize coalesced server work with `RerunLoop` or `RerunLoops`. Check what happens when another request arrives during the last pass.

### Results and diagnostics

Require every answer the protocol promises. Judge cleanup separately. Treat only documented absence as missing and keep unreadable data, failed probes, signals and command exit codes distinct.

Choose a failure helper by what the caller can safely do. Use `orIfMissing` for documented absence, `orIfUnreadable` for pure parsing, and `orIfProbeFailed` for a probe with a safe fallback. Use `continueAfterFailure` when independent work can proceed after recording the cause. Use `settled` only when another consumer handles the rejection.

Keep the diagnostic event, fields and cause separate. Report stable cause codes. Keep peer output and error messages out of text and fields because they may contain credentials or model output. Surface unresolved work that requires user action where the user can act on it.

## Comments

### Comments say why

**Would nothing be lost if the comment were deleted?**

Keep only what cannot be read from the code itself: an external constraint, the reason for a counterintuitive choice, or the basis for a constant. Use the fewest words that cannot be misread. When intent is unclear, rename the symbol or narrow the type instead. Change history belongs in version control.

Flag comments that excuse a fragile design or substitute for enforcing its constraints.

### Contracts live in the strongest home

**Does a comment state a contract that a stronger home could hold?**

Place each contract in the first home that can hold it: types and names, then tests, then the owning doc when it spans modules or external systems. A contract of a single declaration that fits none of those stays in a comment at that declaration.

Delete the comment when breaking the contract, as implementer or as caller, would fail a type check or test, or when the owning doc already states it. Otherwise move it to its home before deleting it.

<!-- Some sentences are adapted from Flutter (BSD-3-Clause), from TigerBeetle, Kubernetes and rust-analyzer (Apache-2.0) and from mattpocock/skills (MIT). -->
