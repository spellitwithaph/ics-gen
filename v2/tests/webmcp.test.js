'use strict';

var AppHarness = require('./app-harness');
var TOOL_NAMES = ['get_calendar', 'list_events', 'get_event', 'create_events', 'update_event', 'remove_events', 'import_ics', 'export_ics', 'set_calendar_options'];

function boot(modelContext, storage, harnessOptions) {
  storage = storage || AppHarness.makeStorage();
  var connection = null;
  var app = AppHarness.createApp(storage, function (value) { connection = value; }, modelContext, harnessOptions);
  assert.ok(connection);
  return { app: app, storage: storage, connection: connection, modelContext: modelContext };
}
async function enable(host) {
  var enabled = await host.app.adapter.setEnabled(true);
  if (enabled && host.modelContext) {
    var info = await host.modelContext.executeTool(toolDefinition(host.modelContext, 'get_calendar'), toolArgs(host.app, {}));
    assert.eq(info.ok, true);
    host.pageContext = info.pageContext;
  }
  return enabled;
}
function submitTitle(app, title) {
  app.document.getElementById('title').value = title;
  app.document.getElementById('event-form').dispatchEvent(new AppHarness.FakeEvent('submit', { cancelable: true }));
}
function toolArgs(app, value) { return app.toVm(value); }
function agentArgs(host, value) {
  var tagged = Object.assign({}, value || {});
  if (host.pageContext) tagged.pageContext = host.pageContext;
  return toolArgs(host.app, tagged);
}
async function list(host) {
  return host.connection.actions.list_events(toolArgs(host.app, {}));
}
function toolDefinition(ctx, name) { return ctx.tools.get(name); }
function shortWait() { return new Promise(function (resolve) { setImmediate(resolve); }); }
async function waitForDialog(app) {
  for (var i = 0; i < 20 && app.document.getElementById('agent-confirmation').hidden; i++) await shortWait();
  assert.eq(app.document.getElementById('agent-confirmation').hidden, false, 'approval dialog should open');
}


test('imperative adapter registers exactly nine strict tools with conservative annotations', async function () {
  var context = AppHarness.createModelContext();
  var host = boot(context);
  assert.eq(context.tools.size, 0, 'agent access starts disabled');
  assert.includes(host.app.document.getElementById('agent-tools-privacy').textContent, 'model provider');
  assert.eq(await enable(host), true);
  assert.eq(context.registrations.length, 9);
  assert.eq(context.tools.size, 9);
  assert.eq(context.registrations.map(function (call) { return call.name; }).join(','), TOOL_NAMES.join(','));
  TOOL_NAMES.forEach(function (name) {
    var tool = toolDefinition(context, name);
    assert.ok(tool);
    assert.eq(tool.inputSchema.type, 'object');
    assert.eq(tool.inputSchema.additionalProperties, false);
    assert.eq(Object.prototype.hasOwnProperty.call(tool, 'exposedTo'), false);
    assert.eq(tool.annotations.untrustedContentHint, true);
  });
  assert.eq(toolDefinition(context, 'get_calendar').annotations.readOnlyHint, true);
  assert.match(host.pageContext, /^doc_[0-9a-f]{32}$/);
  assert.eq(toolDefinition(context, 'list_events').annotations.readOnlyHint, true);
  assert.eq(toolDefinition(context, 'export_ics').annotations.readOnlyHint, true);
  assert.eq(toolDefinition(context, 'remove_events').annotations.consequentialHint, true);
  assert.eq(toolDefinition(context, 'import_ics').annotations.consequentialHint, true);
  assert.eq(toolDefinition(context, 'create_events').inputSchema.required.join(','), 'revision,pageContext,idempotencyKey,events');
  assert.eq(toolDefinition(context, 'create_events').inputSchema.properties.pageContext.pattern, '^doc_[0-9a-f]{32}$');
  assert.eq(toolDefinition(context, 'update_event').inputSchema.required.join(','), 'revision,pageContext,appId,patch');
  assert.eq(toolDefinition(context, 'remove_events').inputSchema.required.join(','), 'revision,pageContext,appIds');
  assert.eq(toolDefinition(context, 'set_calendar_options').inputSchema.required.join(','), 'revision,pageContext,patch');
  assert.eq(toolDefinition(context, 'export_ics').inputSchema.required.join(','), 'revision,pageContext');
  var importSchema = toolDefinition(context, 'import_ics').inputSchema;
  assert.eq(importSchema.required.join(','), 'mode,text');
  assert.eq(importSchema.allOf[0].then.required.join(','), 'revision,pageContext,idempotencyKey');
  assert.eq(toolDefinition(context, 'get_calendar').inputSchema.required, undefined);
  assert.eq(toolDefinition(context, 'remove_events').inputSchema.properties.appIds.maxItems, 200);
  assert.eq(toolDefinition(context, 'remove_events').inputSchema.properties.appIds.items.pattern, '^evt_[A-Za-z0-9_-]{16,100}$');
  assert.eq(toolDefinition(context, 'remove_events').inputSchema.properties.confirmed, undefined);
  assert.includes(JSON.stringify(importSchema.allOf), 'idempotencyKey');
  assert.includes(importSchema.properties.text.description, '2 MiB of UTF-8 bytes');
  assert.includes(host.app.document.getElementById('agent-tools-status').textContent, 'get_calendar');
});

