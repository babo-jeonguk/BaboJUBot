# Coding Standards

Authoritative judgment standards for `mattpocock-skills:/code-review` (Standards axis) and for authoring product code, tests, CI workflows, and development scripts (`scripts/`, `.agents/scripts/`).

This document records **judgment calls and review boundaries** only. Mechanical patterns (including TypeScript-only new scripts/tests) are enforced by `pnpm lint`, `pnpm verify:changed`, and `pnpm check`, whose error messages explain the required alternative.

The goal of our test standards is **deterministic tests**: the same commit produces the same result regardless of runner speed, OS, or execution order, failing only on real product defects and pointing directly to them. Retries that mask failures and weakened assertions work against this goal.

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

## Anti-Patterns

An anti-pattern is a code shape that lets tests or checks miss defects, fail without a defect, or hide root causes—and spreads when AI agents imitate surrounding code. If the answer to any of the five questions below is **yes**, it is an anti-pattern (this applies equally to fixes):

1. **Does it treat the unverified as verified?** Collapsing errors or unknown states into safe/absent/done ([Cleanup](#cleanup), [Product Code](#product-code)); overly broad assertions such as substring or regex matches ([Assertions](#assertions)); silent skips ([OS Differences](#os-differences), [CI Configuration](#ci-configuration)); checks that pass with zero cases; permissive fakes that ignore expected arguments or state.
2. **Does it validate with rules different from real behavior?** String matching, hand-rolled parsers for external tools or protocols, or relying on undocumented library internals ([Assertions](#assertions)). Use the real parser when available in dependencies; otherwise accept only known simple shapes and fail closed on the rest.
3. **Can the outcome change without a defect?** Judging state by elapsed time ([Time](#time)); reusing closed ports ([Isolation](#isolation)); guessing identity by order ([Ordering](#ordering)); monkey-patching globals, prototypes, or object methods.
4. **Does it duplicate shared helpers or checks?** Copying repository helpers (`testFolders`, `awaitedLater`, `reportedPid`, `afterOutput`, etc.) instead of importing the canonical one.
5. **Does it leak resources or discard causes?** Registering cleanup after acquiring a resource; collapsing distinct failure causes into one reason; waiting without a bounded timeout and reason ([Cleanup](#cleanup), [Time](#time)).

The following are **not** anti-patterns (do not flag as baseline smells):

- Targeted module-boundary fault injection that verifies received arguments.
- Skips that declare a missing behaviour the report checkers accept on that system.
- Fail-closed checks that reject or over-report when judgment is ambiguous.

Prevent a pattern by structure first, then by lint or typecheck, and by these standards and review only where neither can judge it.

Apply these five questions to fixes as well, and remove even previously accepted "known limits" (such as local copies of shared `within`) whenever they trigger any question. Scope creep during an active PR is an operational issue rather than a code anti-pattern; log newly discovered sites as follow-ups.

---

## Assertions

Assertions must fail when the unit under test breaks.

- **Reach every assertion:** A test reaches its assertions on every passing path, because an assertion inside a branch or an empty loop passes by not running.
- **Assert what is visible first:** Assert first what the caller or the user observes, because internal state can be right while the visible result is wrong.
- **Separate rejections from normal values:** Assert rejections and normal return values separately. When delivery is the contract, verify what the receiving peer (fake program or server) actually observed.
- **Verify intentional failures by exit code and stable identifier:** Run intentional failure cases in isolation, assert the exit code, and verify that the only failure reported matches the expected stable identifier (`apps/web/e2e/support/shared-settings.spec.ts`), so an earlier setup error or extra failure does not pass as the expected failure.
- **Verify presence before inequality:** Before asserting two optional values differ, assert each value is present.
- **Compare first, take a value out only for the next step:** Compare the whole answer, because a failed comparison already shows what is missing. Take a value out through a check that names it (`present`) when the next action needs it, and never as a substitute for a wait.
- **Name the part of the scene that broke:** A failure the test or its support throws identifies by class and `code` which preparation or observation went wrong, so it does not read as a product defect.
- **Assert expected items, not counts:** Compare concrete expected entries (order-independently when order is not part of the contract) rather than lengths alone.
- **Prove ordering with gates:** When ordering is a contract, hold the earlier step with a gate to verify the later step has not started, and verify rejected steps produce no downstream effect.
- **Exercise HTTP routes through the server boundary:** Assert method, status, and body via real HTTP requests (`apps/server/test/tool-routes.test.ts`), not framework internals such as Express `router.stack`.
- **Read replies through the contract:** Check the exact status and parse the body in one step, refusing fields the contract does not describe, and take the type from the schema instead of naming it at the call site.
- **Identify expected failures by stable identifiers, not message text:** Distinguish expected failures by error type, code, or structured fields rather than prose, because substrings and regexes let unrelated failures pass while pinning exact text spreads edits across tests whenever phrasing changes (and ties tests to the upstream version for third-party messages). When no distinguishing identifier exists, add one where the failure is produced.
- **Inspect and narrow every rejection:** Await every async operation and assertion, narrow every caught error to its exact expected kind (`instanceof`, dedicated predicate, or specific `code`/`name`), and rethrow everything else. When a wait must distinguish timeout from check failure, return timeout as state via `deadline.part(ms)` (e.g., `endsWithin` in `packages/db/src/client.test.ts`) rather than branching inside a rejection handler, and assert on that state rather than runner timeout wording (such as `Timed out in waitUntil!`). Keep gate executors free of work that can throw synchronously (even without `reject`, a synchronous throw rejects the promise). *Review check:* verify catches reject overly broad types (`error instanceof Error`, `name === "Error"`), opaque predicates, or catch-all value mappings.
- **Preserve causes in stored state and verdicts:** Store verification state and failure cause together as one discriminated value (verified vs. unverified-with-cause), carry causes into final verdicts, and assert on the full result value so failures appear in test output. *Review check:* verify errors stored into variables or state objects actually reach the final verdict rather than being dropped across function boundaries.
- **Handle deferred promises with `awaitedLater`:** Any promise that may reject before it is awaited must be wrapped with `awaitedLater` (`@babojubot/process/test-cleanup`) at creation, stored directly in a `const` or object property (never pushed into an array), and awaited on every execution path. *Review check:* trace promises stored in object properties, passed to helper functions, or awaited inside callbacks whose invocation lint cannot statically prove.
- **Settle route and fake-server handlers with owners:** In Playwright tests, manage route handlers that hold a request or do work through `routeWork` (`apps/web/e2e/support/route-work.ts`), whose owner settles and detaches them before the page closes. A mid-test `unrouteAll({ behavior: "wait" })` also detaches what shared fixtures attached to that page, so end only your own interception there. Wrap async fake HTTP server handlers with `answering` (`@babojubot/runtime/testing`), and handle page closure structurally through owner teardown rather than matching error names or message text.
- **Derive expected values independently:** Decide expected values before reading the implementation, computing them from the specification, reviewed examples, or independent logic rather than duplicating the product formula under test (distinct from enumerating cases from contract schemas or testing idempotency/reference identity).
- **Use snapshots narrowly:** Use snapshots only when the exact output format itself is the contract (exported documents, accessibility trees) and small enough to review. Otherwise assert only the fields under test (`toMatchObject`), and explain any snapshot contract update in the PR.
- **Test affected rejection, failure, and boundary paths:** When testing a new public contract (HTTP route, organization tool, UI flow), cover the rejection, failure, and boundary cases affected by the change (such as cross-organization denial, invalid/empty input, persistence failure, and concurrent updates)—confirming no storage or Event side effects occur after rejection.
- **Verify new assertions go red:** Temporarily introduce the defect a new or modified assertion prevents, confirm the test fails, revert, and report the check in the PR.

---

## Test Data

A type in a test claims only what the test checked. Incomplete test doubles made to pass as real types silently miss contract changes.

- **Construct complete, type-checked values:** Build realistic data verified with `satisfies T` or explicit type annotations, reusing shared fixtures and builders (`fakeDeclarations`, `createScriptedRuntime`). Extract a shared builder whenever the same shape recurs across test files.
- **Narrow parameter types instead of fabricating fields:** When a function genuinely reads only a subset of fields, narrow its parameter type (`Pick<T, …>` or an existing narrow deps type) and let typecheck verify all callers.
- **Keep the unit under test real:** Replace only what the unit under test calls, because a double in its own place tests the double. A double keeps the type of what it replaces, so a changed signature fails at the double.
- **Make an untouched dependency fail by name:** Supply a value of the real type whose use fails with a named failure (`unusedDatabase()` for the database), so a path that starts using it points at that dependency.
- **Isolate intentional contract violations:** Seed legacy database shapes via SQL as they actually arrive. Break one field of an otherwise type-checked value and expect the type error at that field, so the compiler keeps checking the rest.
- **Tell an acted end from a broken fake:** An end that a fake program acts out and a failure of the fake itself must surface separately. The owner that launches and cleans up the fake checks this, not the test body.

---

## Time

Tests whose outcome depends on wall-clock speed fail on slower CI runners (Windows 2 vCPU, macOS 3 vCPU).

- **Wait on observable state:** Take a committed state change, or the end of the work that causes it, as the barrier; elapsed time and tick counts are not barriers, and a deadline that passes reports missing evidence, never success. Subscribe before the first read, and read the authoritative state again after each notification. Only state that nothing announces is re-read on a timer, behind the interface of the resource being observed: the caller names a subject, not an operation to retry, and a failed read ends the wait with its cause. Retrying assertions on what the browser shows follow [UI](#ui).
- **Assert UI invariants per frame instead of wall-clock duration:** Record UI invariants per frame and assert both non-empty samples and invariant preservation; measure wall-clock latency only in dedicated benchmarks (`apps/web/bench/`). A recorder captures one direct sample when stopped instead of expecting another animation frame to run.
- **Control timer order with a clock the test moves:** Give the clock that decides an outcome to the module that owns that decision. A test that holds a peer must control that same clock independently of its reporting and cleanup deadlines. Confirm setup readiness before measuring timeouts. Whenever timer vs. process ordering or timer-vs-timer ordering affects the result, move the clock that owns the decision by hand—`manualClock` (`@babojubot/process/test-support`) for code that takes a clock, an IPC clock test entrypoint for spawned processes, the runner's fake timers for code that takes none—and advance it only after observing that the peer is held at the intended point of its protocol. Whichever clock a test moves, only the timers that decide its result move with it; the outer test owner's deadline, child I/O, and that owner's cleanup stay on real time. Treat same-duration Node timers as unordered and control their sequence through the moved clock.
- **Bound each test by one tier, not by summed limits:** A test runs inside one test deadline whose budget is the tier named once for its file or test through the runner adapter (`testFolders({ tier })`); the adapter derives the runner timeout from that tier, so tests and test configs carry no timeout numbers. The limits Playwright puts on a single action, navigation, or assertion come from the same tiers in its config, bound that one operation, and never extend the test's budget. Every owner wait takes the smaller of its stage cap and the remaining budget and names its stage by a registered code. Start and await work whose end the test must own in the same owner step, so cleanup cannot overtake it (lint: `tests/no-bare-file-call` catches direct `node:fs/promises` calls in a test or hook body only). A timeout of that body stage identifies where the caller began waiting. A plain owner wait takes only an observation the owner made. *Review check:* sequential waits share the test's deadline rather than each creating its own timeout.
- **A reporting deadline covers the limits the healthy path waits out, and measurements are never its basis:** A stage cap is a stage tier or a named product limit, imported from the product constant, that the healthy path (including a legitimate fallback path) waits out to its end. A limit that only cuts a stuck path is added nowhere, because whichever bound fires first reports the stage still running. A cap that wraps an inner product limit takes its margin from the tier module. Tier values rest on established defaults, never on observed durations. When the healthy path waits out a product limit longer than its tier, exercise that limit through an injected clock or the product's own configuration, and confirm the default once at the module boundary. Suite-scope preparation runs under the setup stage tier and the product limit it waits on.
- **Budget cleanup by its own chain, apart from the body:** Closing the owner cancels what declared cancellation, then confirms every end and releases every resource under each stage's own named limit, so one stuck resource never keeps another from being released. Resources are released in reverse acquisition order; only an acquisition declared independent is released alongside the others. The owner computes the longest cleanup chain from these declarations and refuses an acquisition that would exceed the cleanup limit. Runner adapters place cleanup where their runner runs it and never count it inside the body budget. A call that the product may attempt again counts every attempt in that chain, and the test that makes the call says so where it makes it.
- **Keep every failure across a deadline:** A deadline failure is reported together with the failures that happened before it, and a stage that fails after its deadline has passed surfaces as a late failure rather than being dropped.
- **Derive silent kill timeouts from tiers:** A CI step running test suites covers one stuck test (the larger of its largest tier and the setup stage, plus the cleanup limit), the suites' teardown limit, and its recorded normal runtime; two or more simultaneous hangs are a failure path the step cuts. A job covers its steps plus setup and reporting margin. `scripts/ci-test-gate.test.mjs` computes these limits from the tier module, and a step whose command the gate cannot read fails the gate. The normal runtime is the only measured term, and it bounds no reported outcome.
- **Wait for a completion barrier before asserting "nothing happened":** Assert the absence of a side effect after the work that would produce it has ended, as reported by the part the product itself registers that work with, or while an identified gate still holds that work back. The barrier only observes: work the product should have started and did not is a failure, not something the test starts for it. Elapsed silence and an idle-looking snapshot prove neither.

---

## Ordering

Tests that race with product code fail intermittently.

- **Attach output and exit listeners before triggering work:** Buffer complete stdout/stderr lines and register `exit`/`error` listeners before sending the triggering signal or input.
- **Wait for both process exit and stream end:** Wait (bounded) for both `exit` and stdout/stderr `end` before asserting child output, and stop waiting for lines on stream `end`. A program ends in one shape, `process.exit(await afterOutput(…))`, so that its output reaches the reader first; lint refuses every other use of `process.exit`.
- **Target newly created artifacts, not recycled text:** Wait on state or identifiers created by the current action rather than text that may already be on screen.
- **Synchronize views before editing:** Wait for a view to reflect an upstream change before typing into it, and confirm saves via the server response payload rather than click completion or button disabled state.
- **Test races deterministically with gates:** Use one deterministic gate-controlled race test plus one real integration test instead of stress loops. Sending works together does not make them overlap: queue them on the row they share with `queuedOn`, or hold each at a gate until all have arrived. Release gates, cancel, or send input only after observing an explicit arrival signal (prompt, received request, progress message). *Review check:* ensure fake programs, child code strings, and input-sending timers do not use wall-clock `setTimeout` as an ordering signal.
- **Synchronize with spawned fixtures through a connection:** Use an acknowledged connection or an explicit signal, never watching or re-reading marker files; a folder watch can miss changes made before it starts.
- **Trigger gated requests explicitly:** Trigger a deterministic action or no-wake event directly from the test to produce the request you want to hold, rather than waiting on incidental background refreshes.

---

## Isolation

Shared state across tests makes outcomes depend on execution order and concurrency.

- **Isolate environment, ports, folders, and databases per test:** Hand the owner the restoration (`owner.restore(() => { vi.unstubAllEnvs(); })`) before `vi.stubEnv`, so a prior cleanup failure cannot skip it. Pass fresh env objects to child processes with test-only keys set explicitly on every branch. Pass owner-created temp folders as `BABOJUBOT_HOME`, and use per-test databases (`acquireTestDatabase`) whenever the code under test queries globally.
- **Make every test pass when run alone by name:** Keep mutable state inside each test; file-scope data must be genuinely immutable (`Object.freeze` / `as const`). *Review check:* verify helper functions, closure variables, and helper-returned objects do not share mutable state across tests. Test post-teardown state by running an isolated child test run rather than chaining tests.
- **Isolate test data instead of wiping it through the unit under test:** Isolate state with dedicated databases or organizations so a defect in a cleanup mutation cannot cascade into unrelated tests.
- **Keep E2E specs safe on the shared server:** Select your own organization by ID (not display name), filter global queries to your own database/runs, use an isolated server (`apps/web/e2e/support/isolated-server.ts`) for empty-state checks, total counts, or fixed-clock date assertions (`withServerClock`), restore global settings via `apps/web/e2e/support/shared-settings.ts`, and leave the shared server idle between tests: the round of `owner.ts`'s `test` stops every open organization, confirms that its runs ended, and refuses to start on a server an earlier test left busy. Start every creation through the owner (`createdOrganization` · `createdOnScreen`), so that one the body abandoned still ends inside its round (*review check* for a creation submitted on screen or through a helper; lint sees only a request whose address is readable at the call).
- **Check spread Vitest setup configs for lazy imports:** In Vitest `setupFiles` registered through spread helpers (`...suiteTest(…)`) that lint cannot trace statically, verify repository modules are loaded lazily via `await import(…)` inside hooks so per-file `vi.mock` doubles apply.

---

## Cleanup

Incomplete cleanup locks folders on Windows and leaves orphan processes that interfere with subsequent tests.

- **Register before start through one test resource owner:** Acquire folders, child processes, trees, servers, sockets, listeners, databases, and cancellable runs through the test's resource owner and its acquisition entrypoints, and await real work as the owner's step. The owner closes synchronously on teardown, disarms call contexts, cancels in-flight acquisitions that declared cancellation and confirms each end within its declared limit, releases resources in reverse order with only acquisitions declared independent released alongside, and deletes folders only after every user is confirmed ended.
  - Register per-file double resets first in the owner (`beforeEach(() => folders.restore(reset))`) so they run last, and never declare such a step independent. Prepare a resource the whole file shares in `beforeAll(() => runSuiteSetup(…))`, whose returned close the runner calls at the end.
  - When testing a resource owner itself, drive the owner under test through its package entry that takes an injected clock, inside the test's own owner, which holds the real resources the owner under test touches; keep the cleanup under test outside the outer owner's `own`, where one release limit would trap its failure-collecting chain.
  - Wrap imported provider factories once with `owning` so every connection created through a passed factory is cleaned up after its run even on failure.
- **Route all resource release and failure handling through the owner:**
  - Keep `close`/`stop` internal to owner-managed resources and call `owner.end(handle)` for mid-test release.
  - Wait on acquisitions with `owner.within` or `owner.rejection` by stage code; the wait reads the cap the acquisition declared, so the body and cleanup cannot disagree on it.
  - Schedule folder and DB deletion exclusively through post-confirmation owner phases (`"remove folder"`, `{ removeFolders }`, `{ whenEnded }`, or `adopt` after confirming peer teardown) (*review check* for a removal inside a named release callback, which `product/folder-removal` does not trace).
  - Register assertions on cleanup return values (such as a non-rejecting `dispose` home result) as cleanup steps themselves so they still run when the test body or another cleanup fails (*review check* for cleanup-captured values read only afterward).
  - For tests that deliberately fail start/release or leave an unconfirmable end, provide `failedStart`/`failedRelease`/`endConfirmedBy` confirmation steps and place intentionally unconfirmable folders that only doubles use under `testRunFolder()` (`@babojubot/process/run-folder`); a folder a real process uses belongs to the owner of that process, which keeps it when its end is unconfirmed (`refuseRealUserInRunFolder` refuses the db test helpers' real starts there).
- **Keep independent cleanups independent and preserve every failure:** Register unrelated cleanups separately; chain only steps with a true ordering dependency (e.g., stop process before removing its folder). Multi-step teardown helpers (`close`, `stop`, `dispose`) must try every step and aggregate failures (`attemptAll`, `attemptEach`). Give each cleanup stage its own named limit instead of wrapping a failure-collecting teardown in one outer timeout that hides earlier failures; keep dependent steps in the owner's reverse release order and declare an acquisition independent only when it shares nothing with the others.
- **Observe the end of a process through the handle retained at launch or an owned lifetime connection:** A process number, command line, start-time comparison, missing file, or unanswered request does not establish that the original process has ended, and a number is a record, not a handle to signal or to ask about. To assert that another program survived an action, ask that program after the action and await its matching reply; a cached open flag or the absence of an exit event is not a reply. If its end is unconfirmed, preserve the folder and report the cause.
- **Use the filesystem result to describe the entry, not the lifetime of its former user:** Distinguish absence, unexpected I/O failure, and a folder intentionally kept, with `entryState` (`@babojubot/process/test-support`) in tests. Clearly distinguish deleted, intentionally kept (end unconfirmed), and deletion-unconfirmed in logs and results (*review check*).
- **Auto-release gates and isolate module-boundary doubles per test:**
  - Create gates via `owner.gate()` (or `holds.gate()`) so teardown releases them in its first synchronous step (`atClose`), and wait with `owner.wait` and its `unless` acquisition so peer rejections unblock the wait. (Only tests specifically exercising a closed gate during teardown manage release in the body's success and failure paths; *review check*.)
  - Pass the test's holding owner (`holdingTest(folders)`) explicitly through test context into callbacks and helpers instead of adding a "find the currently open owner" lookup (which lets a late callback from an earlier test register onto the next test's owner).
  - Capture hoisted/module state in test doubles before the first `await`, replace recording containers on reset instead of mutating them in place, keep timeouts and checks outside product/double callbacks (a failure inside a callback gets folded into product failure handling, so the callback records what came and the test body checks it), and pre-acquire resources in the test body rather than inside policy/event callbacks (*review check* for imported fault containers, helper calls after `await`, callback timeouts and checks, and callback resource allocation). Shared double files must export only double factory functions—never bare double functions, double objects, or double classes (*review check*).
  - Scope injected faults to test-unique paths (`@babojubot/process/fs-swap`) or per-call async context via `callArming` (`@babojubot/process/call-arming`) / `callAttribution` rather than ambient global state, and assert that the injected fault actually fired.

---

## UI

Page-wide queries and one-shot reads make E2E tests brittle across layouts and render timings.

- **Scope locators to their semantic region:** Keep locators scoped to the target organization, conversation, or section (lint sees only page-wide text queries and picks by order). Use page-level queries only for genuinely unique global elements (open dialog, page heading, named landmark, or asserting zero errors anywhere); locate alerts and status messages beside their owning form or region.
- **Assert exact navigation targets:** Match the single expected URL rather than regex patterns that also accept similarly named routes.
- **Use retrying web-first assertions across helpers and `evaluate`:** Assert UI state with retrying web-first assertions (`toBeChecked`, `toHaveAttribute`, `toHaveCount`, `expect.poll`). *Review check:* trace what lint does not, a one-shot read that a helper in another file returns or that decides which path the test takes. Read a pre-action value once only when comparing before vs. after. A retried observation reads only what the browser shows: it performs no action, and the server state a test waits for is read in an owner step, after subscribing and again on each change (`tests/no-request-in-ui-poll`; *review check* for requests hidden inside helpers). A rendering assertion replaces a server read only when it proves the same fact about the same action and entity, and a server Event does not prove that the view applied it.
- **Read layout only after this action's result is on screen:** Name the visible fact that only this action's result makes true and take the value through `apps/web/e2e/support/layout.ts`, adding the final relation when a later effect still moves the layout. Two equal reads, a quiet frame, or a received reply do not prove that the view applied the result. *Review check:* the named fact was false before the action, and a claim about a whole screen names every region that loads on its own.
- **Prove an absence after the last effect that could break it:** An assertion that focus, scroll, or content stayed passes on its first read, so place it after an on-screen event that the product's code orders behind that effect. *Review check:* name the code that gives this order.

---

## OS Differences

Local development runs on Linux, so macOS and Windows code paths often execute first in CI.

- **Verify platform-specific branches on their target OS in CI:** A Linux pass is not evidence for macOS or Windows branches.
- **Declare what a test cannot run without:** Declare the needed behaviour on that test or group, and let the same judgment decide both whether it runs and the reason its report records. Never count a result without a reason, or one that could not be checked, as a pass.
- **Limit "this vs. rest" checks to platform and signal unions:** Checking `process.platform === "win32"` is appropriate for Node platform/signal sets; for repo-owned or library unions, branch exhaustively per [Product Code](#product-code).

---

## CI Configuration

CI must fail loudly when tests are skipped, missing, or blocked by environment issues.

- **Gate on executed and passed counts, not exit codes:** Register every test suite in `scripts/test-suites.ts` (`suiteTest` for Vitest, `run-node-tests.mjs` for `node:test`) and verify machine-readable reports (`check-test-reports.mjs`, `check-e2e-report.mjs`) with `BABOJUBOT_REQUIRE_TEST_REPORTS` in CI. Any selective runner must reject unknown names or empty selections.
- **Require external capabilities via explicit env flags:** Check optional host tools (Docker, python pty, systemd user scope, curl, disk mounts, Windows link privileges) with `probeEnvironment` (`@babojubot/process/test-support`). Set explicit `BABOJUBOT_REQUIRE_*` flags in CI jobs so missing capabilities fail with command, exit code, and stderr rather than skipping silently or inferring requirements from generic `CI`.
- **Retry only transient download/install failures:** Retry timeouts, connection failures, and 5xx a bounded number of times within the step timeout; fail immediately on all other errors.

---

## Fixing Failing Tests

Fixing only one symptom leaves the same broken pattern to be copied elsewhere.

- **Eliminate the root pattern repository-wide:** Search for and fix every occurrence of the same root cause across the codebase; document any intentionally deferred site and reason in the PR.
- **Keep a changed assertion as strict:** A changed assertion still tells apart everything the old one did, because a looser one hides the defect that made it fail.
- **Justify timeout changes:** When raising a timeout, state in the PR what it measures. If unrelated setup work leaked into the timed window, move setup outside the timeout instead of inflating the limit.

---

## Product Code

These rules govern product code, development scripts (`scripts/`), and agent tooling (`.agents/scripts/`).

- **Product code has product callers:** A function, option, or record exists because the product uses it. When a test needs to observe or drive something, hand the product a part it already depends on and ask that part.
- **Report only a confirmed end:** A completion result names what its owner has confirmed. Losing the means to observe an operation is not confirmation that it completed.
- **Run all independent cleanups and preserve root causes:** Execute every independent cleanup step even when an earlier one fails, collecting failures via `attemptAll`, `attemptEach`, and `combinedFailure` (`@babojubot/contracts`; `attempt::all_of` in Rust; `continueAfterFailure` for synchronous cleanups). Place steps sequentially in one named helper only when the later step genuinely depends on the earlier step's success. *Review check:* verify claimed ordering dependencies, confirm no failure is dropped into an outer flag or log-only branch, and audit all callers whenever a function changes from swallowing errors to throwing or rejecting.
- **Launch and terminate process trees through `@babojubot/process`:** Start long-lived children with `launchTree` and terminate via its `stop()` on every exit path, propagating failure if full tree termination cannot be confirmed; use `runTree` for bounded commands. After a leader exits, stop the tree and drain the closed streams instead of waiting on elapsed time for remaining tree output to close. Require full-tree confirmation through the native supervisor (delegating restart recovery to `cleanThroughSupervisor`) rather than leader-only checks, direct Node spawning, or raw PID signaling. Judge a command's answer and the end of its tree separately, and pass on every end that was not confirmed. *Review check:* verify no control path leaks a launched tree and no dynamically constructed command variable invokes a kill utility.
- **Bound every command and multi-stage wait with one absolute deadline:** Short commands that do not run under `launchTree` must use `runCommand` (exit only) or `readCommand` (output as an answer) / `boundChild` with `SIGKILL` escalation and an outer timeout exceeding any external tool timeout. Multi-stage waits (polling, backoff sleeps, response body reads) must share one absolute abort deadline across all waiting stages, releasing it before post-wait processing (*review check* for logical wait boundaries).
- **Make multi-resource owners own acquisition synchronously:** Resource owners (relays, run folders) must create and register resources in the same synchronous turn, mark closing in the first synchronous turn to reject later acquisitions, await `listenAttempt` before closing servers, and pass one lifecycle signal through async acquisitions (discarding un-cancellable lookups and owning created sockets/servers before closing resolves). *Review check:* trace async acquisitions across `await` to ensure nothing attaches after close starts.
- **Verify process liveness through bound handles:** Check supervisor tree state or a bound connection (`ownerAlive`, `acquireLifelines`) rather than assuming a stored PID still identifies the original process via signal 0.
- **Map only documented "absent" exit codes to empty results:** Translate only a command's documented "not found" exit code (centralized per command) to empty; fail or report via `orIfProbeFailed` on all other codes. Preserve `stopped` reasons and terminating signals into diagnostics rather than collapsing them to generic "no exit code" or `"killed"` text (*review check* for field-preserving mappings and raw `code === 0` returns).
- **Name only the causes you confirmed:** Where a caller turns a failure into one of its own, give a specific code only to a cause it has confirmed, and carry every other failure on as unverified with the original as its `cause`, because one code for both makes an unknown failure read as a known one.
- **Judge a query by its answers, and its cleanup separately:** A query succeeds only when every answer its protocol requires has arrived complete, and an exit status that the protocol defines as an answer is one of them. Ending the program after that is cleanup: confirm it separately, and report cleanup that could not be confirmed as its own failure.
- **Fail closed and handle errors with named intent helpers:** Propagate errors or handle them explicitly via `@babojubot/contracts` (`@babojubot/contracts/failure`) helpers by intent:
  - `orIfMissing` — convert only documented absence; let permission/I/O errors surface.
  - `continueAfterFailure` — log the cause and continue.
  - `orIfProbeFailed` — wrap I/O probes that have a defined safe fallback, logging the cause; handle expected absence separately via `orIfMissing` rather than folding normal absence into a probe failure.
  - `orIfUnreadable` — wrap pure synchronous parsing only; perform file/network reads outside (*review check* for synchronous I/O inside helper calls).
  - `settled` — await completion while leaving rejection handling to the primary consumer; do not chain follow-up work inside its argument, because no consumer receives a rejection from that follow-up (enforced by `product/no-chained-settled`; *review check* for follow-up work chained inside called functions or promise variables also read outside `settled`—verify any follow-up rejection reaches the awaiting consumer).
  Security, isolation, and policy checks must fail closed, load shared request-independent policy inputs at one boundary, and propagate "unverifiable" rather than folding failures into "safe" or empty lists (*review check* for unguarded policy inputs and non-optional `?? []` defaults). For piped streams, observe every stream via `stream.finished`, close all streams on abnormal termination, and route mid-response request errors through a single error handler.
- **Let the type carry what the code has shown:** A value from outside the type system is unknown until the boundary that receives it has checked it, and from there its type travels with it. Where the code knows something the compiler cannot see, move that knowledge into the type instead of restating it at the point of use. `invariantBroken` is for a fact that something outside TypeScript guarantees, and its message names what was broken. *Review check:* a predicate, a generic, or a helper whose signature promises more than its body checks makes the same unproven claim out of the linter's sight, and so does turning a missing value into an empty one.
- **Pass a diagnostic's event, values, and cause apart:** Write every product diagnostic line through `diagnostic` (`@babojubot/contracts/diagnostic`) with a fixed event and text, its values as fields, and the failure as its `cause`. A value or an error message written into the text cannot be read apart from it, and text received from a program or a peer can carry credentials or model output into the logs, so it goes in neither the text nor the fields.
- **Tell the user what only they can settle:** When a start, a stop, or a cleanup leaves something that the product has confirmed needs the user to act, show in the product what is left and what to do until it is settled, because a diagnostic alone never reaches the person who must act.
- **Serialize coalesced re-runs with `RerunLoop` / `RerunLoops`:** Reuse `RerunLoop` (`apps/server/src/rerun-loop.ts`) instead of hand-rolling `running`/`again` flags or per-key maps, supplying synchronous `onError` and `onIdle` callbacks.
- **Protect dynamic lookups keyed by external input:** Use `Map` (or check `Object.hasOwn(obj, key)` and construct via `Map` / `Object.fromEntries`) whenever keys originate from external input (CLI args, env vars, HTTP params, files, other processes) to avoid inherited prototype hits (`constructor`, `__proto__`). *Review check:* catch dynamic `obj[externalKey]` reads/writes that lint cannot distinguish from static keys.
- **Branch exhaustively over 3+ member unions:** Use exhaustive `switch` statements rather than negations or catch-all `else`/`??` fallbacks that silently absorb future variants. Centralize shared predicates (`isClosedStage`, `isPausedStage`, `runEnded`) in the union's owning module, derive SQL/UI lists from them, and keep contract schemas and DB migrations aligned. *Review check:* flag `if`/ternary cascades ending in a constant `else`, lookup-table `??` fallbacks, negated boolean helpers, widened `string` comparisons, multi-hop aliases/closures inside `||`, re-reading narrowed properties after `await`, and duplicate `switch` copies of centralized predicates.
- **Reuse contract lists and predicates:** Import canonical lists and predicates from `@babojubot/contracts` rather than duplicating literals.
- **Use handle-based file operations on untrusted paths (`@babojubot/files`):** Open and inspect the same handle rather than checking a path and reopening it later (*review check* for non-`node:fs` APIs like `node:sqlite`, string-embedded scripts, and cross-function path checks). Use `openRegularFile` for single untrusted files, `inFolder` or `enterFolder` (loading helper processes as modules; copying to a server-private temp folder for path-only tools) for untrusted directories, `removeConfirmed` to delete verified files (reporting folder-relative names rather than `/proc/self/fd/…`), and `publishFile` for atomic replacement without masking root errors on temp cleanup. Inside a verified folder, open file contents through a verified handle rather than a plain path open, because resolving the final entry by name follows symlinks and lets the target change between check and use (*review check* for plain path opens inside verified folders, which `product/no-own-untrusted-open` does not catch). Treat only verified absence as safe via centralized exhaustive classification, returning distinct reasons for present, absent, and unverifiable (*review check* for data flow into agent-writable folders).
- **Test organization boundaries and approvals at public entrypoints:** Verify refusal through HTTP routes and organization tools, not internal helper functions alone. Give a new entrypoint its own line in the refusal table of its kind ([owner routes](../../apps/server/test/owner-refusals.test.ts), [organization tools](../../apps/server/test/tool-refusals.test.ts)), because no other test fails when its handler forgets the organization or the stage.

---

## Comments

Comments are not guaranteed to stay current when code changes, agents imitate surrounding comments as vetted conventions, and every comment line costs context whenever an agent opens a file—keep only what cannot be read from the code itself.

- **Do not restate names or types:** Never repeat what an identifier or type already expresses; when intent is unclear, rename the symbol or narrow the type instead.
- **Keep change history out of comments and test titles:** Past behavior, review rounds, and delivery scope belong in git history and PR descriptions; test, suite, and step titles state the guarded behavior (*review check* for unnumbered history prose).
- **Place contracts in stronger homes first:** Enforce and record contracts in order of strength—types and names, then tests, then the owning doc ([documentation](documentation.md))—reserving comments for single-site facts that fit none of those.
- **Keep surviving comments brief and focused on "why":** Limit comments to brief explanations of facts invisible in code—external constraints, reasons for counterintuitive choices, or the basis for a constant or threshold.
- **Do not defend workarounds with comments:** Fix fragile patterns at the root or enforce their constraints structurally or with lint rather than excusing them in comments, which teaches agents to copy the workaround as convention.

*Review check:* for every added comment, ask what would be lost if it were deleted and whether types, tests, or docs already cover it; remove it if nothing is lost.

<!-- Some sentences are adapted from Flutter (BSD-3-Clause), from TigerBeetle, Kubernetes and rust-analyzer (Apache-2.0) and from mattpocock/skills (MIT). -->
