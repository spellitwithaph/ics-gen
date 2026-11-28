'use strict';

var AppHarness = require('./app-harness');

function boot(storage) {
  var connection = null;
  var app = AppHarness.createApp(storage, function (value) { connection = value; });
  assert.ok(connection, 'the app should expose its optional adapter seam after initialization');
  return { app: app, connection: connection };
}
function submitTitle(app, title) {
  app.document.getElementById('title').value = title;
  app.document.getElementById('event-form').dispatchEvent(new AppHarness.FakeEvent('submit', { cancelable: true }));
}
function tool(app, connection, operation, args) {
  return connection.actions[operation](app.toVm(args || {}));
}
async function list(app, connection) {
  return tool(app, connection, 'list_events', {}).then(function (result) { return result.events; });
}
function row(app, index) {
  return app.document.getElementById('event-list').querySelector('li[data-index="' + index + '"]');
}
function findButton(element, text) {
  return element.querySelectorAll('button').filter(function (button) { return button.textContent === text; })[0];
}
function serviceEvent(title, start) {
  return { title: title, allDay: false, start: start || '2027-04-12T10:00:00Z', durationMinutes: 60 };
}

test('the UI and shared service commit the same calendar, preserve drafts, and persist opaque IDs across reload', async function () {
  var storage = AppHarness.makeStorage();
  var first = boot(storage);
  assert.eq(first.app.window.calendar, undefined);
  assert.eq(first.app.window.actions, undefined);
  submitTitle(first.app, 'Human event');
  assert.eq(first.connection.actions.getRevision(), 1);
  var human = (await list(first.app, first.connection))[0];
  var unapproved = await tool(first.app, first.connection, 'remove_events', {
    revision: 1, appIds: [human.appId]
  });
  assert.eq(unapproved.ok, false);
  assert.eq(unapproved.error.code, 'APPROVAL_REQUIRED');
  assert.eq((await list(first.app, first.connection)).length, 1);
  first.app.document.getElementById('title').value = 'Unsubmitted form draft';

  var created = await tool(first.app, first.connection, 'create_events', {
    revision: 1,
    idempotencyKey: 'integration-create-01',
    events: [serviceEvent('Tool event')]
  });
  assert.eq(created.ok, true);
  assert.eq(created.revision, 2);
  assert.eq(first.app.document.getElementById('event-count').textContent, '2 events');
  assert.eq(first.app.document.getElementById('title').value, 'Unsubmitted form draft');
  var beforeReload = await list(first.app, first.connection);
  var saved = JSON.parse(storage.getItem('ics-gen-v2'));
  assert.eq(saved.version, 5);
  assert.eq(saved.events.length, 2);
  assert.eq(saved.events[0].appId, beforeReload[0].appId);
  assert.eq(saved.events[1].appId, beforeReload[1].appId);

  var second = boot(storage);
  var afterReload = await list(second.app, second.connection);
  assert.eq(afterReload.length, 2);
  assert.eq(afterReload[0].appId, beforeReload[0].appId);
  assert.eq(afterReload[1].appId, beforeReload[1].appId);
  assert.eq(second.app.document.getElementById('event-count').textContent, '2 events');
});