test('tool execution returns serializable structured results and runtime persistence/timezone metadata', async function () {
  var context = AppHarness.createModelContext();
  var host = boot(context);
  await enable(host);
  var calendar = await context.executeTool(toolDefinition(context, 'get_calendar'), toolArgs(host.app, {}));
  assert.eq(calendar.ok, true);
  assert.eq(calendar.runtime.storage.supported, true);
  assert.eq(calendar.runtime.storage.locked, false);
  assert.eq(typeof calendar.runtime.deviceTimeZone, 'string');
  assert.eq(calendar.runtime.webmcpSupported, true);
  assert.eq(JSON.parse(JSON.stringify(calendar)).ok, true);

  submitTitle(host.app, 'Long detail');
  var created = await host.connection.actions.create_events(toolArgs(host.app, {
    revision: 1, idempotencyKey: 'schema-summary-001', events: [{
      title: 'Detailed event', allDay: false, start: '2027-04-12T10:00:00Z', durationMinutes: 60,
      description: 'sensitive long body '.repeat(200), attendees: [{ email: 'guest@example.com', name: 'Guest' }]
    }]
  }));
  assert.eq(created.ok, true);
  var listed = await context.executeTool(toolDefinition(context, 'list_events'), agentArgs(host, { revision: 2 }));
  assert.eq(listed.ok, true);
  assert.eq(listed.events.length, 2);
  assert.eq(listed.events.some(function (event) { return event.description !== undefined || event.attendees !== undefined; }), false);
  var full = await context.executeTool(toolDefinition(context, 'get_event'), agentArgs(host, { appId: created.created[0].appId }));
  assert.eq(full.ok, true);
  assert.includes(full.event.description, 'sensitive long body');

  var invalid = await context.executeTool(toolDefinition(context, 'list_events'), agentArgs(host, { limit: 51 }));
  assert.eq(invalid.ok, false);
  assert.eq(invalid.error.code, 'INVALID_INPUT');
  assert.includes(host.app.document.getElementById('agent-tools-status').textContent, 'INVALID_INPUT');
});

