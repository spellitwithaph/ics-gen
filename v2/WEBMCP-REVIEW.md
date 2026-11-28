# Independent WebMCP review — round 1

Reviewed `8486e41..b4c92d8` on `feature/v2-webmcp` using GPT-6 Luna xhigh. Findings below are the reviewer's report, not additional parent-run evidence. Resolution notes will follow.

Showing 1 of 107 activities (limited to 1)

# REQUEST_CHANGES

## Ranked findings

1. **High — revisions and idempotency reset on reload**
   `v2/calendar-actions.js:495–498`; `v2/app.js:2799, 3111`. A new service starts at revision `0` with an empty idempotency cache; neither is restored from the v4 envelope. Repro: create at revision `0` with key `reload-retry-001`, reload, then retry the identical request. The retry succeeds rather than replaying, and the persisted event count becomes **2**. A stale revision can also match the restored calendar after reload.
   **Fix/test:** Persist a revision/session token and enough idempotency state to prevent cross-reload duplicate writes. Test an exact retry and a stale write after reload.

2. **High — mutable arguments can bypass the post-approval revision check**
   `v2/calendar-actions.js:834–839, 913–920`. After awaiting approval, the service checks `args.revision` again, but it is still the caller’s mutable object. Repro: start a replace at revision 1; while approval is pending, create another event (revision 2), change the original args’ revision to 2, then approve. The replacement succeeds at revision 3 and removes the concurrent event, although the review showed only the earlier calendar. The app’s mutation listener cancels this normal UI case, but the action service itself does not guarantee the revision check.
   **Fix/test:** Snapshot validated arguments before any await; compare the captured revision to the current revision. Test concurrent mutation plus retained-args changes during deferred approval.

3. **High — ICS import silently normalizes invalid dates and DST gaps**
   `v2/ics-parse.js:320–337`; `v2/calendar-actions.js:857–888`. Repro: importing `DTSTART:20260230T100000Z` succeeds without warnings as **2026-03-02**. `DTSTART;TZID=America/New_York:20260308T023000` likewise succeeds as 03:30 local, although that wall time does not exist. The action layer receives already-normalized `Date` values, so it cannot reject them.
   **Fix/test:** Validate date/time components and round-trip zoned wall times in the parser; report unimportable values so the action rejects them atomically. Add tests for impossible dates/times and a TZID DST gap.

4. **Medium — export chunks can stall or split a surrogate pair**
   `v2/calendar-actions.js:938–944`. With an emoji in the ICS, requesting a chunk at the emoji’s high-surrogate index with `limit: 1` returns an empty chunk and the same `nextOffset`, so a pagination loop never advances. Starting at the low-surrogate index returns a lone surrogate.
   **Fix/test:** Ensure every non-final chunk advances and both chunk boundaries respect pairs (or reject invalid offsets). Test limit 1 at both emoji code-unit positions and assert progress.

5. **Medium — accepted year range produces malformed dates and ICS**
   `v2/calendar-actions.js:163–173`; `v2/ics.js:133–152, 535–543`. The action accepts years 0001–9999, but `dateString` and ICS formatters do not zero-pad the year. Worse, the generator’s `Date.UTC` maps years 0001–0099 to 1901–1999 when computing an all-day default end. Repro: an all-day start of `0001-01-02` returns `1-01-02`, computes an end in 1901, and emits `DTSTART;VALUE=DATE:10102`. A one-day event on `9999-12-31` emits a year-10000 end.
   **Fix/test:** Make formatting and date arithmetic four-digit-year-safe, and reject any event whose effective end is outside the supported range. Test lower years and both boundary crossings.

6. **Medium — pasted UI imports use character count, not the 2 MiB byte limit**
   `v2/app.js:2414, 2500–2509, 2612`. File imports use `file.size`, but pasted text is checked with `text.length`. A harness repro pasted **2,800,143 UTF-8 bytes** in **1,400,143 UTF-16 units** and imported an event successfully; the action import rejects the same byte size.
   **Fix/test:** Apply the shared UTF-8 byte limit to pasted text before parsing; test multibyte input just over the limit.

