/*
 * Shared, dependency-free calendar action service for WebMCP and the UI.
 *
 * Browser: load ics.js, ics-parse.js, then this file; use
 *   IcsCalendarActions.create({ calendar, getSettings, onCommit,
 *     authorizeDestructive })
 * Node: require('./calendar-actions.js') (ICS/parser are required here).
 *
 * Host contract:
 * - `calendar` is the existing IcsGenerator.Calendar; all actions operate on it.
 * - Optional pure, synchronous `getSettings()` returns
 *   {name, desc, includeVtimezone, filename}; it should reflect committed host settings.
 * - Optional synchronous `onCommit({kind, revision, settings, eventIds})` lets
 *   the host update UI/persist/status in its existing commit path. It may return
 *   {warnings:[...]} for persistence warnings. It must not mutate the calendar.
 *   `runHostMutation` is intentionally not one of the agent-facing operations.
 *   `exportControlState()` / `importControlState(state, revisionOverride)` are
 *   private host persistence hooks; commit callbacks can save the staged replay
 *   record beside the calendar in the same envelope. Restore validates control
 *   state against the restored calendar. A throw rolls core state back; storage
 *   warnings remain explicit so the app can use a fresh session revision.
 * - `authorizeDestructive(request)` is a private host capability, never an
 *   action argument. It must obtain real user approval for the exact operation
 *   and revision, and resolve to true only after approval. No agent-supplied
 *   `confirmed` boolean is accepted. The callback is required for removal and
 *   replace imports; without it those actions fail closed.
 * - The private WebMCP transport may pass `context.replayOnly` for a request
 *   from an old page namespace. Create/import handlers may then return only a
 *   retained idempotent replay; otherwise they fail with STALE_REVISION. This
 *   context is not an agent argument or a public write capability.
 * - For synchronous trusted UI mutations, use `actions.runHostMutation(kind,
 *   mutate[, {force:true}])`; it applies one revision/identity commit, checks the
 *   cap, and rolls back on failure. For changes outside a callback call
 *   `notifyExternalMutation()` after commit. When replacing an event object during edit/undo, call
 *   `transferIdentity(oldEvent, newEvent)` first. On restore, call
 *   `importIdentities(ids)` with `exportIdentities()`' prior array, aligned to
 *   restored calendar order, before exposing actions. These hooks keep opaque
 *   app IDs stable without conflating them with potentially duplicate ICS UIDs.
 *
 * Timed JSON events require explicit-offset RFC3339 instants, or wall objects
 *   {date:'YYYY-MM-DD', time:'HH:mm[:ss]', timeZone:'IANA/zone',
 *    disambiguation?:'earlier'|'later'}.
 * DST gaps are rejected; folds require explicit disambiguation. All-day start
 * and end are strict date-only strings; end is exclusive. For timed events,
 * end and durationMinutes are mutually exclusive; both omitted means a
 * punctual event. All-day end omitted means the next date. No local-date
 * parsing or implicit device time zone is used.
 *
 * Each method resolves to {ok:true, revision, ...} or
 * {ok:false, error:{code,message,details?,currentRevision}}. Action reads do
 * not render, save, mutate, or advance revision. Maxima are intentionally
 * shared with the UI: 200 events, 2 MiB ICS text/export, bounded records and
 * page/chunk sizes. String maxima count Unicode code points; ICS import/export
 * limits count UTF-8 bytes. Export offsets are UTF-16 code-unit offsets; a
 * limit-1 request at a pair's high surrogate returns both code units (the only
 * case that may exceed limit), while an offset at the low surrogate is rejected.
 * Every chunk requires the same revision.
 */