test('page-session IDs are per connection, never stored, and old committed create/import requests only replay', async function () {
  var storage = AppHarness.makeStorage();
  var context1 = AppHarness.createModelContext();
  var first = boot(context1, storage);
  await enable(first);
  var oldSession = first.pageContext;
  assert.match(oldSession, /^doc_[0-9a-f]{32}$/);
  var createPayload = { revision: 0, idempotencyKey: 'session-create-once', events: [{ title: 'Committed create', allDay: false, start: '2027-04-12T10:00:00Z' }] };
  var createArgs = Object.assign({}, createPayload, { pageContext: oldSession });
  var created = await context1.executeTool(toolDefinition(context1, 'create_events'), toolArgs(first.app, createArgs));
  assert.eq(created.ok, true);
  var text = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:session-import\r\nDTSTART:20270413T100000Z\r\nDTEND:20270413T110000Z\r\nSUMMARY:Committed import\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  var importPayload = { revision: created.revision, mode: 'append', idempotencyKey: 'session-import-once', text: text };
  var importArgs = Object.assign({}, importPayload, { pageContext: oldSession });
  var imported = await context1.executeTool(toolDefinition(context1, 'import_ics'), toolArgs(first.app, importArgs));
  assert.eq(imported.ok, true);
  assert.eq((await list(first)).events.length, 2);
  assert.eq(storage.getItem('ics-gen-v2').indexOf(oldSession), -1, 'page session must not be persisted');

  var context2 = AppHarness.createModelContext();
  var second = boot(context2, storage);
  await enable(second);
  assert.ok(second.pageContext !== oldSession, 'reload must establish a new namespace');
  var createReplay = await context2.executeTool(toolDefinition(context2, 'create_events'), toolArgs(second.app, createArgs));
  var importReplay = await context2.executeTool(toolDefinition(context2, 'import_ics'), toolArgs(second.app, importArgs));
  assert.eq(createReplay.ok, true);
  assert.eq(createReplay.replayed, true);
  assert.eq(importReplay.ok, true);
  assert.eq(importReplay.replayed, true);
  assert.eq((await list(second)).events.length, 2);
});

test('stale native sessions fail closed even when numeric revisions match, except retained create/import replay', async function () {
  var storage = AppHarness.makeStorage();
  var context1 = AppHarness.createModelContext();
  var first = boot(context1, storage);
  await enable(first);
  var oldSession = first.pageContext;
  var created = await context1.executeTool(toolDefinition(context1, 'create_events'), agentArgs(first, {
    revision: 0, idempotencyKey: 'session-stale-seed', events: [{ title: 'Keep me', allDay: false, start: '2027-04-12T10:00:00Z' }]
  }));
  assert.eq(created.ok, true);

  var context2 = AppHarness.createModelContext();
  var second = boot(context2, storage);
  await enable(second);
  var current = (await context2.executeTool(toolDefinition(context2, 'get_calendar'), toolArgs(second.app, {}))).revision;
  var id = created.created[0].appId;
  var nameInput = second.app.document.getElementById('calendar-name');
  nameInput.value = 'Pending human draft';
  async function stale(name, args, code) {
    var result = await context2.executeTool(toolDefinition(context2, name), toolArgs(second.app, Object.assign({}, args, { pageContext: oldSession })));
    assert.eq(result.ok, false, name + ' accepted an old page session');
    assert.eq(result.error.code, code, name + ' returned the wrong session error');
    if (name === 'create_events' || name === 'import_ics') {
      var repeated = await context2.executeTool(toolDefinition(context2, name), toolArgs(second.app, Object.assign({}, args, { pageContext: oldSession })));
      assert.eq(repeated.ok, false);
      assert.eq(repeated.error.code, code, 'an unrecorded old-session key must remain replay-only');
    }
    assert.eq(second.connection.actions.getRevision(), current);
    assert.eq(second.app.document.getElementById('agent-confirmation').hidden, true, 'stale removal must not open approval');
  }
  var missing = await context2.executeTool(toolDefinition(context2, 'create_events'), toolArgs(second.app, {
    revision: current, idempotencyKey: 'session-missing-01', events: [{ title: 'No token', allDay: false, start: '2027-04-12T10:00:00Z' }]
  }));
  assert.eq(missing.error.code, 'SESSION_ID_REQUIRED');
  var malformed = await context2.executeTool(toolDefinition(context2, 'create_events'), toolArgs(second.app, {
    revision: current, pageContext: 'bad', idempotencyKey: 'session-malformed-01', events: [{ title: 'Bad token', allDay: false, start: '2027-04-12T10:00:00Z' }]
  }));
  assert.eq(malformed.error.code, 'INVALID_SESSION_ID');
  var missingImport = await context2.executeTool(toolDefinition(context2, 'import_ics'), toolArgs(second.app, {
    revision: current, mode: 'append', idempotencyKey: 'session-missing-import', text: 'BEGIN:VCALENDAR\\r\\nEND:VCALENDAR\\r\\n'
  }));
  assert.eq(missingImport.error.code, 'SESSION_ID_REQUIRED');
  var missingExport = await context2.executeTool(toolDefinition(context2, 'export_ics'), toolArgs(second.app, { revision: current }));
  assert.eq(missingExport.error.code, 'SESSION_ID_REQUIRED');
  await stale('update_event', { revision: current, appId: id, patch: { title: 'Must not update' } }, 'STALE_SESSION');
  await stale('remove_events', { revision: current, appIds: [id] }, 'STALE_SESSION');
  await stale('set_calendar_options', { revision: current, patch: { name: 'Must not set' } }, 'STALE_SESSION');
  await stale('create_events', { revision: current, idempotencyKey: 'uncached-old-create', events: [{ title: 'Must not create', allDay: false, start: '2027-04-14T10:00:00Z' }] }, 'STALE_REVISION');
  var ics = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:uncached-old\r\nDTSTART:20270415T100000Z\r\nDTEND:20270415T110000Z\r\nSUMMARY:Must not import\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  await stale('import_ics', { revision: current, mode: 'append', idempotencyKey: 'uncached-old-import', text: ics }, 'STALE_REVISION');
  await stale('export_ics', { revision: current, offset: 0, limit: 100 }, 'STALE_SESSION');
  await stale('list_events', { revision: current }, 'STALE_SESSION');
  var finalList = await second.connection.actions.list_events(second.app.toVm({}));
  assert.eq(finalList.events.length, 1);
  assert.eq(finalList.revision, current);
  assert.eq(nameInput.value, 'Pending human draft', 'stale requests must not flush pending human metadata');
});

