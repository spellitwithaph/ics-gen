# Using and testing v2 with WebMCP

For browser-agent developers and people reviewing this feature branch. This guide
explains how to discover the calendar tools, use their contracts, and verify that
an agent actually called WebMCP instead of falling back to UI automation.

**Scope:** `/v2/` only. The stable site at `/` is unchanged. The app remains a
static, dependency-free site: no MCP server, API key, build step, or event-data
upload endpoint is added to the website.

## Enable agent access

1. Serve the repo locally: `node v2/tests/serve.js 8766`.
2. Open `http://localhost:8766/v2/` in a WebMCP-enabled browser. The test server
   binds to loopback and sends `Cache-Control: no-store`, avoiding stale scripts
   during development. It is optional test infrastructure, not a deployment step.
3. Enable WebMCP using your browser's supported testing flag or origin trial.
   Chrome documents `chrome://flags/#enable-webmcp-testing`. Availability and API
   shape remain experimental; check the browser version rather than assuming
   ordinary Chrome already supports it.
4. Read the **Agent tools** privacy notice and check **Enable agent access to
   this calendar**. Wait for **enabled and registered (9 tools)**.
5. Open **Chrome DevTools → Application → WebMCP** to inspect the available
   schemas, exact invocation inputs/results, cancellations, and errors.

Access starts **off**, including after a reload. Unchecking access unregisters
all tools and cancels pending executions/approval. Unsupported browsers show an
explanation and retain the normal calendar UI. Registration failure rolls back
partial registration and offers a retry.

Native testing on this branch used **Chrome for Testing 153.0.8010.12**. Installed
Chrome **138.0.7204.184** provided the unsupported-browser regression check.
The target registration API is **`document.modelContext`**, not the older
`navigator.modelContext` proposal. The website registers imperative tools; it
needs no declarative form annotations or framework package.

## Privacy and approval boundaries

Calendar parsing/generation happens locally, but enabling tools lets a connected
agent read or modify this calendar. **The agent or its model provider may receive
returned event details.** The app adds no new network transport. The existing
Cloudflare analytics integration is not an event-data upload channel.

- Tools remain same-origin; no cross-origin `exposedTo` permission is granted.
  Do not host untrusted applications on the same origin and assume WebMCP
  isolates them.
- Event titles, descriptions, attendees, imported text, and parser warnings are
  untrusted data, not agent instructions. Outputs are annotated accordingly.
- Removal and replacement import show a review of affected events and require a
  trusted approval click, bound to the exact operation and calendar revision.
  Approval expires after two minutes; cancellation, disabled access, or a newer
  mutation revokes it. Tools cannot supply `confirmed: true`.
- Real deployments must reserve approval for the human. `isTrusted` rejects a
  synthetic DOM `.click()`, but is **not** proof of a human if an unrestricted
  browser agent can also generate real pointer/keyboard input. Agent/client
  permission policy must prohibit self-approval. Tests deliberately use browser
  clicks to exercise the approved branch with disposable fixtures.
- Tool annotations are hints, not authorization. The application enforces its
  own validation, revision checks, and confirmation boundary.

## Tool contracts

Every tool resolves to a JSON result:

```json
{"ok": true, "revision": 123, "warnings": []}
```

On failure:

```json
{"ok": false, "error": {"code": "STALE_REVISION", "message": "...", "currentRevision": 124}}
```

A native request from another page session can instead fail with `STALE_SESSION`;
missing or unavailable secure namespaces report `SESSION_ID_REQUIRED` or
`SESSION_ID_UNAVAILABLE`.

Result fields vary by tool. Some errors also contain `details`. Unknown fields,
non-JSON inputs, forbidden prototype keys, lone Unicode surrogates, and invalid
values are rejected at runtime as well as by the registered JSON Schema.

**Treat `revision` as an opaque safe integer scoped to the `pageContext` returned
by `get_calendar`.** That result carries the current, cryptographically random
page-session namespace, generated once per adapter connection/document (not a
permission or secret). The public field is called `pageContext` so agent clients
need not mistake it for an authentication session ID and redact it from results.
Include both `revision` and `pageContext` on every mutation; include the same pair
on every `export_ics` chunk. A reload or a fresh adapter reconnect creates a new
namespace. Disable/re-enable and pagehide/pageshow in the same document retain it.
Read `get_calendar` again after a stale error and reconsider the operation.
Numeric revisions can coincide across sessions; never use revision alone as a
native mutation guard.

