# v2 WebMCP implementation checklist

Branch: `feature/v2-webmcp`. Keep stable v1 at `/` untouched. No merge or push until user testing/review. Work sequentially in this checkout; no worktrees or parallel agents.

## Goals

Expose the current browser calendar through a small imperative WebMCP interface, using shared validated actions rather than synthetic form clicks. Retain static hosting, no build step, zero runtime dependencies, strict CSP, and graceful operation without WebMCP. Make tool use visible and testable.

## Ordered milestones

- [x] 1. Shared actions and tests: read calendar/list/get; atomic batch creation, patch update, removal, preview/append/replace ICS import, bounded/chunkable ICS export, calendar options; stable opaque event IDs separate from ICS UID; runtime validation; explicit dates/zones/DST; revision checks; idempotency; cancellation; import warnings and limits.
- [x] 2. Integrate UI with shared mutation/commit boundary, persistence, render/status/undo. Preserve human drafts, UID, complex recurrence/reminders, restored-data lock, and the 200-event cap. Reads never render/save. Persist opaque IDs with backward-compatible restore. All mutation paths invalidate stale revisions/approvals.
- [x] 3. Imperative WebMCP adapter and browser-visible status/privacy/confirmation: nine primary tools (`get_calendar`, `list_events`, `get_event`, `create_events`, `update_event`, `remove_events`, `import_ics`, `export_ics`, `set_calendar_options`), safe annotations, current `document.modelContext` API, initialize after restore, feature detection, safe registration cleanup/cancellation, no cross-origin exposure. Destructive approval must be a real user action tied to exact operation and revision; no agent-set confirmation boolean. No event text in tool descriptions. Download may remain a human output action; generated ICS must be available directly to agents.
- [x] 4. Regression and browser acceptance coverage: action/adapter contracts, UI parity, unsupported browser, discovery/actual API invocation where runtime permits, invalid inputs causing no partial mutation, duplicate UIDs/retries/stale state/DST/import limits/persistence failure/cancellation. Independently parse exported ICS. Include repeatable headed Chrome/DevTools MCP testing instructions and natural-language scenarios.
- [x] 5. Documentation, independent sequential review, fixes, final clean committed branch. Bump README `Last updated` UTC timestamp on every implementation/docs commit. Report real test results and explicitly distinguish mocked adapter tests from native WebMCP browser verification.

## Contracts and safety requirements

- JSON inputs only; strict schemas plus defensive runtime validation. Reject unknown/malformed fields and prototype pollution. Bounded arrays/strings and pagination. Errors have actionable codes, field details where appropriate, and current revision.
- Timed events accept an explicit instant with offset/Z OR local wall datetime plus IANA zone, never ambiguous combinations. Reject nonexistent wall times; repeated wall times require explicit disambiguation. All-day values are strict YYYY-MM-DD with exclusive end. Do not silently normalize impossible dates. Define defaults and duration/end mutual exclusions.
- Patch semantics: omitted fields unchanged; documented null clears optional fields; preserve advanced imported properties on unrelated updates. Validate complete candidates before mutation. Stable opaque app IDs must disambiguate repeated imported ICS UIDs; never use sorted indices as external IDs.
- Revisions protect writes against human edits; idempotency protects retried creates/imports; invalidate approvals on intervening edits. Prefer all-or-nothing writes, explicitly report warnings rather than silent skips/truncation.
- Export returns ICS plus filename without clipboard/file-picker/user-activation dependence. Bound outputs and provide a way to retrieve large output in chunks at a consistent revision. Same for event lists.
- Keep generated/user/imported content as data (textContent, untrusted-output hint). Do not add network egress. Explain that an external agent may send tool results to its model provider despite local calendar processing.
- Current official API reference (checked during planning): https://developer.chrome.com/docs/ai/webmcp/imperative-api . `document.modelContext.registerTool`, `getTools`, `executeTool`, execute callback `({args}, {signal})`, optional registration AbortSignal. WebMCP remains experimental; browser/API versions must be recorded in native testing. Older navigator.modelContext examples are not the default target.
- Watchability: tool discovery and invocation log in Chrome DevTools Application > WebMCP. Agent test bridge: `npx chrome-devtools-mcp@latest --categoryExperimentalWebmcp` exposes `list_webmcp_tools` / `execute_webmcp_tool`. This test bridge is separate from the website's runtime dependencies.

