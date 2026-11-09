/* Shared action-service contracts and safety tests. */
'use strict';

var ICS = require('../ics.js');
require('../ics-parse.js');
var Actions = require('../calendar-actions.js');

function harness(options) {
  options = options || {};
  var calendar = options.calendar || new ICS.Calendar({ name: 'Action test', desc: 'Description' });
  var service = Actions.create({
    calendar: calendar, revision: options.revision, getSettings: options.getSettings,
    onCommit: options.onCommit, authorizeDestructive: options.authorizeDestructive,
    getRuntimeMetadata: options.getRuntimeMetadata
  });
  return { calendar: calendar, service: service };
}
function event(title, start) {
  return { title: title, allDay: false, start: start || '2026-05-12T10:00:00Z', durationMinutes: 30 };
}
function addArgs(revision, events, key) { return { revision: revision, idempotencyKey: key || 'create-key-0001', events: events }; }
function errorCode(result, code) {
  assert.eq(result.ok, false);
  assert.eq(result.error.code, code);
  assert.ok(result.error.message);
}
function makeIcs(events, options) {
  var cal = new ICS.Calendar(options || {});
  events.forEach(function (e) { cal.addEvent(e); });
  return cal.toString();
}

test('exposes all nine validated operations and side-effect-free reads', async function () {
  var h = harness();
  ['get_calendar', 'list_events', 'get_event', 'create_events', 'update_event', 'remove_events', 'import_ics', 'export_ics', 'set_calendar_options'].forEach(function (name) {
    assert.eq(typeof h.service[name], 'function');
  });
  var before = h.calendar.toString();
  var info = await h.service.get_calendar({});
  var list = await h.service.list_events({});
  var preview = await h.service.import_ics({ mode: 'preview', text: makeIcs([]) });
  assert.eq(info.revision, 0);
  assert.eq(list.revision, 0);
  assert.eq(preview.revision, 0);
  assert.eq(h.service.getRevision(), 0);
  assert.eq(h.calendar.toString(), before);
});

test('creation validates and assigns opaque IDs distinct from duplicate ICS UIDs', async function () {
  var h = harness();
  var result = await h.service.create_events(addArgs(0, [
    Object.assign(event('One'), { uid: 'shared-uid' }),
    Object.assign(event('Two'), { uid: 'shared-uid' }),
    { title: 'Date', allDay: true, start: '2026-02-28', end: '2026-03-02' }
  ]));
  assert.eq(result.ok, true);
  assert.eq(result.created.length, 3);
  assert.ok(result.created[0].appId !== result.created[1].appId);
  assert.eq(result.created[0].uid, 'shared-uid');
  assert.eq(result.created[1].uid, 'shared-uid');
  assert.match(result.created[0].appId, /^evt_[A-Za-z0-9_-]+$/);
  assert.eq(result.created[2].start, '2026-02-28');
  assert.eq(result.created[2].end, '2026-03-02');
  assert.eq(h.calendar.events[2].end.year, 2026);
  assert.eq(h.service.getRevision(), 1);
});

test('create batch is atomic when a later event is invalid', async function () {
  var h = harness();
  var result = await h.service.create_events(addArgs(0, [event('Valid'), Object.assign(event('Invalid'), { start: '2026-02-30T10:00:00Z' })]));
  errorCode(result, 'INVALID_DATE');
  assert.eq(h.calendar.events.length, 0);
  assert.eq(h.service.getRevision(), 0);
});

test('rejects unknown fields, prototype keys, and non-JSON values', async function () {
  var h = harness();
  errorCode(await h.service.create_events(Object.assign(addArgs(0, [event('x')]), { confirmed: true })), 'INVALID_INPUT');
  var polluted = JSON.parse('{"revision":0,"idempotencyKey":"create-key-0001","events":[{"title":"x","allDay":false,"start":"2026-01-01T00:00:00Z","__proto__":{"polluted":true}}]}');
  errorCode(await h.service.create_events(polluted), 'INVALID_INPUT');
  errorCode(await h.service.create_events(addArgs(0, [Object.assign(event('bad'), { durationMinutes: undefined })])), 'INVALID_INPUT');
  assert.eq({}.polluted, undefined);
});