test('an old undurable update cannot pass a forced numeric revision collision after reload', async function () {
  var storage = AppHarness.makeStorage();
  var context1 = AppHarness.createModelContext();
  var first = boot(context1, storage);
  await enable(first);
  submitTitle(first.app, 'Durable original');
  var event = (await list(first)).events[0];
  assert.eq(first.connection.actions.getRevision(), 1);
  storage.failWrites = true;
  var firstUpdate = await context1.executeTool(toolDefinition(context1, 'update_event'), agentArgs(first, {
    revision: 1, appId: event.appId, patch: { title: 'Undurable update one' }
  }));
  assert.eq(firstUpdate.ok, true);
  assert.eq(firstUpdate.revision, 2);
  var staleOriginalRequest = { revision: 2, pageContext: first.pageContext, appId: event.appId, patch: { title: 'Undurable update two' } };
  var secondUpdate = await context1.executeTool(toolDefinition(context1, 'update_event'), toolArgs(first.app, staleOriginalRequest));
  assert.eq(secondUpdate.ok, true);
  assert.eq(secondUpdate.revision, 3);
  assert.eq(JSON.parse(storage.getItem('ics-gen-v2')).controlState.revision, 1, 'only revision one was durable');
  storage.failWrites = false;

  var realCrypto = require('crypto').webcrypto;
  var stepOneCrypto = {
    randomUUID: function () { return realCrypto.randomUUID(); },
    getRandomValues: function (array) { array.fill(0); return array; }
  };
  var context2 = AppHarness.createModelContext();
  var second = boot(context2, storage, { crypto: stepOneCrypto });
  await enable(second);
  assert.eq(second.connection.actions.getRevision(), 2, 'force persisted revision one plus the smallest allowed step');
  assert.ok(second.pageContext !== first.pageContext);
  var rejected = await context2.executeTool(toolDefinition(context2, 'update_event'), toolArgs(second.app, staleOriginalRequest));
  assert.eq(rejected.ok, false);
  assert.eq(rejected.error.code, 'STALE_SESSION');
  var retained = await second.connection.actions.get_event(second.app.toVm({ appId: event.appId }));
  assert.eq(retained.event.title, 'Durable original');
  assert.eq(second.connection.actions.getRevision(), 2);
});