test('human edits preserve app IDs, stale tool edits retain the draft, and Undo restores identities', async function () {
  var storage = AppHarness.makeStorage();
  var host = boot(storage);
  submitTitle(host.app, 'Original');
  var initial = (await list(host.app, host.connection))[0];
  var edit = findButton(row(host.app, 0), 'Edit');
  edit.click();
  host.app.document.getElementById('title').value = 'My unsaved draft';

  var agentUpdate = await tool(host.app, host.connection, 'update_event', {
    revision: 1,
    appId: initial.appId,
    patch: { title: 'Tool updated title' }
  });
  assert.eq(agentUpdate.ok, true);
  assert.eq(host.app.document.getElementById('title').value, 'My unsaved draft');
  host.app.document.getElementById('event-form').dispatchEvent(new AppHarness.FakeEvent('submit', { cancelable: true }));
  assert.eq(host.app.document.getElementById('title').value, 'My unsaved draft');
  assert.includes(host.app.document.getElementById('status-msg').textContent, 'changed while you were editing');
  var afterStaleSubmit = (await list(host.app, host.connection))[0];
  assert.eq(afterStaleSubmit.title, 'Tool updated title');
  assert.eq(afterStaleSubmit.appId, initial.appId);
  assert.eq(host.connection.actions.getRevision(), 2);

  host.app.document.getElementById('cancel-edit-btn').click();
  findButton(row(host.app, 0), 'Edit').click();
  host.app.document.getElementById('title').value = 'Human corrected title';
  host.app.document.getElementById('event-form').dispatchEvent(new AppHarness.FakeEvent('submit', { cancelable: true }));
  var humanEdit = (await list(host.app, host.connection))[0];
  assert.eq(humanEdit.title, 'Human corrected title');
  assert.eq(humanEdit.appId, initial.appId);

  findButton(row(host.app, 0), 'Remove').click();
  assert.eq((await list(host.app, host.connection)).length, 0);
  host.app.document.getElementById('undo-btn').click();
  var undone = (await list(host.app, host.connection))[0];
  assert.eq(undone.appId, initial.appId);
  assert.eq(undone.title, 'Human corrected title');
  assert.eq(host.connection.actions.getRevision(), 5);
});

test('duplicate, sample replacement, clear, and their Undo actions synchronize one revision each', async function () {
  var host = boot(AppHarness.makeStorage());
  submitTitle(host.app, 'Original');
  var original = (await list(host.app, host.connection))[0];
  findButton(row(host.app, 0), 'Duplicate').click();
  var duplicated = await list(host.app, host.connection);
  assert.eq(duplicated.length, 2);
  assert.ok(duplicated[0].appId !== duplicated[1].appId);
  assert.eq(host.connection.actions.getRevision(), 2);

  host.app.document.getElementById('sample-btn').click();
  assert.eq((await list(host.app, host.connection)).length, 3);
  assert.eq(host.connection.actions.getRevision(), 3);
  host.app.document.getElementById('undo-btn').click();
  var afterSampleUndo = await list(host.app, host.connection);
  assert.eq(afterSampleUndo.length, 2);
  assert.eq(afterSampleUndo[0].appId, duplicated[0].appId);
  assert.eq(afterSampleUndo[1].appId, duplicated[1].appId);
  assert.eq(host.connection.actions.getRevision(), 4);

  host.app.document.getElementById('clear-btn').click();
  assert.eq((await list(host.app, host.connection)).length, 0);
  assert.eq(host.connection.actions.getRevision(), 5);
  host.app.document.getElementById('undo-btn').click();
  var afterClearUndo = await list(host.app, host.connection);
  assert.eq(afterClearUndo[0].appId, original.appId);
  assert.eq(afterClearUndo[1].appId, duplicated[1].appId);
  assert.eq(host.connection.actions.getRevision(), 6);
});

test('a newer tool commit dismisses stale human Undo snapshots', async function () {
  var host = boot(AppHarness.makeStorage());
  submitTitle(host.app, 'Human event');
  findButton(row(host.app, 0), 'Remove').click();
  assert.eq(host.app.document.getElementById('undo-toast').hidden, false);
  var result = await tool(host.app, host.connection, 'create_events', {
    revision: 2,
    idempotencyKey: 'integration-after-undo-01',
    events: [serviceEvent('Tool event')]
  });
  assert.eq(result.ok, true);
  assert.eq(host.app.document.getElementById('undo-toast').hidden, true);
  host.app.document.getElementById('undo-btn').click();
  var events = await list(host.app, host.connection);
  assert.eq(events.length, 1);
  assert.eq(events[0].title, 'Tool event');
});