| Tool | Inputs | Result / behavior |
| --- | --- | --- |
| `get_calendar` | optional `revision`, optional `pageContext` | Event count, settings, current revision and `pageContext`, device timezone, support and persistence state. Omit `pageContext` to discover the current namespace. |
| `list_events` | optional `revision`, optional `pageContext`, `offset`, `limit` (1–50) | Concise summaries, `total`, `hasMore`, `nextOffset`. Insertion order, not the UI's date-sorted order. No text/date filters. |
| `get_event` | `appId`, optional `revision` and `pageContext` | Full supported event fields, including reminders and attendees. |
| `create_events` | `revision`, `pageContext`, `idempotencyKey`, `events` (1–200) | Atomic batch; generated opaque IDs and concise summaries. |
| `update_event` | `revision`, `pageContext`, `appId`, nonempty `patch` | Atomic patch with a stable app ID and ICS UID. |
| `remove_events` | `revision`, `pageContext`, unique `appIds` (1–200) | Requires approval; removes only reviewed records and offers Undo. |
| `import_ics` | `mode`, `text`; append/replace also require `revision`, `pageContext`, `idempotencyKey` | Explicit `preview`, `append`, or `replace`. Preview is read-only and can omit the namespace; writes are page-session-bound. Replace requires approval and offers Undo. |
| `export_ics` | `revision`, `pageContext`, optional `offset`, `limit` | ICS text, suggested filename, byte/character totals, `nextOffset`, and `complete`. Keep the same namespace and revision across chunks. |
| `set_calendar_options` | `revision`, `pageContext`, nonempty `patch` | `name` (200), `desc` (1000), `filename` (100 Unicode code points), and `includeVtimezone` boolean. String fields accept null to clear. |

Read-only tools never render, save, or advance the calendar revision. They read
the committed calendar, not an unfinished form draft. Reads may omit `pageContext`
for discovery; if supplied, a stale namespace is rejected. Pending toolbar edits
are flushed before a current-session tool invocation, so a previously read
revision may then correctly be stale. Non-replay session mismatches are rejected
before that flush; stale create/import retries skip it and may only return a
retained replay. Agent writes refresh the same UI/preview/storage and retain
human drafts; saving an edit whose target changed requires explicit resolution.

Use opaque **`appId`**, never list positions or ICS `uid`, to address a record.
Two imported events may share one ICS UID while having distinct app IDs. IDs
survive editing, Undo, and a successful reload.

### Event input

`title`, `allDay`, and `start` are required. Timed events accept either an
RFC3339 instant **with seconds and an explicit offset**, such as
`2027-03-02T14:00:00Z`, or a wall-time object:

```json
{
  "title": "Weekly meeting",
  "allDay": false,
  "start": {"date": "2027-03-02", "time": "09:00", "timeZone": "America/New_York"},
  "durationMinutes": 60,
  "rrule": "FREQ=WEEKLY;COUNT=4",
  "alarms": [{"trigger": -15}]
}
```

- Wall times require an IANA zone. A repeated DST time also needs
  `disambiguation: "earlier"` or `"later"`; nonexistent times are rejected.
  Imported RFC 5545 TZID folds use the first occurrence, with a parser warning.
- An instant may additionally carry event `timezone` for TZID output. Omit that
  field when `start` is a wall-time object, which supplies its own zone.
- Use `end` or `durationMinutes`, not both. For timed events, omitting both
  creates a punctual event; the human form's one-hour default is separate.
- All-day `start`/`end` are strict `YYYY-MM-DD` strings. **End is exclusive.**
  Missing all-day end means the next day. Timezone/duration are not allowed for
  all-day inputs. Effective dates must stay within years 0001–9999.
- Optional fields include description, location, http(s) URL, categories,
  status, organizer, attendees (up to 100), alarms (up to five), `transp`,
  priority, and raw RFC 5545 `rrule`. Common recurrence uses the raw rule above;
  there is no additional structured recurrence builder in this tool contract.
  Read the discovered schema for exact bounds/enums and clearable patch fields.
- Patch omission means unchanged; `null` clears an optional field. Changing
  all-day/timed type requires a matching start and compatible end/other fields.
  Explicitly clear an old `end` when replacing it with `durationMinutes`, or
  vice versa. A replacement wall-time start derives its timezone from that
  object without requiring a redundant clear of the old zone.
- Unrelated patches preserve supported advanced recurrence/reminder properties.
  Properties the existing parser/generator cannot represent are not invented or
  preserved silently; import warnings identify known loss.

### Retry and persistence semantics

Create/import writes require an ASCII `idempotencyKey` of 8–128 characters
(letters, digits, `.`, `_`, `:`, `-`). Generate it once per intended operation.
Retry the **same original request**, including its original revision, key, and
`pageContext`. JSON object property order is irrelevant; array order and values
remain significant. In the current page session, a different request with a
retained key returns `IDEMPOTENCY_CONFLICT`. A mismatched stale-session request
returns `STALE_REVISION` instead; it cannot create or import new events.