test('idempotent creation replays before stale-revision checks and rejects key reuse', async function () {
  var h = harness();
  var args = addArgs(0, [event('Once')], 'retry-create-1');
  var first = await h.service.create_events(args);
  var replay = await h.service.create_events(args);
  assert.eq(first.revision, 1);
  assert.eq(replay.ok, true);
  assert.eq(replay.replayed, true);
  assert.eq(replay.created[0].appId, first.created[0].appId);
  assert.eq(h.calendar.events.length, 1);
  errorCode(await h.service.create_events(addArgs(0, [event('Different')], 'retry-create-1')), 'IDEMPOTENCY_CONFLICT');
});

test('rejects stale revisions on writes without touching the calendar', async function () {
  var h = harness();
  await h.service.create_events(addArgs(0, [event('A')]));
  var result = await h.service.create_events(addArgs(0, [event('B')], 'create-key-0002'));
  errorCode(result, 'STALE_REVISION');
  assert.eq(result.error.currentRevision, 1);
  assert.eq(h.calendar.events.length, 1);
});

test('update patch preserves UID and complete imported recurrence, reminders, and attendee options', async function () {
  var h = harness();
  var opts = {
    title: 'Advanced', start: new Date('2026-05-12T10:00:00Z'), end: new Date('2026-05-12T11:00:00Z'),
    uid: 'dupe', rrule: 'FREQ=MONTHLY;BYDAY=2MO;BYSETPOS=1;COUNT=8',
    alarms: [{ trigger: '-PT1H30M', description: 'Advanced reminder', action: 'DISPLAY' }],
    attendees: [{ email: 'person@example.com', name: 'Pat', role: 'OPT-PARTICIPANT', status: 'ACCEPTED', rsvp: true }],
    transp: 'TRANSPARENT', priority: 4, categories: ['A', 'B'], location: 'Room'
  };
  h.calendar.addEvent(opts);
  var service = h.service;
  service.notifyExternalMutation();
  var listed = await service.list_events({});
  var id = listed.events[0].appId;
  var update = await service.update_event({ revision: 1, appId: id, patch: { title: 'Renamed' } });
  assert.eq(update.ok, true);
  assert.eq(update.event.uid, 'dupe');
  var changed = h.calendar.events[0].options;
  assert.eq(changed.rrule, opts.rrule);
  assert.deep(changed.alarms, opts.alarms);
  assert.deep(changed.attendees, opts.attendees);
  assert.eq(changed.transp, 'TRANSPARENT');
  assert.eq(changed.priority, 4);
  assert.deep(changed.categories, ['A', 'B']);
  assert.eq(changed.location, 'Room');
  assert.eq(changed.uid, 'dupe');
  assert.eq(update.event.appId, id);
});

test('wall-time patches replace an inherited zone without requiring a redundant clear', async function () {
  var h = harness();
  var made = await h.service.create_events(addArgs(0, [{
    title: 'Zoned', allDay: false,
    start: { date: '2027-03-09', time: '09:00', timeZone: 'America/New_York' },
    durationMinutes: 60, alarms: [{ trigger: -15 }]
  }]));
  var id = made.created[0].appId;
  var moved = await h.service.update_event({ revision: 1, appId: id, patch: {
    start: { date: '2027-03-09', time: '10:00', timeZone: 'America/New_York' }
  } });
  assert.eq(moved.ok, true);
  assert.eq(moved.event.start, '2027-03-09T15:00:00.000Z');
  assert.eq(moved.event.timezone, 'America/New_York');
  assert.eq(moved.event.uid, made.created[0].uid);
  var details = await h.service.get_event({ appId: id });
  assert.deep(details.event.alarms, [{ trigger: -15 }]);
  var changedZone = await h.service.update_event({ revision: 2, appId: id, patch: {
    start: { date: '2027-03-09', time: '10:00', timeZone: 'Europe/London' }
  } });
  assert.eq(changedZone.ok, true);
  assert.eq(changedZone.event.timezone, 'Europe/London');
  errorCode(await h.service.update_event({ revision: 3, appId: id, patch: {
    start: { date: '2027-03-09', time: '10:00', timeZone: 'Europe/London' }, timezone: 'America/New_York'
  } }), 'INVALID_INPUT');
  assert.eq(h.service.getRevision(), 3);
});

