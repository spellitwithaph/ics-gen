'use strict';

/* Tiny test-only DOM sufficient to execute v2/app.js against its real HTML. */
var fs = require('fs');
var path = require('path');
var vm = require('vm');
var nodeWebCrypto = require('crypto').webcrypto;
var icsSource = fs.readFileSync(path.join(__dirname, '..', 'ics.js'), 'utf8');
var parserSource = fs.readFileSync(path.join(__dirname, '..', 'ics-parse.js'), 'utf8');
var actionsSource = fs.readFileSync(path.join(__dirname, '..', 'calendar-actions.js'), 'utf8');
var webmcpSource = fs.readFileSync(path.join(__dirname, '..', 'webmcp.js'), 'utf8');
var htmlSource = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
var appSource = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

function FakeEvent(type, options) {
  options = options || {};
  this.type = type;
  this.bubbles = !!options.bubbles;
  this.cancelable = !!options.cancelable;
  this.defaultPrevented = false;
  this.target = null;
  this.currentTarget = null;
  this.key = options.key;
  this.ctrlKey = !!options.ctrlKey;
  this.metaKey = !!options.metaKey;
  this.shiftKey = !!options.shiftKey;
  if (options.isTrusted !== undefined) this.isTrusted = !!options.isTrusted;
}
FakeEvent.prototype.preventDefault = function () { if (this.cancelable) this.defaultPrevented = true; };
FakeEvent.prototype.stopPropagation = function () { this._stopped = true; };

function FakeClassList(element) { this.element = element; }
FakeClassList.prototype._values = function () { return String(this.element.className || '').split(/\s+/).filter(Boolean); };
FakeClassList.prototype.contains = function (name) { return this._values().indexOf(name) !== -1; };
FakeClassList.prototype.add = function (name) {
  var values = this._values();
  if (values.indexOf(name) === -1) values.push(name);
  this.element.className = values.join(' ');
};
FakeClassList.prototype.remove = function (name) { this.element.className = this._values().filter(function (x) { return x !== name; }).join(' '); };
FakeClassList.prototype.toggle = function (name, force) {
  var present = this.contains(name);
  var want = force === undefined ? !present : !!force;
  if (want) this.add(name); else this.remove(name);
  return want;
};

