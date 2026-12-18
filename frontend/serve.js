'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { buildConfig, parseEnvFile } = require('./build-config.js');

const envVars = parseEnvFile(path.join(__dirname, '.env'));
buildConfig();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function createFrontendServer() {
  return http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://localhost');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method Not Allowed');
      return;
    }

    const relPath = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
    if (relPath.includes('..') || path.basename(relPath).startsWith('.')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    const filePath = path.join(__dirname, relPath);
    if (!filePath.startsWith(__dirname)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    fs.readFile(filePath, (err, content) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache'
      });
      res.end(req.method === 'HEAD' ? undefined : content);
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.FRONTEND_PORT || envVars.FRONTEND_PORT) || 3000;
  const server = createFrontendServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(`DevColab frontend listening at http://localhost:${port}`);
  });
}

module.exports = { createFrontendServer };
