/*
 * Run this async expression in a real WebMCP-enabled browser at /v2/.
 * Use a disposable profile/origin with an EMPTY calendar and enable Agent tools
 * first. It creates fixtures. All calendar operations use native WebMCP, never
 * the app's action object or synthetic form events. See ../WEBMCP.md.
 * The separate manual approval/reload scenarios finish the browser test gate.
 */
(async function () {
  'use strict';
  var context = document.modelContext;
  if (!context || !context.getTools || !context.executeTool) throw new Error('Native document.modelContext is required; no mock/polyfill fallback.');
  var major = Number((/Chrome\/(\d+)/.exec(navigator.userAgent) || [])[1]);
  var tools = await context.getTools();
  var names = ['get_calendar', 'list_events', 'get_event', 'create_events', 'update_event', 'remove_events', 'import_ics', 'export_ics', 'set_calendar_options'];
  var reports = [], pageContext = null;
  function assert(ok, message) { if (!ok) throw new Error(message); }
  async function call(name, args) {
    var tool = tools.find(function (item) { return item.name === name && item.origin === location.origin; });
    assert(!!tool, 'Missing same-origin native tool: ' + name);
    var wireArgs = Object.assign({}, args || {});
    if (pageContext && !Object.prototype.hasOwnProperty.call(wireArgs, 'pageContext')) wireArgs.pageContext = pageContext;
    // Chrome <155 expects JSON text; 155+ accepts a serializable object.
    var result = await context.executeTool(tool, major && major < 155 ? JSON.stringify(wireArgs) : wireArgs);
    result = typeof result === 'string' ? JSON.parse(result) : result;
    if (name === 'get_calendar' && result && result.ok === true) pageContext = result.pageContext;
    return result;
  }
  async function ok(name, args) {
    var result = await call(name, args);
    assert(result && result.ok === true, name + ': ' + JSON.stringify(result));
    return result;
  }
  async function verify(name, check) {
    try { await check(); reports.push({ name: name, passed: true }); }
    catch (error) { throw new Error('Native acceptance failed: ' + name + ': ' + error.message + '; prior results: ' + JSON.stringify(reports)); }
  }
  var initial = await ok('get_calendar', {});
  assert(initial.eventCount === 0, 'Use an empty disposable calendar; this test will create fixtures, not clear your existing calendar.');
  var rev = initial.revision;
  var created, movedId, originalUid, output;
  await verify('discover nine native tools and runtime metadata', function () {
    assert(names.every(function (name) { return tools.some(function (t) { return t.name === name && t.origin === location.origin; }); }), 'Incomplete tool catalog');
    assert(initial.runtime && initial.runtime.deviceTimeZone && initial.runtime.storage, 'Missing runtime metadata');
    assert(/^doc_[0-9a-f]{32}$/.test(pageContext), 'get_calendar did not return a fresh page-session namespace');
  });
  var fixtures = [2, 9, 16, 23].map(function (day, i) {
    return { title: 'WebMCP weekly meeting ' + (i + 1), allDay: false,
      start: { date: '2027-03-' + String(day).padStart(2, '0'), time: '09:00', timeZone: 'America/New_York' },
      durationMinutes: 60, description: 'First line\nSecond line', alarms: [{ trigger: -15 }] };
  });
  var createArgs = { revision: rev, idempotencyKey: 'native-weekly-fixtures', events: fixtures };
  await verify('create four weekly 9am meetings across DST', async function () {
    created = await ok('create_events', createArgs); rev = created.revision;
    assert(created.created.length === 4, 'Wrong created count');
    assert(created.created[0].start === '2027-03-02T14:00:00.000Z' && created.created[2].start === '2027-03-16T13:00:00.000Z', 'DST did not preserve 9am wall time');
    assert(document.getElementById('event-count').textContent === '4 events', 'Visible UI did not update');
    movedId = created.created[1].appId; originalUid = created.created[1].uid;
  });
  await verify('retry creates no duplicate events', async function () {
    var replay = await ok('create_events', createArgs);
    assert(replay.replayed && (await ok('get_calendar', {})).eventCount === 4, 'Retry duplicated the batch');
  });
  await verify('lists paginate concise summaries', async function () {
    var list = await ok('list_events', { revision: rev, limit: 2 });
    assert(list.events.length === 2 && list.hasMore && list.nextOffset === 2, 'Bad pagination');
    assert(list.events[0].description === undefined && list.events[0].alarms === undefined, 'List leaked full records');
  });
  await verify('get_event preserves multiline descriptions and reminders', async function () {
    var details = await ok('get_event', { appId: movedId });
    assert(details.event.description === 'First line\nSecond line' && details.event.alarms[0].trigger === -15, 'Full event fields were lost');
  });
  await verify('move one meeting with a wall-time patch and stable identities', async function () {
    var result = await ok('update_event', { revision: rev, appId: movedId, patch: {
      start: { date: '2027-03-09', time: '10:00', timeZone: 'America/New_York' }
    } }); rev = result.revision;
    assert(result.event.start === '2027-03-09T15:00:00.000Z' && result.event.appId === movedId && result.event.uid === originalUid, 'Wrong moved time or identity');
  });
  await verify('stale writes fail without mutation', async function () {
    var result = await call('update_event', { revision: rev - 1, appId: movedId, patch: { title: 'Must not apply' } });
    assert(!result.ok && result.error.code === 'STALE_REVISION', 'Stale write accepted');
    assert((await ok('get_calendar', {})).revision === rev, 'Rejected write advanced revision');
    var wrongSession = 'doc_' + (pageContext.slice(4) === '0'.repeat(32) ? '1'.repeat(32) : '0'.repeat(32));
    var namespaceStale = await call('update_event', { revision: rev, pageContext: wrongSession, appId: movedId, patch: { title: 'Wrong session must not apply' } });
    assert(!namespaceStale.ok && namespaceStale.error.code === 'STALE_SESSION', 'Current numeric revision bypassed the page-session check');
    assert((await ok('get_event', { appId: movedId })).event.title === fixtures[1].title, 'Wrong-session update mutated the event');
  });
  await verify('invalid date later in a batch causes no partial creation', async function () {
    var result = await call('create_events', { revision: rev, idempotencyKey: 'native-invalid-batch', events: [fixtures[0], {
      title: 'Invalid', allDay: true, start: '2027-02-30'
    }] });
    assert(!result.ok && result.error.code === 'INVALID_DATE', 'Invalid date accepted');
    assert((await ok('get_calendar', {})).eventCount === 4, 'Partial batch mutation');
  });
  await verify('DST gap and undisambiguated fold fail', async function () {
    for (var entry of [['2027-03-14', '02:30', 'DST_GAP'], ['2027-11-07', '01:30', 'DST_FOLD']]) {
      var result = await call('create_events', { revision: rev, idempotencyKey: 'native-' + entry[2], events: [{
        title: entry[2], allDay: false, start: { date: entry[0], time: entry[1], timeZone: 'America/New_York' }
      }] });
      assert(!result.ok && result.error.code === entry[2], entry[2] + ' was not rejected');
    }
  });
  await verify('all-day end dates remain exclusive', async function () {
    var result = await call('create_events', { revision: rev, idempotencyKey: 'native-invalid-allday', events: [{ title: 'Bad all day', allDay: true, start: '2027-06-01', end: '2027-06-01' }] });
    assert(!result.ok && result.error.code === 'INVALID_DATE', 'Zero-day event accepted');
  });
  await verify('calendar option changes update the toolbar', async function () {
    var result = await ok('set_calendar_options', { revision: rev, patch: { name: 'Native WebMCP acceptance', filename: 'agent-validation.ics', includeVtimezone: true } }); rev = result.revision;
    assert(document.getElementById('calendar-name').value === 'Native WebMCP acceptance' && document.getElementById('vtimezone-toggle').checked, 'Toolbar not synchronized');
  });
  await verify('chunked export parses independently with four alarms', async function () {
    var text = '', offset = 0, chunk;
    do {
      chunk = await ok('export_ics', { revision: rev, offset: offset, limit: 257 });
      text += chunk.ics; offset = chunk.nextOffset;
    } while (!chunk.complete);
    output = text;
    var parsed = IcsGenerator.parse(text);
    assert(parsed.events.length === 4 && parsed.events.every(function (e) { return e.alarms[0].trigger === '-PT15M'; }), 'Export round trip lost events/alarms');
    assert(text.includes('BEGIN:VTIMEZONE') && text.includes('X-WR-CALNAME:Native WebMCP acceptance'), 'Export settings absent');
    assert(chunk.filename === 'agent-validation.ics', 'Wrong suggested filename');
  });
  var imported = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:native-duplicate-uid\r\nDTSTART;VALUE=DATE:20270601\r\nDTEND;VALUE=DATE:20270602\r\nSUMMARY:Imported all-day fixture\r\nRRULE:FREQ=WEEKLY;COUNT=4\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  await verify('ICS preview is read-only', async function () {
    var preview = await ok('import_ics', { mode: 'preview', text: imported });
    assert(preview.eventCount === 1 && preview.revision === rev, 'Preview changed state');
  });
  await verify('append import preserves opaque identity despite duplicate UIDs', async function () {
    var first = await ok('import_ics', { mode: 'append', revision: rev, text: imported, idempotencyKey: 'native-import-first' }); rev = first.revision;
    var second = await ok('import_ics', { mode: 'append', revision: rev, text: imported, idempotencyKey: 'native-import-second' }); rev = second.revision;
    assert(first.events[0].uid === second.events[0].uid && first.events[0].appId !== second.events[0].appId, 'Duplicate UID conflated records');
  });
  await verify('final visible and persisted state matches native tools', async function () {
    var info = await ok('get_calendar', {}), saved = JSON.parse(localStorage.getItem('ics-gen-v2'));
    assert(info.eventCount === 6 && document.getElementById('event-count').textContent === '6 events', 'UI count mismatch');
    assert(saved.version === 5 && saved.events.length === 6 && saved.events.some(function (e) { return e.appId === movedId && e.uid === originalUid; }), 'Persisted state/identity mismatch');
  });
  return { passed: reports.length, failed: 0, browser: navigator.userAgent, origin: location.origin, revision: rev,
    reports: reports, movedAppId: movedId, movedUid: originalUid, exportedCharacters: output.length,
    next: 'Run approval/cancel/undo, disable/re-enable, reload/ID persistence, and unsupported-browser scenarios in WEBMCP.md.' };
})()