test('metadata timer flush synchronizes service settings and tool commits update controls without disturbing drafts', async function () {
  var storage = AppHarness.makeStorage();
  var host = boot(storage);
  host.app.document.getElementById('title').value = 'Draft stays here';
  var name = host.app.document.getElementById('calendar-name');
  name.value = 'Human calendar';
  name.dispatchEvent(new AppHarness.FakeEvent('input'));
  var filename = host.app.document.getElementById('download-filename');
  filename.value = 'human-export';
  filename.dispatchEvent(new AppHarness.FakeEvent('input'));
  host.connection.host.flushPendingMetadata();
  assert.eq(host.connection.actions.getRevision(), 2);
  var settings = await tool(host.app, host.connection, 'get_calendar', {});
  assert.eq(settings.settings.name, 'Human calendar');
  assert.eq(settings.settings.filename, 'human-export');
  assert.eq(JSON.parse(storage.getItem('ics-gen-v2')).calendarName, 'Human calendar');
  assert.eq(JSON.parse(storage.getItem('ics-gen-v2')).fileName, 'human-export');

  var updated = await tool(host.app, host.connection, 'set_calendar_options', {
    revision: 2,
    patch: { name: 'Tool calendar', filename: 'tool-export', includeVtimezone: true }
  });
  assert.eq(updated.ok, true);
  assert.eq(updated.revision, 3);
  assert.eq(name.value, 'Tool calendar');
  assert.eq(filename.value, 'tool-export');
  assert.eq(host.app.document.getElementById('vtimezone-toggle').checked, true);
  assert.eq(host.app.document.getElementById('title').value, 'Draft stays here');
  var persisted = JSON.parse(storage.getItem('ics-gen-v2'));
  assert.eq(persisted.calendarName, 'Tool calendar');
  assert.eq(persisted.fileName, 'tool-export');
  assert.eq(storage.getItem('ics-gen-v2-vtimezone'), '1');

  host.app.document.getElementById('vtimezone-toggle').checked = false;
  host.app.document.getElementById('vtimezone-toggle').dispatchEvent(new AppHarness.FakeEvent('change'));
  assert.eq(host.connection.actions.getRevision(), 4);
  assert.eq(storage.getItem('ics-gen-v2-vtimezone'), '0');
  var afterToggle = await tool(host.app, host.connection, 'get_calendar', {});
  assert.eq(afterToggle.settings.includeVtimezone, false);
});

test('human replace imports use one shared commit and Undo restores prior opaque IDs', async function () {
  var storage = AppHarness.makeStorage();
  var host = boot(storage);
  submitTitle(host.app, 'Before import');
  var oldEvent = (await list(host.app, host.connection))[0];
  var ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:imported-event', 'DTSTART:20270412T100000Z',
    'DTEND:20270412T110000Z', 'SUMMARY:Imported event', 'END:VEVENT',
    'END:VCALENDAR', ''
  ].join('\r\n');
  host.app.document.getElementById('import-mode-replace').checked = true;
  host.app.document.getElementById('import-text').value = ics;
  host.app.document.getElementById('import-text-btn').click();
  var imported = await list(host.app, host.connection);
  assert.eq(imported.length, 1);
  assert.eq(imported[0].title, 'Imported event');
  assert.ok(imported[0].appId !== oldEvent.appId);
  assert.eq(host.connection.actions.getRevision(), 2);

  host.app.document.getElementById('undo-btn').click();
  var restored = await list(host.app, host.connection);
  assert.eq(restored.length, 1);
  assert.eq(restored[0].title, 'Before import');
  assert.eq(restored[0].appId, oldEvent.appId);
  assert.eq(host.connection.actions.getRevision(), 3);
});

