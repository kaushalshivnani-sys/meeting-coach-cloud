// Meeting Coach – browser side (cloud version)
// Captures your mic and the meeting sound, streams them to your server, and shows the live
// English transcript and the coach's suggestions.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const el = {};
  for (const id of ['myName', 'context', 'mode', 'modeHint', 'btnStart', 'btnStop', 'lvMic', 'lvMeet', 'lvMeetRow', 'lvWarn',
    'autoAnswer', 'autoPoints', 'sens', 'btnExport', 'btnClear', 'btnLogout', 'transcript', 'partials', 'btnPip', 'coachPanel',
    'coachCard', 'meters', 'talkMe', 'cue', 'btnAnswer', 'btnPoints', 'qLine', 'suggestion', 'genInfo', 'history',
    'login', 'loginForm', 'pw', 'remember', 'loginMsg', 'echoFilter', 'transcriptCard', 'btnLatest']) el[id] = $(id);

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function setPill(id, text, cls) { const p = $(id); p.textContent = text; p.className = 'pill' + (cls ? ' ' + cls : ''); }
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };
  const myName = () => el.myName.value.trim() || 'Me';

  // ---------------------------------------------------------------- saved settings (this browser only)
  const SETTINGS = ['myName', 'context', 'mode', 'autoAnswer', 'autoPoints', 'sens', 'echoFilter'];
  function loadSettings() {
    try {
      const s = JSON.parse(store.get('mc-settings') || '{}');
      for (const k of SETTINGS) {
        if (s[k] === undefined) continue;
        const e = el[k];
        if (e.type === 'checkbox') e.checked = s[k];
        else if (e.tagName !== 'SELECT' || [...e.options].some((o) => o.value === s[k])) e.value = s[k];
      }
    } catch { /* defaults */ }
  }
  let settingsTimer = null;
  function saveSettings() {
    const s = {};
    for (const k of SETTINGS) { const e = el[k]; s[k] = e.type === 'checkbox' ? e.checked : e.value; }
    store.set('mc-settings', JSON.stringify(s));
    clearTimeout(settingsTimer);
    settingsTimer = setTimeout(sendSettings, 400);
  }
  for (const k of SETTINGS) { el[k].addEventListener('change', saveSettings); el[k].addEventListener('input', saveSettings); }

  // ---------------------------------------------------------------- meeting apps
  const MODES = {
    'teams-app': {
      capture: 'screen', name: 'Teams app',
      hint: `After you press <b>Start listening</b>:<ol>
        <li>Click <b>Allow</b> for the microphone (first time only).</li>
        <li>In the sharing window, click the <b>Entire screen</b> tab.</li>
        <li>Click your screen, tick <b>Also share system audio</b> at the bottom, then click <b>Share</b>.</li></ol>`,
      noAudio: 'No meeting sound was shared. Press Start listening again, choose “Entire screen” and tick “Also share system audio”.',
    },
    'zoom-app': {
      capture: 'screen', name: 'Zoom app',
      hint: `After you press <b>Start listening</b>:<ol>
        <li>Click <b>Allow</b> for the microphone (first time only).</li>
        <li>In the sharing window, click the <b>Entire screen</b> tab.</li>
        <li>Click your screen, tick <b>Also share system audio</b> at the bottom, then click <b>Share</b>.</li></ol>`,
      noAudio: 'No meeting sound was shared. Press Start listening again, choose “Entire screen” and tick “Also share system audio”.',
    },
    meet: {
      capture: 'tab', name: 'Google Meet',
      hint: `Join the Meet call in <b>another tab of this same browser</b> first. Then press <b>Start listening</b>:<ol>
        <li>Click <b>Allow</b> for the microphone (first time only).</li>
        <li>In the sharing window, click the <b>Chrome tab</b> (or <b>Tab</b>) list and pick the <b>Meet</b> tab.</li>
        <li>Make sure <b>Also share tab audio</b> is switched on, then click <b>Share</b>.</li></ol>`,
      noAudio: 'No tab sound was shared. Press Start listening again, pick the Meet tab and switch on “Also share tab audio”.',
    },
    'browser-call': {
      capture: 'tab', name: 'browser call',
      hint: `Join the call in <b>another tab of this same browser</b> first. Then press <b>Start listening</b>:<ol>
        <li>Click <b>Allow</b> for the microphone (first time only).</li>
        <li>In the sharing window, click the <b>Chrome tab</b> (or <b>Tab</b>) list and pick the Teams or Zoom tab.</li>
        <li>Make sure <b>Also share tab audio</b> is switched on, then click <b>Share</b>.</li></ol>`,
      noAudio: 'No tab sound was shared. Press Start listening again, pick the call’s tab and switch on “Also share tab audio”.',
    },
    phone: {
      capture: 'none', name: 'phone',
      hint: `Put the phone on <b>speaker</b> close to the laptop. Press <b>Start listening</b> and click <b>Allow</b> for the microphone.
        On a phone call the laptop can't tell who is speaking, so press <b>Help me answer</b> when you need a suggestion.`,
    },
  };
  const currentMode = () => MODES[el.mode.value] || MODES['teams-app'];
  function showModeHint() {
    const m = currentMode();
    el.modeHint.innerHTML = m.hint;
    el.lvMeetRow.style.display = m.capture === 'none' ? 'none' : 'flex';
  }
  el.mode.addEventListener('change', showModeHint);

  // ---------------------------------------------------------------- connection to the server
  let ws = null;
  let authed = false;
  let retry = 0;
  let wantListening = false; // restart streams after a reconnect
  let memToken = null;        // keeps you signed in through short connection drops

  function connect() {
    setPill('st-server', 'Server: connecting…', 'busy');
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      retry = 0;
      const token = store.get('mc-token') || memToken;
      if (token) ws.send(JSON.stringify({ type: 'auth', token }));
      else showLogin('');
    };
    ws.onmessage = (e) => { if (typeof e.data === 'string') onServerMessage(JSON.parse(e.data)); };
    ws.onclose = () => {
      authed = false;
      el.btnStart.disabled = true;
      setPill('st-server', 'Server: reconnecting…', 'bad');
      retry += 1;
      setTimeout(connect, Math.min(10000, 1000 * retry));
    };
  }
  function sendJSON(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
  function sendSettings() {
    if (authed) sendJSON({ type: 'settings', name: el.myName.value.trim(), context: el.context.value.trim(), autoAnswer: el.autoAnswer.checked, echoFilter: el.echoFilter.checked });
  }

  function showLogin(msg) {
    el.login.hidden = false;
    el.loginMsg.textContent = msg || '';
    setTimeout(() => el.pw.focus(), 50);
  }
  el.loginForm.addEventListener('submit', (e) => {
    e.preventDefault();
    el.loginMsg.textContent = 'Signing in…';
    sendJSON({ type: 'auth', password: el.pw.value });
  });
  el.btnLogout.onclick = () => {
    if (listening) stopListening(false);
    store.del('mc-token');
    memToken = null;
    authed = false;
    el.btnStart.disabled = true;
    try { ws.close(); } catch { /* reconnects and asks for the password */ }
  };

  function onServerMessage(m) {
    switch (m.type) {
      case 'auth_ok':
        authed = true;
        el.login.hidden = true;
        el.pw.value = '';
        memToken = m.token;
        if (el.remember.checked || store.get('mc-token')) store.set('mc-token', m.token);
        setPill('st-server', 'Server: connected', 'ok');
        el.btnStart.disabled = listening;
        sendSettings();
        if (wantListening && listening) sendJSON({ type: 'start', streams: captures.map((c) => c.who) });
        break;
      case 'auth_fail':
        store.del('mc-token');
        memToken = null;
        setPill('st-server', 'Server: sign in needed', 'bad');
        showLogin(m.message);
        break;
      case 'stream':
        onStreamState(m.who, m.state);
        break;
      case 'partial':
        partials[m.who] = m.text;
        renderPartials();
        break;
      case 'final':
        delete partials[m.who];
        renderPartials();
        addLine({ who: m.who, text: m.text, t: m.t, q: m.q });
        break;
      case 'suggest_start':
        onSuggestStart(m);
        break;
      case 'suggest_delta':
        if (m.id === curSuggest.id) { curSuggest.text += m.text; el.suggestion.innerHTML = renderSuggestion(curSuggest.text); }
        break;
      case 'suggest_end':
        if (m.id === curSuggest.id) { curSuggest.done = true; el.genInfo.textContent = `Ready in ${(m.ms / 1000).toFixed(1)} s`; }
        break;
      case 'suggest_error':
        if (m.id === curSuggest.id) el.suggestion.innerHTML = `<p class="small warn-text">${esc(m.message)}</p>`;
        break;
      case 'error':
        el.lvWarn.textContent = m.message;
        break;
      case 'cost':
        showCost(m);
        break;
      case 'echo_drop':
        delete partials[m.who];
        renderPartials();
        break;
      case 'stopped':
        if (listening) stopListening(true);
        break;
      default:
        break;
    }
  }
  const STREAM_PILL = { me: 'st-me', them: 'st-them', room: 'st-me' };
  const STREAM_NAME = { me: 'Your mic', them: 'Meeting sound', room: 'Room mic' };
  function onStreamState(who, state) {
    const label = { live: 'live', reconnecting: 'reconnecting…', failed: 'failed' }[state] || state;
    setPill(STREAM_PILL[who], `${STREAM_NAME[who]}: ${label}`, state === 'live' ? 'ok' : state === 'failed' ? 'bad' : 'busy');
  }

  // ---------------------------------------------------------------- audio capture and streaming
  const STREAM_ID = { me: 0, them: 1, room: 2 };
  function levelPct(rms) {
    const db = 20 * Math.log10(rms + 1e-9);
    return Math.max(0, Math.min(100, ((db + 60) / 50) * 100));
  }
  const heard = { mic: 0, meet: 0 };
  const talk = { me: 0, them: 0 };
  let meStreak = 0;

  // Downsamples to 16 kHz, sends 100 ms chunks of 16-bit audio, and skips long silences
  // (you pay per second of audio sent). Half a second before speech is kept so first words aren't cut.
  class Sender {
    constructor(who, inRate) {
      this.who = who;
      this.id = STREAM_ID[who];
      this.ratio = inRate / 16000;
      this.pos = 0;
      this.frame = new Float32Array(320); // 20 ms
      this.fn = 0;
      this.preroll = [];
      this.open = false;
      this.quiet = 0;
      this.noise = 0.003;
      this.out = new Int16Array(1600); // 100 ms
      this.on = 0;
      this.bar = who === 'them' ? el.lvMeet : el.lvMic;
      this.heardKey = who === 'them' ? 'meet' : 'mic';
    }
    minThr() {
      if (this.who === 'them') return 0.002; // digital meeting audio: very low noise
      const s = Number(el.sens.value);
      return 0.03 * Math.pow(0.1, (s - 1) / 9);
    }
    push(input) {
      let pos = this.pos;
      while (pos < input.length) {
        const a = Math.floor(pos);
        const b = Math.max(a + 1, Math.min(input.length, Math.floor(pos + this.ratio)));
        let s = 0;
        for (let k = a; k < b; k++) s += input[k];
        this.frame[this.fn++] = s / (b - a);
        if (this.fn === this.frame.length) { this.onFrame(this.frame.slice(0)); this.fn = 0; }
        pos += this.ratio;
      }
      this.pos = pos - input.length;
    }
    onFrame(f) {
      let e = 0;
      for (let i = 0; i < f.length; i++) e += f[i] * f[i];
      const rms = Math.sqrt(e / f.length);
      this.bar.style.width = levelPct(rms) + '%';
      const thr = Math.max(this.minThr(), this.noise * 3);
      const loud = rms > thr;
      if (loud) heard[this.heardKey] = Date.now();
      if (!this.open) {
        if (!loud) this.noise = 0.97 * this.noise + 0.03 * rms;
        this.preroll.push(f);
        if (this.preroll.length > 25) this.preroll.shift(); // 0.5 s
        if (loud) {
          this.open = true;
          this.quiet = 0;
          for (const p of this.preroll) this.emit(p);
          this.preroll = [];
        }
      } else {
        this.emit(f);
        this.quiet = loud ? 0 : this.quiet + 1;
        if (this.quiet >= 75) { this.open = false; this.flush(); } // 1.5 s of quiet
      }
    }
    emit(f) {
      for (let i = 0; i < f.length; i++) {
        const v = Math.max(-1, Math.min(1, f[i]));
        this.out[this.on++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        if (this.on === this.out.length) this.flush();
      }
    }
    flush() {
      if (!this.on) return;
      if (ws && ws.readyState === 1 && authed) {
        const bytes = new Uint8Array(1 + this.on * 2);
        bytes[0] = this.id;
        bytes.set(new Uint8Array(this.out.buffer, 0, this.on * 2), 1);
        ws.send(bytes.buffer);
      }
      this.on = 0;
    }
  }

  class StreamCapture {
    constructor(stream, who) { this.stream = stream; this.who = who; }
    async start() {
      this.ctx = new AudioContext();
      await this.ctx.audioWorklet.addModule('capture-worklet.js');
      this.src = this.ctx.createMediaStreamSource(this.stream);
      this.node = new AudioWorkletNode(this.ctx, 'capture-processor');
      this.sender = new Sender(this.who, this.ctx.sampleRate);
      this.node.port.onmessage = (e) => this.sender.push(e.data);
      this.src.connect(this.node);
      this.node.connect(this.ctx.destination); // outputs silence; keeps the node running
    }
    stop() {
      try { this.sender && this.sender.flush(); } catch { /* ignore */ }
      try { this.node.disconnect(); this.src.disconnect(); } catch { /* ignore */ }
      try { this.ctx && this.ctx.close(); } catch { /* ignore */ }
      this.stream.getTracks().forEach((t) => t.stop());
    }
  }

  let captures = [];
  let listening = false;
  let listenStartedAt = 0;

  async function startListening() {
    el.btnStart.disabled = true;
    el.lvWarn.textContent = '';
    const m = currentMode();
    let mic = null;
    try {
      try {
        mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch {
        throw new Error('The microphone was blocked. Click the lock icon left of the web address, set Microphone to Allow, then press Start listening again.');
      }
      const list = [new StreamCapture(mic, m.capture === 'none' ? 'room' : 'me')];
      if (m.capture !== 'none') {
        let disp;
        try {
          disp = await navigator.mediaDevices.getDisplayMedia({
            video: { displaySurface: m.capture === 'tab' ? 'browser' : 'monitor' },
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
            systemAudio: 'include',
            selfBrowserSurface: 'exclude',
            surfaceSwitching: 'exclude',
            monitorTypeSurfaces: 'include',
          });
        } catch {
          throw new Error('Sharing was cancelled. Press Start listening again and follow the steps in the blue box.');
        }
        const aTracks = disp.getAudioTracks();
        disp.getVideoTracks().forEach((t) => t.stop()); // only the sound is used
        if (!aTracks.length) throw new Error(m.noAudio);
        aTracks[0].addEventListener('ended', () => {
          if (listening) { stopListening(); el.lvWarn.textContent = 'Meeting sound sharing was stopped, so listening stopped.'; }
        });
        list.push(new StreamCapture(new MediaStream(aTracks), 'them'));
      }
      for (const c of list) await c.start();
      captures = list;
      listening = true;
      wantListening = true;
      listenStartedAt = Date.now();
      heard.mic = 0; heard.meet = 0;
      sendSettings();
      sendJSON({ type: 'start', streams: list.map((c) => c.who) });
      el.btnStop.disabled = false;
      el.mode.disabled = true;
      el.meters.style.visibility = m.capture === 'none' ? 'hidden' : 'visible';
      setPill('st-listen', m.capture === 'none' ? 'Listening (phone on speaker)' : `Listening (you + ${m.name})`, 'ok');
      if (!lines.length) el.transcript.innerHTML = '';
    } catch (e) {
      if (mic) mic.getTracks().forEach((t) => t.stop());
      el.lvWarn.textContent = e.message || String(e);
      el.btnStart.disabled = !authed;
    }
  }
  function stopListening(fromServer) {
    captures.forEach((c) => c.stop());
    captures = [];
    listening = false;
    wantListening = false;
    if (!fromServer) sendJSON({ type: 'stop' });
    el.btnStop.disabled = true;
    el.btnStart.disabled = !authed;
    el.mode.disabled = false;
    el.lvMic.style.width = '0'; el.lvMeet.style.width = '0';
    setPill('st-listen', 'Not listening', '');
    setPill('st-me', 'Your mic: off', '');
    setPill('st-them', 'Meeting sound: off', '');
    for (const k of Object.keys(partials)) delete partials[k];
    renderPartials();
  }
  el.btnStart.onclick = startListening;
  el.btnStop.onclick = () => stopListening(false);

  // Warn if a side never produces sound (usually a sharing mistake).
  setInterval(() => {
    if (!listening) return;
    const m = currentMode();
    const running = (Date.now() - listenStartedAt) / 1000;
    let warn = '';
    if (m.capture !== 'none' && !heard.meet && running > 45) {
      warn = m.capture === 'tab'
        ? 'No sound has come from the meeting tab yet. If people are talking, press Stop, then Start again and switch on “Also share tab audio”.'
        : 'No meeting sound has come through yet. If people are talking, press Stop, then Start again and tick “Also share system audio”.';
    } else if (!heard.mic && running > 60) {
      warn = 'Your mic hasn’t picked up anything yet. Check that Windows is using the right microphone (Settings → System → Sound → Input).';
    }
    if (warn || el.lvWarn.dataset.auto) { el.lvWarn.textContent = warn; el.lvWarn.dataset.auto = warn ? '1' : ''; }
    updateMeters();
  }, 5000);

  // ---------------------------------------------------------------- transcript
  const lines = [];
  const partials = {};
  const labelFor = (who) => (who === 'me' ? myName() : who === 'them' ? 'Others' : 'Speaker');
  const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  function addLine(line) {
    // Lines from your mic are checked for echo first, so they can arrive a little late: keep time order.
    let i = lines.length;
    while (i > 0 && lines[i - 1].t > line.t) i--;
    lines.splice(i, 0, line);
    if (lines.length > 1000) lines.shift();
    if (line.who !== 'room') {
      const secs = line.text.split(/\s+/).length / 2.5; // ~150 words per minute
      talk[line.who] += secs;
      if (line.who === 'me') meStreak += secs; else meStreak = 0;
      updateMeters();
    }
    renderTranscript();
  }

  // Auto-scroll: follow new lines unless you've scrolled up to read something.
  // On wide screens the transcript box scrolls; on narrow screens the whole page does.
  const wide = () => window.matchMedia('(min-width: 1101px)').matches;
  const scroller = () => (wide() ? el.transcriptCard : document.scrollingElement);
  let follow = true;
  function onScroll() {
    const s = scroller();
    follow = s.scrollHeight - s.scrollTop - s.clientHeight < 60;
    el.btnLatest.hidden = follow;
  }
  el.transcriptCard.addEventListener('scroll', onScroll);
  window.addEventListener('scroll', () => { if (!wide()) onScroll(); });
  function keepAtBottom() {
    if (follow) { const s = scroller(); s.scrollTop = s.scrollHeight; } else el.btnLatest.hidden = false;
  }
  el.btnLatest.onclick = () => { follow = true; el.btnLatest.hidden = true; const s = scroller(); s.scrollTop = s.scrollHeight; };

  function renderTranscript() {
    el.transcript.innerHTML = lines.slice(-300).map((l) =>
      `<p class="line${l.q ? ' question' : ''}"><span class="time">${fmtTime(l.t)}</span><span class="who ${l.who}">${esc(labelFor(l.who))}</span>${esc(l.text)}</p>`).join('');
    keepAtBottom();
  }
  function renderPartials() {
    el.partials.innerHTML = Object.entries(partials).filter(([, t]) => t).map(([who, t]) =>
      `<p class="line"><span class="who ${who}">${esc(labelFor(who))}</span>${esc(t)} …</p>`).join('');
    keepAtBottom();
  }

  // ---------------------------------------------------------------- cost
  const inr = (v) => '₹' + (v < 10 ? v.toFixed(2) : v < 1000 ? v.toFixed(1) : Math.round(v).toLocaleString('en-IN'));
  function showCost(c) {
    const p = $('st-cost');
    p.textContent = `Cost: ${inr(c.meetingInr)} this meeting · ${inr(c.todayInr)} today · ${inr(c.monthInr)} this month`;
    p.title = `This meeting: ${c.speechMin.toFixed(1)} min of speech sent to Sarvam, ${c.suggestions} coach suggestions`
      + (c.echoes ? `, ${c.echoes} echo lines removed` : '')
      + `.\nEstimate only. Exact bills: Sarvam dashboard and Anthropic Console → Usage.`;
  }
  function updateMeters() {
    const total = talk.me + talk.them;
    const pct = total ? Math.round((talk.me / total) * 100) : 0;
    el.talkMe.textContent = pct;
    let cue = '';
    if (meStreak > 90) cue = `You've been talking for ~${Math.round(meStreak / 60)} min. Pause and check in.`;
    else if (total > 300 && pct > 70) cue = 'You’re doing most of the talking. Ask them a question.';
    else if (total > 300 && pct < 10) cue = 'You’ve been quiet. Consider adding a point.';
    el.cue.textContent = cue;
  }

  el.btnExport.onclick = () => {
    const txt = lines.map((l) => `[${fmtTime(l.t)}] ${labelFor(l.who)}: ${l.text}`).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain' }));
    a.download = `meeting-transcript-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  el.btnClear.onclick = () => {
    follow = true; el.btnLatest.hidden = true;
    lines.length = 0; talk.me = 0; talk.them = 0; meStreak = 0;
    renderTranscript(); updateMeters();
    el.suggestion.innerHTML = ''; el.qLine.textContent = ''; el.history.innerHTML = ''; el.genInfo.textContent = '';
    sendJSON({ type: 'clear' });
  };

  // ---------------------------------------------------------------- suggestions
  let curSuggest = { id: 0, text: '', title: '', done: false };
  function onSuggestStart(m) {
    if (curSuggest.text) pushHistory(curSuggest.title, curSuggest.text);
    const title = m.kind === 'answer' ? (m.question ? `“${m.question}”` : 'Your turn to respond') : 'Talking points';
    curSuggest = { id: m.id, text: '', title, done: false };
    el.qLine.textContent = title;
    el.suggestion.innerHTML = '<p class="muted small">Thinking…</p>';
    el.genInfo.textContent = '';
  }
  function renderSuggestion(text) {
    let html = '';
    let inList = false;
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      const isItem = /^[-*•]\s+/.test(line);
      if (!isItem && inList) { html += '</ul>'; inList = false; }
      if (/^SAY:/i.test(line)) html += `<div class="say">${esc(line.replace(/^SAY:\s*/i, ''))}</div>`;
      else if (/^POINTS:?/i.test(line)) html += '<div class="lbl">Points</div>';
      else if (/^WATCH:/i.test(line)) html += `<div class="watch">⚠ ${esc(line.replace(/^WATCH:\s*/i, ''))}</div>`;
      else if (/^ASK:/i.test(line)) html += `<div class="ask">Ask: ${esc(line.replace(/^ASK:\s*/i, ''))}</div>`;
      else if (isItem) { if (!inList) { html += '<ul>'; inList = true; } html += `<li>${esc(line.replace(/^[-*•]\s+/, ''))}</li>`; }
      else html += `<div>${esc(line)}</div>`;
    }
    if (inList) html += '</ul>';
    return html;
  }
  function pushHistory(title, text) {
    const div = document.createElement('div');
    div.className = 'hist';
    div.innerHTML = `<div class="muted">${esc(title || '')}</div>${renderSuggestion(text)}`;
    el.history.prepend(div);
    while (el.history.children.length > 15) el.history.lastChild.remove();
  }
  function askCoach(kind) {
    if (!authed) { el.suggestion.innerHTML = '<p class="muted small">Not connected to the server yet.</p>'; return; }
    if (kind === 'points') { lastPointsAt = Date.now(); lastPointsLines = lines.length; }
    sendJSON({ type: 'suggest', kind });
  }
  el.btnAnswer.onclick = () => askCoach('answer');
  el.btnPoints.onclick = () => askCoach('points');

  let lastPointsAt = 0, lastPointsLines = 0;
  setInterval(() => {
    if (listening && authed && el.autoPoints.checked && (curSuggest.done || !curSuggest.id)
        && Date.now() - lastPointsAt > 120000 && lines.length > lastPointsLines + 3) askCoach('points');
  }, 15000);

  function onKey(e) {
    if (!e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'a') { e.preventDefault(); el.btnAnswer.click(); }
    if (k === 't') { e.preventDefault(); el.btnPoints.click(); }
  }
  window.addEventListener('keydown', onKey);

  // ---------------------------------------------------------------- floating window (stays on top of Teams)
  let pipWin = null;
  el.btnPip.onclick = async () => {
    if (pipWin) { pipWin.close(); return; }
    if (!('documentPictureInPicture' in window)) { el.genInfo.textContent = 'The floating window needs a recent Chrome or Edge.'; return; }
    pipWin = await window.documentPictureInPicture.requestWindow({ width: 440, height: 400 });
    for (const sheet of document.styleSheets) {
      try {
        const st = pipWin.document.createElement('style');
        st.textContent = [...sheet.cssRules].map((r) => r.cssText).join('\n');
        pipWin.document.head.append(st);
      } catch {
        if (sheet.href) { const l = pipWin.document.createElement('link'); l.rel = 'stylesheet'; l.href = sheet.href; pipWin.document.head.append(l); }
      }
    }
    pipWin.document.body.className = 'pip';
    pipWin.document.body.append(el.coachPanel);
    pipWin.addEventListener('keydown', onKey);
    pipWin.addEventListener('pagehide', () => {
      el.coachCard.insertBefore(el.coachPanel, el.coachCard.querySelector('details'));
      pipWin = null;
    });
  };

  // ---------------------------------------------------------------- start
  loadSettings();
  showModeHint();
  connect();
})();
