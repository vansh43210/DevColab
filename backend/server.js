'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const OT = require('./ot.js');

function resolvePythonBinary() {
  if (process.env.PYTHON_BIN && process.env.PYTHON_BIN.trim()) {
    return process.env.PYTHON_BIN.trim();
  }
  const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  for (const bin of candidates) {
    const res = spawnSync(bin, ['--version'], { stdio: 'ignore', windowsHide: true });
    if (res.status === 0) return bin;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

const PYTHON_BIN = resolvePythonBinary();

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(__dirname, '.env'));

const FRONTEND_DIR = path.resolve(__dirname, '..', 'frontend');
const MAX_WS_PAYLOAD = 512 * 1024;
const MAX_HISTORY_OPS = 2000;
const DEFAULT_RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MS) || 5000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const ROOM_CLEANUP_DELAY_MS = 60 * 1000;
const DEFAULT_MAX_USERS_PER_ROOM = 2;
const STALE_CLIENT_MS = 65 * 1000;

const PEER_COLORS = [
  '#38bdf8',
  '#a78bfa',
  '#34d399',
  '#fbbf24',
  '#fb7185',
  '#60a5fa'
];

const STARTER_CODE = {
  javascript: [
    '// Welcome to DevColab — edit together in real time and press Run (Ctrl+Enter)',
    '',
    'function greet(name) {',
    '  return `Hello, ${name}! Ready to collaborate.`;',
    '}',
    '',
    'const numbers = [1, 2, 3, 4, 5];',
    'const squared = numbers.map((n) => n * n);',
    '',
    'console.log(greet("Team"));',
    'console.log("Squares:", squared);',
    ''
  ].join('\n'),
  python: [
    '# Welcome to DevColab — edit together in real time and press Run (Ctrl+Enter)',
    '',
    'def greet(name: str) -> str:',
    '    return f"Hello, {name}! Ready to collaborate."',
    '',
    'numbers = [1, 2, 3, 4, 5]',
    'squared = [n * n for n in numbers]',
    '',
    'print(greet("Team"))',
    'print("Squares:", squared)',
    ''
  ].join('\n')
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function parseAllowedOrigins(rawFrontendUrl) {
  if (!rawFrontendUrl || !rawFrontendUrl.trim()) return null;
  const entries = [];
  for (const part of rawFrontendUrl.split(',')) {
    const trimmed = part.trim().replace(/\/+$/, '');
    if (!trimmed) continue;
    if (trimmed.includes('*')) {
      const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^.]+');
      entries.push(new RegExp(`^${escaped}$`, 'i'));
    } else {
      try {
        entries.push(new URL(trimmed).origin);
      } catch (_) {
        entries.push(trimmed);
      }
    }
  }
  return entries.length > 0 ? entries : null;
}

function isOriginAllowed(origin, hostHeader, allowedOrigins) {
  if (!origin) return true;
  if (!allowedOrigins) return true;
  for (const entry of allowedOrigins) {
    if (typeof entry === 'string' && entry === origin) return true;
    if (entry instanceof RegExp && entry.test(origin)) return true;
  }
  if (hostHeader) {
    if (origin === `http://${hostHeader}` || origin === `https://${hostHeader}`) {
      return true;
    }
  }
  return false;
}

function sanitizeRoomId(raw) {
  if (typeof raw !== 'string') return 'default';
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  return cleaned || 'default';
}

function sanitizeName(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().replace(/\s+/g, ' ').slice(0, 24);
  return cleaned || fallback;
}

// --- Zero-dependency RFC 6455 WebSocket utilities ---

function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '', 'utf8');
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