test('storage failures are surfaced as action warnings and later commits recover', async function () {
  var storage = AppHarness.makeStorage();
  storage.failWrites = true;
  var host = boot(storage);
  var initialRevision = host.connection.actions.getRevision();
  var created = await tool(host.app, host.connection, 'create_events', {
    revision: initialRevision,
    idempotencyKey: 'integration-storage-1',
    events: [serviceEvent('Stored later')]
  });
  assert.eq(created.ok, true);
  assert.ok(created.warnings.some(function (warning) { return warning.indexOf('blocks saving') !== -1; }));
  assert.eq(host.app.document.getElementById('save-warning').hidden, false);

  storage.failWrites = false;
  var recovered = await tool(host.app, host.connection, 'update_event', {
    revision: created.revision,
    appId: created.created[0].appId,
    patch: { title: 'Saved again' }
  });
  assert.eq(recovered.ok, true);
  assert.eq(recovered.warnings.length, 0);
  assert.eq(host.app.document.getElementById('save-warning').hidden, true);
  assert.eq(JSON.parse(storage.getItem('ics-gen-v2')).events[0].options.title, 'Saved again');
});

test('incomplete restores remain locked until an explicit UI list mutation, and duplicate IDs regenerate safely', async function () {
  var raw = JSON.stringify({ version: 999, events: [] });
  var storage = AppHarness.makeStorage({ 'ics-gen-v2': raw });
  var locked = boot(storage);
  var lockedRevision = locked.connection.actions.getRevision();
  var settings = await tool(locked.app, locked.connection, 'set_calendar_options', {
    revision: lockedRevision, patch: { name: 'Not persisted over unknown data' }
  });
  assert.eq(settings.ok, true);
  assert.ok(settings.warnings.some(function (warning) { return warning.indexOf('remains locked') !== -1; }));
  assert.eq(storage.getItem('ics-gen-v2'), raw);
  locked.app.document.getElementById('clear-btn').click();
  assert.eq(JSON.parse(storage.getItem('ics-gen-v2')).version, 5);
  assert.eq(locked.connection.actions.getRevision(), lockedRevision + 2);

  var validStorage = AppHarness.makeStorage();
  var writer = boot(validStorage);
  submitTitle(writer.app, 'One');
  submitTitle(writer.app, 'Two');
  var damaged = JSON.parse(validStorage.getItem('ics-gen-v2'));
  damaged.events[1].appId = damaged.events[0].appId;
  var damagedRaw = JSON.stringify(damaged);
  validStorage.setItem('ics-gen-v2', damagedRaw);
  var restored = boot(validStorage);
  var events = await list(restored.app, restored.connection);
  assert.eq(events.length, 2);
  assert.ok(events[0].appId !== events[1].appId);
  assert.eq(validStorage.getItem('ics-gen-v2'), damagedRaw);

  var legacyStorage = AppHarness.makeStorage();
  var legacyWriter = boot(legacyStorage);
  submitTitle(legacyWriter.app, 'Legacy event');
  var legacyPayload = JSON.parse(legacyStorage.getItem('ics-gen-v2'));
  var legacyUid = legacyPayload.events[0].uid;
  legacyPayload.version = 3;
  delete legacyPayload.events[0].appId;
  legacyStorage.setItem('ics-gen-v2', JSON.stringify(legacyPayload));
  var migrated = boot(legacyStorage);
  var migratedEvents = await list(migrated.app, migrated.connection);
  assert.eq(migratedEvents.length, 1);
  assert.eq(migratedEvents[0].uid, legacyUid);
  assert.match(migratedEvents[0].appId, /^evt_[A-Za-z0-9_-]+$/);
  assert.eq(JSON.parse(legacyStorage.getItem('ics-gen-v2')).version, 5);
});