7. **Medium — RRULE validation accepts out-of-range values**
   `v2/calendar-actions.js:260–284`. Numeric BY-parts are checked only for numeric syntax. Repro: `FREQ=DAILY;BYMONTH=13` succeeds and is emitted into ICS. Other invalid ranges and a non-UTC date-time `UNTIL` also pass.
   **Fix/test:** Validate RFC 5545 ranges and relevant combinations (at minimum numeric bounds and UTC `UNTIL`); add invalid-rule cases that assert no mutation.

8. **Medium — corrupt saved UIDs are silently regenerated and overwritten**
   `v2/app.js:3063–3077`. A v4 record with a valid event and app ID but a control-character UID gets a fresh UID without setting the partial-restore flag. Initial render then saves over the original record; `storage.locked` remains false. I reproduced this with `"uid":"bad\nuid"`.
   **Fix/test:** Mark invalid/missing UIDs in non-v1 records as a partial restore and retain the storage lock. Add an integration test that checks the original payload remains untouched.

9. **Low — schema and runtime string limits count different units**
   `v2/webmcp.js:34–36`; `v2/calendar-actions.js:142`. JSON Schema `maxLength` counts Unicode code points, while runtime `value.length` counts UTF-16 units. For example, 200 emoji fit a 300-character schema limit but the runtime rejects the title as 400 characters.
   **Fix/test:** Use the same length definition in schema and runtime; add a supplementary-character boundary test.

## Scope and verification

- **Not findings:** The written plan commits to bounded pagination and raw RRULE support; it does not promise filtered lists or structured recurrence options. Their absence is not a plan gap. The pending `v2/WEBMCP.md` guide is likewise acknowledged, not a defect.
- **Tests run:** `node v2/tests/run.js` — **158 passed, 0 failed**. `git diff --check 8486e41...feature/v2-webmcp` passed. I also ran targeted Node reproductions described above; they were not added as tests.
- I treated the supplied Chrome for Testing 153 native WebMCP run and its additional approval/Undo checks as **parent-run native evidence**, not as mocks or tests I performed.
- Checked the shared UI mutation boundary, stale drafts, opaque IDs/Undo/reload paths, schemas, cancellation and approval lifecycle, CSP, content-as-text handling, and outbound requests. No stable-v1 changes beyond `README.md`; no unsafe HTML sinks or new event-data egress found.

## Resolution notes — bounded fixer pass (2026-11-09)