## Baseline

- `node v2/tests/run.js`: **108 passed, 0 failed** on 2026-11-09 before changes.
- Stable v1 files must not change except the shared README documentation.

## Results / decisions

### Milestone 1 — completed (2026-11-09)

- Added `v2/calendar-actions.js` as a UMD browser/Node module over the existing
  `IcsGenerator.Calendar` and parser; no dependencies, app/UI files, or stable-v1
  files changed. It exposes exactly the nine planned methods and returns
  structured `{ok, revision, ...}` / `{ok:false, error:{code,message,details?,currentRevision}}`
  envelopes.
- Reads do not render, persist, or advance revision. Writes validate complete
  candidates before a single commit, recheck revision after asynchronous
  destructive approval, observe AbortSignal cancellation before commit, and
  roll back on host commit errors. An external-data fingerprint rejects
  unannounced host edits; `notifyExternalMutation()` advances revision and
  refreshes the baseline.
- IDs use opaque `evt_…` values independent of ICS UID. Hosts can persist the
  aligned `exportIdentities()` array, restore it with `importIdentities(ids)`,
  and preserve an edited object's ID with `transferIdentity(old,new)` before
  calling `notifyExternalMutation()` (including undo/restore paths).
- Host integration: optional pure synchronous `getSettings()` returns
  `{name,desc,includeVtimezone,filename}`; synchronous `onCommit({kind,
  revision,settings,eventIds})` can render/persist/status and return
  `{warnings:[...]}`. `authorizeDestructive(request)` is a private host
  callback required for remove and replace; action arguments cannot grant
  approval. The later adapter must connect this to a real user gesture tied to
  the exact request and revision.
- Explicit semantics: all-day dates are strict `YYYY-MM-DD`, exclusive end,
  default one-day end. Timed events require RFC3339 seconds plus Z/offset or
  `{date,time,timeZone,disambiguation}` wall values; gaps fail and folds require
  `earlier`/`later`. Timed end/duration are exclusive; if both are omitted the
  event is punctual. Floating/unresolved imported times fail closed. Import and
  export cap ICS at 2 MiB; calendar/event cap is 200; event pages cap at 50 and
  export chunks at 65,536 UTF-16 code units. Parser loss/truncation is rejected;
  surfaced warning lists explicitly report when their own output is bounded.
- Tests: `node --check v2/calendar-actions.js`,
  `node --check v2/tests/calendar-actions.test.js`, and
  `node v2/tests/run.js` — **139 passed, 0 failed**. The existing runner
  discovers `calendar-actions.test.js` automatically. Coverage includes
  atomicity, duplicate UIDs, identity hooks, stale revisions, retries, DST,
  strict dates, patch preservation, parser warnings/limits, export round-trip,
  cancellation, and host failures.
- Native WebMCP was not tested; the adapter was not part of milestone 1. The
  baseline above records the pre-change result.

### Milestone 2 — completed (2026-11-09)

- Loaded `calendar-actions.js` before `app.js`; the app restores saved events and
  opaque IDs, creates one closure-private service instance, and only then renders
  and exposes the optional connection seam. The raw calendar is not exported.
- Added trusted synchronous `actions.runHostMutation(kind, mutate, options)` for
  UI-owned mutations. It validates the event cap, detects unsynchronized writes,
  rolls back failures, preserves/assigns identities, and advances revision once
  per effective mutation (with an explicit force option for empty clear and
  filename metadata commits). The app routes human add/edit/duplicate/remove,
  clear, samples, imports, Undo, calendar name/filename, and VTIMEZONE changes
  through this boundary. Tool commits share render, storage, and status handling;
  previous human Undo snapshots are dismissed so they cannot overwrite a newer
  tool write. Reads remain side-effect-free.
- Human event edits transfer the existing opaque ID to the replacement object
  and retain the ICS UID. If a tool updates/removes an event while its form draft
  is open, submitting the stale form is rejected without losing the draft or
  silently converting it to an add. Form drafts are not part of render/save.
