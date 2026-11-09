'use strict';

var AppHarness = require('./app-harness');
var TOOL_NAMES = ['get_calendar', 'list_events', 'get_event', 'create_events', 'update_event', 'remove_events', 'import_ics', 'export_ics', 'set_calendar_options'];

function boot(modelContext) {
  var storage = AppHarness.makeStorage();
  var connection = null;
  var app = AppHarness.createApp(storage, function (value) { connection = value; }, modelContext);
  assert.ok(connection);
  return { app: app, storage: storage, connection: connection, modelContext: modelContext };
}
async function enable(host) { return host.app.adapter.setEnabled(true); }
function submitTitle(app, title) {
  app.document.getElementById('title').value = title;
  app.document.getElementById('event-form').dispatchEvent(new AppHarness.FakeEvent('submit', { cancelable: true }));
}
function toolArgs(app, value) { return app.toVm(value); }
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
  assert.eq(toolDefinition(context, 'list_events').annotations.readOnlyHint, true);
  assert.eq(toolDefinition(context, 'export_ics').annotations.readOnlyHint, true);
  assert.eq(toolDefinition(context, 'remove_events').annotations.consequentialHint, true);
  assert.eq(toolDefinition(context, 'import_ics').annotations.consequentialHint, true);
  assert.eq(toolDefinition(context, 'create_events').inputSchema.required.join(','), 'revision,idempotencyKey,events');
  assert.eq(toolDefinition(context, 'remove_events').inputSchema.properties.appIds.maxItems, 200);
  assert.eq(toolDefinition(context, 'remove_events').inputSchema.properties.appIds.items.pattern, '^evt_[A-Za-z0-9_-]{16,100}$');
  assert.eq(toolDefinition(context, 'remove_events').inputSchema.properties.confirmed, undefined);
  var importSchema = toolDefinition(context, 'import_ics').inputSchema;
  assert.includes(JSON.stringify(importSchema.allOf), 'idempotencyKey');
  assert.includes(importSchema.properties.text.description, '2 MiB of UTF-8 bytes');
  assert.includes(host.app.document.getElementById('agent-tools-status').textContent, '9 tools');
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
  var listed = await context.executeTool(toolDefinition(context, 'list_events'), toolArgs(host.app, { revision: 2 }));
  assert.eq(listed.ok, true);
  assert.eq(listed.events.length, 2);
  assert.eq(listed.events.some(function (event) { return event.description !== undefined || event.attendees !== undefined; }), false);
  var full = await context.executeTool(toolDefinition(context, 'get_event'), toolArgs(host.app, { appId: created.created[0].appId }));
  assert.eq(full.ok, true);
  assert.includes(full.event.description, 'sensitive long body');

  var invalid = await context.executeTool(toolDefinition(context, 'list_events'), toolArgs(host.app, { limit: 51 }));
  assert.eq(invalid.ok, false);
  assert.eq(invalid.error.code, 'INVALID_INPUT');
  assert.includes(host.app.document.getElementById('agent-tools-status').textContent, 'INVALID_INPUT');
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

  host.app.window.dispatchEvent(new AppHarness.FakeEvent('pagehide'));
  assert.eq(context.tools.size, 0);
  host.app.window.dispatchEvent(new AppHarness.FakeEvent('pageshow'));
  await shortWait();
  assert.eq(context.tools.size, 9);
  assert.eq(context.registrations.length, 18);

  assert.eq(await host.app.adapter.setEnabled(false), true);
  assert.eq(context.tools.size, 0);
  await host.app.adapter.disconnect();
  await host.app.adapter.disconnect();
  assert.eq(context.tools.size, 0);
  await host.app.adapter.connect({ actions: host.connection.actions, host: host.connection.host });
  assert.eq(await host.app.adapter.setEnabled(true), true);
  assert.eq(context.tools.size, 9);
});

test('supplementary Unicode schema length matches action validation', async function () {
  var context = AppHarness.createModelContext();
  var host = boot(context);
  await enable(host);
  assert.eq(toolDefinition(context, 'create_events').inputSchema.properties.events.items.properties.title.maxLength, 300);
  var title = '😀'.repeat(200);
  var created = await context.executeTool(toolDefinition(context, 'create_events'), toolArgs(host.app, {
    revision: host.connection.actions.getRevision(), idempotencyKey: 'webmcp-emoji-title-01',
    events: [{ title: title, allDay: false, start: '2027-04-12T10:00:00Z' }]
  }));
  assert.eq(created.ok, true);
  assert.eq(Array.from(created.created[0].title).length, 200);
  var tooLong = await context.executeTool(toolDefinition(context, 'create_events'), toolArgs(host.app, {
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
  var removePromise = context.executeTool(toolDefinition(context, 'remove_events'), toolArgs(host.app, {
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

  var userCancel = context.executeTool(toolDefinition(context, 'remove_events'), toolArgs(host.app, {
    revision: 1, appIds: [initial.appId]
  }));
  await waitForDialog(host.app);
  host.app.document.getElementById('agent-confirmation-cancel').dispatchEvent(new AppHarness.FakeEvent('click', { isTrusted: true }));
  var declined = await userCancel;
  assert.eq(declined.ok, false);
  assert.eq(declined.error.code, 'APPROVAL_REQUIRED');

  var approved = context.executeTool(toolDefinition(context, 'remove_events'), toolArgs(host.app, {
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
  var pending = context.executeTool(toolDefinition(context, 'remove_events'), toolArgs(host.app, {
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
  var replace = context.executeTool(toolDefinition(context, 'import_ics'), toolArgs(host.app, {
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