(function (root, factory) {
  'use strict';
  var ics = null;
  if (typeof module !== 'undefined' && module.exports) {
    ics = require('./ics.js');
    require('./ics-parse.js');
    module.exports = factory(ics);
  } else {
    var api = factory(root && root.IcsGenerator);
    if (root) root.IcsCalendarActions = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function (ICS) {
  'use strict';

  var MAX_EVENTS = 200;
  var MAX_ICS_BYTES = 2 * 1024 * 1024;
  var MAX_PAGE_SIZE = 50;
  var MAX_EXPORT_CHUNK = 65536;
  var MAX_IMPORT_WARNINGS = 100;
  var MAX_IDEMPOTENCY_ENTRIES = 32;
  var MAX_CONTROL_STATE_BYTES = 3 * 1024 * 1024;
  var ALLOWED_EVENT_KEYS = [
    'title', 'allDay', 'start', 'end', 'durationMinutes', 'timezone', 'uid',
    'description', 'location', 'url', 'status', 'categories', 'rrule',
    'alarms', 'attendees', 'organizer', 'transp', 'priority'
  ];
  var OPTIONAL_EVENT_KEYS = [
    'end', 'durationMinutes', 'timezone', 'description', 'location', 'url',
    'status', 'categories', 'rrule', 'alarms', 'attendees', 'organizer',
    'transp', 'priority'
  ];
  var STATUS = { CONFIRMED: 1, TENTATIVE: 1, CANCELLED: 1 };
  var TRANSP = { OPAQUE: 1, TRANSPARENT: 1 };
  var ROLES = { 'REQ-PARTICIPANT': 1, 'OPT-PARTICIPANT': 1, 'NON-PARTICIPANT': 1, CHAIR: 1 };
  var PARTSTAT = { 'NEEDS-ACTION': 1, ACCEPTED: 1, DECLINED: 1, TENTATIVE: 1, DELEGATED: 1 };
  var RRULE_KEYS = {
    FREQ: 1, UNTIL: 1, COUNT: 1, INTERVAL: 1, BYSECOND: 1, BYMINUTE: 1,
    BYHOUR: 1, BYDAY: 1, BYMONTHDAY: 1, BYYEARDAY: 1, BYWEEKNO: 1,
    BYMONTH: 1, BYSETPOS: 1, WKST: 1
  };
  var WEEKDAYS = { MO: 1, TU: 1, WE: 1, TH: 1, FR: 1, SA: 1, SU: 1 };

  function ActionError(code, message, details) {
    this.name = 'ActionError';
    this.code = code;
    this.message = message;
    this.details = details;
  }
  ActionError.prototype = Object.create(Error.prototype);
  ActionError.prototype.constructor = ActionError;

  function error(code, message, details) { throw new ActionError(code, message, details); }
  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function plainObject(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    var p = Object.getPrototypeOf(v);
    return p === Object.prototype || p === null;
  }
  function safeKey(k) { return k !== '__proto__' && k !== 'prototype' && k !== 'constructor'; }
  function canonicalJson(value) {
    function ordered(node) {
      if (Array.isArray(node)) return node.map(ordered);
      if (!node || typeof node !== 'object') return node;
      var out = Object.create(null);
      Object.keys(node).sort().forEach(function (key) { out[key] = ordered(node[key]); });
      return out;
    }
    return JSON.stringify(ordered(value));
  }
  function validateJson(value, path, depth) {
    path = path || '$'; depth = depth || 0;
    if (depth > 12) error('INVALID_INPUT', path + ' is nested too deeply.');
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) error('INVALID_INPUT', path + ' must be a finite JSON number.');
      return;
    }
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) error('INVALID_INPUT', path + ' must be a plain JSON array.');
      for (var i = 0; i < value.length; i++) {
        if (!hasOwn(value, i)) error('INVALID_INPUT', path + ' must not contain empty array slots.');
        validateJson(value[i], path + '[' + i + ']', depth + 1);
      }
      Object.keys(value).forEach(function (k) {
        if (!/^(0|[1-9][0-9]*)$/.test(k) || Number(k) >= value.length) error('INVALID_INPUT', path + ' has an unexpected array property.');
      });
      return;
    }
    if (!plainObject(value)) error('INVALID_INPUT', path + ' must contain only JSON objects, arrays, and primitive values.');
    Object.keys(value).forEach(function (k) {
      if (!safeKey(k)) error('INVALID_INPUT', path + ' contains a forbidden property name.');
      validateJson(value[k], path + '.' + k, depth + 1);
    });
  }
  function record(value, path, allowed, required) {
    if (!plainObject(value)) error('INVALID_INPUT', path + ' must be a JSON object.');
    Object.keys(value).forEach(function (k) {
      if (!safeKey(k) || allowed.indexOf(k) === -1) error('INVALID_INPUT', path + ' contains an unknown or forbidden field: ' + k + '.');
    });
    (required || []).forEach(function (k) {
      if (!hasOwn(value, k)) error('INVALID_INPUT', path + '.' + k + ' is required.');
    });
    return value;
  }
  function string(value, path, max, opts) {
    opts = opts || {};
    if (typeof value !== 'string') error('INVALID_INPUT', path + ' must be a string.');
    if (opts.allowTextControls) {
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) error('INVALID_INPUT', path + ' contains unsupported control characters.');
    } else if (!opts.allowControls && /[\u0000-\u001f\u007f]/.test(value)) error('INVALID_INPUT', path + ' must not contain control characters.');
    var codePoints = 0;
    for (var i = 0; i < value.length; i++, codePoints++) {
      var code = value.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 >= value.length || value.charCodeAt(i + 1) < 0xdc00 || value.charCodeAt(i + 1) > 0xdfff) error('INVALID_INPUT', path + ' contains an unpaired Unicode surrogate.');
        i++;
      } else if (code >= 0xdc00 && code <= 0xdfff) error('INVALID_INPUT', path + ' contains an unpaired Unicode surrogate.');
    }
    if (codePoints > max) error('LIMIT_EXCEEDED', path + ' must be at most ' + max + ' characters.');
    return value;
  }
  function boundedArray(value, path, max, min) {
    if (!Array.isArray(value)) error('INVALID_INPUT', path + ' must be an array.');
    if (value.length > max || value.length < (min || 0)) error('LIMIT_EXCEEDED', path + ' must contain ' + (min ? 'between ' + min + ' and ' : 'at most ') + max + ' items.');
    return value;
  }
  function exactDate(s, path) {
    string(s, path, 10);
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (!m) error('INVALID_DATE', path + ' must use YYYY-MM-DD.');
    var y = +m[1], mo = +m[2], d = +m[3];
    if (y < 1 || y > 9999 || mo < 1 || mo > 12 || d < 1) error('INVALID_DATE', path + ' is not a real calendar date.');
    var days = [31, (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (d > days[mo - 1]) error('INVALID_DATE', path + ' is not a real calendar date.');
    return { year: y, month: mo, day: d };
  }
  function dateString(p) {
    supportedDateYear(p && p.year, 'date');
    return ('0000' + p.year).slice(-4) + '-' + pad2(p.month) + '-' + pad2(p.day);
  }
  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function supportedDateYear(year, path) {
    if (!Number.isInteger(year) || year < 1 || year > 9999) error('INVALID_DATE', path + ' must be within years 0001–9999.');
  }
  function partsDate(p) {
    var d = new Date(0);
    d.setUTCHours(0, 0, 0, 0);
    d.setUTCFullYear(p.year, p.month - 1, p.day);
    return d;
  }
  function validZone(zone, path) {
    string(zone, path, 100);
    try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); }
    catch (e) { error('INVALID_TIME_ZONE', path + ' must be a supported IANA time zone.'); }
    return zone;
  }
  function offsetInstant(s, path) {
    string(s, path, 40);
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(s);
    if (!m) error('INVALID_DATE_TIME', path + ' must be RFC3339 with seconds and an explicit Z or ±HH:MM offset.');
    var p = exactDate(m[1] + '-' + m[2] + '-' + m[3], path);
    var h = +m[4], mi = +m[5], sec = +m[6];
    if (h > 23 || mi > 59 || sec > 59) error('INVALID_DATE_TIME', path + ' contains an out-of-range time.');
    var ms = m[7] ? Number(('0.' + m[7])) * 1000 : 0;
    var t = partsDate(p).getTime() + ((h * 60 + mi) * 60 + sec) * 1000 + ms;
    if (m[8] !== 'Z') {
      var sign = m[8].charAt(0) === '-' ? -1 : 1;
      var oh = +m[8].slice(1, 3), om = +m[8].slice(4, 6);
      if (oh > 23 || om > 59) error('INVALID_DATE_TIME', path + ' has an invalid UTC offset.');
      t -= sign * (oh * 60 + om) * 60000;
    }
    var d = new Date(t);
    if (!Number.isFinite(d.getTime()) || d.getUTCFullYear() < 1 || d.getUTCFullYear() > 9999) error('INVALID_DATE_TIME', path + ' is outside supported years 0001–9999.');
    return d;
  }
  function wallParts(value, path) {
    record(value, path, ['date', 'time', 'timeZone', 'disambiguation'], ['date', 'time', 'timeZone']);
    var date = exactDate(value.date, path + '.date');
    string(value.time, path + '.time', 8);
    var tm = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.time);
    if (!tm || +tm[1] > 23 || +tm[2] > 59 || +(tm[3] || 0) > 59) error('INVALID_DATE_TIME', path + '.time must be a real HH:mm or HH:mm:ss time.');
    var zone = validZone(value.timeZone, path + '.timeZone');
    if (hasOwn(value, 'disambiguation') && value.disambiguation !== 'earlier' && value.disambiguation !== 'later') {
      error('INVALID_INPUT', path + '.disambiguation must be earlier or later.');
    }
    return { date: date, hour: +tm[1], minute: +tm[2], second: +(tm[3] || 0), zone: zone, disambiguation: value.disambiguation };
  }
  function zoneParts(date, zone) { return ICS.zoneParts(date, zone); }
  function wallPartsMs(p, hour, minute, second) {
    return partsDate(p).getTime() + ((hour * 60 + minute) * 60 + second) * 1000;
  }
  function wallToInstant(value, path) {
    var w = wallParts(value, path);
    var naive = wallPartsMs(w.date, w.hour, w.minute, w.second);
    var offsets = [];
    /* Sampling a ±36-hour window finds both sides of ordinary and half-hour DST transitions. */
    for (var h = -36; h <= 36; h += 3) {
      var probe = naive + h * 3600000;
      var z = zoneParts(new Date(probe), w.zone);
      var wallAsUtc = wallPartsMs({ year: z.year, month: z.month, day: z.day }, z.hour, z.minute, z.second);
      var off = Math.round((wallAsUtc - probe) / 60000);
      if (offsets.indexOf(off) === -1) offsets.push(off);
    }
    var matches = [];
    offsets.forEach(function (off) {
      var candidate = new Date(naive - off * 60000);
      var p = zoneParts(candidate, w.zone);
      if (p.year === w.date.year && p.month === w.date.month && p.day === w.date.day &&
          p.hour === w.hour && p.minute === w.minute && p.second === w.second &&
          !matches.some(function (x) { return x.getTime() === candidate.getTime(); })) matches.push(candidate);
    });
    matches = matches.filter(function (candidate) { return candidate.getUTCFullYear() >= 1 && candidate.getUTCFullYear() <= 9999; });
    matches.sort(function (a, b) { return a.getTime() - b.getTime(); });
    if (!matches.length) error('DST_GAP', path + ' is nonexistent or outside supported years 0001–9999 in ' + w.zone + '.');
    if (matches.length > 1 && !w.disambiguation) error('DST_FOLD', path + ' occurs twice in ' + w.zone + '; set disambiguation to earlier or later.');
    if (matches.length > 1) return w.disambiguation === 'later' ? matches[matches.length - 1] : matches[0];
    return matches[0];
  }
  function parseMoment(value, path) {
    if (typeof value === 'string') return { date: offsetInstant(value, path), timezone: null };
    if (plainObject(value)) {
      var d = wallToInstant(value, path);
      return { date: d, timezone: value.timeZone };
    }
    error('INVALID_DATE_TIME', path + ' must be an offset instant or a wall-time object with an IANA zone.');
  }
  function isDateParts(v) { return !!v && typeof v === 'object' && Number.isInteger(v.year) && Number.isInteger(v.month) && Number.isInteger(v.day); }
  function cloneDate(d) { return new Date(d.getTime()); }
  function copyArrayObjects(arr) { return arr.map(function (x) { var y = {}; Object.keys(x).forEach(function (k) { y[k] = x[k]; }); return y; }); }

  function validateRrule(value, path, event) {
    string(value, path, 2048);
    if (!value || /[\r\n]/.test(value)) error('INVALID_RRULE', path + ' must be a non-empty single-line RFC 5545 rule.');
    var seen = Object.create(null), parts = value.split(';');
    var ranges = { BYSECOND: [0, 60], BYMINUTE: [0, 59], BYHOUR: [0, 23], BYMONTHDAY: [-31, 31], BYYEARDAY: [-366, 366], BYWEEKNO: [-53, 53], BYMONTH: [1, 12], BYSETPOS: [-366, 366] };
    if (parts.length > 32) error('LIMIT_EXCEEDED', path + ' has too many rule parts.');
    parts.forEach(function (part) {
      var eq = part.indexOf('=');
      if (eq < 1 || eq !== part.lastIndexOf('=')) error('INVALID_RRULE', path + ' contains a malformed rule part.');
      var key = part.slice(0, eq).toUpperCase(), val = part.slice(eq + 1);
      if (!RRULE_KEYS[key] || seen[key] || !val || !/^[A-Za-z0-9,+-]+$/.test(val)) error('INVALID_RRULE', path + ' contains an unsupported, repeated, or malformed rule part: ' + key + '.');
      seen[key] = val;
      if (key === 'FREQ' && !/^(SECONDLY|MINUTELY|HOURLY|DAILY|WEEKLY|MONTHLY|YEARLY)$/i.test(val)) error('INVALID_RRULE', path + '.FREQ is invalid.');
      if ((key === 'COUNT' || key === 'INTERVAL') && (!/^\d+$/.test(val) || Number(val) < 1 || Number(val) > 100000)) error('INVALID_RRULE', path + '.' + key + ' must be from 1 to 100000.');
      if (key === 'UNTIL') {
        var until = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(val);
        if (!until) error('INVALID_RRULE', path + '.UNTIL must be a basic iCalendar date or date-time.');
        exactDate(until[1] + '-' + until[2] + '-' + until[3], path + '.UNTIL');
        if (until[4] && (+until[4] > 23 || +until[5] > 59 || +until[6] > 59)) error('INVALID_RRULE', path + '.UNTIL has an invalid time.');
        if (event && (event.allDay ? !!until[4] : !until[4] || until[7] !== 'Z')) error('INVALID_RRULE', path + '.UNTIL must match DTSTART value type and use UTC for timed events.');
        if (until[4] && !until[7] && event && !event.allDay) error('INVALID_RRULE', path + '.UNTIL must be UTC for a timed DTSTART.');
      }
      if (key === 'WKST' && !WEEKDAYS[val.toUpperCase()]) error('INVALID_RRULE', path + '.WKST is invalid.');
      if (key === 'BYDAY') {
        val.split(',').forEach(function (day) {
          var match = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/i.exec(day);
          if (!match) error('INVALID_RRULE', path + '.BYDAY contains an invalid weekday.');
          if (match[1] && (Number(match[1]) === 0 || Math.abs(Number(match[1])) > 53)) error('INVALID_RRULE', path + '.BYDAY ordinal must be from -53 to -1 or 1 to 53.');
        });
      }
      if (ranges[key]) {
        val.split(',').forEach(function (entry) {
          if (!/^[+-]?\d{1,3}$/.test(entry)) error('INVALID_RRULE', path + '.' + key + ' must be a comma-separated numeric list.');
          var number = Number(entry), range = ranges[key];
          var zeroAllowed = key === 'BYSECOND' || key === 'BYMINUTE' || key === 'BYHOUR';
          if ((!zeroAllowed && number === 0) || number < range[0] || number > range[1]) error('INVALID_RRULE', path + '.' + key + ' contains an out-of-range value.');
        });
      }
    });
    var frequency = String(seen.FREQ || '').toUpperCase();
    if (!seen.FREQ || (seen.COUNT && seen.UNTIL)) error('INVALID_RRULE', path + ' requires FREQ and cannot combine COUNT with UNTIL.');
    if (seen.BYSETPOS && !Object.keys(seen).some(function (key) { return /^BY/.test(key) && key !== 'BYSETPOS'; })) error('INVALID_RRULE', path + '.BYSETPOS requires another BY rule.');
    if (seen.BYWEEKNO && frequency !== 'YEARLY') error('INVALID_RRULE', path + '.BYWEEKNO is only valid with YEARLY frequency.');
    if (seen.BYYEARDAY && /^(DAILY|WEEKLY|MONTHLY)$/.test(frequency)) error('INVALID_RRULE', path + '.BYYEARDAY is not valid with this frequency.');
    if (seen.BYMONTHDAY && frequency === 'WEEKLY') error('INVALID_RRULE', path + '.BYMONTHDAY is not valid with WEEKLY frequency.');
    if (seen.BYDAY) {
      var hasOrdinal = seen.BYDAY.split(',').some(function (day) { return /^[+-]?\d/.test(day); });
      if (hasOrdinal && frequency !== 'MONTHLY' && frequency !== 'YEARLY') error('INVALID_RRULE', path + ' ordinal BYDAY is only valid with MONTHLY or YEARLY frequency.');
      if (hasOrdinal && frequency === 'YEARLY' && seen.BYWEEKNO) error('INVALID_RRULE', path + ' ordinal BYDAY cannot be combined with BYWEEKNO.');
    }
    return value;
  }
  function validateEmail(value, path) {
    string(value, path, 254);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) error('INVALID_INPUT', path + ' must be a valid email address.');
    return value;
  }
  function validateAlarms(value, path) {
    boundedArray(value, path, 5);
    return value.map(function (alarm, i) {
      var p = path + '[' + i + ']';
      record(alarm, p, ['trigger', 'description', 'action'], ['trigger']);
      var out = {};
      if (typeof alarm.trigger === 'number') {
        if (!Number.isInteger(alarm.trigger) || Math.abs(alarm.trigger) > 5256000) error('INVALID_INPUT', p + '.trigger must be an integer number of minutes (maximum 10 years).');
        out.trigger = alarm.trigger;
      } else {
        var t = string(alarm.trigger, p + '.trigger', 40);
        if (!/^[+-]?P(?=\d|T)(?:\d+W|\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+S)?)?$/.test(t) || t === 'P' || t === 'PT') error('INVALID_INPUT', p + '.trigger must be an ISO 8601 duration.');
        out.trigger = t;
      }
      if (alarm.action !== undefined) {
        out.action = string(alarm.action, p + '.action', 20).toUpperCase();
        if (out.action !== 'DISPLAY') error('INVALID_INPUT', p + '.action must be DISPLAY.');
      }
      if (alarm.description !== undefined) out.description = string(alarm.description, p + '.description', 1000, { allowTextControls: true });
      return out;
    });
  }
  function validateAttendees(value, path) {
    boundedArray(value, path, 100);
    return value.map(function (a, i) {
      var p = path + '[' + i + ']';
      record(a, p, ['email', 'name', 'role', 'status', 'rsvp'], ['email']);
      var out = { email: validateEmail(a.email, p + '.email') };
      if (a.name !== undefined) out.name = string(a.name, p + '.name', 200, { allowTextControls: true });
      if (a.role !== undefined) {
        out.role = string(a.role, p + '.role', 32).toUpperCase();
        if (!ROLES[out.role]) error('INVALID_INPUT', p + '.role is not a supported attendee role.');
      }
      if (a.status !== undefined) {
        out.status = string(a.status, p + '.status', 32).toUpperCase();
        if (!PARTSTAT[out.status]) error('INVALID_INPUT', p + '.status is not a supported participation status.');
      }
      if (a.rsvp !== undefined) {
        if (typeof a.rsvp !== 'boolean') error('INVALID_INPUT', p + '.rsvp must be a boolean.');
        out.rsvp = a.rsvp;
      }
      return out;
    });
  }
  function normalizeEvent(input, path, allowUid) {
    var allowed = allowUid ? ALLOWED_EVENT_KEYS : ALLOWED_EVENT_KEYS.filter(function (k) { return k !== 'uid'; });
    record(input, path, allowed, ['title', 'allDay', 'start']);
    var out = { title: string(input.title, path + '.title', 300, { allowTextControls: true }), allDay: input.allDay };
    if (!out.title.trim()) error('INVALID_INPUT', path + '.title must not be blank.');
    if (typeof out.allDay !== 'boolean') error('INVALID_INPUT', path + '.allDay must be a boolean.');
    if (allowUid && input.uid !== undefined) out.uid = string(input.uid, path + '.uid', 200);
    if (out.allDay) {
      if (typeof input.start !== 'string') error('INVALID_DATE', path + '.start for an all-day event must be YYYY-MM-DD.');
      out.start = exactDate(input.start, path + '.start');
      if (input.timezone !== undefined) error('INVALID_INPUT', path + '.timezone is not allowed for all-day events.');
      if (input.durationMinutes !== undefined) error('INVALID_INPUT', path + '.durationMinutes is not allowed for all-day events.');
      if (input.end !== undefined) {
        if (typeof input.end !== 'string') error('INVALID_DATE', path + '.end for an all-day event must be YYYY-MM-DD (exclusive).');
        out.end = exactDate(input.end, path + '.end');
        if (partsDate(out.end).getTime() <= partsDate(out.start).getTime()) error('INVALID_DATE', path + '.end must be after start (exclusive).');
      }
    } else {
      var start = parseMoment(input.start, path + '.start');
      out.start = start.date;
      if (start.timezone) {
        if (input.timezone !== undefined) error('INVALID_INPUT', path + '.timezone must be omitted when start is a wall time.');
        out.timezone = start.timezone === 'UTC' ? undefined : start.timezone;
      } else if (input.timezone !== undefined) out.timezone = validZone(input.timezone, path + '.timezone');
      if (input.end !== undefined) {
        if (input.end === null) error('INVALID_INPUT', path + '.end may only be null in an update patch.');
        var end = parseMoment(input.end, path + '.end');
        out.end = end.date;
      }
      if (input.durationMinutes !== undefined) {
        if (!Number.isInteger(input.durationMinutes) || input.durationMinutes < 1 || input.durationMinutes > 5256000) error('INVALID_INPUT', path + '.durationMinutes must be a whole number from 1 to 5256000.');
        out.durationMinutes = input.durationMinutes;
      }
      if (out.end && out.durationMinutes !== undefined) error('INVALID_INPUT', path + ' cannot contain both end and durationMinutes.');
      if (out.end && out.end.getTime() <= out.start.getTime()) error('INVALID_DATE_TIME', path + '.end must be after start.');
    }
    if (out.allDay) {
      var effectiveDateEnd = out.end || (function () {
        var next = new Date(partsDate(out.start).getTime() + 86400000);
        return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
      })();
      supportedDateYear(effectiveDateEnd.year, path + '.effective end');
    } else {
      function checkInstantYear(date, label) {
        if (!(date instanceof Date) || !Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) error('INVALID_DATE_TIME', path + '.' + label + ' is outside supported years 0001–9999.');
        if (out.timezone) {
          var zonedYear = zoneParts(date, out.timezone).year;
          if (zonedYear < 1 || zonedYear > 9999) error('INVALID_DATE_TIME', path + '.' + label + ' falls outside supported years 0001–9999 in ' + out.timezone + '.');
        }
      }
      checkInstantYear(out.start, 'start');
      var effectiveTimedEnd = out.end || (out.durationMinutes !== undefined ? new Date(out.start.getTime() + out.durationMinutes * 60000) : null);
      if (effectiveTimedEnd) checkInstantYear(effectiveTimedEnd, 'effective end');
    }
    if (input.description !== undefined) out.description = string(input.description, path + '.description', 8192, { allowTextControls: true });
    if (input.location !== undefined) out.location = string(input.location, path + '.location', 1000, { allowTextControls: true });
    if (input.url !== undefined) {
      var url = string(input.url, path + '.url', 2048);
      if (!/^https?:\/\//i.test(url)) error('INVALID_INPUT', path + '.url must be an absolute http(s) URL.');
      try { var parsed = new URL(url); if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('bad'); }
      catch (e) { error('INVALID_INPUT', path + '.url must be a valid absolute http(s) URL.'); }
      out.url = url;
    }
    if (input.status !== undefined) {
      out.status = string(input.status, path + '.status', 20).toUpperCase();
      if (!STATUS[out.status]) error('INVALID_INPUT', path + '.status must be CONFIRMED, TENTATIVE, or CANCELLED.');
    }
    if (input.categories !== undefined) {
      boundedArray(input.categories, path + '.categories', 50);
      out.categories = input.categories.map(function (x, i) { return string(x, path + '.categories[' + i + ']', 100, { allowTextControls: true }); });
    }
    if (input.rrule !== undefined) out.rrule = validateRrule(input.rrule, path + '.rrule', out);
    if (input.alarms !== undefined) out.alarms = validateAlarms(input.alarms, path + '.alarms');
    if (input.attendees !== undefined) out.attendees = validateAttendees(input.attendees, path + '.attendees');
    if (input.organizer !== undefined) {
      if (input.organizer === null) error('INVALID_INPUT', path + '.organizer may only be null in an update patch.');
      record(input.organizer, path + '.organizer', ['email', 'name'], ['email']);
      out.organizer = { email: validateEmail(input.organizer.email, path + '.organizer.email') };
      if (input.organizer.name !== undefined) out.organizer.name = string(input.organizer.name, path + '.organizer.name', 200, { allowTextControls: true });
    }
    if (input.transp !== undefined) {
      out.transp = string(input.transp, path + '.transp', 20).toUpperCase();
      if (!TRANSP[out.transp]) error('INVALID_INPUT', path + '.transp must be OPAQUE or TRANSPARENT.');
    }
    if (input.priority !== undefined) {
      if (!Number.isInteger(input.priority) || input.priority < 0 || input.priority > 9) error('INVALID_INPUT', path + '.priority must be an integer from 0 to 9.');
      out.priority = input.priority;
    }
    return out;
  }
  function optionsFromNormalized(n) {
    var o = { title: n.title, allDay: n.allDay, start: n.start };
    ['end', 'durationMinutes', 'timezone', 'uid', 'description', 'location', 'url', 'status', 'categories', 'rrule', 'alarms', 'attendees', 'organizer', 'transp', 'priority'].forEach(function (k) {
      if (n[k] !== undefined) o[k] = n[k];
    });
    if (Array.isArray(o.categories)) o.categories = o.categories.slice();
    if (Array.isArray(o.alarms)) o.alarms = copyArrayObjects(o.alarms);
    if (Array.isArray(o.attendees)) o.attendees = copyArrayObjects(o.attendees);
    if (o.organizer) { var org = {}; Object.keys(o.organizer).forEach(function (k) { org[k] = o.organizer[k]; }); o.organizer = org; }
    return o;
  }
  function eventDateToJson(value, allDay) {
    if (allDay) {
      var p = isDateParts(value) ? value : { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate() };
      return dateString(p);
    }
    return value instanceof Date ? value.toISOString() : null;
  }
  function eventToSpec(ev) {
    var o = ev.options || {};
    var spec = { title: o.title, allDay: !!ev.allDay, start: eventDateToJson(ev.start, !!ev.allDay) };
    if (o.end !== undefined && o.end !== null) spec.end = eventDateToJson(o.end, !!ev.allDay);
    if (o.durationMinutes !== undefined) spec.durationMinutes = o.durationMinutes;
    ['timezone', 'description', 'location', 'url', 'status', 'rrule', 'transp', 'priority'].forEach(function (k) { if (o[k] !== undefined) spec[k] = o[k]; });
    if (o.categories !== undefined) spec.categories = o.categories.slice();
    if (o.alarms !== undefined) spec.alarms = copyArrayObjects(o.alarms);
    if (o.attendees !== undefined) spec.attendees = copyArrayObjects(o.attendees);
    if (o.organizer !== undefined) { var org = {}; Object.keys(o.organizer).forEach(function (k) { org[k] = o.organizer[k]; }); spec.organizer = org; }
    return spec;
  }
  function serializeEvent(ev, id) {
    try {
      var spec = eventToSpec(ev);
      normalizeEvent(spec, 'calendar event', false);
      spec.appId = id;
      spec.uid = string(ev.uid, 'calendar event.uid', 400);
      return spec;
    } catch (e) {
      error('CALENDAR_INVALID', 'A calendar event cannot be safely represented by the action contract.', { reason: safeWarning(String(e && e.message || e)) });
    }
  }
  function serializeSummary(ev, id) {
    try { normalizeEvent(eventToSpec(ev), 'calendar event', false); }
    catch (e) { error('CALENDAR_INVALID', 'A calendar event cannot be safely summarized by the action contract.', { reason: safeWarning(String(e && e.message || e)) }); }
    var summary = {
      appId: id,
      uid: safeWarning(String(ev && ev.uid || '')),
      title: safeWarning(String(ev && ev.options && ev.options.title || 'Untitled event')),
      allDay: !!(ev && ev.allDay),
      start: ev && ev.start ? eventDateToJson(ev.start, !!ev.allDay) : null,
      end: ev && ev.end ? eventDateToJson(ev.end, !!ev.allDay) : null
    };
    if (ev && ev.options && typeof ev.options.timezone === 'string') summary.timezone = ev.options.timezone;
    return summary;
  }
  function utf8Length(s) {
    var bytes = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) bytes++;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
      else bytes += 3;
    }
    return bytes;
  }
  function safeWarning(v) {
    if (typeof v !== 'string') return 'An import note could not be displayed safely.';
    return Array.from(v.replace(/[\u0000-\u001f\u007f]/g, ' ')).slice(0, 300).join('');
  }
  function slug(s) {
    var base = String(s || '').toLowerCase().replace(/\.ics$/i, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72);
    return (base || 'calendar') + '.ics';
  }
  function idValid(id) { return typeof id === 'string' && /^evt_[A-Za-z0-9_-]{16,100}$/.test(id); }
  function makeId() {
    var uuid = null;
    try { if (typeof crypto !== 'undefined' && crypto.randomUUID) uuid = crypto.randomUUID(); } catch (e) { /* use local random fallback */ }
    if (!uuid) uuid = 'xxxxxxxxxxxx4xxxyxxxxxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.floor(Math.random() * 16);
      return (c === 'x' ? r : ((r & 3) | 8)).toString(16);
    });
    return 'evt_' + uuid;
  }

  function create(config) {
    config = config || {};
    if (!ICS || !ICS.Calendar || !ICS.VEvent || !ICS.parse) throw new Error('Calendar actions require IcsGenerator and its parser.');
    if (!config.calendar || !Array.isArray(config.calendar.events) || typeof config.calendar.addEvent !== 'function') throw new TypeError('create() requires an IcsGenerator.Calendar.');
    var calendar = config.calendar;
    var revision = Number.isSafeInteger(config.revision) && config.revision >= 0 ? config.revision : 0;
    var ids = new WeakMap();
    var filename = 'calendar';
    var idempotency = [];
    var exportCache = null;
    var lastFingerprint = null;
    var settingsReader = typeof config.getSettings === 'function' ? config.getSettings : null;
    var runtimeReader = typeof config.getRuntimeMetadata === 'function' ? config.getRuntimeMetadata : null;
    var commitHook = typeof config.onCommit === 'function' ? config.onCommit : null;
    var approvalHook = typeof config.authorizeDestructive === 'function' ? config.authorizeDestructive : null;
    var mutationListeners = [];

    function currentSettings() {
      var base = {
        name: calendar.options && typeof calendar.options.name === 'string' ? calendar.options.name : '',
        desc: calendar.options && typeof calendar.options.desc === 'string' ? calendar.options.desc : '',
        includeVtimezone: !!calendar.includeVtimezone,
        filename: filename
      };
      function validateHostText(value, key) {
        try { return string(value, 'host.' + key, key === 'name' ? 200 : (key === 'desc' ? 1000 : 100), { allowTextControls: key === 'desc' }); }
        catch (e) { error('HOST_INVALID', 'Host setting ' + key + ' is invalid or exceeds its bound.'); }
      }
      base.name = validateHostText(base.name, 'name');
      base.desc = validateHostText(base.desc, 'desc');
      base.filename = validateHostText(base.filename, 'filename');
      if (!settingsReader) return base;
      var custom = settingsReader();
      if (!plainObject(custom)) error('HOST_INVALID', 'getSettings() must return a plain settings object.');
      Object.keys(custom).forEach(function (k) {
        if (['name', 'desc', 'filename', 'includeVtimezone'].indexOf(k) === -1 || !safeKey(k)) error('HOST_INVALID', 'getSettings() returned an unknown or forbidden setting.');
      });
      ['name', 'desc', 'filename'].forEach(function (k) {
        if (custom[k] !== undefined) base[k] = validateHostText(custom[k], k);
      });
      if (custom.includeVtimezone !== undefined) {
        if (typeof custom.includeVtimezone !== 'boolean') error('HOST_INVALID', 'Host setting includeVtimezone must be a boolean.');
        base.includeVtimezone = custom.includeVtimezone;
      }
      return base;
    }
    function idFor(ev) {
      var id = ids.get(ev);
      if (!id) { id = makeId(); ids.set(ev, id); }
      return id;
    }
    function ensureIds(events) {
      var seen = Object.create(null);
      events.forEach(function (ev) {
        if (!ev || typeof ev !== 'object') error('CALENDAR_INVALID', 'The host calendar contains an invalid event record.');
        var id = idFor(ev);
        if (!idValid(id) || seen[id]) {
          id = makeId();
          while (seen[id]) id = makeId();
          ids.set(ev, id);
        }
        seen[id] = true;
      });
    }
    function calendarFingerprint() {
      try {
        return JSON.stringify({
          name: !calendar.options || calendar.options.name === undefined || calendar.options.name === null || calendar.options.name === '' ? '' : calendar.options.name,
          desc: !calendar.options || calendar.options.desc === undefined || calendar.options.desc === null || calendar.options.desc === '' ? '' : calendar.options.desc,
          includeVtimezone: calendar.includeVtimezone,
          events: calendar.events.map(function (ev) {
            return { id: ev && ids.get(ev) || null, uid: ev && ev.uid, optionUid: ev && ev.options && ev.options.uid, allDay: ev && ev.allDay, options: eventToSpec(ev) };
          })
        });
      } catch (e) { return 'invalid-calendar:' + String(calendar.events.length) + ':' + String(e && e.message || e); }
    }
    function assertCalendarSynchronized() {
      if (lastFingerprint !== null && calendarFingerprint() !== lastFingerprint) {
        error('EXTERNAL_MUTATION_UNNOTIFIED', 'The host changed calendar data without calling notifyExternalMutation().');
      }
    }
    function ensureRevisionAvailable() {
      if (revision >= Number.MAX_SAFE_INTEGER) error('REVISION_EXHAUSTED', 'The calendar revision counter is exhausted; reload or export the calendar before further changes.');
    }
    function checkRevision(input, required) {
      assertCalendarSynchronized();
      if (!hasOwn(input, 'revision')) {
        if (required) error('INVALID_INPUT', 'revision is required for this operation.');
        return;
      }
      if (!Number.isSafeInteger(input.revision) || input.revision < 0) error('INVALID_INPUT', 'revision must be a non-negative integer.');
      if (input.revision !== revision) error('STALE_REVISION', 'The calendar changed. Read it again and retry with the current revision.', { expected: input.revision, current: revision });
    }
    function checkSignal(context) {
      if (context && context.signal && context.signal.aborted) error('CANCELLED', 'The operation was cancelled before commit.');
    }
    function frozenCopy(value) {
      var copy = JSON.parse(JSON.stringify(value));
      (function freeze(node) {
        if (!node || typeof node !== 'object' || Object.isFrozen(node)) return;
        Object.keys(node).forEach(function (key) { freeze(node[key]); });
        Object.freeze(node);
      })(copy);
      return copy;
    }
    function approvalFingerprint(operation, capturedRevision, data) {
      var source = JSON.stringify({ operation: operation, revision: capturedRevision, data: data });
      var a = 2166136261, b = 2246822519;
      for (var i = 0; i < source.length; i++) {
        var c = source.charCodeAt(i);
        a = Math.imul(a ^ c, 16777619);
        b = Math.imul(b ^ (c + i), 3266489917);
      }
      return 'approval-' + capturedRevision + '-' + (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
    }
    function approvalEventData(ev, id) { return { appId: id, uid: ev.uid, event: eventToSpec(ev) }; }
    async function approve(operation, summary, preview, capturedData, context) {
      if (!approvalHook) error('APPROVAL_REQUIRED', 'This destructive action requires a trusted host confirmation callback.');
      var signal = context && context.signal;
      if (signal && signal.aborted) error('CANCELLED', 'The operation was cancelled before confirmation.');
      var capturedRevision = revision;
      var request = Object.freeze({
        operation: operation,
        revision: capturedRevision,
        summary: frozenCopy(summary),
        preview: frozenCopy(preview),
        fingerprint: approvalFingerprint(operation, capturedRevision, capturedData),
        signal: signal || null
      });
      var approvalPromise = Promise.resolve().then(function () { return approvalHook(request); }).then(
        function (value) { return { type: 'approval', value: value }; },
        function (reason) { return { type: 'failure', reason: reason }; }
      );
      var outcome;
      var abortListener = null;
      if (signal && typeof signal.addEventListener === 'function') {
        var aborted = new Promise(function (resolve) {
          abortListener = function () { resolve({ type: 'aborted' }); };
          signal.addEventListener('abort', abortListener, { once: true });
          if (signal.aborted) abortListener();
        });
        outcome = await Promise.race([approvalPromise, aborted]);
        if (abortListener && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', abortListener);
      } else outcome = await approvalPromise;
      if ((signal && signal.aborted) || outcome.type === 'aborted') error('CANCELLED', 'The operation was cancelled while awaiting confirmation.');
      if (outcome.type === 'failure') error('HOST_ERROR', 'The host confirmation callback failed.', { phase: 'approval' });
      if (outcome.value !== true) error('APPROVAL_REQUIRED', 'The host did not approve this destructive action.');
      return { operation: operation, revision: capturedRevision, fingerprint: request.fingerprint };
    }
    function notifyMutation(kind, changedRevision, changedIds) {
      var notice = Object.freeze({ kind: kind, revision: changedRevision, eventIds: (changedIds || []).slice() });
      mutationListeners.slice().forEach(function (listener) {
        try { listener(notice); } catch (e) { /* host observers cannot break a committed mutation */ }
      });
    }
    function settingsSnapshot(settings) { return { name: settings.name, desc: settings.desc, includeVtimezone: settings.includeVtimezone, filename: settings.filename }; }
    function commit(kind, nextEvents, nextSettings, changedIds, approval, replayEntry) {
      var oldEvents = calendar.events.slice();
      var oldOptions = calendar.options || {};
      var oldOptionRef = oldOptions;
      var oldKnown = {};
      ['name', 'desc', 'includeVtimezone'].forEach(function (k) { oldKnown[k] = hasOwn(oldOptions, k) ? { had: true, value: oldOptions[k] } : { had: false }; });
      var oldInclude = calendar.includeVtimezone;
      var oldFilename = filename;
      ensureRevisionAvailable();
      var oldRevision = revision;
      var oldFingerprint = lastFingerprint;
      var oldIdempotency = idempotency;
      calendar.events = nextEvents.slice();
      if (!calendar.options || typeof calendar.options !== 'object') calendar.options = {};
      if (nextSettings) {
        calendar.options.name = nextSettings.name;
        calendar.options.desc = nextSettings.desc;
        calendar.options.includeVtimezone = nextSettings.includeVtimezone;
        calendar.includeVtimezone = nextSettings.includeVtimezone;
        filename = nextSettings.filename;
      }
      revision++;
      exportCache = null;
      lastFingerprint = calendarFingerprint();
      var commitRevision = revision;
      var warns = [];
      try {
        if (replayEntry) {
          idempotency = idempotency.slice();
          idempotency.push(replayEntry);
          while (idempotency.length > MAX_IDEMPOTENCY_ENTRIES || utf8Length(JSON.stringify({ version: 2, revision: revision, fingerprint: controlFingerprint(revision, idempotency), entries: idempotency })) > MAX_CONTROL_STATE_BYTES) idempotency.shift();
          if (idempotency.indexOf(replayEntry) < 0) error('IDEMPOTENCY_LIMIT', 'Retry-protection state could not be retained within its bounded size.');
        }
        if (commitHook) {
          var result = commitHook({
            kind: kind,
            revision: revision,
            settings: settingsSnapshot(nextSettings || currentSettings()),
            eventIds: changedIds.slice(),
            approval: approval ? { operation: approval.operation, revision: approval.revision, fingerprint: approval.fingerprint } : null
          });
          if (result && typeof result.then === 'function') error('HOST_ASYNC_COMMIT', 'onCommit() must complete synchronously.');
          if (result && result.warnings !== undefined) {
            if (!Array.isArray(result.warnings)) error('HOST_INVALID', 'onCommit().warnings must be an array.');
            warns = result.warnings.slice(0, 20).map(safeWarning);
            if (result.warnings.length > 20) warns.push('Additional persistence warnings omitted: ' + (result.warnings.length - 20) + '.');
          }
        }
        if (revision !== commitRevision || calendarFingerprint() !== lastFingerprint) {
          error('HOST_MUTATED_CALENDAR', 'onCommit() must not mutate the calendar or revision.');
        }
      } catch (e) {
        calendar.events = oldEvents;
        calendar.options = oldOptionRef;
        ['name', 'desc', 'includeVtimezone'].forEach(function (k) {
          if (oldKnown[k].had) oldOptionRef[k] = oldKnown[k].value;
          else delete oldOptionRef[k];
        });
        calendar.includeVtimezone = oldInclude;
        filename = oldFilename;
        revision = oldRevision;
        idempotency = oldIdempotency;
        lastFingerprint = oldFingerprint;
        exportCache = null;
        if (e instanceof ActionError) throw e;
        error('HOST_ERROR', 'The host commit callback failed; the calendar mutation was rolled back.', { phase: 'commit' });
      }
      notifyMutation(kind, revision, changedIds);
      return warns;
    }
    function checkCalendarSize() {
      if (calendar.events.length > MAX_EVENTS) error('EVENT_LIMIT', 'The host calendar exceeds the ' + MAX_EVENTS + ' event limit.');
    }
    function assertIdsReady() {
      var seen = Object.create(null);
      calendar.events.forEach(function (ev) {
        var id = ids.get(ev);
        if (!idValid(id) || seen[id]) error('EXTERNAL_MUTATION_UNNOTIFIED', 'The host changed the event list without calling notifyExternalMutation().');
        seen[id] = true;
      });
    }
    function eventById(id) {
      for (var i = 0; i < calendar.events.length; i++) if (ids.get(calendar.events[i]) === id) return { event: calendar.events[i], index: i };
      return null;
    }
    function sanitizeSummary(value) {
      if (!plainObject(value)) error('INVALID_CONTROL_STATE', 'A saved idempotency summary is invalid.');
      var appId = value.appId;
      validateAppId(appId);
      var uid = string(value.uid, 'controlState.response.uid', 400);
      var title = string(value.title, 'controlState.response.title', 300, { allowTextControls: true });
      if (typeof value.allDay !== 'boolean' || typeof value.start !== 'string') error('INVALID_CONTROL_STATE', 'A saved idempotency summary is invalid.');
      var summary = { appId: appId, uid: uid, title: title, allDay: value.allDay };
      if (value.allDay) {
        var startParts = exactDate(value.start, 'controlState.response.start');
        summary.start = dateString(startParts);
        if (value.end === null) summary.end = null;
        else if (value.end !== undefined) {
          var endParts = exactDate(value.end, 'controlState.response.end');
          if (partsDate(endParts).getTime() <= partsDate(startParts).getTime()) error('INVALID_CONTROL_STATE', 'A saved idempotency summary has a non-positive date range.');
          summary.end = dateString(endParts);
        }
      } else {
        var start = offsetInstant(value.start, 'controlState.response.start');
        if (start.toISOString() !== value.start) error('INVALID_CONTROL_STATE', 'A saved idempotency summary has a non-canonical instant.');
        summary.start = value.start;
        if (value.end === null) summary.end = null;
        else if (value.end !== undefined) {
          var end = offsetInstant(value.end, 'controlState.response.end');
          if (end.toISOString() !== value.end || end.getTime() <= start.getTime()) error('INVALID_CONTROL_STATE', 'A saved idempotency summary has an invalid time range.');
          summary.end = value.end;
        }
      }
      if (value.timezone !== undefined) summary.timezone = validZone(value.timezone, 'controlState.response.timezone');
      return summary;
    }
    function sanitizeReplay(op, payloadText, response, key, storedRevision) {
      var payload;
      try { payload = JSON.parse(payloadText); } catch (e) { error('INVALID_CONTROL_STATE', 'A saved idempotency request is not valid JSON.'); }
      validateJson(payload, 'controlState.payload');
      validateIdempotencyKey(key);
      if (!plainObject(payload) || payload.idempotencyKey !== key || !Number.isSafeInteger(payload.revision) || payload.revision < 0 || payload.revision >= storedRevision) {
        error('INVALID_CONTROL_STATE', 'A saved idempotency request does not match its control-state envelope.');
      }
      if (!plainObject(response) || response.ok !== true || response.revision !== payload.revision + 1 || response.revision > storedRevision || !Array.isArray(response.warnings)) {
        error('INVALID_CONTROL_STATE', 'A saved idempotency response is invalid.');
      }
      var warnings = boundedArray(response.warnings, 'controlState.response.warnings', 140).map(function (w) { return safeWarning(string(w, 'controlState.response.warning', 300, { allowControls: true })); });
      var responseIds = Object.create(null);
      function uniqueSummary(item) {
        var summary = sanitizeSummary(item);
        if (responseIds[summary.appId]) error('INVALID_CONTROL_STATE', 'Saved replay event IDs must be unique within each operation.');
        responseIds[summary.appId] = true;
        return summary;
      }
      if (op === 'create_events') {
        record(payload, 'controlState.payload', ['revision', 'idempotencyKey', 'events'], ['revision', 'idempotencyKey', 'events']);
        var specs = boundedArray(payload.events, 'controlState.payload.events', MAX_EVENTS, 1);
        var normalized = specs.map(function (spec) { return normalizeEvent(spec, 'controlState.payload.event', true); });
        if (!Array.isArray(response.created) || response.created.length !== specs.length) error('INVALID_CONTROL_STATE', 'A saved create response has the wrong event count.');
        var created = response.created.map(function (item, index) {
          var old = uniqueSummary(item);
          var candidate = new ICS.VEvent(optionsFromNormalized(normalized[index]));
          if (old.title !== candidate.options.title || old.allDay !== candidate.allDay || old.start !== eventDateToJson(candidate.start, candidate.allDay) ||
              old.end !== (candidate.end ? eventDateToJson(candidate.end, candidate.allDay) : null) ||
              (normalized[index].uid !== undefined && old.uid !== safeWarning(candidate.uid))) error('INVALID_CONTROL_STATE', 'A saved create response does not match its request.');
          candidate.uid = old.uid;
          return serializeSummary(candidate, old.appId);
        });
        return { ok: true, revision: response.revision, created: created, warnings: warnings };
      }
      var mode = op === 'import_ics:append' ? 'append' : 'replace';
      record(payload, 'controlState.payload', ['revision', 'mode', 'text', 'idempotencyKey'], ['revision', 'mode', 'text', 'idempotencyKey']);
      if (payload.mode !== mode || typeof payload.text !== 'string' || utf8Length(payload.text) > MAX_ICS_BYTES) error('INVALID_CONTROL_STATE', 'A saved import request is invalid.');
      validateIdempotencyKey(key);
      if (response.mode !== mode || !Number.isInteger(response.imported) || response.imported < 1 || response.imported > MAX_EVENTS ||
          !Number.isInteger(response.replaced) || response.replaced < 0 || response.replaced > MAX_EVENTS || !Array.isArray(response.events) || response.events.length !== response.imported) {
        error('INVALID_CONTROL_STATE', 'A saved import response is invalid.');
      }
      var parsed;
      try { parsed = ICS.parse(payload.text); } catch (e) { error('INVALID_CONTROL_STATE', 'A saved import request no longer parses.'); }
      var parsedEvents = parsed && Array.isArray(parsed.events) ? parsed.events : [];
      if (parsedEvents.length !== response.imported || (parsed.counts && parsed.counts.vevent !== parsedEvents.length) ||
          (parsed.warnings || []).some(function (warning) { return typeof warning === 'string' && /^(?:Input truncated after \d+ lines\.|Skipped an unreadable line\.|Skipped an event with no readable DTSTART\.|Could not read |Ignored content nested too deeply)/.test(warning); })) {
        error('INVALID_CONTROL_STATE', 'A saved import response does not match a complete parse of its request.');
      }
      var events = response.events.map(function (item, index) {
        var summary = uniqueSummary(item), source = parsedEvents[index];
        var expectedTitle = typeof source.title === 'string' && source.title.trim() ? source.title : 'Untitled event';
        var expectedStart = source.allDay ? dateString(source.start) : source.start.toISOString();
        var effective = new ICS.VEvent({ title: expectedTitle, allDay: !!source.allDay, start: source.start, end: source.end });
        var expectedEnd = effective.end ? eventDateToJson(effective.end, effective.allDay) : null;
        if (source.floating || summary.title !== safeWarning(expectedTitle) || summary.allDay !== !!source.allDay ||
            summary.start !== expectedStart || summary.end !== expectedEnd ||
            (source.uid && summary.uid !== safeWarning(ICS.escapeText(source.uid))) ||
            (source.timezone && source.timezone !== 'UTC' ? summary.timezone !== source.timezone : summary.timezone !== undefined)) {
          error('INVALID_CONTROL_STATE', 'A saved import event does not match its ICS request.');
        }
        return summary;
      });
      return { ok: true, revision: response.revision, mode: mode, imported: response.imported, replaced: response.replaced, events: events, warnings: warnings };
    }
    function idempotentLookup(op, key, payload, replayOnly) {
      var serialized = canonicalJson(payload);
      var old = idempotency.find(function (x) { return x.op === op && x.key === key; });
      if (!old) return null;
      if (canonicalJson(JSON.parse(old.payload)) !== serialized) {
        if (replayOnly) error('STALE_REVISION', 'This old page-session request does not match a retained committed operation.');
        error('IDEMPOTENCY_CONFLICT', 'This idempotencyKey was already used with different input.');
      }
      var replay = sanitizeReplay(old.op, old.payload, old.response, old.key, revision);
      replay.replayed = true;
      return replay;
    }
    function prepareIdempotency(op, key, payload, response) {
      var entry = { op: op, key: key, payload: canonicalJson(payload), response: JSON.parse(JSON.stringify(response)) };
      if (utf8Length(JSON.stringify(entry)) > MAX_CONTROL_STATE_BYTES) error('IDEMPOTENCY_LIMIT', 'This request is too large to retain safely for retry protection.');
      return entry;
    }
    function controlStateSnapshot() {
      var state = { version: 2, revision: revision, fingerprint: controlFingerprint(revision, idempotency), entries: idempotency.map(function (entry) {
        return { op: entry.op, key: entry.key, payload: entry.payload, response: JSON.parse(JSON.stringify(entry.response)) };
      }) };
      if (utf8Length(JSON.stringify(state)) > MAX_CONTROL_STATE_BYTES) error('CONTROL_STATE_LIMIT', 'Saved retry-protection state exceeds its bounded size.');
      return state;
    }
    function controlFingerprint(storedRevision, entries) {
      /* Detect corruption of the whole saved transaction, not just its calendar.
       * This is an integrity checksum, not authentication against same-origin code. */
      var source = canonicalJson({ calendar: calendarFingerprint(), settings: settingsSnapshot(currentSettings()),
        version: 2, revision: storedRevision, entries: entries.map(function (entry) {
          return { op: entry.op, key: entry.key, payload: JSON.parse(entry.payload), response: entry.response };
        }) });
      var a = 2166136261, b = 2246822519;
      for (var i = 0; i < source.length; i++) {
        var c = source.charCodeAt(i);
        a = Math.imul(a ^ c, 16777619);
        b = Math.imul(b ^ (c + i), 3266489917);
      }
      return 'cal-' + (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
    }
    function validateIdempotencyKey(key) {
      string(key, 'idempotencyKey', 128);
      if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) error('INVALID_INPUT', 'idempotencyKey must contain 8–128 safe ASCII characters.');
    }
    function validateAppId(id) {
      string(id, 'appId', 110);
      if (!idValid(id)) error('INVALID_INPUT', 'appId is not a valid opaque event ID.');
    }

    var handlers = Object.create(null);
    handlers.get_calendar = function (args) {
      record(args, 'args', ['revision']); checkRevision(args, false); checkCalendarSize();
      var settings = currentSettings();
      var result = { revision: revision, eventCount: calendar.events.length, settings: settingsSnapshot(settings), limits: { maxEvents: MAX_EVENTS, maxImportBytes: MAX_ICS_BYTES } };
      if (runtimeReader) {
        var runtime = runtimeReader();
        validateJson(runtime, 'runtime');
        result.runtime = JSON.parse(JSON.stringify(runtime));
      }
      return result;
    };
    handlers.list_events = function (args) {
      record(args, 'args', ['revision', 'offset', 'limit']); checkRevision(args, false); checkCalendarSize(); assertIdsReady();
      var offset = args.offset === undefined ? 0 : args.offset;
      var limit = args.limit === undefined ? MAX_PAGE_SIZE : args.limit;
      if (!Number.isInteger(offset) || offset < 0) error('INVALID_INPUT', 'offset must be a non-negative integer.');
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) error('INVALID_INPUT', 'limit must be an integer from 1 to ' + MAX_PAGE_SIZE + '.');
      ensureIds(calendar.events);
      var events = calendar.events.slice(offset, offset + limit).map(function (ev) { return serializeSummary(ev, idFor(ev)); });
      var next = offset + events.length;
      return { revision: revision, offset: offset, events: events, nextOffset: next < calendar.events.length ? next : null, hasMore: next < calendar.events.length, total: calendar.events.length };
    };
    handlers.get_event = function (args) {
      record(args, 'args', ['revision', 'appId'], ['appId']); checkRevision(args, false); validateAppId(args.appId); assertIdsReady();
      var found = eventById(args.appId);
      if (!found) error('NOT_FOUND', 'No event has that appId.');
      return { revision: revision, event: serializeEvent(found.event, args.appId) };
    };
    handlers.create_events = async function (args, context) {
      record(args, 'args', ['revision', 'idempotencyKey', 'events'], ['revision', 'idempotencyKey', 'events']);
      validateIdempotencyKey(args.idempotencyKey);
      var replay = idempotentLookup('create_events', args.idempotencyKey, args, !!(context && context.replayOnly));
      if (replay) return replay;
      if (context && context.replayOnly === true) error('STALE_REVISION', 'This page-session request was not retained as a committed retry; read the calendar in the current session before trying again.');
      checkRevision(args, true); checkSignal(context); checkCalendarSize();
      var specs = boundedArray(args.events, 'events', MAX_EVENTS, 1);
      if (calendar.events.length + specs.length > MAX_EVENTS) error('EVENT_LIMIT', 'Creating these events would exceed the ' + MAX_EVENTS + ' event limit.', { current: calendar.events.length, requested: specs.length });
      var candidates = specs.map(function (spec, i) {
        var normalized = normalizeEvent(spec, 'events[' + i + ']', true);
        return new ICS.VEvent(optionsFromNormalized(normalized));
      });
      checkSignal(context);
      var idsNew = candidates.map(function (ev) { var id = makeId(); ids.set(ev, id); return id; });
      var next = calendar.events.concat(candidates);
      var response = { ok: true, revision: revision + 1, created: candidates.map(function (ev, i) { return serializeSummary(ev, idsNew[i]); }), warnings: [] };
      var replayEntry = prepareIdempotency('create_events', args.idempotencyKey, args, response);
      var warnings = commit('create_events', next, null, idsNew, null, replayEntry);
      response.revision = revision;
      response.warnings = warnings;
      replayEntry.response.warnings = warnings.slice();
      return response;
    };
    handlers.update_event = async function (args, context) {
      record(args, 'args', ['revision', 'appId', 'patch'], ['revision', 'appId', 'patch']);
      checkRevision(args, true); checkSignal(context); validateAppId(args.appId); ensureIds(calendar.events);
      var found = eventById(args.appId);
      if (!found) error('NOT_FOUND', 'No event has that appId.');
      record(args.patch, 'patch', ALLOWED_EVENT_KEYS.filter(function (k) { return k !== 'uid'; }), []);
      if (!Object.keys(args.patch).length) error('INVALID_INPUT', 'patch must contain at least one editable field.');
      var merged = eventToSpec(found.event);
      Object.keys(args.patch).forEach(function (k) {
        var v = args.patch[k];
        if (v === null) {
          if (OPTIONAL_EVENT_KEYS.indexOf(k) === -1) error('INVALID_INPUT', 'patch.' + k + ' cannot be cleared.');
          delete merged[k];
        } else merged[k] = v;
      });
      /* A wall-time replacement supplies its own zone. Do not mistake the
       * previous event's retained zone for an explicitly conflicting input. */
      if (hasOwn(args.patch, 'start') && plainObject(args.patch.start) && !hasOwn(args.patch, 'timezone')) {
        delete merged.timezone;
      }
      if (hasOwn(args.patch, 'allDay') && args.patch.allDay !== found.event.allDay && !hasOwn(args.patch, 'start')) {
        error('INVALID_INPUT', 'Changing allDay requires a matching new start value.');
      }
      var normalized = normalizeEvent(merged, 'patch', false);
      var candidate = new ICS.VEvent(optionsFromNormalized(normalized));
      if (found.event.options && hasOwn(found.event.options, 'uid')) candidate.options.uid = found.event.options.uid;
      candidate.uid = found.event.uid;
      checkSignal(context);
      var next = calendar.events.slice();
      next[found.index] = candidate;
      ids.set(candidate, args.appId);
      var warnings = commit('update_event', next, null, [args.appId]);
      return { ok: true, revision: revision, event: serializeSummary(candidate, args.appId), warnings: warnings };
    };
    handlers.remove_events = async function (args, context) {
      record(args, 'args', ['revision', 'appIds'], ['revision', 'appIds']);
      checkRevision(args, true); checkSignal(context); checkCalendarSize();
      var requested = boundedArray(args.appIds, 'appIds', MAX_EVENTS, 1);
      var seen = Object.create(null);
      requested.forEach(function (id) { validateAppId(id); if (seen[id]) error('INVALID_INPUT', 'appIds must not contain duplicates.'); seen[id] = true; });
      ensureIds(calendar.events);
      var targets = requested.map(function (id) { var found = eventById(id); if (!found) error('NOT_FOUND', 'No event has appId ' + id + '.'); return found; });
      var removePreview = { count: targets.length, events: targets.map(function (target, index) { return serializeSummary(target.event, requested[index]); }) };
      var approvalData = targets.map(function (target, index) { return approvalEventData(target.event, requested[index]); });
      var approval = await approve('remove_events', { count: requested.length }, removePreview, approvalData, context);
      checkSignal(context); checkRevision(args, true);
      var remove = Object.create(null); targets.forEach(function (x) { remove[x.index] = true; });
      var next = calendar.events.filter(function (_, i) { return !remove[i]; });
      var warnings = commit('remove_events', next, null, requested, approval);
      return { ok: true, revision: revision, removedAppIds: requested, removed: requested.length, warnings: warnings };
    };
    handlers.import_ics = async function (args, context) {
      record(args, 'args', ['revision', 'mode', 'text', 'idempotencyKey'], ['mode', 'text']);
      if (args.mode !== 'preview' && args.mode !== 'append' && args.mode !== 'replace') error('INVALID_INPUT', 'mode must be preview, append, or replace.');
      var byteLength = typeof args.text === 'string' ? utf8Length(args.text) : -1;
      if (typeof args.text !== 'string') error('INVALID_INPUT', 'text must be an ICS string.');
      if (byteLength > MAX_ICS_BYTES) error('TEXT_LIMIT', 'ICS text exceeds the 2 MiB limit.', { bytes: byteLength, maxBytes: MAX_ICS_BYTES });
      if (args.mode === 'preview') {
        checkRevision(args, false); checkSignal(context);
      } else {
        if (!hasOwn(args, 'revision') || !hasOwn(args, 'idempotencyKey')) error('INVALID_INPUT', 'revision and idempotencyKey are required for import mutations.');
        validateIdempotencyKey(args.idempotencyKey);
        var prior = idempotentLookup('import_ics:' + args.mode, args.idempotencyKey, args, !!(context && context.replayOnly));
        if (prior) return prior;
        if (context && context.replayOnly === true) error('STALE_REVISION', 'This page-session request was not retained as a committed retry; read the calendar in the current session before trying again.');
        checkRevision(args, true); checkSignal(context); checkCalendarSize();
      }
      var parsed;
      try { parsed = ICS.parse(args.text); }
      catch (e) { error('INVALID_ICS', 'Could not parse the ICS text.', { reason: safeWarning(String(e && e.message || e)) }); }
      var parsedEvents = parsed && Array.isArray(parsed.events) ? parsed.events : [];
      var parserWarnings = parsed && Array.isArray(parsed.warnings) ? parsed.warnings : [];
      var warnings = parserWarnings.map(safeWarning);
      var parserLostData = parserWarnings.some(function (w) {
        return typeof w === 'string' && /^(?:Input truncated after \d+ lines\.|Skipped an unreadable line\.|Skipped an event with no readable DTSTART\.|Could not read |Ignored content nested too deeply)/.test(w);
      });
      if (parserLostData) error('IMPORT_INCOMPLETE', 'The parser reported truncated or unreadable ICS content; nothing was imported.', { warnings: boundedWarnings(warnings) });
      if (parsed && parsed.counts && parsed.counts.vevent !== parsedEvents.length) {
        error('IMPORT_INCOMPLETE', 'The parser could not read every VEVENT; nothing was imported.', { veventCount: parsed.counts.vevent, parsedCount: parsedEvents.length, warnings: boundedWarnings(warnings) });
      }
      if (parsedEvents.length > MAX_EVENTS) error('EVENT_LIMIT', 'ICS contains more than ' + MAX_EVENTS + ' events; nothing was imported.', { count: parsedEvents.length, maxEvents: MAX_EVENTS });
      var normalized = parsedEvents.map(function (ev, i) {
        if (ev.floating) error('FLOATING_TIME', 'Event ' + (i + 1) + ' has a floating or unresolved local time; supply an explicit-zone ICS file.', { eventIndex: i });
        (Array.isArray(ev.unsupported) ? ev.unsupported : []).forEach(function (name) {
          if (typeof name === 'string') warnings.push('Event ' + (i + 1) + ' has unsupported property ' + name.slice(0, 80) + '; it will not be represented in exported ICS.');
        });
        var spec = {
          title: typeof ev.title === 'string' && ev.title.trim() ? ev.title : 'Untitled event',
          allDay: !!ev.allDay,
          start: ev.allDay ? dateString(ev.start) : ev.start.toISOString()
        };
        if (ev.end !== undefined && ev.end !== null) spec.end = ev.allDay ? dateString(ev.end) : ev.end.toISOString();
        if (ev.timezone && ev.timezone !== 'UTC') spec.timezone = ev.timezone;
        if (ev.uid) spec.uid = ev.uid;
        ['description', 'location', 'url', 'status', 'rrule', 'transp', 'priority'].forEach(function (k) { if (ev[k] !== undefined && ev[k] !== null) spec[k] = ev[k]; });
        if (ev.categories && ev.categories.length) spec.categories = ev.categories;
        if (ev.alarms && ev.alarms.length) spec.alarms = ev.alarms;
        if (ev.organizer) spec.organizer = ev.organizer;
        if (ev.attendees && ev.attendees.length) spec.attendees = ev.attendees;
        return normalizeEvent(spec, 'events[' + i + ']', true);
      });
      warnings = boundedWarnings(warnings);
      if (args.mode === 'preview') {
        return { ok: true, revision: revision, mode: 'preview', calendar: { name: safeWarning(String(parsed.calendar && parsed.calendar.name || '')).slice(0, 200), desc: safeWarning(String(parsed.calendar && parsed.calendar.desc || '')).slice(0, 1000) }, eventCount: normalized.length, events: normalized.map(function (ev, i) {
          return { index: i, title: ev.title, allDay: ev.allDay, start: ev.allDay ? dateString(ev.start) : ev.start.toISOString(), end: ev.end ? (ev.allDay ? dateString(ev.end) : ev.end.toISOString()) : null, uid: ev.uid || null };
        }), warnings: warnings };
      }
      if (!normalized.length) error('NO_EVENTS', 'The ICS calendar contains no importable events.');
      if (args.mode === 'append' && calendar.events.length + normalized.length > MAX_EVENTS) error('EVENT_LIMIT', 'Appending these events would exceed the ' + MAX_EVENTS + ' event limit; nothing was imported.', { current: calendar.events.length, requested: normalized.length });
      var candidates = normalized.map(function (ev) { return new ICS.VEvent(optionsFromNormalized(ev)); });
      var replacedCount = args.mode === 'replace' ? calendar.events.length : 0;
      var next = args.mode === 'append' ? calendar.events.concat(candidates) : candidates;
      var approval = null;
      if (args.mode === 'replace') {
        var oldEvents = calendar.events.map(function (ev) { return serializeSummary(ev, idFor(ev)); });
        var newEvents = candidates.map(function (ev) { return serializeSummary(ev, null); });
        var replacePreview = {
          current: { count: oldEvents.length, events: oldEvents },
          replacement: { count: newEvents.length, events: newEvents }
        };
        var replaceData = {
          current: calendar.events.map(function (ev) { return approvalEventData(ev, idFor(ev)); }),
          replacement: candidates.map(function (ev) { return { uid: ev.uid, event: eventToSpec(ev) }; })
        };
        approval = await approve('import_ics:replace', { oldEventCount: replacedCount, newEventCount: candidates.length, sourceEventCount: parsedEvents.length }, replacePreview, replaceData, context);
      }
      checkSignal(context); checkRevision(args, true);
      var addedIds = candidates.map(function (ev) { var id = makeId(); ids.set(ev, id); return id; });
      var operation = 'import_ics:' + args.mode;
      var response = { ok: true, revision: revision + 1, mode: args.mode, imported: candidates.length, replaced: replacedCount, events: candidates.map(function (ev, i) { return serializeSummary(ev, addedIds[i]); }), warnings: warnings };
      var replayEntry = prepareIdempotency(operation, args.idempotencyKey, args, response);
      var hostWarnings = commit(operation, next, null, addedIds, approval, replayEntry);
      response.revision = revision;
      response.warnings = warnings.concat(hostWarnings);
      replayEntry.response.warnings = response.warnings.slice();
      return response;
    };
    handlers.export_ics = function (args) {
      record(args, 'args', ['revision', 'offset', 'limit'], ['revision']); checkRevision(args, true); checkCalendarSize();
      var offset = args.offset === undefined ? 0 : args.offset;
      var limit = args.limit === undefined ? MAX_EXPORT_CHUNK : args.limit;
      if (!Number.isInteger(offset) || offset < 0) error('INVALID_INPUT', 'offset must be a non-negative UTF-16 code-unit offset.');
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EXPORT_CHUNK) error('INVALID_INPUT', 'limit must be an integer from 1 to ' + MAX_EXPORT_CHUNK + '.');
      var text;
      try {
        if (exportCache && exportCache.revision === revision) text = exportCache.text;
        else { text = calendar.toString(); exportCache = { revision: revision, text: text }; }
      }
      catch (e) { error('EXPORT_FAILED', 'The calendar could not be serialized as ICS.', { reason: safeWarning(String(e && e.message || e)) }); }
      var bytes = utf8Length(text);
      if (bytes > MAX_ICS_BYTES) error('TEXT_LIMIT', 'Generated ICS exceeds the 2 MiB output limit.', { bytes: bytes, maxBytes: MAX_ICS_BYTES });
      if (offset > text.length) error('INVALID_INPUT', 'offset is beyond the end of the export.');
      if (offset > 0 && offset < text.length && text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff && text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff) {
        error('INVALID_INPUT', 'offset must not point at the second half of a Unicode surrogate pair.');
      }
      var end = Math.min(text.length, offset + limit);
      if (end < text.length && end > offset) {
        var last = text.charCodeAt(end - 1), nextCode = text.charCodeAt(end);
        if (last >= 0xd800 && last <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) end++;
      }
      var settings = currentSettings();
      return { revision: revision, filename: slug(settings.filename || settings.name || (calendar.events[0] && calendar.events[0].options.title)), offset: offset, nextOffset: end < text.length ? end : null, totalCharacters: text.length, totalBytes: bytes, complete: end === text.length, ics: text.slice(offset, end) };
    };
    handlers.set_calendar_options = function (args, context) {
      record(args, 'args', ['revision', 'patch'], ['revision', 'patch']); checkRevision(args, true); checkSignal(context);
      var current = currentSettings();
      var allowed = ['name', 'desc', 'includeVtimezone', 'filename'];
      record(args.patch, 'patch', allowed, []);
      if (!Object.keys(args.patch).length) error('INVALID_INPUT', 'patch must contain at least one calendar option.');
      var nextSettings = settingsSnapshot(current);
      Object.keys(args.patch).forEach(function (k) {
        var v = args.patch[k];
        if (k === 'includeVtimezone') {
          if (typeof v !== 'boolean') error('INVALID_INPUT', 'patch.includeVtimezone must be a boolean.');
          nextSettings[k] = v;
        } else {
          if (v !== null && typeof v !== 'string') error('INVALID_INPUT', 'patch.' + k + ' must be a string or null.');
          var max = k === 'name' ? 200 : (k === 'desc' ? 1000 : 100);
          nextSettings[k] = v === null ? '' : string(v, 'patch.' + k, max, { allowTextControls: k === 'desc' });
        }
      });
      checkSignal(context);
      var warnings = commit('set_calendar_options', calendar.events.slice(), nextSettings, []);
      return { ok: true, revision: revision, settings: settingsSnapshot(nextSettings), warnings: warnings };
    };

    async function invoke(name, args, context) {
      var current = revision;
      try {
        if (!hasOwn(handlers, name)) error('UNKNOWN_ACTION', 'Unknown calendar action: ' + String(name).slice(0, 80) + '.');
        if (args === undefined) args = {};
        validateJson(args, 'args');
        args = JSON.parse(JSON.stringify(args));
        var result = await handlers[name](args, context || {});
        if (result && result.ok === true) return result;
        result.ok = true;
        if (result.revision === undefined) result.revision = revision;
        return result;
      } catch (e) {
        var code = e instanceof ActionError ? e.code : 'HOST_ERROR';
        var message = e instanceof ActionError ? e.message : 'The calendar action failed unexpectedly.';
        var details = e instanceof ActionError ? e.details : undefined;
        var payload = { code: code, message: message, currentRevision: revision };
        if (details !== undefined) payload.details = details;
        return { ok: false, error: payload };
      }
    }
    var api = {
      execute: invoke,
      get_calendar: function (args, context) { return invoke('get_calendar', args, context); },
      list_events: function (args, context) { return invoke('list_events', args, context); },
      get_event: function (args, context) { return invoke('get_event', args, context); },
      create_events: function (args, context) { return invoke('create_events', args, context); },
      update_event: function (args, context) { return invoke('update_event', args, context); },
      remove_events: function (args, context) { return invoke('remove_events', args, context); },
      import_ics: function (args, context) { return invoke('import_ics', args, context); },
      export_ics: function (args, context) { return invoke('export_ics', args, context); },
      set_calendar_options: function (args, context) { return invoke('set_calendar_options', args, context); },
      getRevision: function () { return revision; },
      getEventId: function (eventOrIndex) {
        var ev = typeof eventOrIndex === 'number' ? calendar.events[eventOrIndex] : eventOrIndex;
        return ev ? idFor(ev) : null;
      },
      transferIdentity: function (oldEvent, newEvent) {
        if (!oldEvent || !newEvent || typeof oldEvent !== 'object' || typeof newEvent !== 'object') throw new TypeError('transferIdentity() requires two event objects.');
        var id = idFor(oldEvent); ids.set(newEvent, id); return id;
      },
      exportIdentities: function () { ensureIds(calendar.events); return calendar.events.map(function (ev) { return idFor(ev); }); },
      importIdentities: function (identityList) {
        boundedArray(identityList, 'identities', MAX_EVENTS);
        if (identityList.length !== calendar.events.length) throw new TypeError('Identity count must match the restored calendar event count.');
        var seen = Object.create(null);
        identityList.forEach(function (id) {
          if (!idValid(id) || seen[id]) throw new TypeError('Identities must be unique valid opaque event IDs.');
          seen[id] = true;
        });
        calendar.events.forEach(function (ev, i) { ids.set(ev, identityList[i]); });
        exportCache = null;
        lastFingerprint = calendarFingerprint();
      },
      exportControlState: function () { return controlStateSnapshot(); },
      importControlState: function (state, revisionOverride) {
        if (!plainObject(state) || Object.keys(state).sort().join(',') !== 'entries,fingerprint,revision,version' || state.version !== 2 ||
            !Number.isSafeInteger(state.revision) || state.revision < 0 || typeof state.fingerprint !== 'string' || !/^cal-[0-9a-f]{16}$/.test(state.fingerprint) ||
            !Array.isArray(state.entries) || state.entries.length > MAX_IDEMPOTENCY_ENTRIES) throw new TypeError('Invalid saved action control state.');
        if (state.fingerprint !== controlFingerprint(state.revision, state.entries)) throw new TypeError('Saved action control state does not match the restored calendar, revision, or retry history.');
        if (utf8Length(JSON.stringify(state)) > MAX_CONTROL_STATE_BYTES) throw new TypeError('Saved action control state exceeds its size limit.');
        var imported = [], seen = Object.create(null);
        state.entries.forEach(function (entry) {
          if (!plainObject(entry) || Object.keys(entry).sort().join(',') !== 'key,op,payload,response' ||
              (entry.op !== 'create_events' && entry.op !== 'import_ics:append' && entry.op !== 'import_ics:replace') ||
              typeof entry.payload !== 'string' || !plainObject(entry.response)) throw new TypeError('Invalid saved action idempotency entry.');
          var pair = entry.op + '\u0000' + entry.key;
          if (seen[pair]) throw new TypeError('Duplicate saved action idempotency entry.');
          seen[pair] = true;
          var cleanResponse = sanitizeReplay(entry.op, entry.payload, entry.response, entry.key, state.revision);
          imported.push({ op: entry.op, key: entry.key, payload: entry.payload, response: cleanResponse });
        });
        var nextRevision = revisionOverride === undefined ? state.revision : revisionOverride;
        if (!Number.isSafeInteger(nextRevision) || nextRevision < state.revision) throw new TypeError('Restored action revision must be safe and monotonic.');
        revision = nextRevision;
        idempotency = imported;
        lastFingerprint = calendarFingerprint();
        exportCache = null;
        return revision;
      },
      subscribeMutations: function (listener) {
        if (typeof listener !== 'function') throw new TypeError('subscribeMutations() requires a function.');
        mutationListeners.push(listener);
        var subscribed = true;
        return function () {
          if (!subscribed) return;
          subscribed = false;
          mutationListeners = mutationListeners.filter(function (item) { return item !== listener; });
        };
      },
      runHostMutation: function (kind, mutate, options) {
        if (typeof mutate !== 'function') throw new TypeError('runHostMutation() requires a synchronous mutator.');
        options = options || {};
        if (!plainObject(options) || Object.keys(options).some(function (k) { return k !== 'force'; }) || (options.force !== undefined && typeof options.force !== 'boolean')) {
          throw new TypeError('runHostMutation() options may only contain a boolean force flag.');
        }
        assertCalendarSynchronized();
        var beforeEvents = calendar.events.slice();
        var beforeOptions = calendar.options || {};
        var beforeOptionRef = beforeOptions;
        var beforeValues = {};
        ['name', 'desc', 'includeVtimezone'].forEach(function (k) { beforeValues[k] = hasOwn(beforeOptions, k) ? { had: true, value: beforeOptions[k] } : { had: false }; });
        var beforeInclude = calendar.includeVtimezone;
        var beforeRevision = revision;
        var beforeFingerprint = lastFingerprint;
        var beforeExportCache = exportCache;
        try {
          var value = mutate();
          if (value && typeof value.then === 'function') throw new TypeError('runHostMutation() mutators must be synchronous.');
          checkCalendarSize();
          ensureIds(calendar.events);
          var fingerprint = calendarFingerprint();
          var changed = fingerprint !== beforeFingerprint || options.force === true;
          if (changed) {
            ensureRevisionAvailable();
            revision++;
            exportCache = null;
            lastFingerprint = fingerprint;
            notifyMutation(kind, revision, []);
          }
          return { value: value, revision: revision, changed: changed };
        } catch (e) {
          calendar.events = beforeEvents;
          calendar.options = beforeOptionRef;
          ['name', 'desc', 'includeVtimezone'].forEach(function (k) {
            if (beforeValues[k].had) beforeOptionRef[k] = beforeValues[k].value;
            else delete beforeOptionRef[k];
          });
          calendar.includeVtimezone = beforeInclude;
          revision = beforeRevision;
          lastFingerprint = beforeFingerprint;
          exportCache = beforeExportCache;
          throw e;
        }
      },
      notifyExternalMutation: function () {
        ensureRevisionAvailable();
        checkCalendarSize();
        ensureIds(calendar.events);
        revision++;
        exportCache = null;
        lastFingerprint = calendarFingerprint();
        notifyMutation('external_mutation', revision, []);
        return revision;
      }
    };
    if (calendar.events.length) ensureIds(calendar.events);
    lastFingerprint = calendarFingerprint();
    return api;
  }

  function boundedWarnings(warnings) {
    if (warnings.length <= MAX_IMPORT_WARNINGS) return warnings;
    return warnings.slice(0, MAX_IMPORT_WARNINGS).concat(['Additional parser/import warnings omitted: ' + (warnings.length - MAX_IMPORT_WARNINGS) + '.']);
  }

  return { create: create, utf8Length: utf8Length, MAX_EVENTS: MAX_EVENTS, MAX_ICS_BYTES: MAX_ICS_BYTES, MAX_EXPORT_CHUNK: MAX_EXPORT_CHUNK, MAX_PAGE_SIZE: MAX_PAGE_SIZE };
});