test('patch null clears optional fields but cannot clear required event fields', async function () {
  var h = harness();
  var created = await h.service.create_events(addArgs(0, [Object.assign(event('Clear'), { description: 'x', location: 'y' })]));
  var id = created.created[0].appId;
  var result = await h.service.update_event({ revision: 1, appId: id, patch: { description: null, location: null } });
  assert.eq(result.ok, true);
  assert.eq(result.event.description, undefined);
  errorCode(await h.service.update_event({ revision: 2, appId: id, patch: { title: null } }), 'INVALID_INPUT');
});

test('removal requires host approval and applies all selected IDs atomically', async function () {
  var noApproval = harness();
  var created = await noApproval.service.create_events(addArgs(0, [event('A'), event('B')]));
  errorCode(await noApproval.service.remove_events({ revision: 1, appIds: [created.created[0].appId] }), 'APPROVAL_REQUIRED');
  assert.eq(noApproval.calendar.events.length, 2);
  var requests = [];
  var yes = harness({ authorizeDestructive: async function (r) { requests.push(r); return true; } });
  var c = await yes.service.create_events(addArgs(0, [event('A'), event('B')]));
  var removed = await yes.service.remove_events({ revision: 1, appIds: c.created.map(function (x) { return x.appId; }) });
  assert.eq(removed.ok, true);
  assert.eq(removed.removed, 2);
  assert.eq(requests[0].operation, 'remove_events');
  assert.eq(requests[0].revision, 1);
  assert.eq(yes.calendar.events.length, 0);
});

test('approval is tied to the reviewed revision and cancellation prevents commit', async function () {
  var h;
  h = harness({ authorizeDestructive: async function () { h.service.notifyExternalMutation(); return true; } });
  var made = await h.service.create_events(addArgs(0, [event('A')], 'create-key-0003'));
  errorCode(await h.service.remove_events({ revision: 1, appIds: [made.created[0].appId] }), 'STALE_REVISION');
  assert.eq(h.calendar.events.length, 1);
  var abort = harness();
  errorCode(await abort.service.create_events(addArgs(0, [event('B')], 'create-key-0004'), { signal: { aborted: true } }), 'CANCELLED');
  assert.eq(abort.calendar.events.length, 0);
});

test('approval requests carry immutable event previews, fingerprints, and abortable signals', async function () {
  var request = null, finishApproval;
  var h = harness({ authorizeDestructive: function (value) {
    request = value;
    return new Promise(function (resolve) { finishApproval = resolve; });
  } });
  var created = await h.service.create_events(addArgs(0, [event('Review target')]));
  var controller = new AbortController();
  var removal = h.service.remove_events({ revision: 1, appIds: [created.created[0].appId] }, { signal: controller.signal });
  await Promise.resolve();
  assert.eq(request.operation, 'remove_events');
  assert.eq(request.revision, 1);
  assert.eq(request.signal, controller.signal);
  assert.match(request.fingerprint, /^approval-1-[0-9a-f]{16}$/);
  assert.eq(Object.isFrozen(request), true);
  assert.eq(Object.isFrozen(request.preview), true);
  assert.eq(Object.isFrozen(request.preview.events[0]), true);
  assert.eq(request.preview.events[0].title, 'Review target');
  assert.eq(typeof request.preview.events[0].start, 'string');
  controller.abort();
  errorCode(await removal, 'CANCELLED');
  finishApproval(true);
  assert.eq(h.calendar.events.length, 1);
});