test('page namespaces use Web Crypto getRandomValues when randomUUID is unavailable', async function () {
  var realCrypto = require('crypto').webcrypto;
  var context = AppHarness.createModelContext();
  var host = boot(context, null, { crypto: { getRandomValues: realCrypto.getRandomValues.bind(realCrypto) } });
  assert.eq(await enable(host), true);
  assert.match(host.pageContext, /^doc_[0-9a-f]{32}$/);
});

test('secure-random unavailability disables native writes but leaves human calendar editing enabled', async function () {
  var context = AppHarness.createModelContext();
  var storage = AppHarness.makeStorage();
  var host = boot(context, storage, { crypto: false });
  assert.eq(await enable(host), true);
  assert.eq(host.pageContext, null);
  var info = await context.executeTool(toolDefinition(context, 'get_calendar'), toolArgs(host.app, {}));
  assert.eq(info.ok, true);
  assert.eq(info.pageContext, null);
  var denied = await context.executeTool(toolDefinition(context, 'create_events'), toolArgs(host.app, {
    revision: 0, idempotencyKey: 'no-crypto-write-01', events: [{ title: 'Agent denied', allDay: false, start: '2027-04-12T10:00:00Z' }]
  }));
  assert.eq(denied.ok, false);
  assert.eq(denied.error.code, 'SESSION_ID_UNAVAILABLE');
  submitTitle(host.app, 'Human remains enabled');
  assert.eq((await list(host)).events.length, 1);
  assert.eq(host.connection.actions.getRevision(), 1);
});

test('unsupported browsers keep the normal calendar UI usable and expose no tools', async function () {
  var host = boot(null);
  assert.eq(await host.app.adapter.setEnabled(true), false);
  assert.eq(host.app.document.getElementById('agent-tools-enabled').disabled, true);
  assert.includes(host.app.document.getElementById('agent-tools-status').textContent, 'not available');
  assert.eq(host.app.document.modelContext, null);
  submitTitle(host.app, 'Still usable');
  assert.eq(host.connection.actions.getRevision(), 1);
  assert.eq((await list(host)).events.length, 1);
});

test('registration failures roll back partial synchronous, asynchronous, and discovery failures', async function () {
  var cases = [
    { throwAt: 4 },
    { rejectAt: 3 },
    { failGetTools: true }
  ];
  for (var i = 0; i < cases.length; i++) {
    var context = AppHarness.createModelContext(cases[i]);
    var host = boot(context);
    assert.eq(await enable(host), false);
    assert.eq(context.tools.size, 0);
    assert.includes(host.app.document.getElementById('agent-tools-status').textContent, 'rolled back');
    assert.eq(host.app.document.getElementById('agent-tools-retry').hidden, false);
    assert.eq(host.connection.actions.getRevision(), 0);
  }
});

