#!/usr/bin/env node
/* Optional zero-dependency local test server. Never cache development scripts. */
'use strict';
var http = require('node:http');
var fs = require('node:fs');
var path = require('node:path');
var root = path.resolve(__dirname, '../..');
var port = Number(process.argv[2] || 8766);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Use a port from 1024 to 65535.');
var types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.ics': 'text/calendar; charset=utf-8' };
http.createServer(function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  var requested;
  try { requested = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
  catch (e) { res.writeHead(400); res.end(); return; }
  if (requested.indexOf('\0') !== -1 || requested.split('/').some(function (part) { return part.charAt(0) === '.' && part !== ''; })) {
    res.writeHead(403); res.end(); return;
  }
  var filename = path.resolve(root, '.' + requested);
  if (filename !== root && filename.indexOf(root + path.sep) !== 0) { res.writeHead(403); res.end(); return; }
  fs.stat(filename, function (error, stat) {
    if (error) { res.writeHead(404); res.end(); return; }
    if (stat.isDirectory()) filename = path.join(filename, 'index.html');
    fs.readFile(filename, function (error, content) {
      if (error) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': types[path.extname(filename)] || 'application/octet-stream' });
      res.end(req.method === 'HEAD' ? undefined : content);
    });
  });
}).listen(port, '127.0.0.1', function () {
  console.log('Test site: http://localhost:' + port + '/v2/ (no-store; Ctrl+C to stop)');
});
