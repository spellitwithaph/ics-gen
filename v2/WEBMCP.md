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

Result fields vary by tool. Some errors also contain `details`. Unknown fields,
non-JSON inputs, forbidden prototype keys, lone Unicode surrogates, and invalid
values are rejected at runtime as well as by the registered JSON Schema.

**Treat `revision` as an opaque safe integer.** Read it from `get_calendar`; do
not assume it starts at zero or advances by exactly one across reloads. An
intervening human edit, metadata change, or tool write can invalidate a request.
After a stale error, read the current state and reconsider the operation.

| Tool | Inputs | Result / behavior |
| --- | --- | --- |
| `get_calendar` | optional `revision` | Event count, settings, limits, current revision, device timezone, WebMCP support, and persistence warnings/lock state. |
| `list_events` | optional `revision`, `offset`, `limit` (1–50) | Concise summaries, `total`, `hasMore`, `nextOffset`. Insertion order, not the UI's date-sorted order. No text/date filters. |
| `get_event` | `appId`, optional `revision` | Full supported event fields, including reminders and attendees. |
| `create_events` | `revision`, `idempotencyKey`, `events` (1–200) | Atomic batch; generated opaque IDs and concise summaries. |
| `update_event` | `revision`, `appId`, nonempty `patch` | Atomic patch with a stable app ID and ICS UID. |
| `remove_events` | `revision`, unique `appIds` (1–200) | Requires approval; removes only reviewed records and offers Undo. |
| `import_ics` | `mode`, `text`; also `revision` and `idempotencyKey` for writes | Explicit `preview`, `append`, or `replace`. Preview does not modify state. Append retains existing records; replace requires approval and offers Undo. |
| `export_ics` | `revision`, optional `offset`, `limit` | ICS text, suggested filename, byte/character totals, `nextOffset`, and `complete`. No clipboard or download permission required. |
| `set_calendar_options` | `revision`, nonempty `patch` | `name` (200), `desc` (1000), `filename` (100 Unicode code points), and `includeVtimezone` boolean. String fields accept null to clear. |

Read-only tools never render, save, or advance the calendar revision. They read
the committed calendar, not an unfinished form draft. Pending toolbar edits are
flushed before a native tool invocation, so a previously read revision may then
correctly be stale. Agent writes refresh the same UI/preview/storage and retain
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
Retry the **same original request**, including its original revision/key. JSON
object property order is irrelevant; array order and values remain significant.
A different request with a retained key returns `IDEMPOTENCY_CONFLICT`.

A replay returns `replayed: true` and the **original response revision**. Read
`get_calendar` again before the next write: the current calendar may have changed
since that original operation, and some original records may have been removed.

Events, all settings, IDs, revision, and bounded retry history are saved together
in storage envelope **v5**, with control-state **v2**. The last 32 entries are
retained subject to a 3 MiB control-state budget. After eviction, old revisions
fail safely instead of duplicating the old operation. Legacy v1–v4 event storage
is readable. Unknown/corrupt control state, UID, settings, or identity data locks
saving and preserves the original payload until an explicit event-list change.
The integrity checksum detects corruption, not malicious same-origin code that
can rewrite both a checksum and its data.

Check `runtime.storage` and `persistenceWarnings`, plus mutation warnings. If
storage is blocked or full, the change may exist only in this tab; export it
before leaving. Durable cross-reload replay is impossible without a successful
save. Fresh revision epochs prevent an unpersisted old request from silently
becoming a new write after reload. There is no multi-tab collaborative editing
or cross-device synchronization protocol.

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
  the same revision throughout. An offset inside a surrogate pair is rejected.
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

1. Invoke `get_calendar` to get the current revision, then
   `webmcp invoke remove_events --params '<JSON>' --detach`, supplying that
   revision and a returned `appId`. Record the invocation ID.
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
7. Reload, re-enable access, and retry the original create/import request. Check
   replay, no duplicates, stable app ID/UID, exact settings, and unlocked storage.
   Old unrelated writes must fail `STALE_REVISION`.
8. Disable access: discovery returns zero tools. Re-enable: exactly nine tools,
   no duplicate registrations. Repeat in an unsupported browser: human event
   creation/sample loading still works and the page has no JavaScript errors.

Use `webmcp list <name>` for schemas and `webmcp invoke <name> --params '<JSON>'`
for deterministic calls. Observe both DevTools' native invocation log and the
visible app. Tool success alone is not proof the intended state changed.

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
revisions, identities, and retry state. Human form-specific normalization stays
in `app.js`, but all human mutation paths use the trusted `runHostMutation`
boundary. `webmcp.js` receives the shared service through the closure-scoped app
seam after restore, registers tools, and manages cancellation/lifecycle. It does
not export the calendar or action instance on `window`.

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
