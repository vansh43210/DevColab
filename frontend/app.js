(function () {
  'use strict';

  const OT = window.OT;

  // DOM elements
  const roomIdEl = document.getElementById('room-id');
  const copyLinkBtn = document.getElementById('copy-link-btn');
  const newRoomBtn = document.getElementById('new-room-btn');
  const peersListEl = document.getElementById('peers-list');
  const connIndicatorEl = document.getElementById('conn-indicator');
  const connTextEl = connIndicatorEl.querySelector('.conn-text');
  const languageSelect = document.getElementById('language-select');
  const filenameLabel = document.getElementById('filename-label');
  const cursorPosEl = document.getElementById('cursor-pos');
  const runBtn = document.getElementById('run-btn');
  const runBtnText = document.getElementById('run-btn-text');
  const runIconEl = runBtn.querySelector('.run-icon');
  const clearOutputBtn = document.getElementById('clear-output-btn');
  const runStatusEl = document.getElementById('run-status');
  const ranByEl = document.getElementById('ran-by');
  const outputBodyEl = document.getElementById('output-body');
  const gutterEl = document.getElementById('gutter');
  const backdropEl = document.getElementById('editor-backdrop');
  const textareaEl = document.getElementById('code-input');
  const workspaceEl = document.getElementById('workspace');
  const editorPaneEl = document.getElementById('editor-pane');
  const outputPaneEl = document.getElementById('output-pane');
  const splitterEl = document.getElementById('splitter');
  const roomFullBannerEl = document.getElementById('room-full-banner');
  const roomFullMessageEl = document.getElementById('room-full-message');
  const roomFullNewBtn = document.getElementById('room-full-new-btn');

  // Client state
  let roomId = resolveRoomId();
  let ws = null;
  let reconnectTimer = null;
  let reconnectDelay = 800;
  let rejectedRoomFull = false;
  let clientId = null;
  let myName = localStorage.getItem('devcolab:name') || '';
  let myColor = '#38bdf8';
  let language = 'javascript';
  let isRunning = false;

  // OT state
  let lastText = '';
  let serverRev = 0;
  let inflight = null;
  let buffer = null;
  let peers = new Map(); // id -> { id, name, color, cursor: { start, end } }
  let cursorSendTimer = null;
  let lastSentCursor = { start: 0, end: 0 };

  function generateRoomId() {
    const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
    let id = '';
    for (let i = 0; i < 6; i++) {
      id += chars[Math.floor(Math.random() * chars.length)];
    }
    return id;
  }

  function resolveRoomId() {
    const params = new URLSearchParams(window.location.search);
    let room = (params.get('room') || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    if (!room) {
      room = generateRoomId();
      params.set('room', room);
      const nextUrl = `${window.location.pathname}?${params.toString()}`;
      window.history.replaceState(null, '', nextUrl);
    }
    return room;
  }

  function setConnectionState(state, label) {
    connIndicatorEl.classList.remove('connected', 'disconnected');
    if (state === 'connected') connIndicatorEl.classList.add('connected');
    if (state === 'disconnected') connIndicatorEl.classList.add('disconnected');
    connTextEl.textContent = label;
  }

  function resolveWsBaseUrl() {
    const cfg = window.DEVCOLAB_CONFIG || {};
    const raw = (cfg.backendUrl || '').trim().replace(/\/+$/, '');
    if (!raw) {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${window.location.host}`;
    }
    if (raw.startsWith('https://')) return 'wss://' + raw.slice('https://'.length);
    if (raw.startsWith('http://')) return 'ws://' + raw.slice('http://'.length);
    if (raw.startsWith('wss://') || raw.startsWith('ws://')) return raw;
    const proto = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
    return proto + raw;
  }

  function showRoomFullBanner(message) {
    roomFullMessageEl.textContent = message || 'This room is full (maximum 2 users allowed).';
    roomFullBannerEl.hidden = false;
    textareaEl.readOnly = true;
    runBtn.disabled = true;
    languageSelect.disabled = true;
  }

  function hideRoomFullBanner() {
    roomFullBannerEl.hidden = true;
    textareaEl.readOnly = false;
    runBtn.disabled = false;
    languageSelect.disabled = false;
  }

  function connect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close();
      } catch (_) {}
    }

    rejectedRoomFull = false;
    hideRoomFullBanner();
    roomIdEl.textContent = roomId;
    setConnectionState('connecting', 'Connecting');

    const query = new URLSearchParams({ room: roomId });
    if (myName) query.set('name', myName);
    const url = `${resolveWsBaseUrl()}/ws?${query.toString()}`;

    ws = new WebSocket(url);

    ws.onopen = () => {
      reconnectDelay = 800;
      setConnectionState('connected', 'Connected');
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (_) {
        return;
      }
      handleServerMessage(msg);
    };

    ws.onclose = (event) => {
      if (rejectedRoomFull || event.code === 4003) {
        rejectedRoomFull = true;
        setConnectionState('disconnected', 'Room Full');
        if (roomFullBannerEl.hidden) {
          showRoomFullBanner('This room is full (maximum 2 users allowed).');
        }
        return;
      }
      setConnectionState('disconnected', 'Reconnecting');
      scheduleReconnect();
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch (_) {}
    };
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      reconnectDelay = Math.min(reconnectDelay * 1.5, 6000);
      connect();
    }, reconnectDelay);
  }

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function handleServerMessage(msg) {
    switch (msg.type) {
      case 'init': {
        clientId = msg.clientId;
        myName = msg.name;
        myColor = msg.color;
        roomId = msg.roomId;
        roomIdEl.textContent = roomId;

        serverRev = msg.rev;
        inflight = null;
        buffer = null;
        lastText = msg.text;
        textareaEl.value = lastText;
        setLanguageUI(msg.language);

        peers.clear();
        for (const p of msg.peers || []) {
          peers.set(p.id, p);
        }
        renderPeers();
        renderOutputSnapshot(msg.lastOutput);
        updateEditorVisuals();
        break;
      }

      case 'peer_join': {
        if (msg.peer) {
          peers.set(msg.peer.id, msg.peer);
          renderPeers();
          renderBackdrop();
        }
        break;
      }

      case 'peer_leave': {
        peers.delete(msg.clientId);
        renderPeers();
        renderBackdrop();
        break;
      }

      case 'peer_update': {
        const peer = peers.get(msg.clientId);
        if (peer) {
          peer.name = msg.name;
          peer.color = msg.color;
        }
        if (msg.clientId === clientId) {
          myName = msg.name;
        }
        renderPeers();
        renderBackdrop();
        break;
      }

      case 'ack': {
        serverRev = msg.rev;
        if (buffer) {
          inflight = buffer;
          buffer = null;
          send({
            type: 'op',
            baseRev: serverRev,
            ops: inflight,
            cursor: getLocalCursor()
          });
        } else {
          inflight = null;
        }
        break;
      }

      case 'op': {
        serverRev = msg.rev;
        let remoteOp = msg.ops;
        try {
          if (inflight) {
            const p1 = OT.transform(remoteOp, inflight);
            remoteOp = p1[0];
            inflight = p1[1];
          }
          if (buffer) {
            const p2 = OT.transform(remoteOp, buffer);
            remoteOp = p2[0];
            buffer = p2[1];
          }

          const selStart = textareaEl.selectionStart;
          const selEnd = textareaEl.selectionEnd;
          const scrollTop = textareaEl.scrollTop;
          const scrollLeft = textareaEl.scrollLeft;

          lastText = OT.apply(lastText, remoteOp);
          textareaEl.value = lastText;

          const nextStart = OT.transformIndex(selStart, remoteOp, false);
          const nextEnd = OT.transformIndex(selEnd, remoteOp, false);
          textareaEl.setSelectionRange(nextStart, nextEnd);
          textareaEl.scrollTop = scrollTop;
          textareaEl.scrollLeft = scrollLeft;

          // Transform other peers' cursors
          for (const [pid, peer] of peers) {
            if (pid !== clientId && pid !== msg.clientId && peer.cursor) {
              peer.cursor = {
                start: OT.transformIndex(peer.cursor.start, remoteOp, false),
                end: OT.transformIndex(peer.cursor.end, remoteOp, false)
              };
            }
          }

          // Update sender's cursor into local document coordinates
          const sender = peers.get(msg.clientId);
          if (sender && msg.cursor) {
            let cs = msg.cursor.start;
            let ce = msg.cursor.end;
            if (inflight) {
              cs = OT.transformIndex(cs, inflight, false);
              ce = OT.transformIndex(ce, inflight, false);
            }
            if (buffer) {
              cs = OT.transformIndex(cs, buffer, false);
              ce = OT.transformIndex(ce, buffer, false);
            }
            sender.cursor = { start: cs, end: ce };
          }

          updateEditorVisuals();
        } catch (_) {
          // Resync on unexpected OT mismatch
          connect();
        }
        break;
      }

      case 'sync': {
        serverRev = msg.rev;
        inflight = null;
        buffer = null;
        lastText = msg.text;
        textareaEl.value = lastText;
        setLanguageUI(msg.language);
        updateEditorVisuals();
        break;
      }

      case 'cursor': {
        const peer = peers.get(msg.clientId);
        if (peer && msg.cursor) {
          let cs = msg.cursor.start;
          let ce = msg.cursor.end;
          if (inflight) {
            cs = OT.transformIndex(cs, inflight, false);
            ce = OT.transformIndex(ce, inflight, false);
          }
          if (buffer) {
            cs = OT.transformIndex(cs, buffer, false);
            ce = OT.transformIndex(ce, buffer, false);
          }
          peer.cursor = { start: cs, end: ce };
          renderBackdrop();
        }
        break;
      }

      case 'language': {
        setLanguageUI(msg.language);
        if (typeof msg.text === 'string') {
          serverRev = msg.rev;
          inflight = null;
          buffer = null;
          lastText = msg.text;
          textareaEl.value = lastText;
        }
        updateEditorVisuals();
        break;
      }

      case 'run_start': {
        isRunning = true;
        updateRunButton();
        setRunStatus('running', 'Running...');
        ranByEl.textContent = msg.ranBy ? `by ${msg.ranBy}` : '';
        outputBodyEl.innerHTML = '';
        break;
      }

      case 'run_output': {
        appendOutputChunk(msg.stream, msg.chunk);
        break;
      }

      case 'run_done': {
        isRunning = false;
        updateRunButton();
        if (msg.timedOut) {
          setRunStatus('err', `Timed out (${msg.durationMs}ms)`);
          appendOutputChunk('meta', '\n[Process timed out after 5s]');
        } else if (msg.stopped) {
          setRunStatus('err', `Stopped (${msg.durationMs}ms)`);
          appendOutputChunk('meta', '\n[Process stopped]');
        } else if (msg.exitCode === 0) {
          setRunStatus('ok', `Exited 0 • ${msg.durationMs}ms`);
          if (!outputBodyEl.textContent) {
            appendOutputChunk('meta', '(No output)');
          }
        } else {
          setRunStatus('err', `Exited ${msg.exitCode ?? 1} • ${msg.durationMs}ms`);
        }
        break;
      }

      case 'clear_output': {
        resetOutputPane();
        break;
      }

      case 'room_full': {
        rejectedRoomFull = true;
        peers.clear();
        renderPeers();
        setConnectionState('disconnected', 'Room Full');
        showRoomFullBanner(msg.message);
        break;
      }

      case 'error': {
        appendOutputChunk('stderr', `\n${msg.message}\n`);
        break;
      }
    }
  }

  function getLocalCursor() {
    return {
      start: textareaEl.selectionStart || 0,
      end: textareaEl.selectionEnd || 0
    };
  }

  function setLanguageUI(lang) {
    language = lang === 'python' ? 'python' : 'javascript';
    languageSelect.value = language;
    filenameLabel.textContent = language === 'python' ? 'main.py' : 'main.js';
    const tabSize = language === 'python' ? '4' : '2';
    textareaEl.style.tabSize = tabSize;
    backdropEl.style.tabSize = tabSize;
  }

  function renderPeers() {
    peersListEl.innerHTML = '';
    const sorted = Array.from(peers.values()).sort((a, b) => {
      if (a.id === clientId) return -1;
      if (b.id === clientId) return 1;
      return a.name.localeCompare(b.name);
    });

    for (const peer of sorted) {
      const pill = document.createElement('div');
      const isSelf = peer.id === clientId;
      pill.className = 'peer-pill' + (isSelf ? ' is-self' : '');
      pill.title = isSelf ? 'Click to rename yourself' : peer.name;

      const dot = document.createElement('span');
      dot.className = 'peer-dot';
      dot.style.background = peer.color;

      const label = document.createElement('span');
      label.className = 'peer-name';
      label.textContent = isSelf ? `${peer.name} (You)` : peer.name;

      pill.appendChild(dot);
      pill.appendChild(label);

      if (isSelf) {
        pill.addEventListener('click', () => {
          const next = window.prompt('Enter your display name:', myName);
          if (next !== null && next.trim()) {
            const clean = next.trim().slice(0, 24);
            localStorage.setItem('devcolab:name', clean);
            send({ type: 'rename', name: clean });
          }
        });
      }

      peersListEl.appendChild(pill);
    }
  }

  function updateRunButton() {
    if (isRunning) {
      runBtn.classList.remove('btn-primary');
      runBtn.classList.add('btn-danger');
      runIconEl.textContent = '■';
      runBtnText.textContent = 'Stop';
      runBtn.title = 'Stop running process';
    } else {
      runBtn.classList.remove('btn-danger');
      runBtn.classList.add('btn-primary');
      runIconEl.textContent = '▶';
      runBtnText.textContent = 'Run';
      runBtn.title = 'Run code (Ctrl+Enter)';
    }
  }

  function setRunStatus(kind, text) {
    runStatusEl.className = 'status-pill ' + (
      kind === 'running' ? 'status-running' :
      kind === 'ok' ? 'status-ok' :
      kind === 'err' ? 'status-err' : 'status-idle'
    );
    runStatusEl.textContent = text;
  }

  function resetOutputPane() {
    setRunStatus('idle', 'Idle');
    ranByEl.textContent = '';
    outputBodyEl.innerHTML = '<span class="output-placeholder">Press Run (Ctrl+Enter) to execute code. Both users see the output live.</span>';
  }

  function renderOutputSnapshot(snap) {
    if (!snap || (!snap.running && !snap.stdout && !snap.stderr && snap.exitCode === null)) {
      resetOutputPane();
      return;
    }
    outputBodyEl.innerHTML = '';
    if (snap.stdout) appendOutputChunk('stdout', snap.stdout);
    if (snap.stderr) appendOutputChunk('stderr', snap.stderr);
    ranByEl.textContent = snap.ranBy ? `by ${snap.ranBy}` : '';
    isRunning = !!snap.running;
    updateRunButton();

    if (snap.running) {
      setRunStatus('running', 'Running...');
    } else if (snap.timedOut) {
      setRunStatus('err', `Timed out (${snap.durationMs}ms)`);
    } else if (snap.stopped) {
      setRunStatus('err', `Stopped (${snap.durationMs}ms)`);
    } else if (snap.exitCode === 0) {
      setRunStatus('ok', `Exited 0 • ${snap.durationMs}ms`);
    } else {
      setRunStatus('err', `Exited ${snap.exitCode ?? 1} • ${snap.durationMs}ms`);
    }
  }

  function appendOutputChunk(stream, chunk) {
    if (!chunk) return;
    const placeholder = outputBodyEl.querySelector('.output-placeholder');
    if (placeholder) placeholder.remove();

    const span = document.createElement('span');
    span.className =
      stream === 'stderr' ? 'out-stderr' :
      stream === 'meta' ? 'out-meta' : 'out-stdout';
    span.textContent = chunk;
    outputBodyEl.appendChild(span);
    outputBodyEl.scrollTop = outputBodyEl.scrollHeight;
  }

  // --- Local Editing + OT ---

  function handleLocalEdit() {
    const newText = textareaEl.value;
    if (newText === lastText) return;

    const cursor = getLocalCursor();
    const op = OT.diffToOp(lastText, newText, cursor.end);
    if (!op || OT.isNoop(op)) {
      lastText = newText;
      updateEditorVisuals();
      return;
    }

    lastText = newText;

    // Keep remote peer cursors aligned with our local edit
    for (const [pid, peer] of peers) {
      if (pid !== clientId && peer.cursor) {
        peer.cursor = {
          start: OT.transformIndex(peer.cursor.start, op, false),
          end: OT.transformIndex(peer.cursor.end, op, false)
        };
      }
    }

    if (!inflight) {
      inflight = op;
      send({
        type: 'op',
        baseRev: serverRev,
        ops: inflight,
        cursor
      });
    } else if (!buffer) {
      buffer = op;
    } else {
      buffer = OT.compose(buffer, op);
    }

    lastSentCursor = cursor;
    updateEditorVisuals();
  }

  function scheduleCursorBroadcast() {
    const cur = getLocalCursor();
    if (cur.start === lastSentCursor.start && cur.end === lastSentCursor.end) return;
    if (cursorSendTimer) return;
    cursorSendTimer = setTimeout(() => {
      cursorSendTimer = null;
      const latest = getLocalCursor();
      if (latest.start !== lastSentCursor.start || latest.end !== lastSentCursor.end) {
        lastSentCursor = latest;
        send({ type: 'cursor', cursor: latest });
      }
    }, 50);
  }

  // --- Editor Visuals: Line Numbers, Lightweight Syntax Highlighting, Remote Cursors ---

  function escapeHtml(str) {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  const JS_KEYWORDS = new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
    'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally',
    'for', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null',
    'of', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try',
    'typeof', 'undefined', 'var', 'void', 'while', 'yield'
  ]);

  const PY_KEYWORDS = new Set([
    'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
    'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
    'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
    'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield'
  ]);

  function tokenizeSyntax(text, lang) {
    const tokens = [];
    const keywords = lang === 'python' ? PY_KEYWORDS : JS_KEYWORDS;
    const len = text.length;
    let i = 0;

    function push(start, end, cls) {
      if (end > start) tokens.push({ start, end, cls });
    }

    while (i < len) {
      const ch = text[i];

      // Comments
      if (lang === 'python' && ch === '#') {
        let end = i + 1;
        while (end < len && text[end] !== '\n') end++;
        push(i, end, 'tok-com');
        i = end;
        continue;
      }
      if (lang === 'javascript' && ch === '/' && text[i + 1] === '/') {
        let end = i + 2;
        while (end < len && text[end] !== '\n') end++;
        push(i, end, 'tok-com');
        i = end;
        continue;
      }
      if (lang === 'javascript' && ch === '/' && text[i + 1] === '*') {
        let end = i + 2;
        while (end < len && !(text[end] === '*' && text[end + 1] === '/')) end++;
        end = Math.min(len, end + 2);
        push(i, end, 'tok-com');
        i = end;
        continue;
      }

      // Strings
      if (ch === '"' || ch === "'" || (lang === 'javascript' && ch === '`')) {
        const quote = ch;
        let end = i + 1;
        while (end < len) {
          if (text[end] === '\\') {
            end += 2;
            continue;
          }
          if (text[end] === quote) {
            end++;
            break;
          }
          if (text[end] === '\n' && quote !== '`') break;
          end++;
        }
        push(i, end, 'tok-str');
        i = end;
        continue;
      }

      // Numbers
      if (ch >= '0' && ch <= '9') {
        let end = i + 1;
        while (end < len && /[0-9a-fA-FxXoObB._]/.test(text[end])) end++;
        push(i, end, 'tok-num');
        i = end;
        continue;
      }

      // Identifiers & Keywords
      if (/[a-zA-Z_$]/.test(ch)) {
        let end = i + 1;
        while (end < len && /[a-zA-Z0-9_$]/.test(text[end])) end++;
        const word = text.slice(i, end);
        if (keywords.has(word)) {
          push(i, end, 'tok-kw');
        } else if (text[end] === '(') {
          push(i, end, 'tok-fn');
        } else {
          push(i, end, null);
        }
        i = end;
        continue;
      }

      // Plain character run
      let end = i + 1;
      while (
        end < len &&
        !/[#"'`0-9a-zA-Z_$/]/.test(text[end])
      ) {
        end++;
      }
      push(i, end, null);
      i = end;
    }

    return tokens;
  }

  function hexToRgba(hex, alpha) {
    const clean = hex.replace('#', '');
    const r = parseInt(clean.slice(0, 2), 16) || 56;
    const g = parseInt(clean.slice(2, 4), 16) || 189;
    const b = parseInt(clean.slice(4, 6), 16) || 248;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function renderBackdrop() {
    const text = lastText;
    const firstNewline = text.indexOf('\n');
    const firstLineEnd = firstNewline === -1 ? text.length : firstNewline;

    const remotePeers = [];
    for (const peer of peers.values()) {
      if (peer.id !== clientId && peer.cursor) {
        const start = Math.max(0, Math.min(text.length, peer.cursor.start));
        const end = Math.max(0, Math.min(text.length, peer.cursor.end));
        remotePeers.push({
          id: peer.id,
          name: peer.name,
          color: peer.color,
          caret: end,
          selStart: Math.min(start, end),
          selEnd: Math.max(start, end)
        });
      }
    }

    // Collect split boundaries from syntax tokens and remote peer selections/carets
    const boundaries = new Set([0, text.length]);
    const tokens = tokenizeSyntax(text, language);
    for (const tok of tokens) {
      boundaries.add(tok.start);
      boundaries.add(tok.end);
    }
    for (const rp of remotePeers) {
      boundaries.add(rp.caret);
      boundaries.add(rp.selStart);
      boundaries.add(rp.selEnd);
    }

    const sortedBounds = Array.from(boundaries).sort((a, b) => a - b);

    // Build quick token class lookup per boundary segment
    let tokIdx = 0;
    const htmlParts = [];

    for (let b = 0; b < sortedBounds.length; b++) {
      const pos = sortedBounds[b];

      // Emit remote carets positioned at `pos`
      for (const rp of remotePeers) {
        if (rp.caret === pos) {
          const atTopClass = pos <= firstLineEnd ? ' at-top' : '';
          htmlParts.push(
            `<span class="remote-caret${atTopClass}" style="--peer-color:${rp.color}">` +
            `<span class="remote-caret-line"></span>` +
            `<span class="remote-caret-label">${escapeHtml(rp.name)}</span>` +
            `</span>`
          );
        }
      }

      if (b === sortedBounds.length - 1) break;
      const nextPos = sortedBounds[b + 1];
      if (nextPos <= pos) continue;

      while (tokIdx < tokens.length && tokens[tokIdx].end <= pos) {
        tokIdx++;
      }
      const tok = tokIdx < tokens.length && tokens[tokIdx].start <= pos ? tokens[tokIdx] : null;
      const cls = tok ? tok.cls : null;

      let selBg = null;
      for (const rp of remotePeers) {
        if (rp.selStart < rp.selEnd && pos >= rp.selStart && nextPos <= rp.selEnd) {
          selBg = hexToRgba(rp.color, 0.22);
          break;
        }
      }

      const sliceHtml = escapeHtml(text.slice(pos, nextPos));
      if (cls || selBg) {
        const clsAttr = cls ? ` class="${cls}"` : '';
        const styleAttr = selBg ? ` style="background:${selBg}"` : '';
        htmlParts.push(`<span${clsAttr}${styleAttr}>${sliceHtml}</span>`);
      } else {
        htmlParts.push(sliceHtml);
      }
    }

    // Extra newline keeps backdrop scrollable height matched to textarea
    htmlParts.push('\n');
    backdropEl.innerHTML = htmlParts.join('');
    syncScroll();
  }

  function updateGutter() {
    const lines = lastText.split('\n').length;
    let out = '';
    for (let i = 1; i <= lines; i++) {
      out += i + '\n';
    }
    gutterEl.textContent = out;
  }

  function updateCursorMeta() {
    const pos = textareaEl.selectionEnd || 0;
    const before = lastText.slice(0, pos);
    const lines = before.split('\n');
    const ln = lines.length;
    const col = lines[lines.length - 1].length + 1;
    cursorPosEl.textContent = `Ln ${ln}, Col ${col}`;
  }

  function updateEditorVisuals() {
    updateGutter();
    renderBackdrop();
    updateCursorMeta();
  }

  function syncScroll() {
    backdropEl.scrollTop = textareaEl.scrollTop;
    backdropEl.scrollLeft = textareaEl.scrollLeft;
    gutterEl.scrollTop = textareaEl.scrollTop;
  }

  // --- Event Listeners ---

  textareaEl.addEventListener('input', handleLocalEdit);

  textareaEl.addEventListener('scroll', syncScroll);

  ['keyup', 'mouseup', 'click', 'select'].forEach((evt) => {
    textareaEl.addEventListener(evt, () => {
      updateCursorMeta();
      scheduleCursorBroadcast();
    });
  });

  textareaEl.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if (isRunning) {
        send({ type: 'stop' });
      } else {
        send({ type: 'run' });
      }
      return;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      const indent = language === 'python' ? '    ' : '  ';
      const start = textareaEl.selectionStart;
      const end = textareaEl.selectionEnd;
      const val = textareaEl.value;
      textareaEl.value = val.slice(0, start) + indent + val.slice(end);
      textareaEl.setSelectionRange(start + indent.length, start + indent.length);
      handleLocalEdit();
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      const start = textareaEl.selectionStart;
      const end = textareaEl.selectionEnd;
      const val = textareaEl.value;
      const lineStart = val.lastIndexOf('\n', start - 1) + 1;
      const currentLine = val.slice(lineStart, start);
      const match = currentLine.match(/^[ \t]*/);
      let indent = match ? match[0] : '';
      const trimmed = currentLine.trimEnd();
      if (trimmed.endsWith('{') || trimmed.endsWith(':')) {
        indent += language === 'python' ? '    ' : '  ';
      }
      const insertion = '\n' + indent;
      textareaEl.value = val.slice(0, start) + insertion + val.slice(end);
      const nextPos = start + insertion.length;
      textareaEl.setSelectionRange(nextPos, nextPos);
      handleLocalEdit();
    }
  });

  languageSelect.addEventListener('change', () => {
    const nextLang = languageSelect.value;
    send({ type: 'language', language: nextLang });
  });

  runBtn.addEventListener('click', () => {
    if (isRunning) {
      send({ type: 'stop' });
    } else {
      send({ type: 'run' });
    }
  });

  clearOutputBtn.addEventListener('click', () => {
    send({ type: 'clear_output' });
  });

  copyLinkBtn.addEventListener('click', async () => {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
    } catch (_) {
      const tmp = document.createElement('input');
      tmp.value = url;
      document.body.appendChild(tmp);
      tmp.select();
      document.execCommand('copy');
      tmp.remove();
    }
    const prev = copyLinkBtn.textContent;
    copyLinkBtn.textContent = 'Copied!';
    setTimeout(() => {
      copyLinkBtn.textContent = prev;
    }, 1500);
  });

  function switchToNewRoom() {
    roomId = generateRoomId();
    const params = new URLSearchParams(window.location.search);
    params.set('room', roomId);
    window.history.pushState(null, '', `${window.location.pathname}?${params.toString()}`);
    connect();
  }

  newRoomBtn.addEventListener('click', switchToNewRoom);
  roomFullNewBtn.addEventListener('click', switchToNewRoom);

  window.addEventListener('popstate', () => {
    const next = resolveRoomId();
    if (next !== roomId) {
      roomId = next;
      connect();
    }
  });

  // Resizable splitter
  let dragging = false;
  splitterEl.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    splitterEl.classList.add('active');
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const rect = workspaceEl.getBoundingClientRect();
    const isStacked = window.innerWidth <= 780;
    if (isStacked) {
      const pct = ((e.clientY - rect.top) / rect.height) * 100;
      const clamped = Math.max(25, Math.min(80, pct));
      editorPaneEl.style.flex = `0 0 ${clamped}%`;
      outputPaneEl.style.flex = `1 1 ${100 - clamped}%`;
    } else {
      const pct = ((e.clientX - rect.left) / rect.width) * 100;
      const clamped = Math.max(25, Math.min(80, pct));
      editorPaneEl.style.flex = `0 0 ${clamped}%`;
      outputPaneEl.style.flex = `1 1 ${100 - clamped}%`;
    }
  });

  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    splitterEl.classList.remove('active');
  });

  // Start connection
  connect();
})();