test('connect is idempotent; disable, disconnect, pagehide, pageshow, and reconnect clean up registrations', async function () {
  var context = AppHarness.createModelContext();
  var host = boot(context);
  assert.eq(await enable(host), true);
  assert.eq(context.tools.size, 9);
  await host.app.adapter.connect({ actions: host.connection.actions, host: host.connection.host });
  assert.eq(context.registrations.length, 9);

  var documentSession = host.pageContext;
  host.app.window.dispatchEvent(new AppHarness.FakeEvent('pagehide'));
  assert.eq(context.tools.size, 0);
  host.app.window.dispatchEvent(new AppHarness.FakeEvent('pageshow'));
  await shortWait();
  assert.eq(context.tools.size, 9);
  assert.eq(context.registrations.length, 18);
  var afterPageshow = await context.executeTool(toolDefinition(context, 'get_calendar'), toolArgs(host.app, {}));
  assert.eq(afterPageshow.pageContext, documentSession, 'pagehide/pageshow must retain the document namespace');

  assert.eq(await host.app.adapter.setEnabled(false), true);
  assert.eq(await host.app.adapter.setEnabled(true), true);
  var afterToggle = await context.executeTool(toolDefinition(context, 'get_calendar'), toolArgs(host.app, {}));
  assert.eq(afterToggle.pageContext, documentSession, 'disable/re-enable in one document keeps its namespace');
  assert.eq(await host.app.adapter.setEnabled(false), true);
  assert.eq(context.tools.size, 0);
  await host.app.adapter.disconnect();
  await host.app.adapter.disconnect();
  assert.eq(context.tools.size, 0);
  await host.app.adapter.connect({ actions: host.connection.actions, host: host.connection.host });
  assert.eq(await host.app.adapter.setEnabled(true), true);
  assert.eq(context.tools.size, 9);
  var afterReconnect = await context.executeTool(toolDefinition(context, 'get_calendar'), toolArgs(host.app, {}));
  assert.ok(afterReconnect.pageContext !== documentSession, 'a fresh connect gets a fresh namespace');
});

test('supplementary Unicode schema length matches action validation', async function () {
  var context = AppHarness.createModelContext();
  var host = boot(context);
  await enable(host);
  assert.eq(toolDefinition(context, 'create_events').inputSchema.properties.events.items.properties.title.maxLength, 300);
  var title = '😀'.repeat(200);
  var created = await context.executeTool(toolDefinition(context, 'create_events'), agentArgs(host, {
    revision: host.connection.actions.getRevision(), idempotencyKey: 'webmcp-emoji-title-01',
    events: [{ title: title, allDay: false, start: '2027-04-12T10:00:00Z' }]
  }));
  assert.eq(created.ok, true);
  assert.eq(Array.from(created.created[0].title).length, 200);
  var tooLong = await context.executeTool(toolDefinition(context, 'create_events'), agentArgs(host, {
    revision: created.revision, idempotencyKey: 'webmcp-emoji-title-02',
    events: [{ title: '😀'.repeat(301), allDay: false, start: '2027-04-12T10:00:00Z' }]
  }));
  assert.eq(tooLong.ok, false);
  assert.eq(tooLong.error.code, 'LIMIT_EXCEEDED');
});

test('registration discovery resolving after disable cannot publish stale tool state', async function () {
  var context = AppHarness.createModelContext();
  var resolveDiscovery, discoveryStarted = false;
  context.getTools = function () {
    discoveryStarted = true;
    return new Promise(function (resolve) { resolveDiscovery = resolve; });
  };
  var host = boot(context);
  var activation = host.app.adapter.setEnabled(true);
  for (var i = 0; i < 20 && !discoveryStarted; i++) await shortWait();
  assert.eq(discoveryStarted, true);
  await host.app.adapter.setEnabled(false);
  resolveDiscovery(Array.from(context.tools.values()).map(function (tool) { return { name: tool.name }; }));
  assert.eq(await activation, false);
  assert.eq(context.tools.size, 0);
  assert.eq(host.app.document.getElementById('agent-tools-enabled').checked, false);
});