function FakeNode(tagName, ownerDocument, isText) {
  this.tagName = isText ? '#text' : String(tagName || 'div').toUpperCase();
  this.nodeType = isText ? 3 : 1;
  this.ownerDocument = ownerDocument;
  this.parentNode = null;
  this.childNodes = [];
  this.attributes = Object.create(null);
  this._text = '';
  this._value = undefined;
  this._checked = false;
  this._classList = new FakeClassList(this);
  this.style = {};
  this.listeners = Object.create(null);
  this.hidden = false;
  this.open = false;
  this.disabled = false;
  this.isContentEditable = false;
}
Object.defineProperty(FakeNode.prototype, 'children', { get: function () { return this.childNodes.filter(function (n) { return n.nodeType === 1; }); } });
Object.defineProperty(FakeNode.prototype, 'firstChild', { get: function () { return this.childNodes[0] || null; } });
Object.defineProperty(FakeNode.prototype, 'nextSibling', { get: function () {
  if (!this.parentNode) return null;
  var siblings = this.parentNode.childNodes, index = siblings.indexOf(this);
  return index >= 0 ? siblings[index + 1] || null : null;
} });
Object.defineProperty(FakeNode.prototype, 'classList', { get: function () { return this._classList; } });
Object.defineProperty(FakeNode.prototype, 'className', {
  get: function () { return this.getAttribute('class') || ''; },
  set: function (value) { this.setAttribute('class', String(value || '')); }
});
Object.defineProperty(FakeNode.prototype, 'id', {
  get: function () { return this.getAttribute('id') || ''; },
  set: function (value) { this.setAttribute('id', String(value || '')); }
});
Object.defineProperty(FakeNode.prototype, 'type', {
  get: function () { return this.getAttribute('type') || ''; },
  set: function (value) { this.setAttribute('type', String(value)); }
});
Object.defineProperty(FakeNode.prototype, 'value', {
  get: function () {
    if (this._value !== undefined) return this._value;
    if (this.tagName === 'OPTION') return this.getAttribute('value') == null ? this.textContent : this.getAttribute('value');
    if (this.tagName === 'SELECT') {
      var options = this.options;
      for (var i = 0; i < options.length; i++) if (options[i].hasAttribute('selected')) return options[i].value;
      return options.length ? options[0].value : '';
    }
    if (this.tagName === 'TEXTAREA') return this.textContent;
    return this.getAttribute('value') || '';
  },
  set: function (value) { this._value = String(value == null ? '' : value); }
});
Object.defineProperty(FakeNode.prototype, 'checked', {
  get: function () { return this._checked || this.hasAttribute('checked'); },
  set: function (value) { this._checked = !!value; if (value) this.attributes.checked = ''; else delete this.attributes.checked; }
});
Object.defineProperty(FakeNode.prototype, 'options', { get: function () {
  var all = [];
  function visit(node) { node.children.forEach(function (child) { if (child.tagName === 'OPTION') all.push(child); else visit(child); }); }
  visit(this);
  return all;
} });
Object.defineProperty(FakeNode.prototype, 'textContent', {
  get: function () { return this._text + this.childNodes.map(function (n) { return n.textContent; }).join(''); },
  set: function (value) { this.childNodes.slice().forEach(this.removeChild.bind(this)); this._text = String(value == null ? '' : value); }
});
FakeNode.prototype.setAttribute = function (name, value) {
  this.attributes[String(name).toLowerCase()] = String(value);
  if (name === 'hidden') this.hidden = true;
  if (name === 'open') this.open = true;
  if (name === 'disabled') this.disabled = true;
  if (name === 'checked') this._checked = true;
};
FakeNode.prototype.getAttribute = function (name) {
  name = String(name).toLowerCase();
  return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
};
FakeNode.prototype.hasAttribute = function (name) { return this.getAttribute(name) !== null; };
FakeNode.prototype.removeAttribute = function (name) {
  name = String(name).toLowerCase();
  delete this.attributes[name];
  if (name === 'hidden') this.hidden = false;
  if (name === 'disabled') this.disabled = false;
  if (name === 'checked') this._checked = false;
};
FakeNode.prototype.appendChild = function (node) {
  if (node.parentNode) node.parentNode.removeChild(node);
  node.parentNode = this;
  this.childNodes.push(node);
  return node;
};
FakeNode.prototype.insertBefore = function (node, before) {
  if (!before) return this.appendChild(node);
  if (node.parentNode) node.parentNode.removeChild(node);
  var index = this.childNodes.indexOf(before);
  node.parentNode = this;
  this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, node);
  return node;
};
FakeNode.prototype.removeChild = function (node) {
  var index = this.childNodes.indexOf(node);
  if (index >= 0) { this.childNodes.splice(index, 1); node.parentNode = null; }
  return node;
};
FakeNode.prototype.addEventListener = function (type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); };
FakeNode.prototype.removeEventListener = function (type, fn) {
  this.listeners[type] = (this.listeners[type] || []).filter(function (listener) { return listener !== fn; });
};
FakeNode.prototype.dispatchEvent = function (event) {
  event.target = event.target || this;
  event.currentTarget = this;
  (this.listeners[event.type] || []).slice().forEach(function (fn) { fn.call(this, event); }, this);
  if (event.bubbles && !event._stopped && this.parentNode && this.parentNode.dispatchEvent) this.parentNode.dispatchEvent(event);
  return !event.defaultPrevented;
};
FakeNode.prototype.click = function () { this.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true })); };
FakeNode.prototype.focus = function () { this.ownerDocument.activeElement = this; };
FakeNode.prototype.select = function () {};
FakeNode.prototype.scrollIntoView = function () {};
FakeNode.prototype.contains = function (node) {
  if (node === this) return true;
  return this.childNodes.some(function (child) { return child.contains(node); });
};
Object.defineProperty(FakeNode.prototype, 'isConnected', { get: function () { return this.ownerDocument && this.ownerDocument.documentElement.contains(this); } });
Object.defineProperty(FakeNode.prototype, 'offsetParent', { get: function () { return this.isConnected && !this.hidden ? this.parentNode : null; } });
FakeNode.prototype.matches = function (selector) { return matchesSelector(this, selector); };
FakeNode.prototype.closest = function (selector) {
  var node = this;
  while (node && node.nodeType === 1) {
    if (matchesSelector(node, selector)) return node;
    node = node.parentNode;
  }
  return null;
};
FakeNode.prototype.querySelectorAll = function (selector) { return querySelectorAll(this, selector); };
FakeNode.prototype.querySelector = function (selector) { return this.querySelectorAll(selector)[0] || null; };