function createWsConnection(socket, onMessage, onClose) {
  let buffer = Buffer.alloc(0);
  let fragmentedChunks = null;
  let fragmentedOpcode = null;
  let closed = false;
  let lastPongAt = Date.now();

  function safeClose(code, reason = '') {
    if (closed) return;
    closed = true;
    try {
      if (!socket.destroyed) {
        const reasonBuf = reason ? Buffer.from(reason, 'utf8') : Buffer.alloc(0);
        const closeBuf = Buffer.allocUnsafe(2 + reasonBuf.length);
        closeBuf.writeUInt16BE(code || 1000, 0);
        if (reasonBuf.length > 0) reasonBuf.copy(closeBuf, 2);
        socket.end(encodeWsFrame(0x8, closeBuf));
      }
    } catch (_) {
      socket.destroy();
    }
    onClose();
  }

  function sendJson(obj) {
    if (closed || socket.destroyed) return;
    try {
      const data = Buffer.from(JSON.stringify(obj), 'utf8');
      socket.write(encodeWsFrame(0x1, data));
    } catch (_) {
      safeClose(1011);
    }
  }

  function sendPing() {
    if (closed || socket.destroyed) return;
    try {
      socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
    } catch (_) {
      safeClose(1011);
    }
  }

  socket.on('data', (chunk) => {
    if (closed) return;
    lastPongAt = Date.now();
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_PAYLOAD)) {
          safeClose(1009);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_WS_PAYLOAD) {
        safeClose(1009);
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (buffer.length < totalLen) return;

      let payload = buffer.subarray(offset + maskLen, totalLen);
      if (masked) {
        const maskKey = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ maskKey[i & 3];
        }
        payload = unmasked;
      }

      buffer = buffer.subarray(totalLen);

      if (opcode === 0x8) {
        safeClose(1000);
        return;
      }
      if (opcode === 0x9) {
        if (!socket.destroyed) {
          socket.write(encodeWsFrame(0xA, payload));
        }
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }

      if (opcode === 0x0) {
        if (!fragmentedChunks) {
          safeClose(1002);
          return;
        }
        fragmentedChunks.push(payload);
        const totalFrag = fragmentedChunks.reduce((acc, b) => acc + b.length, 0);
        if (totalFrag > MAX_WS_PAYLOAD) {
          safeClose(1009);
          return;
        }
        if (fin) {
          const full = Buffer.concat(fragmentedChunks);
          const msgOp = fragmentedOpcode;
          fragmentedChunks = null;
          fragmentedOpcode = null;
          if (msgOp === 0x1) {
            onMessage(full.toString('utf8'));
          }
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (!fin) {
          fragmentedChunks = [payload];
          fragmentedOpcode = opcode;
        } else if (opcode === 0x1) {
          onMessage(payload.toString('utf8'));
        }
      } else {
        safeClose(1003);
        return;
      }
    }
  });

  socket.on('close', () => {
    if (!closed) {
      closed = true;
      onClose();
    }
  });

  socket.on('error', () => {
    if (!closed) {
      closed = true;
      onClose();
    }
  });

  return { sendJson, sendPing, close: safeClose, getLastPongAt: () => lastPongAt };
}

// --- Application Server ---