test('revision and create/import idempotency replay survive reload in the same saved envelope', async function () {
  var storage = AppHarness.makeStorage();
  var firstHost = boot(storage);
  var createArgs = { revision: firstHost.connection.actions.getRevision(), idempotencyKey: 'reload-create-001', events: [serviceEvent('Once')] };
  var created = await tool(firstHost.app, firstHost.connection, 'create_events', createArgs);
  assert.eq(created.ok, true);
  var importText = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:reload-import',
    'DTSTART:20270413T100000Z', 'SUMMARY:Imported once', 'END:VEVENT', 'END:VCALENDAR', ''
  ].join('\r\n');
  var importArgs = { revision: created.revision, mode: 'append', idempotencyKey: 'reload-import-001', text: importText };
  var imported = await tool(firstHost.app, firstHost.connection, 'import_ics', importArgs);
  assert.eq(imported.ok, true);
  var saved = JSON.parse(storage.getItem('ics-gen-v2'));
  assert.eq(saved.version, 5);
  assert.eq(saved.controlState.revision, imported.revision);
  assert.eq(saved.controlState.entries.length, 2);
  assert.eq(saved.events.length, 2);

  var reloaded = boot(storage);
  assert.ok(reloaded.connection.actions.getRevision() > saved.controlState.revision);
  var createReplay = await tool(reloaded.app, reloaded.connection, 'create_events', createArgs);
  var importReplay = await tool(reloaded.app, reloaded.connection, 'import_ics', importArgs);
  assert.eq(createReplay.replayed, true);
  assert.eq(importReplay.replayed, true);
  assert.deep(JSON.parse(JSON.stringify(Object.assign({}, createReplay, { replayed: undefined }))), JSON.parse(JSON.stringify(created)));
  assert.deep(JSON.parse(JSON.stringify(Object.assign({}, importReplay, { replayed: undefined }))), JSON.parse(JSON.stringify(imported)));
  assert.eq((await list(reloaded.app, reloaded.connection)).length, 2);
  var stale = await tool(reloaded.app, reloaded.connection, 'create_events', {
    revision: saved.controlState.revision, idempotencyKey: 'reload-stale-001', events: [serviceEvent('Must not write')]
  });
  assert.eq(stale.ok, false);
  assert.eq(stale.error.code, 'STALE_REVISION');
  assert.eq((await list(reloaded.app, reloaded.connection)).length, 2);
});

test('malformed saved retry responses are rejected, lock storage, and remain untouched', async function () {
  var storage = AppHarness.makeStorage();
  var writer = boot(storage);
  var created = await tool(writer.app, writer.connection, 'create_events', {
    revision: writer.connection.actions.getRevision(), idempotencyKey: 'tamper-control-001', events: [serviceEvent('Safe event')]
  });
  assert.eq(created.ok, true);
  var damaged = JSON.parse(storage.getItem('ics-gen-v2'));
  damaged.controlState.entries[0].response.created[0].title = '<script> forged';
  var raw = JSON.stringify(damaged);
  storage.setItem('ics-gen-v2', raw);
  var restored = boot(storage);
  assert.eq((await list(restored.app, restored.connection)).length, 1);
  assert.eq(restored.connection.host.getRuntimeMetadata().storage.locked, true);
  assert.eq(storage.getItem('ics-gen-v2'), raw);
  var rejected = await tool(restored.app, restored.connection, 'create_events', {
    revision: created.revision, idempotencyKey: 'tamper-control-001', events: [serviceEvent('Safe event')]
  });
  assert.eq(rejected.ok, false);
  assert.eq(rejected.error.code, 'STALE_REVISION');
  assert.eq(storage.getItem('ics-gen-v2'), raw);
});

test('missing and corrupt non-v1 UIDs lock storage and preserve the saved payload', async function () {
  var badUids = ['bad\nuid', null];
  for (var i = 0; i < badUids.length; i++) {
    var storage = AppHarness.makeStorage();
    var writer = boot(storage);
    submitTitle(writer.app, 'UID restore');
    var payload = JSON.parse(storage.getItem('ics-gen-v2'));
    payload.version = 4;
    delete payload.controlState;
    if (badUids[i] === null) delete payload.events[0].uid;
    else payload.events[0].uid = badUids[i];
    var raw = JSON.stringify(payload);
    storage.setItem('ics-gen-v2', raw);
    var restored = boot(storage);
    assert.eq(restored.connection.host.getRuntimeMetadata().storage.locked, true);
    assert.eq(storage.getItem('ics-gen-v2'), raw);
    assert.eq((await list(restored.app, restored.connection)).length, 1);
    assert.match(restored.app.document.getElementById('preview').textContent, /UID:/);
  }
});