- Bumped localStorage envelope to v4 to persist `appId` alongside `uid` and
  options; v1–v3 payloads remain readable. Invalid/missing/duplicate v4 IDs are
  regenerated without dropping valid events, and keep partial-restore storage
  locked. IDs and saved UIDs survive reload and Undo.
- Integration seam contract: after restore, identity import, initial render/status,
  and pending metadata flush, the app optionally calls
  `window.IcsWebMcp.connect({actions, host})`. `actions` is the shared
  nine-operation service instance. `host` supplies settings/runtime metadata,
  pending-metadata flush, status, destructive approval, and cancellation
  callbacks. Milestone 3 consumes this seam without exposing the raw calendar.
- Added a zero-dependency DOM/app harness that executes the real v2 HTML, scripts,
  and app; integration tests cover shared UI/tool state, draft preservation,
  identity across edit/Undo/reload and damaged restore, stale edits, metadata
  flush, VTIMEZONE, replace-import Undo, stale Undo invalidation, and storage
  failure/lock recovery. `node --check` passed for changed JavaScript and
  `node v2/tests/run.js` reports **148 passed, 0 failed**.
- Milestones 3–5 were still unchecked at the end of milestone 2.

### Milestone 3 — WebMCP adapter and trusted approval

- Implemented `v2/webmcp.js` with nine imperative tools, strict schemas,
  annotations, opt-in access, registration rollback, disable/disconnect/page
  lifecycle cleanup, cancellation, and compact status messages.
- Added an accessible Agent tools panel with privacy disclosure and a modal
  review of affected events for removal/replacement. Approval requires a
  trusted click, expires, and is bound to immutable operation data and revision.
  Cancellation and intervening edits revoke pending approval. Confirmed
  destructive tool operations offer the existing one-level Undo.
- Added device-timezone and persistence runtime metadata, mutation observers,
  concise event-list summaries, and adapter/approval regression coverage.
- Recovered the subagent's uncommitted checkpoint after it was closed, verified
  the full suite, and corrected confirmation keyboard focus cycling and a
  registration/disable race before committing.
- Verification: syntax checks and `git diff --check` passed;
  `node v2/tests/run.js`: **157 passed, 0 failed**. Adapter tests use a mock
  `document.modelContext`; native browser verification is milestone 4.
- Milestones 4–5 remain pending.

### Milestone 4 — native browser validation

- Native discovery/invocation works in local **Chrome for Testing 153.0.8010.12**
  through agent-browser's WebMCP commands (no injected modelContext mock).
  Confirmed zero tools before opt-in and all nine after opt-in; `get_calendar`
  and four zoned event creations completed through native WebMCP.
- The first native wall-time edit exposed inherited `timezone` conflicting with
  a replacement wall-time object's zone. Fixed patch normalization to replace
  the inherited zone while still rejecting an explicitly conflicting patch;
  added regression coverage. **158 passed, 0 failed** after this fix.
- Added a repeatable native acceptance expression in
  `v2/tests/native-webmcp-acceptance.js`: **15 browser checks passed**. All
  calendar operations use actual `document.modelContext` discovery/execution;
  none invoke the private action service or inject an API mock. Covers four
  meetings across DST, reminders/multiline text, retry safety, pagination,
  wall-time updates, stale/invalid operations, DST gap/fold rejection, options,
  chunked export independently parsed, import preview/append, duplicate UIDs,
  and visible/persisted state parity.
- Additional native agent-browser invocations verified: trusted removal and
  Undo (6→5→6), rejected cancellation, browser-level invocation cancellation,
  intervening tool mutation revoking pending approval, unsaved human draft
  preservation, disable (zero tools)/re-enable (exactly nine), trusted replacement
  and Undo (6→1→6), synthetic `.click()` unable to approve, modal Tab cycling,
  and stable app ID/UID after reload. Reload correctly requires fresh opt-in.
- Both supported and unsupported browser runs reported **zero page errors**.
  Installed regular **Chrome 138.0.7204.184** does not expose WebMCP: access is
  disabled, the unsupported status is shown, and human sample loading still
  creates three events. Also checked the 390px mobile viewport for overflow.