function matchSimple(node, selector) {
  if (!node || node.nodeType !== 1) return false;
  var tag = selector.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tag && node.tagName !== tag[0].toUpperCase()) return false;
  var id = /#([A-Za-z0-9_-]+)/g, m;
  while ((m = id.exec(selector))) if (node.id !== m[1]) return false;
  var classes = /\.([A-Za-z0-9_-]+)/g;
  while ((m = classes.exec(selector))) if (!node.classList.contains(m[1])) return false;
  var attrs = /\[([^\]=]+)(?:=["']?([^"'\]]+)["']?)?\]/g;
  while ((m = attrs.exec(selector))) {
    if (!node.hasAttribute(m[1])) return false;
    if (m[2] !== undefined && node.getAttribute(m[1]) !== m[2]) return false;
  }
  return true;
}
function matchesSelector(node, selector) {
  return String(selector).split(',').some(function (group) {
    var parts = group.trim().split(/\s+/).filter(Boolean);
    var current = node;
    if (!parts.length || !matchSimple(current, parts[parts.length - 1])) return false;
    for (var i = parts.length - 2; i >= 0; i--) {
      current = current.parentNode;
      while (current && current.nodeType === 1 && !matchSimple(current, parts[i])) current = current.parentNode;
      if (!current || current.nodeType !== 1) return false;
    }
    return true;
  });
}
function querySelectorAll(root, selector) {
  var out = [];
  function visit(node) {
    node.childNodes.forEach(function (child) {
      if (child.nodeType === 1) {
        if (matchesSelector(child, selector)) out.push(child);
        visit(child);
      }
    });
  }
  visit(root);
  return out;
}

function FakeDocument() {
  this.listeners = Object.create(null);
  this.documentElement = new FakeNode('html', this);
  this.body = new FakeNode('body', this);
  this.documentElement.appendChild(this.body);
  this.activeElement = this.body;
  this.defaultView = null;
}
FakeDocument.prototype.createElement = function (tag) { return new FakeNode(tag, this); };
FakeDocument.prototype.createTextNode = function (text) { var node = new FakeNode('#text', this, true); node._text = String(text); return node; };
FakeDocument.prototype.getElementById = function (id) {
  if (this.documentElement.id === id) return this.documentElement;
  return this.documentElement.querySelector('#' + id);
};
FakeDocument.prototype.querySelector = function (selector) { return this.documentElement.querySelector(selector); };
FakeDocument.prototype.querySelectorAll = function (selector) { return this.documentElement.querySelectorAll(selector); };
FakeDocument.prototype.addEventListener = function (type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); };
FakeDocument.prototype.removeEventListener = function (type, fn) {
  this.listeners[type] = (this.listeners[type] || []).filter(function (listener) { return listener !== fn; });
};
FakeDocument.prototype.execCommand = function () { return false; };

function parseHtml(document, html) {
  var stack = [document.documentElement];
  var tokenRe = /<!--[\s\S]*?-->|<![^>]*>|<\/?[^>]+>|[^<]+/g;
  var voidTags = { AREA: 1, BASE: 1, BR: 1, COL: 1, EMBED: 1, HR: 1, IMG: 1, INPUT: 1, LINK: 1, META: 1, PARAM: 1, SOURCE: 1, TRACK: 1, WBR: 1 };
  var token;
  while ((token = tokenRe.exec(html))) {
    var value = token[0];
    if (value.slice(0, 2) === '<!') continue;
    if (value.slice(0, 2) === '</') {
      var close = value.slice(2).match(/^([A-Za-z0-9-]+)/);
      if (!close) continue;
      for (var i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === close[1].toUpperCase()) { stack.length = i; break; }
      }
      continue;
    }
    if (value.charAt(0) === '<') {
      var open = value.match(/^<([A-Za-z0-9-]+)/);
      if (!open) continue;
      var element = document.createElement(open[1]);
      var attrsText = value.slice(open[0].length, -1);
      var attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      var attr;
      while ((attr = attrRe.exec(attrsText))) element.setAttribute(attr[1], attr[2] !== undefined ? attr[2] : (attr[3] !== undefined ? attr[3] : (attr[4] !== undefined ? attr[4] : '')));
      stack[stack.length - 1].appendChild(element);
      if (!voidTags[element.tagName] && !/\/>$/.test(value)) stack.push(element);
      continue;
    }
    if (value) stack[stack.length - 1].appendChild(document.createTextNode(value));
  }
}

function makeStorage(initial) {
  var values = Object.assign(Object.create(null), initial || {});
  return {
    values: values,
    failWrites: false,
    getItem: function (key) { return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null; },
    setItem: function (key, value) { if (this.failWrites) throw new Error('quota exceeded'); values[key] = String(value); },
    removeItem: function (key) { delete values[key]; }
  };
}