test('removal confirmation shows exact titles/times, rejects synthetic clicks, cancels, and recovers by Undo', async function () {
  var context = AppHarness.createModelContext();
  var host = boot(context);
  await enable(host);
  submitTitle(host.app, 'Quarterly planning');
  var initial = (await list(host)).events[0];
  host.app.document.getElementById('title').value = 'Unsubmitted form draft';

  var controller = new AbortController();
  var removePromise = context.executeTool(toolDefinition(context, 'remove_events'), agentArgs(host, {
    revision: 1, appIds: [initial.appId]
  }), { signal: controller.signal });
  await waitForDialog(host.app);
  var previewText = host.app.document.getElementById('agent-confirmation-current-events').textContent;
  assert.includes(previewText, 'Quarterly planning');
  assert.includes(previewText, '09:00');
  assert.includes(previewText, '(America/New_York)');
  assert.eq(host.app.document.getElementById('title').value, 'Unsubmitted form draft');
  host.app.document.getElementById('agent-confirmation-approve').dispatchEvent(new AppHarness.FakeEvent('click', { isTrusted: false, bubbles: true }));
  assert.eq(host.app.document.getElementById('agent-confirmation').hidden, false);
  controller.abort();
  var cancelled = await removePromise;
  assert.eq(cancelled.ok, false);
  assert.eq(cancelled.error.code, 'CANCELLED');
  assert.eq(host.app.document.getElementById('agent-confirmation').hidden, true);
  assert.eq((await list(host)).events.length, 1);

  var userCancel = context.executeTool(toolDefinition(context, 'remove_events'), agentArgs(host, {
    revision: 1, appIds: [initial.appId]
  }));
  await waitForDialog(host.app);
  host.app.document.getElementById('agent-confirmation-cancel').dispatchEvent(new AppHarness.FakeEvent('click', { isTrusted: true }));
  var declined = await userCancel;
  assert.eq(declined.ok, false);
  assert.eq(declined.error.code, 'APPROVAL_REQUIRED');

  var approved = context.executeTool(toolDefinition(context, 'remove_events'), agentArgs(host, {
    revision: 1, appIds: [initial.appId]
  }));
  await waitForDialog(host.app);
  host.app.document.getElementById('agent-confirmation-approve').dispatchEvent(new AppHarness.FakeEvent('click', { isTrusted: true }));
  var removed = await approved;
  assert.eq(removed.ok, true);
  assert.eq(host.app.document.getElementById('title').value, 'Unsubmitted form draft');
  assert.eq(host.app.document.getElementById('undo-toast').hidden, false);
  assert.eq((await list(host)).events.length, 0);
  host.app.document.getElementById('undo-btn').click();
  var restored = await list(host);
  assert.eq(restored.events.length, 1);
  assert.eq(restored.events[0].appId, initial.appId);
  assert.eq(restored.revision, 3);
});

test('human mutation invalidates a pending approval; replace review lists old and imported events', async function () {
  var context = AppHarness.createModelContext();
  var host = boot(context);
  await enable(host);
  submitTitle(host.app, 'Current event');
  var current = (await list(host)).events[0];
  var pending = context.executeTool(toolDefinition(context, 'remove_events'), agentArgs(host, {
    revision: 1, appIds: [current.appId]
  }));
  await waitForDialog(host.app);
  submitTitle(host.app, 'Human concurrent event');
  var result = await pending;
  assert.eq(result.ok, false);
  assert.eq(result.error.code, 'APPROVAL_REQUIRED');
  assert.eq(host.app.document.getElementById('agent-confirmation').hidden, true);
  assert.eq((await list(host)).events.length, 2);

  var ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:replacement', 'DTSTART:20270412T100000Z', 'DTEND:20270412T110000Z', 'SUMMARY:Replacement event', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  var replace = context.executeTool(toolDefinition(context, 'import_ics'), agentArgs(host, {
    revision: 2, mode: 'replace', idempotencyKey: 'webmcp-replace-001', text: ics
  }));
  await waitForDialog(host.app);
  var oldPreview = host.app.document.getElementById('agent-confirmation-current-events').textContent;
  var newPreview = host.app.document.getElementById('agent-confirmation-replacement-events').textContent;
  assert.includes(oldPreview, 'Current event');
  assert.includes(oldPreview, 'Human concurrent event');
  assert.includes(newPreview, 'Replacement event');
  host.app.document.getElementById('agent-confirmation-approve').dispatchEvent(new AppHarness.FakeEvent('click', { isTrusted: true }));
  var replaced = await replace;
  assert.eq(replaced.ok, true);
  assert.eq(replaced.revision, 3);
  assert.eq(host.app.document.getElementById('undo-toast').hidden, false);
  host.app.document.getElementById('undo-btn').click();
  var afterUndo = await list(host);
  assert.eq(afterUndo.events.length, 2);
  assert.eq(afterUndo.events.some(function (event) { return event.appId === current.appId; }), true);
});