test('v5 restores full Unicode service settings without truncation or whitespace normalization', async function () {
  var storage = AppHarness.makeStorage();
  var host = boot(storage);
  var settings = {
    name: ' ' + '🧭'.repeat(198) + ' ',
    filename: ' ' + '🚀'.repeat(98) + ' ',
    desc: 'Line one\nLine two\n' + 'é'.repeat(982)
  };
  var changed = await tool(host.app, host.connection, 'set_calendar_options', {
    revision: host.connection.actions.getRevision(), patch: settings
  });
  assert.eq(changed.ok, true);
  var saved = JSON.parse(storage.getItem('ics-gen-v2'));
  assert.deep(saved.settings, {
    name: settings.name, filename: settings.filename, desc: settings.desc, includeVtimezone: false
  });
  assert.eq(saved.calendarName, settings.name);
  assert.eq(saved.fileName, settings.filename);
  var restored = boot(storage);
  var calendar = await tool(restored.app, restored.connection, 'get_calendar', {});
  assert.eq(calendar.ok, true);
  assert.eq(calendar.runtime.storage.locked, false);
  assert.eq(calendar.settings.name, settings.name);
  assert.eq(calendar.settings.filename, settings.filename);
  assert.eq(calendar.settings.desc, settings.desc);
  assert.eq(restored.app.document.getElementById('calendar-name').value, settings.name);
  assert.eq(restored.app.document.getElementById('download-filename').value, settings.filename);
});

test('out-of-schema v5 settings lock restore without overwriting the saved payload', async function () {
  var storage = AppHarness.makeStorage();
  boot(storage);
  var damaged = JSON.parse(storage.getItem('ics-gen-v2'));
  damaged.settings.name = '🧭'.repeat(201);
  damaged.calendarName = damaged.settings.name;
  var raw = JSON.stringify(damaged);
  storage.setItem('ics-gen-v2', raw);
  var restored = boot(storage);
  var calendar = await tool(restored.app, restored.connection, 'get_calendar', {});
  assert.eq(calendar.runtime.storage.locked, true);
  assert.eq(storage.getItem('ics-gen-v2'), raw);
});

test('name-only service settings survive reload with empty optional metadata canonicalized', async function () {
  var storage = AppHarness.makeStorage();
  var host = boot(storage);
  var changed = await tool(host.app, host.connection, 'set_calendar_options', {
    revision: host.connection.actions.getRevision(), patch: { name: 'Name only' }
  });
  assert.eq(changed.ok, true);
  var restored = boot(storage);
  var calendar = await tool(restored.app, restored.connection, 'get_calendar', {});
  assert.eq(calendar.runtime.storage.locked, false);
  assert.eq(calendar.settings.name, 'Name only');
  assert.eq(calendar.settings.desc, '');
  assert.eq(calendar.settings.filename, '');
});

test('v5 envelope restores VTIMEZONE after its legacy preference-key write fails', async function () {
  var storage = AppHarness.makeStorage();
  var setItem = storage.setItem.bind(storage);
  storage.setItem = function (key, value) {
    if (key === 'ics-gen-v2-vtimezone') throw new Error('preference storage blocked');
    return setItem(key, value);
  };
  var host = boot(storage);
  submitTitle(host.app, 'Persisted despite preference failure');
  var changed = await tool(host.app, host.connection, 'set_calendar_options', {
    revision: host.connection.actions.getRevision(), patch: { includeVtimezone: true }
  });
  assert.eq(changed.ok, true);
  assert.ok(changed.warnings.some(function (warning) { return warning.indexOf('VTIMEZONE preference') !== -1; }));
  var saved = JSON.parse(storage.getItem('ics-gen-v2'));
  assert.eq(saved.settings.includeVtimezone, true);
  assert.eq(saved.events.length, 1);
  var restored = boot(storage);
  var calendar = await tool(restored.app, restored.connection, 'get_calendar', {});
  assert.eq(calendar.runtime.storage.locked, false);
  assert.eq(calendar.settings.includeVtimezone, true);
  assert.eq((await list(restored.app, restored.connection)).length, 1);
});