1. **Revisions/idempotency:** v2 envelope is now version 5 with a single `controlState` object (`version:1`, monotonic safe-integer `revision`, calendar/settings fingerprint, and up to 32 replay entries; serialized control state capped at 3 MiB). Successful create/import replay entries are staged before `onCommit`, saved in the same envelope as the mutated calendar, and removed on host-save exceptions. Restore validates the whole control state, binds it to restored calendar/settings, and reconstructs validated responses; malformed/foreign state locks saving and leaves the payload untouched. A restored, trusted revision advances by a cryptographically sampled bounded step (1–65,536); missing, invalid, or undurable state uses a fresh 52-bit epoch, and exhaustion locks rather than falling back to zero. v1–v4 remain readable. Integration tests cover exact create/import replay after reload, stale writes, tampered state, and blocked persistence.
2. **Mutable approval args:** validated JSON arguments are cloned at action invocation entry. Deferred remove and replace tests mutate the original args and advance the calendar before approval; both reject the captured stale revision without losing concurrent events.
3. **ICS dates/DST:** the parser validates Gregorian dates and clock fields, verifies TZID wall-time round trips, reports gaps as unreadable, and resolves folds to the first RFC 5545 occurrence with a warning. Import rejects parser loss atomically. Regression tests cover February 30, out-of-range times, a DST gap, fold selection, and no-partial-import behavior.
4. **Export chunks:** offsets into a low surrogate are rejected; when `limit:1` starts on a high surrogate, the returned chunk includes the full pair (the documented two-code-unit exception) so pagination always advances.
5. **Year range:** generator, parser, and actions use four-digit years and year-safe UTC arithmetic. Event normalization checks effective default/duration ends and zoned wall years; year 0000/10000 crossings fail. Lower-year, upper-bound, and timezone-edge tests were added.
6. **Import byte limit:** pasted text uses the action service's UTF-8 byte counter and 2 MiB constant; file imports continue to use `file.size`. Schema `maxLength` is explicitly documented as code points, not bytes. A multibyte over-limit paste test verifies no state change.
7. **RRULE:** added numeric limits, zero/ordinal checks, real UNTIL dates, matching DATE vs timed UTC UNTIL types, and relevant frequency/BY-part constraints. Valid zero BYHOUR/BYMINUTE/BYSECOND values and an imported complex rule surviving an unrelated patch are covered.
8. **Saved UIDs:** missing or malformed non-v1 UID (including control characters) marks restore partial and locks storage; a live generated UID remains displayable, but the original payload is not overwritten. v5 also preserves the raw option UID required to verify the control-state fingerprint.
9. **Unicode/schema:** runtime string bounds count Unicode code points after rejecting lone surrogates and disallowed controls; schema limits already use the same unit. 200 supplementary-plane title characters pass and 301 fail.

- Approval previews now format timed instants in their selected IANA zone with an explicit zone label; all-day dates stay unchanged.
- **Verification by the first fixer pass:** `node v2/tests/run.js` — **176 passed, 0 failed**; JavaScript syntax checks and `git diff --check` passed. The supplied native Chrome 153 run remains parent-run evidence; no native browser session was run or altered in that pass. The independent review and guide were pending then; the guide was added in `67be5c2` and updated for round 3.

## Round-2 regression fixes (2026-11-09)

1. **Committed service settings:** v5 now saves exact `{name, desc, filename, includeVtimezone}` alongside events and control state in the same envelope, while mirroring the legacy name/filename fields. Restore validates exact setting fields, Unicode code-point maxima (200/1000/100), controls, and alias consistency before trusting the envelope. The v2 UI maxlengths now match the service bounds, and restore preserves exact values without whitespace normalization; the separate VTIMEZONE key remains a v1–v4 compatibility path/preference mirror. Only absent/null and empty optional name/description fingerprint values canonicalize together; actual whitespace or nonempty changes remain distinct. Tests cover max-length Unicode settings, multiline descriptions, leading/trailing whitespace, name-only patches, invalid-setting lock/payload preservation, and VTIMEZONE preference-write failure while event data restores.
2. **Bounded reload revisions:** trusted persisted revisions advance monotonically by a secure random step no greater than 65,536, preventing the prior 2^52-per-reload exhaustion. Missing/invalid/undurable envelopes bootstrap with a fresh 52-bit epoch; malformed empty v5 data therefore cannot expose revision zero, and exhausted revisions lock safely. A 100-reload test verifies monotonicity, the step bound, no lock/exhaustion, and retry replay; malformed and exhausted empty-envelope tests verify revision-zero rejection.

- **Verification by the follow-up fixer:** `node v2/tests/run.js` — **182 passed, 0 failed**; JavaScript syntax checks and `git diff --check` passed. No native browser test was run. The independent round-2 review and guide were pending at that checkpoint; round 2/guide were completed later.

## Independent round-2 review and resolutions

The reviewer confirmed all nine original findings resolved, but requested changes
for saved-control integrity: its fingerprint covered calendar/settings only, so
changing a saved replay app ID or revision did not invalidate the checksum.
It also found that replay warnings omitted final host persistence warnings.

