/*
 * Small imperative WebMCP adapter for the v2 calendar action service.
 * Loads after calendar-actions.js and before app.js. The service and calendar
 * are passed through the private app seam; neither is copied to window.
 */
(function (root) {
  'use strict';

  var names = [
    'get_calendar', 'list_events', 'get_event', 'create_events', 'update_event',
    'remove_events', 'import_ics', 'export_ics', 'set_calendar_options'
  ];
  var current = null;
  var definitionCache = null;

  function element(id) { return root.document.getElementById(id); }
  function status(message, isError) {
    var node = element('agent-tools-status');
    if (!node) return;
    node.textContent = String(message);
    node.classList.toggle('error', !!isError);
  }
  function failure(code, message) { return { ok: false, error: { code: code, message: message } }; }
  function cloneJson(value) {
    var text = JSON.stringify(value);
    if (text === undefined) throw new TypeError('Tool result is not JSON serializable.');
    return JSON.parse(text);
  }
  function object(properties, required) {
    var result = { type: 'object', properties: properties || {}, additionalProperties: false };
    if (required && required.length) result.required = required.slice();
    return result;
  }
  function string(maxLength, extras) {
    var result = { type: 'string', maxLength: maxLength };
    if (extras) Object.keys(extras).forEach(function (key) { result[key] = extras[key]; });
    return result;
  }
  function nullable(schema) { return { anyOf: [schema, { type: 'null' }] }; }
  function insensitiveEnum(values, maxLength) {
    var choices = values.map(function (value) {
      return value.split('').map(function (character) {
        if (/[a-z]/i.test(character)) return '[' + character.toLowerCase() + character.toUpperCase() + ']';
        return character.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
      }).join('');
    });
    return { type: 'string', maxLength: maxLength, pattern: '^(?:' + choices.join('|') + ')$' };
  }
  function buildDefinitions() {
    var id = string(110, { pattern: '^evt_[A-Za-z0-9_-]{16,100}$' });
    var date = string(10, { pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Strict YYYY-MM-DD date.' });
    var instant = string(40, { pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)$', description: 'RFC3339 instant with seconds and an explicit UTC offset.' });
    var wallTime = object({
      date: date,
      time: string(8, { pattern: '^([01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?$' }),
      timeZone: string(100),
      disambiguation: { type: 'string', enum: ['earlier', 'later'] }
    }, ['date', 'time', 'timeZone']);
    var moment = { oneOf: [instant, wallTime] };
    var duration = { oneOf: [
      { type: 'integer', minimum: -5256000, maximum: 5256000 },
      string(40, { pattern: '^[+-]?P(?=\\d|T)(?:\\d+W|\\d+D)?(?:T(?=\\d)(?:\\d+H)?(?:\\d+M)?(?:\\d+S)?)?$' })
    ] };
    var attendee = object({
      email: string(254, { pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' }),
      name: string(200),
      role: insensitiveEnum(['REQ-PARTICIPANT', 'OPT-PARTICIPANT', 'NON-PARTICIPANT', 'CHAIR'], 32),
      status: insensitiveEnum(['NEEDS-ACTION', 'ACCEPTED', 'DECLINED', 'TENTATIVE', 'DELEGATED'], 32),
      rsvp: { type: 'boolean' }
    }, ['email']);
    var alarm = object({ trigger: duration, description: string(1000), action: insensitiveEnum(['DISPLAY'], 20) }, ['trigger']);
    var organizer = object({ email: string(254, { pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' }), name: string(200) }, ['email']);
    var eventProperties = {
      title: string(300, { minLength: 1 }), allDay: { type: 'boolean' },
      start: { oneOf: [date, moment] }, end: { oneOf: [date, moment] },
      durationMinutes: { type: 'integer', minimum: 1, maximum: 5256000 },
      timezone: string(100), uid: string(200), description: string(8192), location: string(1000),
      url: string(2048, { pattern: '^https?://', format: 'uri' }),
      status: insensitiveEnum(['CONFIRMED', 'TENTATIVE', 'CANCELLED'], 20),
      categories: { type: 'array', maxItems: 50, items: string(100) },
      rrule: string(2048),
      alarms: { type: 'array', maxItems: 5, items: alarm },
      attendees: { type: 'array', maxItems: 100, items: attendee },
      organizer: organizer,
      transp: insensitiveEnum(['OPAQUE', 'TRANSPARENT'], 20),
      priority: { type: 'integer', minimum: 0, maximum: 9 }
    };
    var eventSchema = object(eventProperties, ['title', 'allDay', 'start']);
    eventSchema.allOf = [
      {
        if: { properties: { allDay: { const: true } }, required: ['allDay'] },
        then: {
          properties: { start: date, end: date },
          not: { anyOf: [{ required: ['durationMinutes'] }, { required: ['timezone'] }] }
        }
      },
      {
        if: { properties: { allDay: { const: false } }, required: ['allDay'] },
        then: {
          properties: { start: moment, end: moment },
          not: { required: ['end', 'durationMinutes'] }
        }
      }
    ];
    var patchProperties = {};
    Object.keys(eventProperties).forEach(function (key) {
      if (key === 'uid') return;
      patchProperties[key] = ['title', 'allDay', 'start'].indexOf(key) === -1 ? nullable(eventProperties[key]) : eventProperties[key];
    });
    var patchSchema = object(patchProperties);
    patchSchema.minProperties = 1;
    var idempotencyKey = string(128, { minLength: 8, pattern: '^[A-Za-z0-9._:-]{8,128}$' });
    var schemas = {
      get_calendar: object({ revision: { type: 'integer', minimum: 0 } }),
      list_events: object({ revision: { type: 'integer', minimum: 0 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 50 } }),
      get_event: object({ revision: { type: 'integer', minimum: 0 }, appId: id }, ['appId']),
      create_events: object({
        revision: { type: 'integer', minimum: 0 },
        idempotencyKey: idempotencyKey,
        events: { type: 'array', minItems: 1, maxItems: 200, items: eventSchema }
      }, ['revision', 'idempotencyKey', 'events']),
      update_event: object({ revision: { type: 'integer', minimum: 0 }, appId: id, patch: patchSchema }, ['revision', 'appId', 'patch']),
      remove_events: object({ revision: { type: 'integer', minimum: 0 }, appIds: { type: 'array', minItems: 1, maxItems: 200, items: id } }, ['revision', 'appIds']),
      import_ics: object({
        revision: { type: 'integer', minimum: 0 },
        mode: { type: 'string', enum: ['preview', 'append', 'replace'] },
        /* JSON Schema maxLength counts Unicode code points; runtime enforces the shared 2 MiB UTF-8 byte limit. */
        text: string(2097152, { description: 'Runtime limit: 2 MiB of UTF-8 bytes; schema maxLength is Unicode code points.' }), idempotencyKey: idempotencyKey
      }, ['mode', 'text']),
      export_ics: object({ revision: { type: 'integer', minimum: 0 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 65536 } }, ['revision']),
      set_calendar_options: object({
        revision: { type: 'integer', minimum: 0 },
        patch: (function () {
          var patch = object({
            name: nullable(string(200)), desc: nullable(string(1000)),
            includeVtimezone: { type: 'boolean' }, filename: nullable(string(100))
          });
          patch.minProperties = 1;
          return patch;
        })()
      }, ['revision', 'patch'])
    };
    schemas.import_ics.allOf = [{
      if: { properties: { mode: { enum: ['append', 'replace'] } }, required: ['mode'] },
      then: { required: ['revision', 'idempotencyKey'] }
    }];
    return names.map(function (name) {
      return {
        name: name,
        description: descriptions[name],
        inputSchema: schemas[name],
        annotations: {
          readOnlyHint: ['get_calendar', 'list_events', 'get_event', 'export_ics'].indexOf(name) !== -1,
          untrustedContentHint: true,
          consequentialHint: ['create_events', 'update_event', 'remove_events', 'import_ics'].indexOf(name) !== -1
        }
      };
    });
  }
  var descriptions = {
    get_calendar: 'Read calendar settings, revision, limits, and host runtime metadata.',
    list_events: 'List concise event summaries by opaque app ID; use get_event for full details.',
    get_event: 'Read one event with full details using its opaque app ID.',
    create_events: 'Create one or more validated events at the supplied calendar revision.',
    update_event: 'Patch one event by opaque app ID at the supplied calendar revision.',
    remove_events: 'Remove selected events after the user reviews and approves the exact list.',
    import_ics: 'Preview or import bounded ICS text; replacement requires user review.',
    export_ics: 'Read generated ICS text, optionally in bounded chunks at one revision.',
    set_calendar_options: 'Update calendar name, description, VTIMEZONE, or export filename.'
  };

  function definitions() {
    if (!definitionCache) definitionCache = buildDefinitions();
    return definitionCache;
  }
  function supportedContext() {
    var modelContext = root.document && root.document.modelContext;
    if (!modelContext || typeof modelContext.registerTool !== 'function') return null;
    return modelContext;
  }
  function setApproval(state, enabled) {
    try {
      state.host.setDestructiveApprovalHandler(enabled ? state.host.requestDestructiveApproval : null);
    } catch (e) { /* registration may fail; the service remains fail-closed */ }
  }
  function clearActive(state, reason) {
    state.activeExecutions.forEach(function (controller) {
      try { controller.abort(reason); } catch (e) { controller.abort(); }
    });
    state.activeExecutions.clear();
  }
  function unregister(state, message) {
    state.activation += 1;
    if (state.registrationController) {
      state.registrationController.abort();
      state.registrationController = null;
    }
    state.registered = false;
    clearActive(state, 'Agent tools disabled');
    try { state.host.cancelPendingApproval(); } catch (e) { /* closing is best-effort */ }
    setApproval(state, false);
    if (message) status(message, false);
  }
  function invocationStatus(name, result) {
    if (result && result.ok === true) status('Agent tool completed: ' + name + '.', false);
    else {
      var code = result && result.error && result.error.code || 'TOOL_FAILED';
      status('Agent tool failed: ' + name + ' (' + String(code).slice(0, 60) + ').', true);
    }
  }
  async function execute(state, name, args, options) {
    if (current !== state || state.destroyed || !state.registered || !state.enabled || !state.pageActive) {
      return failure('ADAPTER_DISABLED', 'Agent tools are not currently enabled.');
    }
    var externalSignal = options && options.signal;
    if (externalSignal && externalSignal.aborted) return failure('CANCELLED', 'The operation was cancelled.');
    var controller = new root.AbortController();
    var forwardAbort = function () { controller.abort(externalSignal && externalSignal.reason); };
    if (externalSignal && typeof externalSignal.addEventListener === 'function') {
      externalSignal.addEventListener('abort', forwardAbort, { once: true });
    }
    state.activeExecutions.add(controller);
    status('Agent tool running: ' + name + '.', false);
    try {
      state.host.flushPendingMetadata();
      if (controller.signal.aborted) return failure('CANCELLED', 'The operation was cancelled.');
      if (!Object.prototype.hasOwnProperty.call(state.actions, name) || typeof state.actions[name] !== 'function') {
        return failure('UNKNOWN_ACTION', 'The requested calendar tool is not available.');
      }
      var result = await state.actions[name](args, { signal: controller.signal });
      var serializable = cloneJson(result);
      invocationStatus(name, serializable);
      return serializable;
    } catch (error) {
      var result = failure('HOST_ERROR', 'The calendar tool could not complete in the host page.');
      invocationStatus(name, result);
      return result;
    } finally {
      if (externalSignal && typeof externalSignal.removeEventListener === 'function') externalSignal.removeEventListener('abort', forwardAbort);
      state.activeExecutions.delete(controller);
    }
  }
  function registeredTool(state, definition) {
    return {
      name: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema,
      annotations: definition.annotations,
      execute: function (args, options) { return execute(state, definition.name, args, options || {}); }
    };
  }
  async function activate(state) {
    if (current !== state || state.destroyed || !state.enabled || !state.pageActive) return false;
    if (state.registered) return true;
    if (state.registerPromise) {
      if (state.registerPromiseActivation === state.activation) return state.registerPromise;
      return state.registerPromise.then(function () { return activate(state); });
    }
    var modelContext = supportedContext();
    if (!modelContext || typeof root.AbortController !== 'function') {
      state.enabled = false;
      element('agent-tools-enabled').checked = false;
      element('agent-tools-enabled').disabled = true;
      status('WebMCP registration is not supported in this browser. The calendar UI still works normally.', true);
      return false;
    }
    element('agent-tools-enabled').disabled = false;
    status('Registering nine calendar tools…', false);
    var activation = ++state.activation;
    var controller = new root.AbortController();
    state.registrationController = controller;
    setApproval(state, true);
    var registrationPromise;
    registrationPromise = (async function () {
      try {
        var list = definitions();
        for (var i = 0; i < list.length; i++) {
          if (controller.signal.aborted || activation !== state.activation || current !== state || !state.enabled) return false;
          await modelContext.registerTool(registeredTool(state, list[i]), { signal: controller.signal });
        }
        if (controller.signal.aborted || activation !== state.activation || current !== state || !state.enabled) return false;
        if (typeof modelContext.getTools === 'function') {
          var exposed = await modelContext.getTools();
          var found = Object.create(null);
          (Array.isArray(exposed) ? exposed : []).forEach(function (tool) { if (tool && names.indexOf(tool.name) !== -1) found[tool.name] = true; });
          if (!names.every(function (name) { return found[name]; })) throw new Error('Tool discovery did not return the full registration set.');
        }
        if (controller.signal.aborted || activation !== state.activation || current !== state || !state.enabled || !state.pageActive) return false;
        state.registered = true;
        state.registrationController = controller;
        element('agent-tools-retry').hidden = true;
        status('Agent tools are enabled and registered (9 tools).', false);
        return true;
      } catch (error) {
        controller.abort();
        if (state.registrationController === controller) state.registrationController = null;
        state.registered = false;
        clearActive(state, 'Registration failed');
        try { state.host.cancelPendingApproval(); } catch (e) { /* best effort */ }
        setApproval(state, false);
        if (activation === state.activation && current === state && state.enabled && state.pageActive) {
          element('agent-tools-retry').hidden = false;
          status('Agent tools could not be registered. Registration was rolled back; retry or leave access off.', true);
        }
        return false;
      } finally {
        if (state.registerPromise === registrationPromise) {
          state.registerPromise = null;
          state.registerPromiseActivation = null;
        }
      }
    })();
    state.registerPromise = registrationPromise;
    state.registerPromiseActivation = activation;
    return registrationPromise;
  }
  function onToggle(state) {
    state.enabled = !!element('agent-tools-enabled').checked;
    if (state.enabled) {
      activate(state);
    } else {
      unregister(state, 'Agent access is off. Calendar editing remains available.');
      element('agent-tools-retry').hidden = true;
    }
  }
  function pauseForPagehide(state) {
    state.pageActive = false;
    unregister(state, 'Agent tools paused while this page is inactive.');
  }
  function resumeForPageshow(state) {
    state.pageActive = true;
    if (state.enabled && element('agent-tools-enabled').checked) activate(state);
  }
  function removeListeners(state) {
    if (state.toggleListener) element('agent-tools-enabled').removeEventListener('change', state.toggleListener);
    if (state.retryListener) element('agent-tools-retry').removeEventListener('click', state.retryListener);
    if (state.pagehideListener) root.removeEventListener('pagehide', state.pagehideListener);
    if (state.pageshowListener) root.removeEventListener('pageshow', state.pageshowListener);
  }
  function disconnectState(state, message) {
    if (!state || state.destroyed) return;
    unregister(state, message || 'Agent tools disconnected.');
    state.destroyed = true;
    removeListeners(state);
  }
  function connect(options) {
    options = options || {};
    if (!options.actions || !options.host || typeof options.host.setDestructiveApprovalHandler !== 'function' ||
        typeof options.host.requestDestructiveApproval !== 'function' || typeof options.host.flushPendingMetadata !== 'function') {
      throw new TypeError('connect() requires the shared actions and host lifecycle callbacks.');
    }
    if (current && current.actions === options.actions && current.host === options.host && !current.destroyed) return current.registerPromise || Promise.resolve(current.registered);
    if (current) disconnectState(current, 'Agent tools reconnected.');
    var modelContext = supportedContext();
    var state = {
      actions: options.actions,
      host: options.host,
      enabled: false,
      pageActive: true,
      registered: false,
      destroyed: false,
      activation: 0,
      registrationController: null,
      registerPromise: null,
      registerPromiseActivation: null,
      activeExecutions: new Set(),
      toggleListener: null,
      retryListener: null,
      pagehideListener: null,
      pageshowListener: null
    };
    current = state;
    var checkbox = element('agent-tools-enabled');
    var retry = element('agent-tools-retry');
    if (!modelContext || typeof modelContext.registerTool !== 'function' || typeof root.AbortController !== 'function') {
      checkbox.checked = false;
      checkbox.disabled = true;
      retry.hidden = true;
      hostNoop(state);
      status('WebMCP is not available in this browser. The calendar UI still works normally.', true);
      return Promise.resolve(false);
    }
    checkbox.disabled = false;
    state.enabled = !!checkbox.checked;
    state.toggleListener = function () { onToggle(state); };
    state.retryListener = function () { if (state.enabled) activate(state); };
    state.pagehideListener = function () { if (current === state && !state.destroyed) pauseForPagehide(state); };
    state.pageshowListener = function () { if (current === state && !state.destroyed) resumeForPageshow(state); };
    checkbox.addEventListener('change', state.toggleListener);
    retry.addEventListener('click', state.retryListener);
    root.addEventListener('pagehide', state.pagehideListener);
    root.addEventListener('pageshow', state.pageshowListener);
    if (state.enabled) return activate(state);
    setApproval(state, false);
    retry.hidden = true;
    status('WebMCP is supported. Agent tools are off until you enable access.', false);
    return Promise.resolve(false);
  }
  function hostNoop(state) {
    setApproval(state, false);
    try { state.host.cancelPendingApproval(); } catch (e) { /* no active approval */ }
  }
  function disconnect() {
    if (!current) return Promise.resolve(false);
    var state = current;
    current = null;
    disconnectState(state, 'Agent tools disconnected.');
    return Promise.resolve(true);
  }
  function setEnabled(enabled) {
    if (!current || current.destroyed) return Promise.resolve(false);
    var checkbox = element('agent-tools-enabled');
    if (checkbox.disabled && enabled) return Promise.resolve(false);
    checkbox.checked = !!enabled;
    current.enabled = !!enabled;
    if (enabled) return activate(current);
    unregister(current, 'Agent access is off. Calendar editing remains available.');
    return Promise.resolve(true);
  }

  root.IcsWebMcp = { connect: connect, disconnect: disconnect, setEnabled: setEnabled };
})(window);