test('list and mutation summaries stay concise while get_event returns full details', async function () {
  var h = harness({ getRuntimeMetadata: function () { return { storage: { supported: true, locked: false }, deviceTimeZone: 'UTC' }; } });
  var created = await h.service.create_events(addArgs(0, [Object.assign(event('Summary'), {
    description: 'long detail '.repeat(500), attendees: [{ email: 'guest@example.com', name: 'Guest' }]
  })]));
  assert.eq(created.created[0].description, undefined);
  var listed = await h.service.list_events({});
  assert.eq(listed.events[0].description, undefined);
  assert.eq(listed.events[0].attendees, undefined);
  assert.eq(listed.events[0].appId, created.created[0].appId);
  var full = await h.service.get_event({ appId: created.created[0].appId });
  assert.includes(full.event.description, 'long detail');
  var calendar = await h.service.get_calendar({});
  assert.eq(calendar.runtime.storage.supported, true);
  assert.eq(calendar.runtime.deviceTimeZone, 'UTC');
});

test('identity hooks preserve IDs through replacement, undo, restore, and human-mutation revisions', async function () {
  var h = harness();
  var made = await h.service.create_events(addArgs(0, [event('A')]));
  var old = h.calendar.events[0], id = made.created[0].appId;
  var replacement = h.calendar.updateEvent(0, { title: 'A edit', start: old.start, end: old.end });
  h.service.transferIdentity(old, replacement);
  assert.eq(h.service.notifyExternalMutation(), 2);
  assert.eq((await h.service.list_events({})).events[0].appId, id);
  var removed = h.calendar.events.splice(0, 1)[0];
  h.service.notifyExternalMutation();
  h.calendar.events.splice(0, 0, removed);
  h.service.notifyExternalMutation();
  assert.eq((await h.service.list_events({})).events[0].appId, id);
  var identityList = h.service.exportIdentities();
  var restoredCal = new ICS.Calendar();
  restoredCal.addEvent({ title: 'restored', start: new Date('2026-05-12T10:00:00Z') });
  var restored = Actions.create({ calendar: restoredCal });
  restored.importIdentities(identityList);
  assert.eq(restored.getEventId(0), id);
  assert.deep(restored.exportIdentities(), identityList);
});

test('unannounced host mutations are detected without read-side mutation', async function () {
  var h = harness();
  h.calendar.addEvent({ title: 'external', start: new Date('2026-01-01T00:00:00Z') });
  errorCode(await h.service.list_events({}), 'EXTERNAL_MUTATION_UNNOTIFIED');
  assert.eq(h.service.getRevision(), 0);
  assert.eq(h.service.notifyExternalMutation(), 1);
  assert.eq((await h.service.list_events({})).events.length, 1);
  h.calendar.events[0].options.title = 'edited without notification';
  errorCode(await h.service.list_events({}), 'EXTERNAL_MUTATION_UNNOTIFIED');
  assert.eq(h.service.notifyExternalMutation(), 2);
  assert.eq((await h.service.list_events({})).events[0].title, 'edited without notification');
});

test('calendar options use a validated commit callback and report persistence warnings', async function () {
  var commits = [];
  var h = harness({ onCommit: function (change) { commits.push(change); return { warnings: ['Storage unavailable'] }; } });
  var result = await h.service.set_calendar_options({ revision: 0, patch: { name: 'Team', desc: 'Meetings', includeVtimezone: true, filename: 'team events' } });
  assert.eq(result.ok, true);
  assert.eq(result.settings.name, 'Team');
  assert.eq(result.warnings[0], 'Storage unavailable');
  assert.eq(h.calendar.options.name, 'Team');
  assert.eq(h.calendar.includeVtimezone, true);
  assert.eq(commits[0].revision, 1);
  errorCode(await h.service.set_calendar_options({ revision: 1, patch: { name: 'bad', confirmation: true } }), 'INVALID_INPUT');
});