- Added optional zero-dependency `v2/tests/serve.js`, bound to loopback with
  `Cache-Control: no-store`, to avoid stale cached JS during iterative testing.
  An earlier reload against Python's default static server retained an old
  script; the native acceptance run used the new no-store server and verified
  the wall-time fix. This is test infrastructure, not a production dependency.
- Native Chrome 153 expects JSON-string tool arguments and returns serialized
  JSON. The acceptance expression selects that form for pre-155 browsers and
  object arguments for newer Chrome, without retrying a mutation.
- Local evidence screenshots/receipts are in ignored `./tmp/`; no fixture data
  or screenshots are deployed. No merge/push performed. Documentation and
  independent review remain milestone 5.

### Bounded review-fix pass (2026-11-09)

- Resolved all nine round-1 findings; see `v2/WEBMCP-REVIEW.md` for per-finding
  implementation and regression coverage. The v2 persistence envelope is now
  version 5, with validated revision/idempotency control state committed in the
  same localStorage write as calendar mutations; v1–v4 remain readable.
- Hardened approval argument snapshots, ICS parsing/year boundaries, export
  surrogate-safe progress, RRULE validation, UTF-8 pasted-import limits, UID
  restore locking, Unicode code-point string bounds, and timezone-local approval
  previews. Added a post-discovery disable-race regression.
- Verification: `node v2/tests/run.js` — **176 passed, 0 failed**; changed
  JavaScript syntax checks and `git diff --check` passed. The parent-run native
  Chrome 153 acceptance evidence was not rerun by this fixer. No stable-v1
  source changed; no push, merge, or native session manipulation occurred.
- At this first fixer checkpoint the independent review and `v2/WEBMCP.md`
  guide were still pending. The guide was added in `67be5c2` and revised for the
  page-session contract below; final independent/native gates remain with parent.

### Follow-up persistence regressions (2026-11-09)

- Persist and validate all v2 service settings (`name` 200, `desc` 1000, and
  `filename` 100 Unicode code points plus the VTIMEZONE boolean) in the same
  v5 envelope as events/retry state. Restore exact values, including whitespace
  and multiline descriptions; keep the separate preference key as a legacy
  compatibility path. Fingerprinting treats only absent/null and empty optional
  name/description values as equivalent. Regression coverage includes max-bound
  Unicode values, name-only settings, and a failed VTIMEZONE-key write with
  successful event-envelope restore; invalid v5 settings lock without payload
  overwrite.
- Replace the excessively large per-reload revision jump with a secure random
  monotonic step bounded to 65,536 for valid persisted state. Missing/invalid/
  undurable state gets a fresh 52-bit epoch; exhausted or malformed control
  state cannot fall back to revision zero. Added 100 consecutive reloads with
  replay verification and malformed/exhausted empty-envelope stale-revision tests.
- Verification: `node v2/tests/run.js` — **182 passed, 0 failed**; syntax checks
  and `git diff --check` passed. Native browser tests were not rerun. No guide,
  merge, push, worktree, or other agent was used.

### Native retry follow-up

- Parent reran the 15-case native suite successfully after the persistence fixes,
  and verified long Unicode metadata and multiline description survive reload
  with storage unlocked. A native retry via a different client exposed JSON
  object property order affecting idempotency matching. Request equality now
  canonicalizes object keys recursively (array order remains significant),
  including older persisted payload strings. Different values still conflict.
- Added restored/non-restored retry regressions: **183 passed, 0 failed**.
- Parent native verification after canonicalization: exact cross-client,
  cross-reload retry replays without duplicates; old revisions fail; metadata
  remains unlocked and preserved; invalid ICS dates are rejected; emoji chunk
  boundaries advance/reject appropriately; trusted removal/Undo, browser cancel,
  disable/re-enable, and zero page errors all reverified.

### Independent round-2 review fixes

- Reviewer confirmed all nine round-1 issues fixed, then identified incomplete
  control-state integrity. Control state v2 now checksums calendar, settings,
  revision, and canonical replay entries, and validates unique per-operation IDs.
  Tampered saved replay IDs/revisions lock without overwriting saved payloads.