function createModelContext(options) {
  options = options || {};
  var tools = new Map();
  var registrations = [];
  var callCount = 0;
  var context = {
    tools: tools,
    registrations: registrations,
    registerTool: function (definition, registrationOptions) {
      callCount++;
      registrations.push({ name: definition.name, definition: definition, options: registrationOptions });
      if (options.throwAt === callCount) throw new Error('synthetic synchronous registration failure');
      if (options.rejectAt === callCount) return Promise.reject(new Error('synthetic asynchronous registration failure'));
      if (!registrationOptions || !registrationOptions.signal) throw new Error('registration AbortSignal was not supplied');
      if (registrationOptions.signal.aborted) throw new Error('registration was already aborted');
      tools.set(definition.name, definition);
      var signal = registrationOptions.signal;
      var remove = function () { if (tools.get(definition.name) === definition) tools.delete(definition.name); };
      signal.addEventListener('abort', remove, { once: true });
      return Promise.resolve();
    },
    getTools: function () {
      if (options.failGetTools) return Promise.reject(new Error('synthetic discovery failure'));
      return Promise.resolve(Array.from(tools.values()).map(function (definition) {
        return { name: definition.name, description: definition.description, inputSchema: definition.inputSchema, annotations: definition.annotations, origin: 'https://calendar.test' };
      }));
    },
    executeTool: function (tool, args, executeOptions) {
      var name = typeof tool === 'string' ? tool : tool && tool.name;
      var definition = tools.get(name);
      if (!definition) return Promise.reject(new Error('tool not registered: ' + name));
      return definition.execute(args, executeOptions || {});
    }
  };
  return context;
}

function createApp(storage, adapter, modelContext, harnessOptions) {
  harnessOptions = harnessOptions || {};
  var document = new FakeDocument();
  parseHtml(document, htmlSource);
  var timers = Object.create(null), timerSeq = 0;
  var windowListeners = Object.create(null);
  document.modelContext = modelContext || null;
  var window = {
    document: document,
    AbortController: AbortController,
    isSecureContext: false,
    matchMedia: function () { return { matches: false }; },
    addEventListener: function (type, fn) { (windowListeners[type] = windowListeners[type] || []).push(fn); },
    removeEventListener: function (type, fn) { windowListeners[type] = (windowListeners[type] || []).filter(function (listener) { return listener !== fn; }); },
    dispatchEvent: function (event) {
      event.target = event.target || window;
      event.currentTarget = window;
      (windowListeners[event.type] || []).slice().forEach(function (fn) { fn.call(window, event); });
      return !event.defaultPrevented;
    }
  };
  if (harnessOptions.crypto !== false) window.crypto = harnessOptions.crypto || nodeWebCrypto;
  document.defaultView = window;
  var context = {
    window: window, document: document,
    navigator: { clipboard: null }, localStorage: storage,
    Event: FakeEvent, URL: URL, AbortController: AbortController,
    console: console,
    setTimeout: function (fn) { var id = ++timerSeq; timers[id] = fn; return id; },
    clearTimeout: function (id) { delete timers[id]; },
    Date: Date, Intl: Intl,
    setInterval: function () { return 0; }, clearInterval: function () {}
  };
  vm.runInNewContext(icsSource, context, { filename: 'v2/ics.js' });
  context.IcsGenerator = window.IcsGenerator;
  vm.runInNewContext(parserSource, context, { filename: 'v2/ics-parse.js' });
  context.IcsGenerator = window.IcsGenerator;
  vm.runInNewContext(actionsSource, context, { filename: 'v2/calendar-actions.js' });
  context.IcsCalendarActions = window.IcsCalendarActions;
  vm.runInNewContext(webmcpSource, context, { filename: 'v2/webmcp.js' });
  var adapterApi = window.IcsWebMcp;
  if (adapter) {
    var actualConnect = adapterApi.connect;
    adapterApi.connect = function (connection) {
      adapter(connection);
      return actualConnect(connection);
    };
  }
  vm.runInNewContext(appSource, context, { filename: 'v2/app.js' });
  return {
    window: window,
    document: document,
    storage: storage,
    timers: timers,
    modelContext: modelContext || null,
    adapter: adapterApi,
    toVm: function (value) {
      var json = JSON.stringify(value);
      return vm.runInNewContext('JSON.parse(' + JSON.stringify(json) + ')', context);
    }
  };
}

module.exports = { createApp: createApp, createModelContext: createModelContext, makeStorage: makeStorage, FakeEvent: FakeEvent };