test('host commit failures roll back events, calendar options, and revision', async function () {
  var h = harness({ onCommit: function () { throw new Error('storage/render broke'); } });
  errorCode(await h.service.create_events(addArgs(0, [event('Atomic')], 'host-failure-1')), 'HOST_ERROR');
  assert.eq(h.calendar.events.length, 0);
  assert.eq(h.service.getRevision(), 0);
  errorCode(await h.service.set_calendar_options({ revision: 0, patch: { name: 'Changed' } }), 'HOST_ERROR');
  assert.eq(h.calendar.options.name, 'Action test');
});

test('all-day dates and explicit-offset instants are strict and exclusive', async function () {
  var h = harness();
  var badDates = ['2026-02-29', '2026-13-01', '2026-1-01', '2026-04-31'];
  for (var i = 0; i < badDates.length; i++) errorCode(await h.service.create_events(addArgs(0, [{ title: 'bad', allDay: true, start: badDates[i] }], 'date-key-000' + i)), 'INVALID_DATE');
  errorCode(await h.service.create_events(addArgs(0, [event('implicit', '2026-05-12T10:00:00')], 'date-key-0005')), 'INVALID_DATE_TIME');
  errorCode(await h.service.create_events(addArgs(0, [{ title: 'bad', allDay: true, start: '2026-04-01', end: '2026-04-01' }], 'date-key-0006')), 'INVALID_DATE');
  var ok = await h.service.create_events(addArgs(0, [event('offset', '2026-05-12T12:00:00+02:00')], 'date-key-0007'));
  assert.eq(ok.created[0].start, '2026-05-12T10:00:00.000Z');
});

test('wall times reject DST gaps and require explicit fold disambiguation', async function () {
  var h = harness();
  function wall(disambiguation) {
    var start = { date: '2026-11-01', time: '01:30', timeZone: 'America/New_York' };
    if (disambiguation) start.disambiguation = disambiguation;
    return { title: 'Wall', allDay: false, start: start, durationMinutes: 30 };
  }
  errorCode(await h.service.create_events(addArgs(0, [{ title: 'Gap', allDay: false, start: { date: '2026-03-08', time: '02:30', timeZone: 'America/New_York' } }], 'dst-gap-0001')), 'DST_GAP');
  errorCode(await h.service.create_events(addArgs(0, [wall()], 'dst-fold-0001')), 'DST_FOLD');
  var early = await h.service.create_events(addArgs(0, [wall('earlier')], 'dst-earlier-01'));
  assert.eq(early.created[0].start, '2026-11-01T05:30:00.000Z');
  var later = await h.service.create_events(addArgs(1, [wall('later')], 'dst-later-001'));
  assert.eq(later.created[0].start, '2026-11-01T06:30:00.000Z');
});

test('rejects invalid enum values, malformed recurrence, and oversized nested arrays atomically', async function () {
  var h = harness();
  var invalid = [
    Object.assign(event('status'), { status: 'BUSY' }),
    Object.assign(event('transp'), { transp: 'FREE' }),
    Object.assign(event('rule'), { rrule: 'FREQ=WEEKLY;FREQ=DAILY' })
  ];
  errorCode(await h.service.create_events(addArgs(0, invalid)), 'INVALID_INPUT');
  errorCode(await h.service.create_events(addArgs(0, [Object.assign(event('attendees'), { attendees: new Array(101).fill({ email: 'a@example.com' }) })], 'array-limit-1')), 'LIMIT_EXCEEDED');
  errorCode(await h.service.create_events(addArgs(0, [Object.assign(event('alarms'), { alarms: new Array(6).fill({ trigger: '-PT1M' }) })], 'array-limit-2')), 'LIMIT_EXCEEDED');
  assert.eq(h.calendar.events.length, 0);
});