test('one hundred reloads keep persisted revisions bounded, monotonic, and replayable', async function () {
  var storage = AppHarness.makeStorage();
  var host = boot(storage);
  var args = { revision: host.connection.actions.getRevision(), idempotencyKey: 'hundred-reloads-001', events: [serviceEvent('Only once')] };
  var created = await tool(host.app, host.connection, 'create_events', args);
  assert.eq(created.ok, true);
  var previous = created.revision;
  for (var i = 0; i < 100; i++) {
    host = boot(storage);
    var calendar = await tool(host.app, host.connection, 'get_calendar', {});
    assert.eq(calendar.runtime.storage.locked, false);
    assert.ok(calendar.revision > previous);
    assert.ok(calendar.revision - previous <= 65536);
    var saved = JSON.parse(storage.getItem('ics-gen-v2'));
    assert.eq(saved.controlState.revision, calendar.revision);
    previous = calendar.revision;
  }
  var replay = await tool(host.app, host.connection, 'create_events', args);
  assert.eq(replay.replayed, true);
  assert.eq((await list(host.app, host.connection)).length, 1);
});

test('malformed or exhausted empty v5 revisions never expose predictable revision zero', async function () {
  for (var i = 0; i < 2; i++) {
    var storage = AppHarness.makeStorage();
    boot(storage); /* Produce a valid empty envelope and matching calendar/settings fingerprint. */
    var damaged = JSON.parse(storage.getItem('ics-gen-v2'));
    damaged.controlState.revision = i === 0 ? 'malformed' : Number.MAX_SAFE_INTEGER;
    var raw = JSON.stringify(damaged);
    storage.setItem('ics-gen-v2', raw);
    var host = boot(storage);
    var info = await tool(host.app, host.connection, 'get_calendar', {});
    assert.ok(info.revision > 0);
    assert.eq(info.runtime.storage.locked, true);
    var stale = await tool(host.app, host.connection, 'create_events', {
      revision: 0, idempotencyKey: 'empty-envelope-stale-' + i, events: [serviceEvent('Must not write')]
    });
    assert.eq(stale.ok, false);
    assert.eq(stale.error.code, 'STALE_REVISION');
    assert.eq(storage.getItem('ics-gen-v2'), raw);
  }
});

test('an unpersisted action cannot be retried against the old saved revision after reload', async function () {
  var storage = AppHarness.makeStorage();
  var host = boot(storage);
  var initial = await tool(host.app, host.connection, 'create_events', {
    revision: host.connection.actions.getRevision(), idempotencyKey: 'saved-before-failure', events: [serviceEvent('Durable')]
  });
  var committedRevision = initial.revision;
  storage.failWrites = true;
  var blocked = await tool(host.app, host.connection, 'create_events', {
    revision: committedRevision, idempotencyKey: 'blocked-after-save', events: [serviceEvent('Not durable')]
  });
  assert.eq(blocked.ok, true);
  assert.ok(blocked.warnings.some(function (warning) { return warning.indexOf('blocks saving') !== -1; }));
  storage.failWrites = false;
  var reloaded = boot(storage);
  var retry = await tool(reloaded.app, reloaded.connection, 'create_events', {
    revision: committedRevision, idempotencyKey: 'blocked-after-save', events: [serviceEvent('Not durable')]
  });
  assert.eq(retry.ok, false);
  assert.eq(retry.error.code, 'STALE_REVISION');
  assert.eq((await list(reloaded.app, reloaded.connection)).length, 1);
});