- Control state is now **version 2**. The integrity checksum includes the entire
  canonical transaction: calendar, settings, revision, operation keys, original
  JSON requests, and replay responses. Duplicate event IDs within a replay are
  rejected. Saved ID/revision tampering locks restore and preserves the payload.
  The checksum detects corruption; it is not authentication against same-origin
  code that can already modify localStorage or the live page.
- Final host warnings are copied into the replay cache for both create/import.
  Tests cover warning-bearing in-session retries and persistence after recovery.
  This test also exposed an imported all-day event with no DTEND: replay
  validation now computes its effective default end through the generator,
  matching the original result rather than treating the absent end as null.
- The low-severity HTML maxlength/code-point ergonomics difference remains:
  native HTML maxlength uses UTF-16 units; API/runtime bounds use Unicode code
  points. Valid API settings still persist and display without truncation.
- Parent verification: **186 passed, 0 failed**, with `git diff --check` clean.
  A final targeted reviewer check and the guide remained pending at that checkpoint.

## Round-3 numeric revision collision and resolution (2026-11-09)

The reviewer reproduced a real ambiguity that bounded monotonic numeric revisions
alone cannot prevent: with durable revision 1, two updates can advance the live
page 1→2→3 while writes are blocked; after reload, the restored revision 1 plus
a one-step session increment can again be 2, allowing the old second update to
pass a numeric-only check.

- `webmcp.js` now creates a fresh crypto-backed `pageContext` for each adapter
  connection/document (`crypto.randomUUID()` or 128 random bits from
  `getRandomValues`). The token is not stored and is a namespace, not permission. `get_calendar` returns
  it. The schema/runtime require it for native mutations and export chunks;
  reads may omit it but stale supplied tokens are rejected. The adapter checks
  and strips the token before calling the private numeric-revision action service.
- Old-session create/import requests use a private `context.replayOnly` path:
  only an exact retained idempotency entry can return a replay; a missing,
  uncommitted, or evicted request returns `STALE_REVISION` before it can mutate
  or open approval. Other old-session mutations/exports fail `STALE_SESSION`.
  Missing/malformed tokens fail closed; if crypto is unavailable native writes
  are disabled while human UI mutations remain available. No current token is
  injected into client arguments.
- Added tests for the forced numeric collision after two undurable updates,
  mismatched current-number requests across all mutation/export classes, cached
  create/import replay after reload, repeated uncached keys, missing/malformed
  tokens, per-document token lifecycle, secure `getRandomValues` fallback, and
  crypto-unavailable UI behavior.
  Core action tests verify replay-only cannot commit an uncached create/import.
  The fake modelContext does not add tokens. The native acceptance expression now
  tags wire calls and checks a stale-session update, but was **not run** here.
- Native follow-up: the public namespace is named `pageContext` because generic
  `sessionId` fields were redacted by the agent client. This is not a credential.
  Parent verified native discovery can return and echo it, cross-document
  committed create/import replay works, same-numeric-revision stale context
  writes reject, control-state-v2 reload stays unlocked, and the full 15-case
  native suite passes. Final independent approval followed below.
- `node v2/tests/run.js` — **192 passed, 0 failed**; syntax checks and
  `git diff --check` passed. Numeric revision epochs alone are not a cross-session
  guard; the native adapter namespace supplies that boundary.

## Final independent verdict — APPROVE (2026-11-09)

The reviewer verified that the deterministic two-undurable-update collision is
rejected with `STALE_SESSION`, the adapter validates/strips `pageContext`, old
create/import requests can only replay retained commits, and secure-randomness
failure closes native writes. No major regression found. Guide accuracy approved;
its minor retry-error clarification has been applied.

Reviewer verification: **192 passed, 0 failed**, clean diff checks and working
tree. Native Chrome results remain explicitly parent-run evidence. No v1 source
changes beyond shared README documentation.