function createServer(options = {}) {
  const rooms = new Map();
  const runTimeoutMs = options.runTimeoutMs || DEFAULT_RUN_TIMEOUT_MS;
  const maxUsersPerRoom =
    options.maxUsersPerRoom || Number(process.env.MAX_USERS_PER_ROOM) || DEFAULT_MAX_USERS_PER_ROOM;
  const rawFrontendUrl = options.frontendUrl !== undefined ? options.frontendUrl : process.env.FRONTEND_URL;
  const allowedOrigins = parseAllowedOrigins(rawFrontendUrl);
  const serveFrontend =
    options.serveFrontend !== undefined
      ? options.serveFrontend
      : process.env.SERVE_FRONTEND !== 'false';
  const frontendDir = options.frontendDir || FRONTEND_DIR;

  let nextClientSeq = 1;

  function getOrCreateRoom(roomId) {
    let room = rooms.get(roomId);
    if (!room) {
      room = {
        id: roomId,
        text: STARTER_CODE.javascript,
        language: 'javascript',
        rev: 0,
        baseRevOffset: 0,
        ops: [],
        clients: new Map(),
        nextUserNum: 1,
        runningProc: null,
        cleanupTimer: null,
        lastOutput: {
          running: false,
          stdout: '',
          stderr: '',
          exitCode: null,
          durationMs: null,
          timedOut: false,
          stopped: false,
          ranBy: null
        }
      };
      rooms.set(roomId, room);
    }
    if (room.cleanupTimer) {
      clearTimeout(room.cleanupTimer);
      room.cleanupTimer = null;
    }
    return room;
  }

  function scheduleRoomCleanup(room) {
    if (room.clients.size > 0 || room.runningProc) return;
    if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
    room.cleanupTimer = setTimeout(() => {
      if (room.clients.size === 0 && !room.runningProc) {
        rooms.delete(room.id);
      }
    }, ROOM_CLEANUP_DELAY_MS);
    if (room.cleanupTimer.unref) room.cleanupTimer.unref();
  }

  function broadcast(room, msg, excludeClientId = null) {
    for (const [cid, client] of room.clients) {
      if (cid !== excludeClientId) {
        client.conn.sendJson(msg);
      }
    }
  }

  function serializePeers(room) {
    const list = [];
    for (const client of room.clients.values()) {
      list.push({
        id: client.id,
        name: client.name,
        color: client.color,
        cursor: client.cursor
      });
    }
    return list;
  }

  function stopRunningProcess(room) {
    if (!room.runningProc) return false;
    room.runningProc.stopped = true;
    const proc = room.runningProc.proc;
    try {
      proc.kill('SIGKILL');
    } catch (_) {
      try {
        proc.kill();
      } catch (_) { }
    }
    return true;
  }

  function runCodeInRoom(room, triggerClient) {
    if (room.runningProc) {
      triggerClient.conn.sendJson({
        type: 'error',
        message: 'Code is already running in this room.'
      });
      return;
    }

    const language = room.language;
    const code = room.text;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcolab-'));
    const filename = language === 'python' ? 'main.py' : 'main.js';
    const filePath = path.join(tmpDir, filename);
    fs.writeFileSync(filePath, code, 'utf8');

    const cmd = language === 'python' ? PYTHON_BIN : process.execPath;
    const args = language === 'python' ? ['-u', filePath] : [filePath];

    const startTime = Date.now();
    room.lastOutput = {
      running: true,
      stdout: '',
      stderr: '',
      exitCode: null,
      durationMs: null,
      timedOut: false,
      stopped: false,
      ranBy: triggerClient.name
    };

    broadcast(room, {
      type: 'run_start',
      clientId: triggerClient.id,
      ranBy: triggerClient.name,
      language
    });

    const proc = spawn(cmd, args, {
      cwd: tmpDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    const runState = {
      proc,
      timedOut: false,
      stopped: false,
      totalBytes: 0,
      truncated: false,
      finished: false
    };
    room.runningProc = runState;

    const timeoutHandle = setTimeout(() => {
      if (!runState.finished) {
        runState.timedOut = true;
        try {
          proc.kill('SIGKILL');
        } catch (_) {
          try {
            proc.kill();
          } catch (_) { }
        }
      }
    }, runTimeoutMs);

    function appendOutput(stream, dataBuf) {
      if (runState.truncated) return;
      const remaining = MAX_OUTPUT_BYTES - runState.totalBytes;
      let text;
      if (dataBuf.length > remaining) {
        text = dataBuf.subarray(0, remaining).toString('utf8') + '\n[Output truncated at 64 KB]';
        runState.totalBytes = MAX_OUTPUT_BYTES;
        runState.truncated = true;
      } else {
        text = dataBuf.toString('utf8');
        runState.totalBytes += dataBuf.length;
      }
      room.lastOutput[stream] += text;
      broadcast(room, {
        type: 'run_output',
        stream,
        chunk: text
      });
    }

    proc.stdout.on('data', (chunk) => appendOutput('stdout', chunk));
    proc.stderr.on('data', (chunk) => appendOutput('stderr', chunk));

    function cleanupTemp() {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) { }
    }

    function finishRun(exitCode, errMessage) {
      if (runState.finished) return;
      runState.finished = true;
      clearTimeout(timeoutHandle);
      room.runningProc = null;
      const durationMs = Date.now() - startTime;

      if (errMessage) {
        appendOutput('stderr', Buffer.from(errMessage + '\n', 'utf8'));
      }

      room.lastOutput.running = false;
      room.lastOutput.exitCode = exitCode;
      room.lastOutput.durationMs = durationMs;
      room.lastOutput.timedOut = runState.timedOut;
      room.lastOutput.stopped = runState.stopped;

      broadcast(room, {
        type: 'run_done',
        exitCode,
        durationMs,
        timedOut: runState.timedOut,
        stopped: runState.stopped
      });

      cleanupTemp();
      if (room.clients.size === 0) {
        scheduleRoomCleanup(room);
      }
    }

    proc.on('error', (err) => {
      const msg =
        err.code === 'ENOENT'
          ? `Runtime "${cmd}" not found on server.`
          : `Failed to start process: ${err.message}`;
      finishRun(1, msg);
    });

    proc.on('close', (code) => {
      finishRun(code);
    });
  }

  function handleClientMessage(room, client, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'op': {
        if (!Number.isInteger(msg.baseRev) || !OT.validateOps(msg.ops)) {
          client.conn.sendJson({
            type: 'sync',
            text: room.text,
            rev: room.rev,
            language: room.language
          });
          return;
        }

        if (msg.baseRev < room.baseRevOffset || msg.baseRev > room.rev) {
          client.conn.sendJson({
            type: 'sync',
            text: room.text,
            rev: room.rev,
            language: room.language
          });
          return;
        }

        let ops = msg.ops;
        const historyIdxStart = msg.baseRev - room.baseRevOffset;

        try {
          for (let i = historyIdxStart; i < room.ops.length; i++) {
            const pair = OT.transform(room.ops[i], ops);
            ops = pair[1];
          }

          if (OT.baseLength(ops) !== room.text.length) {
            throw new Error('Base length mismatch after transform');
          }

          room.text = OT.apply(room.text, ops);
        } catch (_) {
          client.conn.sendJson({
            type: 'sync',
            text: room.text,
            rev: room.rev,
            language: room.language
          });
          return;
        }

        room.rev += 1;
        room.ops.push(ops);

        if (room.ops.length > MAX_HISTORY_OPS) {
          const drop = room.ops.length - MAX_HISTORY_OPS;
          room.ops.splice(0, drop);
          room.baseRevOffset += drop;
        }

        if (msg.cursor && Number.isInteger(msg.cursor.start) && Number.isInteger(msg.cursor.end)) {
          const maxLen = room.text.length;
          client.cursor = {
            start: Math.max(0, Math.min(maxLen, msg.cursor.start)),
            end: Math.max(0, Math.min(maxLen, msg.cursor.end))
          };
        }

        for (const [cid, other] of room.clients) {
          if (cid !== client.id && other.cursor) {
            other.cursor = {
              start: OT.transformIndex(other.cursor.start, ops, false),
              end: OT.transformIndex(other.cursor.end, ops, false)
            };
          }
        }

        client.conn.sendJson({
          type: 'ack',
          rev: room.rev
        });

        broadcast(
          room,
          {
            type: 'op',
            clientId: client.id,
            rev: room.rev,
            ops,
            cursor: client.cursor
          },
          client.id
        );
        break;
      }

      case 'cursor': {
        if (!msg.cursor || !Number.isInteger(msg.cursor.start) || !Number.isInteger(msg.cursor.end)) {
          return;
        }
        const maxLen = room.text.length;
        client.cursor = {
          start: Math.max(0, Math.min(maxLen, msg.cursor.start)),
          end: Math.max(0, Math.min(maxLen, msg.cursor.end))
        };
        broadcast(
          room,
          {
            type: 'cursor',
            clientId: client.id,
            cursor: client.cursor
          },
          client.id
        );
        break;
      }

      case 'rename': {
        client.name = sanitizeName(msg.name, client.name);
        broadcast(room, {
          type: 'peer_update',
          clientId: client.id,
          name: client.name,
          color: client.color
        });
        break;
      }

      case 'language': {
        if (msg.language !== 'javascript' && msg.language !== 'python') return;
        const prevLang = room.language;
        if (prevLang === msg.language) return;
        room.language = msg.language;

        let swappedText = false;
        if (room.text === STARTER_CODE[prevLang]) {
          const nextText = STARTER_CODE[msg.language];
          const replaceOp = OT.fromChange(room.text.length, 0, room.text.length, nextText);
          room.text = nextText;
          room.rev += 1;
          room.ops.push(replaceOp);
          swappedText = true;
        }

        broadcast(room, {
          type: 'language',
          clientId: client.id,
          language: room.language,
          text: swappedText ? room.text : null,
          rev: room.rev
        });
        break;
      }

      case 'run': {
        runCodeInRoom(room, client);
        break;
      }

      case 'stop': {
        stopRunningProcess(room);
        break;
      }

      case 'clear_output': {
        if (room.runningProc) return;
        room.lastOutput = {
          running: false,
          stdout: '',
          stderr: '',
          exitCode: null,
          durationMs: null,
          timedOut: false,
          stopped: false,
          ranBy: null
        };
        broadcast(room, {
          type: 'clear_output',
          clientId: client.id
        });
        break;
      }
    }
  }

  function applyCorsHeaders(req, res) {
    const origin = req.headers.origin;
    if (!allowedOrigins) {
      res.setHeader('Access-Control-Allow-Origin', origin || '*');
    } else if (origin && isOriginAllowed(origin, req.headers.host, allowedOrigins)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://localhost');
    applyCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
      return;
    }

    if (!serveFrontend || !fs.existsSync(frontendDir)) {
      if (reqUrl.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ service: 'devcolab-backend', ok: true, wsPath: '/ws' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method Not Allowed');
      return;
    }

    let relPath = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
    if (relPath.includes('..')) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    // Do not expose backend/frontend dotfiles over HTTP
    if (path.basename(relPath).startsWith('.')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    const filePath = path.join(frontendDir, relPath);
    if (!filePath.startsWith(frontendDir)) {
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

  server.on('upgrade', (req, socket) => {
    const reqUrl = new URL(req.url, 'http://localhost');
    if (reqUrl.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    if (!isOriginAllowed(origin, req.headers.host, allowedOrigins)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    const upgradeHeader = (req.headers['upgrade'] || '').toLowerCase();
    if (!key || upgradeHeader !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const acceptKey = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');

    socket.setNoDelay(true);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
    );

    const roomId = sanitizeRoomId(reqUrl.searchParams.get('room'));
    const room = getOrCreateRoom(roomId);

    if (room.clients.size >= maxUsersPerRoom) {
      const rejectPayload = JSON.stringify({
        type: 'room_full',
        roomId: room.id,
        maxUsers: maxUsersPerRoom,
        message: `Room "${room.id}" is full (maximum ${maxUsersPerRoom} users allowed).`
      });
      const reasonBuf = Buffer.from('Room is full', 'utf8');
      const closeBuf = Buffer.allocUnsafe(2 + reasonBuf.length);
      closeBuf.writeUInt16BE(4003, 0);
      reasonBuf.copy(closeBuf, 2);
      socket.write(encodeWsFrame(0x1, Buffer.from(rejectPayload, 'utf8')));
      socket.end(encodeWsFrame(0x8, closeBuf));
      scheduleRoomCleanup(room);
      return;
    }

    const userNum = room.nextUserNum++;
    const clientId = `c${nextClientSeq++}`;
    const color = PEER_COLORS[(userNum - 1) % PEER_COLORS.length];
    const requestedName = reqUrl.searchParams.get('name');
    const name = sanitizeName(requestedName, `User ${userNum}`);

    const client = {
      id: clientId,
      name,
      color,
      cursor: { start: 0, end: 0 },
      conn: null
    };

    const conn = createWsConnection(
      socket,
      (raw) => handleClientMessage(room, client, raw),
      () => {
        if (room.clients.delete(clientId)) {
          broadcast(room, { type: 'peer_leave', clientId });
          scheduleRoomCleanup(room);
        }
      }
    );

    client.conn = conn;
    room.clients.set(clientId, client);

    conn.sendJson({
      type: 'init',
      clientId,
      name,
      color,
      roomId: room.id,
      text: room.text,
      rev: room.rev,
      language: room.language,
      peers: serializePeers(room),
      lastOutput: room.lastOutput
    });

    broadcast(
      room,
      {
        type: 'peer_join',
        peer: {
          id: client.id,
          name: client.name,
          color: client.color,
          cursor: client.cursor
        }
      },
      clientId
    );
  });

  const heartbeatInterval = setInterval(() => {
    const now = Date.now();
    for (const room of rooms.values()) {
      for (const client of room.clients.values()) {
        if (now - client.conn.getLastPongAt() > STALE_CLIENT_MS) {
          client.conn.close(1001, 'Heartbeat timeout');
        } else {
          client.conn.sendPing();
        }
      }
    }
  }, 25000);
  if (heartbeatInterval.unref) heartbeatInterval.unref();

  server.on('close', () => {
    clearInterval(heartbeatInterval);
    for (const room of rooms.values()) {
      stopRunningProcess(room);
      if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
    }
    rooms.clear();
  });

  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3001;
  const host = process.env.HOST || '0.0.0.0';
  const server = createServer();
  server.listen(port, host, () => {
    const addr = server.address();
    console.log(`DevColab backend listening at http://localhost:${addr.port}`);
  });

  function shutdown() {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { createServer, sanitizeRoomId, STARTER_CODE, loadEnvFile, parseAllowedOrigins, isOriginAllowed };