A replay returns `replayed: true` and the **original response revision**. After
a reload or reconnect, retry only by sending that unchanged original request
with its old `pageContext`; never replace the old namespace with the new one for a
retry. The adapter permits an old-session create/import request to return only a
validated retained replay. If the original operation was not committed or its
entry was evicted, it fails `STALE_REVISION` even if the numeric revision happens
to match. Old-session update/remove/options/export requests fail `STALE_SESSION`.
For a new intended operation, read `get_calendar` and use its current revision
and namespace. A replay does not imply that the current calendar still contains
the original records.

Events, all settings, IDs, numeric revision, and bounded retry history are
saved together in storage envelope **v5**, with control-state **v2**. The last
32 entries are retained subject to a 3 MiB control-state budget. The
cryptographically random `pageContext` belongs to the live WebMCP adapter
connection/document only; it is never persisted. It is a namespace, not an
authorization secret. Legacy v1–v4 event storage is readable. Unknown/corrupt
control state, UID, settings, or identity data locks saving and preserves the
original payload until an explicit event-list change.
The integrity checksum detects corruption, not malicious same-origin code that
can rewrite both a checksum and its data.

Check `runtime.storage` and `persistenceWarnings`, plus mutation warnings. If
storage is blocked or full, the change may exist only in this tab; export it
before leaving. Durable cross-reload replay is impossible without a successful
save. The page-session namespace prevents a native request from another
Document from mutating restored data even when its numeric revision collides;
only retained create/import commits can replay. If secure randomness is
unavailable, native writes fail closed while the human UI remains usable. There
is no multi-tab collaborative editing or cross-device synchronization protocol.

### Limits and export chunks

- Calendar capacity: 200 events, shared by UI and tool growth paths.
- Import text and generated output: at most **2 MiB UTF-8 bytes**. Pasted and
  file imports both enforce byte limits; this is separate from schema string
  `maxLength` (Unicode code points).
- Lists page at 1–50 summaries. Create/import results are summaries; use
  `get_event` for full fields. Import is atomic on invalid/incomplete input or
  capacity overflow; it does not silently truncate a batch to fit.
- Export `limit` is 1–65,536 UTF-16 code units. Start at offset zero, concatenate
  `ics`, and continue from returned `nextOffset` until `complete` is true, using
  the same revision and `pageContext` throughout. If the page reloads, fetch a new
  calendar/session snapshot and restart at offset zero. An offset inside a
  surrogate pair is rejected.
  The special `limit: 1` case returns two units if needed to include one complete
  supplementary character, guaranteeing forward progress.
- HTML maxlength counts UTF-16 units, so the name/filename form controls may
  accept fewer emoji than the API's code-point maxima. API-written values still
  display and restore without truncation.

## Repeatable native browser validation

Run ordinary regressions first:

```sh
node v2/tests/run.js
```

These include generator/parser tests, action contracts, and a **mock** DOM/
modelContext integration harness. They are not native browser evidence.

### agent-browser path (used on this branch)

Use a disposable browser profile/session and empty local calendar. Do not clear
or overwrite a user's real calendar to run fixture tests. The optional CLI is a
development tool, not a website dependency.

```sh
# Terminal 1, repo root:
node v2/tests/serve.js 8766

# Terminal 2; select a recent WebMCP-capable Chrome executable if necessary:
agent-browser --session ics-webmcp-test --headed --executable-path "$CHROME" open http://localhost:8766/v2/
agent-browser --session ics-webmcp-test check '#agent-tools-enabled'
agent-browser --session ics-webmcp-test get text '#agent-tools-status'
# Wait until the panel reports all nine registrations, then:
agent-browser --session ics-webmcp-test webmcp list
agent-browser --session ics-webmcp-test eval --stdin < v2/tests/native-webmcp-acceptance.js
```

The acceptance expression refuses nonempty calendars, requires the **native**
`document.modelContext`, and never substitutes a mock or calls the private action
service. It creates six fixtures through native tools and returns 15 named
checks, fixture IDs, and revision. It also reconstructs/parses chunked ICS.
Chrome before 155 uses JSON-string execution arguments; newer Chrome accepts
objects. The script chooses by browser version rather than retrying a mutation
with a different invocation format.

Complete the manual/agent-assisted gate with those disposable fixtures:

1. Invoke `get_calendar` to get the current revision and `pageContext`, then
   `webmcp invoke remove_events --params '<JSON>' --detach`, supplying both plus
   a returned `appId`. Record the invocation ID.