- Final persistence warnings are retained in create/import replays. Also fixed
  validation of an imported all-day event's implicit next-day end during replay.
- **186 passed, 0 failed** after added integrity/replay regression coverage.
  See `v2/WEBMCP-REVIEW.md` for details. The guide was added in `67be5c2`; final
  targeted review and native acceptance remain parent gates.

### Round-3 numeric revision collision fix

- Parent reproduced that bounded numeric revision steps alone still permit a
  stale native write after undurable updates (durable 1, live 1→2→3, reload to
  revision 2). Added a fresh crypto-backed per-document WebMCP `pageContext`,
  returned by `get_calendar`, required for native mutations and chunked exports,
  optional-but-checked on reads, stripped at the adapter boundary, and never
  persisted. No Math.random fallback: if Web Crypto is unavailable, native
  writes fail closed while human UI remains available.
- Stale-session create/imports run through private replay-only context: only an
  exact retained commit can replay; otherwise `STALE_REVISION`. Other stale
  session writes/exports return `STALE_SESSION`. No adapter auto-injection.
- Tests cover the exact revision collision with two unsaved updates and forced
  step one; all mutation/export categories with matching numeric revision; old
  committed create/import replay; uncached repeated keys; missing/malformed
  tokens; token lifecycle, `getRandomValues` fallback, and crypto failure; and
  core replay-only safeguards.
  Native acceptance wire calls were updated to include the namespace and cover a
  stale-session write, but native browser tests were not run.
- Verification: `node v2/tests/run.js` — **192 passed, 0 failed**; syntax checks
  and `git diff --check` passed. Session scoping, not a large numeric epoch jump,
  is the native cross-document stale-write boundary. The independent round-3
  review and native rerun remained pending at that checkpoint.

### Final native namespace validation

- Parent reran the complete native Chrome 153 suite against control-state v2:
  **15 checks passed**, zero failures. Also verified an unlocked reload and
  changed per-document namespace; old-context committed create AND import replay
  without duplicates; an old-context update with the exact current numeric
  revision rejects (`STALE_SESSION`); uncached old-context creation rejects
  (`STALE_REVISION`). The calendar remains at six fixture events.
- Native tooling redacted the generic field name `sessionId` as though it were
  an authentication credential, preventing an agent from echoing it. Renamed the
  public wire field to **`pageContext`**, which is explicitly nonsecret, and
  verified its exact value is discoverable and usable by the agent. Updated all
  schemas, tests, acceptance script, and guide; behavior is otherwise unchanged.
- Reverified trusted removal/Undo (6→5→6), browser invocation cancellation,
  disable (zero registrations)/re-enable (nine), and zero supported-page errors.
  Latest Chrome 138 unsupported run still loads samples and reports no errors.
- Node regressions remain **192 passed, 0 failed**.

### Completion — 2026-11-09

- Independent GPT-6 Luna xhigh review: **APPROVE**, after checking the exact
  undurable-revision collision, page-context validation, retained replay-only
  exception, and fail-closed secure-randomness behavior. No major findings remain.
  Applied its minor current-session vs stale-session retry-error clarification.
- User/agent guide complete: `v2/WEBMCP.md`, covering contracts, privacy,
  trusted approval, browser setup, observable native calls, repeatable acceptance
  scenarios, unsupported operation, and explicit limitations. README links it.
- All five implementation milestones complete. Automated regressions:
  **192 passed, 0 failed**. Latest native Chrome 153 run: **15 passed, 0 failed**
  plus cross-reload/namespace/replay/approval/Undo/cancellation/lifecycle checks;
  latest unsupported Chrome 138 run retained normal UI with zero page errors.
- Natural-language testing with the user's chosen agent/model and final human
  pre-merge testing remain intentional release gates, not claimed as completed.
  Chrome DevTools MCP and Inspector alternatives are documented, not installed.
- Changes remain on `feature/v2-webmcp`; no main edits, worktrees, push, merge,
  or deployment. Stable v1 source is untouched; README is shared documentation.