test('import preview reports warnings, parses without mutation, and rejects incomplete imports', async function () {
  var h = harness();
  var text = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:x', 'DTSTART:20260512T100000Z', 'DTEND:20260512T110000Z', 'SUMMARY:Preview', 'X-PRIVATE:secret', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  var preview = await h.service.import_ics({ mode: 'preview', text: text });
  assert.eq(preview.ok, true);
  assert.eq(preview.eventCount, 1);
  assert.eq(preview.events[0].title, 'Preview');
  assert.ok(preview.warnings.some(function (w) { return w.indexOf('unsupported property X-PRIVATE') !== -1; }));
  assert.eq(h.calendar.events.length, 0);
  var incomplete = await h.service.import_ics({ mode: 'preview', text: 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Broken\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n' });
  errorCode(incomplete, 'IMPORT_INCOMPLETE');
});

test('ICS append import is atomic, idempotent, preserves duplicate UIDs, and enforces event limit', async function () {
  var h = harness();
  var text = makeIcs([
    { title: 'Imported A', uid: 'same', start: new Date('2026-05-12T10:00:00Z'), end: new Date('2026-05-12T11:00:00Z'), rrule: 'FREQ=MONTHLY;BYDAY=2MO;COUNT=4', alarms: [{ trigger: '-PT1H30M' }] },
    { title: 'Imported B', uid: 'same', start: new Date('2026-05-13T10:00:00Z') }
  ]);
  var args = { revision: 0, mode: 'append', text: text, idempotencyKey: 'import-append-001' };
  var first = await h.service.import_ics(args);
  assert.eq(first.ok, true);
  assert.eq(first.imported, 2);
  assert.eq(first.events[0].uid, 'same');
  assert.ok(first.events[0].appId !== first.events[1].appId);
  assert.eq(h.calendar.events[0].options.rrule, 'FREQ=MONTHLY;BYDAY=2MO;COUNT=4');
  assert.eq(h.calendar.events[0].options.alarms[0].trigger, '-PT1H30M');
  assert.eq((await h.service.import_ics(args)).replayed, true);
  assert.eq(h.calendar.events.length, 2);
  var full = harness();
  var twoHundred = Array.from({ length: 200 }, function (_, i) { return event('E' + i); });
  assert.eq((await full.service.create_events(addArgs(0, twoHundred, 'limit-create-001'))).ok, true);
  errorCode(await full.service.create_events(addArgs(1, [event('overflow')], 'limit-create-002')), 'EVENT_LIMIT');
  assert.eq(full.calendar.events.length, 200);
});

test('replace import is approval-protected, atomic, revision-checked, and reports replaced count', async function () {
  var h = harness({ authorizeDestructive: async function (request) { return request.operation === 'import_ics:replace' && request.summary.oldEventCount === 1; } });
  await h.service.create_events(addArgs(0, [event('Old')], 'replace-create-01'));
  var text = makeIcs([{ title: 'New', start: new Date('2026-05-15T10:00:00Z') }]);
  var args = { revision: 1, mode: 'replace', text: text, idempotencyKey: 'replace-import-01' };
  var result = await h.service.import_ics(args);
  assert.eq(result.ok, true);
  assert.eq(result.replaced, 1);
  assert.eq(h.calendar.events.length, 1);
  assert.eq((await h.service.import_ics(args)).replayed, true);
  assert.eq(h.calendar.events.length, 1);
});

test('import rejects parser-truncated, incomplete, floating, and oversized text without partial writes', async function () {
  var h = harness();
  var malformed = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Missing date\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  errorCode(await h.service.import_ics({ revision: 0, mode: 'append', text: malformed, idempotencyKey: 'import-bad-0001' }), 'IMPORT_INCOMPLETE');
  var floating = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20260512T100000\r\nSUMMARY:Floating\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  errorCode(await h.service.import_ics({ mode: 'preview', text: floating }), 'FLOATING_TIME');
  errorCode(await h.service.import_ics({ mode: 'preview', text: 'x'.repeat(Actions.MAX_ICS_BYTES + 1) }), 'TEXT_LIMIT');
  assert.eq(h.calendar.events.length, 0);
});

test('remove batch fails before mutation if any requested ID is missing', async function () {
  var h = harness({ authorizeDestructive: async function () { return true; } });
  var c = await h.service.create_events(addArgs(0, [event('A')]));
  var result = await h.service.remove_events({ revision: 1, appIds: [c.created[0].appId, 'evt_00000000000000000000000000000000'] });
  errorCode(result, 'NOT_FOUND');
  assert.eq(h.calendar.events.length, 1);
});

test('list pagination is bounded and stable-revision; stale page reads are rejected', async function () {
  var h = harness();
  await h.service.create_events(addArgs(0, [event('A'), event('B'), event('C')]));
  var page1 = await h.service.list_events({ revision: 1, limit: 2 });
  assert.eq(page1.events.length, 2);
  assert.eq(page1.nextOffset, 2);
  assert.eq(page1.hasMore, true);
  var page2 = await h.service.list_events({ revision: 1, offset: page1.nextOffset, limit: 2 });
  assert.eq(page2.events.length, 1);
  assert.eq(page2.hasMore, false);
  errorCode(await h.service.list_events({ revision: 0 }), 'STALE_REVISION');
  errorCode(await h.service.list_events({ limit: 51 }), 'INVALID_INPUT');
});

test('export is bounded, chunkable at a stable revision, safely named, and parses independently', async function () {
  var h = harness();
  var created = await h.service.create_events(addArgs(0, [
    Object.assign(event('Export 🚀'), { rrule: 'FREQ=WEEKLY;COUNT=3', alarms: [{ trigger: '-PT15M' }] }),
    { title: 'All day', allDay: true, start: '2026-06-01', end: '2026-06-03' }
  ]));
  var opts = await h.service.set_calendar_options({ revision: 1, patch: { filename: '../Unsafe name.ics', name: 'Export calendar' } });
  var rev = opts.revision;
  var first = await h.service.export_ics({ revision: rev, limit: 17 });
  assert.eq(first.complete, false);
  assert.eq(first.filename, 'unsafe-name.ics');
  var chunks = [first.ics], offset = first.nextOffset;
  while (offset !== null) {
    var next = await h.service.export_ics({ revision: rev, offset: offset, limit: 17 });
    chunks.push(next.ics);
    offset = next.nextOffset;
  }
  var joined = chunks.join('');
  assert.eq(joined, (await h.service.export_ics({ revision: rev, limit: 65536 })).ics);
  var parsed = ICS.parse(joined);
  assert.eq(parsed.events.length, 2);
  assert.eq(parsed.events[0].title, 'Export 🚀');
  assert.eq(parsed.events[0].rrule, 'FREQ=WEEKLY;COUNT=3');
  assert.eq(parsed.events[1].end.year, 2026);
  errorCode(await h.service.export_ics({ revision: rev - 1 }), 'STALE_REVISION');
  assert.eq(created.created.length, 2);
});

test('generated ICS over 2 MiB is rejected rather than truncated', async function () {
  var cal = new ICS.Calendar();
  var categories = Array.from({ length: 50 }, function (_, i) { return 'category-' + i + '-' + 'x'.repeat(90); });
  for (var i = 0; i < 200; i++) cal.addEvent({ title: 'Large ' + i, start: new Date(Date.UTC(2026, 0, 1, 10, 0, 0)), description: 'd'.repeat(8192), categories: categories });
  var h = harness({ calendar: cal });
  var result = await h.service.export_ics({ revision: 0 });
  errorCode(result, 'TEXT_LIMIT');
  assert.ok(result.error.details.bytes > Actions.MAX_ICS_BYTES);
});

test('cancellation and host errors have structured envelopes with no partial mutation', async function () {
  var h = harness();
  errorCode(await h.service.create_events(addArgs(0, [event('Cancel')]), { signal: { aborted: true } }), 'CANCELLED');
  var broken = harness({ getSettings: function () { throw new Error('nope'); } });
  errorCode(await broken.service.get_calendar({}), 'HOST_ERROR');
  assert.eq(broken.calendar.events.length, 0);
});

test('ICS parser truncation is rejected instead of silently importing a partial calendar', async function () {
  var h = harness();
  var prefix = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20260512T100000Z\r\nSUMMARY:First\r\nEND:VEVENT\r\n';
  var text = prefix + 'X-IGNORED:value\r\n'.repeat(20001) + 'END:VCALENDAR\r\n';
  errorCode(await h.service.import_ics({ mode: 'preview', text: text }), 'IMPORT_INCOMPLETE');
  assert.eq(h.calendar.events.length, 0);
});

test('invalid event inside an ICS append batch leaves the original calendar untouched', async function () {
  var h = harness();
  await h.service.create_events(addArgs(0, [event('Existing')], 'import-existing-01'));
  var text = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'DTSTART:20260512T100000Z', 'SUMMARY:Good', 'END:VEVENT',
    'BEGIN:VEVENT', 'DTSTART:20260513T100000Z', 'SUMMARY:Bad URL', 'URL:javascript:alert(1)', 'END:VEVENT',
    'END:VCALENDAR', ''
  ].join('\r\n');
  var result = await h.service.import_ics({ revision: 1, mode: 'append', text: text, idempotencyKey: 'import-atomic-001' });
  errorCode(result, 'INVALID_INPUT');
  assert.eq(h.calendar.events.length, 1);
  assert.eq(h.service.getRevision(), 1);
});

test('more than 200 imported events are rejected without truncation', async function () {
  var entries = Array.from({ length: 201 }, function (_, i) {
    return ['BEGIN:VEVENT', 'DTSTART:20260512T100000Z', 'SUMMARY:Event ' + i, 'END:VEVENT'].join('\r\n');
  });
  var text = 'BEGIN:VCALENDAR\r\n' + entries.join('\r\n') + '\r\nEND:VCALENDAR\r\n';
  var h = harness();
  errorCode(await h.service.import_ics({ mode: 'preview', text: text }), 'EVENT_LIMIT');
  assert.eq(h.calendar.events.length, 0);
});

test('cancellation after a destructive approval still prevents commit', async function () {
  var signal = { aborted: false };
  var h = harness({ authorizeDestructive: async function () { signal.aborted = true; return true; } });
  var made = await h.service.create_events(addArgs(0, [event('Keep')], 'cancel-remove-01'));
  errorCode(await h.service.remove_events({ revision: 1, appIds: [made.created[0].appId] }, { signal: signal }), 'CANCELLED');
  assert.eq(h.calendar.events.length, 1);
});

test('multiline descriptions and organizer/attendee names are preserved safely', async function () {
  var h = harness();
  var result = await h.service.create_events(addArgs(0, [Object.assign(event('Text'), {
    description: 'line one\nline two',
    organizer: { email: 'host@example.com', name: 'Line Host' },
    attendees: [{ email: 'guest@example.com', name: 'Guest One' }]
  })], 'multiline-key-1'));
  assert.eq(result.ok, true);
  assert.eq(h.calendar.events[0].options.description, 'line one\nline two');
  assert.includes(h.calendar.toString(), 'DESCRIPTION:line one\\nline two');
});

test('event option bounds and unpaired Unicode are rejected at runtime', async function () {
  var h = harness();
  errorCode(await h.service.create_events(addArgs(0, [Object.assign(event('surrogate'), { description: '\ud800' })], 'bound-key-0001')), 'INVALID_INPUT');
  errorCode(await h.service.create_events(addArgs(0, [Object.assign(event('long'), { title: 'x'.repeat(301) })], 'bound-key-0002')), 'LIMIT_EXCEEDED');
  errorCode(await h.service.create_events(addArgs(0, [Object.assign(event('bad until'), { rrule: 'FREQ=DAILY;UNTIL=20260230' })], 'bound-key-0003')), 'INVALID_DATE');
  assert.eq(h.calendar.events.length, 0);
});