test('tampered replay IDs lock restore and preserve the original saved payload', async function () {
  var storage = AppHarness.makeStorage();
  var writer = boot(storage);
  var made = await tool(writer.app, writer.connection, 'create_events', {
    revision: 0, idempotencyKey: 'integrity-replay-ids', events: [serviceEvent('One'), serviceEvent('Two')]
  });
  assert.eq(made.ok, true);
  var damaged = JSON.parse(storage.getItem('ics-gen-v2'));
  damaged.controlState.entries[0].response.created[0].appId = damaged.controlState.entries[0].response.created[1].appId;
  var raw = JSON.stringify(damaged);
  storage.setItem('ics-gen-v2', raw);
  var restored = boot(storage);
  var info = await tool(restored.app, restored.connection, 'get_calendar', {});
  assert.eq(info.runtime.storage.locked, true);
  assert.eq(storage.getItem('ics-gen-v2'), raw);
  assert.eq((await list(restored.app, restored.connection)).length, 2);
});

test('tampered saved revision is detected even without replay entries', async function () {
  var storage = AppHarness.makeStorage();
  var writer = boot(storage);
  submitTitle(writer.app, 'Human event');
  var damaged = JSON.parse(storage.getItem('ics-gen-v2'));
  assert.eq(damaged.controlState.revision, 1);
  assert.eq(damaged.controlState.entries.length, 0);
  damaged.controlState.revision = 0;
  var raw = JSON.stringify(damaged);
  storage.setItem('ics-gen-v2', raw);
  var restored = boot(storage);
  assert.eq((await tool(restored.app, restored.connection, 'get_calendar', {})).runtime.storage.locked, true);
  assert.eq(storage.getItem('ics-gen-v2'), raw);
});

test('retried creates and imports preserve final persistence warnings', async function () {
  var storage = AppHarness.makeStorage();
  var host = boot(storage);
  storage.failWrites = true;
  var args = { revision: 0, idempotencyKey: 'warning-replay-create', events: [serviceEvent('Undurable create')] };
  var created = await tool(host.app, host.connection, 'create_events', args);
  assert.ok(created.warnings.length > 0);
  var replay = await tool(host.app, host.connection, 'create_events', args);
  assert.eq(replay.replayed, true);
  assert.deep(replay.warnings, created.warnings);
  var importedArgs = {
    revision: created.revision, idempotencyKey: 'warning-replay-import', mode: 'append',
    text: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:warning-fixture\r\nDTSTART;VALUE=DATE:20270101\r\nSUMMARY:Import warning fixture\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'
  };
  var imported = await tool(host.app, host.connection, 'import_ics', importedArgs);
  assert.eq(imported.ok, true);
  var importReplay = await tool(host.app, host.connection, 'import_ics', importedArgs);
  assert.eq(importReplay.replayed, true);
  assert.deep(importReplay.warnings, imported.warnings);
  storage.failWrites = false;
  submitTitle(host.app, 'Save retry history after recovery');
  var restored = boot(storage);
  assert.eq((await tool(restored.app, restored.connection, 'get_calendar', {})).runtime.storage.locked, false);
  var persistedReplay = await tool(restored.app, restored.connection, 'create_events', args);
  assert.eq(persistedReplay.replayed, true);
  assert.eq(JSON.stringify(persistedReplay.warnings), JSON.stringify(created.warnings));
});

test('pasted multibyte ICS over 2 MiB UTF-8 is rejected before changing calendar state', async function () {
  var storage = AppHarness.makeStorage();
  var host = boot(storage);
  var revision = host.connection.actions.getRevision();
  var before = storage.getItem('ics-gen-v2');
  var oversized = 'é'.repeat(1024 * 1024 + 1);
  assert.ok(oversized.length < 2 * 1024 * 1024);
  host.app.document.getElementById('import-text').value = oversized;
  host.app.document.getElementById('import-text-btn').click();
  assert.includes(host.app.document.getElementById('import-status').textContent, '2 MiB in UTF-8');
  assert.eq(host.connection.actions.getRevision(), revision);
  assert.eq((await list(host.app, host.connection)).length, 0);
  assert.eq(storage.getItem('ics-gen-v2'), before);
});