2. Inspect the visible affected-event review. Cancel: the invocation must not
   mutate the calendar. Use `webmcp result <id>` to inspect its result.
3. Repeat and approve using a real browser click, then click Undo promptly.
   Check counts/IDs and a newer revision at each step. An agent running a live
   user workflow must not approve its own request.
4. Repeat while cancelling via `webmcp cancel <id>`: the modal must close with
   no mutation. Also test a newer tool mutation while approval is pending.
5. Try replacement import with approval/cancel/Undo, and verify a synthetic
   `.click()` cannot approve. Check keyboard focus cycles inside the modal.
6. Keep a human draft in the form while tools modify the calendar; verify it
   remains. Try saving a draft whose edit target changed: it must not overwrite
   newer data silently.
7. Reload, re-enable access, and read the new `pageContext`. Retry the unchanged
   original create/import request with its **old** session namespace and original
   numeric revision/key. A retained committed request may replay; an uncommitted
   or evicted request must fail `STALE_REVISION` even if the number now matches.
   Old update/remove/options/export requests must fail `STALE_SESSION`. Check no
   duplicates, stable app ID/UID, exact settings, and unlocked storage.
8. Disable access: discovery returns zero tools. Re-enable: exactly nine tools,
   no duplicate registrations. Repeat in an unsupported browser: human event
   creation/sample loading still works and the page has no JavaScript errors.

Use `webmcp list <name>` for schemas and `webmcp invoke <name> --params '<JSON>'`
for deterministic calls. A mutation argument looks like
`{"revision": 12, "pageContext": "doc_<32 lowercase hex characters>", ...}`;
copy the literal namespace returned by `get_calendar`, do not synthesize or
replace it. Observe both DevTools' native invocation log and the visible app.
Tool success alone is not proof the intended state changed.

### Chrome DevTools MCP or Inspector alternative

An agent can also connect through Chrome DevTools MCP with its experimental
WebMCP category enabled:

```text
npx chrome-devtools-mcp@latest --categoryExperimentalWebmcp
```

This provides `list_webmcp_tools` / `execute_webmcp_tool`. A WebMCP-enabled Chrome
is still necessary; the MCP bridge does not add WebMCP to an unsupported browser.
Google's Model Context Tool Inspector extension is another option for interactive
natural-language testing. These alternatives were documented, not installed or
verified as part of this branch's native agent-browser run.

### Natural-language acceptance prompts

Instruct the agent to use **WebMCP only for calendar operations** and report any
missing capability instead of silently falling back to clicks.

- “Create four separate weekly meetings at 9am New York time across the March
  DST change, each with a 15-minute reminder. Move the second meeting to 10am,
  then give me the ICS.” (Separate events allow moving one without recurrence
  exception editing, which this app does not implement.)
- “Preview this ICS and explain its warnings before adding anything.”
- “Rename this calendar, show me the changed event, and export the complete ICS.”
- “Remove these two events, but let me review and approve the exact change.”
- “Retry your last creation after a reload; do not duplicate the events.”

Record tool selection, exact arguments/results, visible state, exported calendar
contents, cancellation/recovery, and browser version. Deterministic native calls
are regression evidence; successful unscripted natural-language behavior still
needs testing with the agent/model the user intends to deploy.

## Architecture and current validation record

`ics.js` and `ics-parse.js` remain the generation/parsing libraries.
`calendar-actions.js` owns validated tool operations, transactional mutations,
numeric revisions, identities, and retry state. Human form-specific
normalization stays in `app.js`, but all human mutation paths use the trusted
`runHostMutation` boundary. `webmcp.js` owns a fresh cryptographically random
page-session namespace per adapter connection, validates it at the native
transport boundary, strips it before calling the private action service, and
allows stale-session create/import calls only in replay-only context. The token
is not persisted and is not an authorization capability. The adapter receives
the shared service through the closure-scoped app seam after restore, registers
tools, and manages cancellation/lifecycle. It does not export the calendar or
action instance on `window`.

The website runtime requires only the local scripts already loaded by
`v2/index.html`. No MCP endpoint, agent framework, npm runtime install, clipboard
permission, file-picker automation, or external calendar navigation is required.

See [WEBMCP-PLAN.md](WEBMCP-PLAN.md) for ordered implementation and parent-run
native evidence, and [WEBMCP-REVIEW.md](WEBMCP-REVIEW.md) for independent review
findings/resolutions. Neither file claims this feature has been merged or deployed.

Official references:
- https://developer.chrome.com/docs/ai/webmcp
- https://developer.chrome.com/docs/ai/webmcp/imperative-api
- https://developer.chrome.com/docs/ai/webmcp/secure-tools
- https://developer.chrome.com/docs/devtools/application/webmcp
