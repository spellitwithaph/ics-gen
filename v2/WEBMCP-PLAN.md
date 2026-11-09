# v2 WebMCP implementation checklist

Branch: `feature/v2-webmcp`. Keep stable v1 at `/` untouched. No merge or push until user testing/review. Work sequentially in this checkout; no worktrees or parallel agents.

## Goals

Expose the current browser calendar through a small imperative WebMCP interface, using shared validated actions rather than synthetic form clicks. Retain static hosting, no build step, zero runtime dependencies, strict CSP, and graceful operation without WebMCP. Make tool use visible and testable.

## Ordered milestones

- [ ] 1. Shared actions and tests: read calendar/list/get; atomic batch creation, patch update, removal, preview/append/replace ICS import, bounded/chunkable ICS export, calendar options; stable opaque event IDs separate from ICS UID; runtime validation; explicit dates/zones/DST; revision checks; idempotency; cancellation; import warnings and limits.
- [ ] 2. Integrate UI with shared mutation/commit boundary, persistence, render/status/undo. Preserve human drafts, UID, complex recurrence/reminders, restored-data lock, and the 200-event cap. Reads never render/save. Persist opaque IDs if feasible without compromising backward-compatible restore. All mutation paths invalidate stale revisions/approvals.
- [ ] 3. Imperative WebMCP adapter and browser-visible status/privacy/confirmation: nine primary tools (`get_calendar`, `list_events`, `get_event`, `create_events`, `update_event`, `remove_events`, `import_ics`, `export_ics`, `set_calendar_options`), safe annotations, current `document.modelContext` API, initialize after restore, feature detection, safe registration cleanup/cancellation, no cross-origin exposure. Destructive approval must be a real user action tied to exact operation and revision; no agent-set confirmation boolean. No event text in tool descriptions. Download may remain a human output action; generated ICS must be available directly to agents.
- [ ] 4. Regression and browser acceptance coverage: action/adapter contracts, UI parity, unsupported browser, discovery/actual API invocation where runtime permits, invalid inputs causing no partial mutation, duplicate UIDs/retries/stale state/DST/import limits/persistence failure/cancellation. Independently parse exported ICS. Include repeatable headed Chrome/DevTools MCP testing instructions and natural-language scenarios.
- [ ] 5. Documentation, independent sequential review, fixes, final clean committed branch. Bump README `Last updated` UTC timestamp on every implementation/docs commit. Report real test results and explicitly distinguish mocked adapter tests from native WebMCP browser verification.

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

Record completed milestones, test commands/results, deliberate deviations, and native-browser limitations below as implementation proceeds.
