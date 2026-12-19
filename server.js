// Meeting Coach – cloud server
// - Serves the web page (folder "public").
// - Receives call audio from the browser over a WebSocket.
// - Streams it to Sarvam (live speech-to-text, translated to English).
// - Detects questions and asks Claude for suggested answers, streamed back to the browser.
// Nothing is written to disk: the transcript lives in memory only while the page is connected.
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const AnthropicModule = require('@anthropic-ai/sdk');
const Anthropic = AnthropicModule.default || AnthropicModule;

// ------------------------------------------------------------------ settings (.env)
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^".*"$|^'.*'$/.test(v)) v = v.slice(1, -1);
    process.env[m[1]] = v; // the .env file is the source of truth
  }
}
loadEnv(path.join(__dirname, '.env'));

const CFG = {
  port: Number(process.env.PORT) || 8095,
  password: process.env.APP_PASSWORD || '',
  sarvamKey: process.env.SARVAM_API_KEY || '',
  anthropicKey: process.env.ANTHROPIC_API_KEY || '',
  coachModel: process.env.COACH_MODEL || 'claude-haiku-5-5',
  sarvamUrl: process.env.SARVAM_URL || 'wss://api.sarvam.ai/speech-to-text-realtime/ws',
  sarvamModel: process.env.SARVAM_MODEL || 'saaras:v4',
  sarvamLanguage: process.env.SARVAM_LANGUAGE || 'auto',
  sarvamMode: process.env.SARVAM_MODE || 'translate',
  anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL || undefined,
  maxSessionMin: Number(process.env.MAX_SESSION_MINUTES) || 180,
  // Cost estimate settings (shown on screen; your real bills are in the Sarvam and Anthropic dashboards)
  sarvamInrPerHour: Number(process.env.SARVAM_INR_PER_HOUR) || 30,
  usdInr: Number(process.env.USD_INR) || 95,
  claudeUsdPerMTokIn: Number(process.env.CLAUDE_USD_PER_MTOK_IN) || 0,
  claudeUsdPerMTokOut: Number(process.env.CLAUDE_USD_PER_MTOK_OUT) || 0,
};
// List prices per million tokens (USD); override with CLAUDE_USD_PER_MTOK_IN / _OUT in .env.
const CLAUDE_PRICES = { 'haiku-5-5': [0.10, 0.50], 'sonnet-5-5': [2, 10], 'opus-5-5': [5, 25] };
function claudePrice() {
  if (CFG.claudeUsdPerMTokIn && CFG.claudeUsdPerMTokOut) return [CFG.claudeUsdPerMTokIn, CFG.claudeUsdPerMTokOut];
  const key = Object.keys(CLAUDE_PRICES).find((k) => CFG.coachModel.includes(k));
  return key ? CLAUDE_PRICES[key] : [2, 10];
}
const missing = [];
if (!CFG.password) missing.push('APP_PASSWORD');
if (!CFG.sarvamKey) missing.push('SARVAM_API_KEY');
if (!CFG.anthropicKey) missing.push('ANTHROPIC_API_KEY');
if (missing.length) {
  console.error(`Missing in .env: ${missing.join(', ')}. Run setup.sh again or edit the .env file.`);
  process.exit(1);
}

const anthropic = new Anthropic({ apiKey: CFG.anthropicKey, authToken: null, baseURL: CFG.anthropicBaseUrl || 'https://api.anthropic.com' });
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ------------------------------------------------------------------ cost ledger
// Keeps running totals (numbers only, never meeting content) in costs.json so the month total survives restarts.
const LEDGER_FILE = path.join(__dirname, 'costs.json');
const ledger = (() => {
  try { return JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')); } catch { return {}; }
})();
const todayKey = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10); // India date
const monthKey = () => todayKey().slice(0, 7);
let ledgerDirty = false;
function addCost(inr, speechSec, suggestions) {
  for (const k of ['day:' + todayKey(), 'month:' + monthKey()]) {
    const e = ledger[k] || (ledger[k] = { inr: 0, speechSec: 0, suggestions: 0 });
    e.inr += inr; e.speechSec += speechSec; e.suggestions += suggestions;
  }
  ledgerDirty = true;
}
function ledgerTotals() {
  const d = ledger['day:' + todayKey()] || { inr: 0 };
  const m = ledger['month:' + monthKey()] || { inr: 0 };
  return { todayInr: d.inr, monthInr: m.inr };
}
setInterval(() => {
  if (!ledgerDirty) return;
  ledgerDirty = false;
  // keep the last ~90 daily entries
  const days = Object.keys(ledger).filter((k) => k.startsWith('day:')).sort();
  for (const k of days.slice(0, Math.max(0, days.length - 90))) delete ledger[k];
  fs.writeFile(LEDGER_FILE, JSON.stringify(ledger), () => {});
}, 10000);

// ------------------------------------------------------------------ login
// A token lets a browser stay signed in for 30 days without storing the password.
const TOKEN_SECRET = crypto.createHash('sha256').update('meeting-coach:' + CFG.password).digest();
function makeToken() {
  const exp = Date.now() + 30 * 24 * 3600 * 1000;
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(String(exp)).digest('hex');
  return `${exp}.${sig}`;
}
function tokenValid(token) {
  const [exp, sig] = String(token || '').split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = crypto.createHmac('sha256', TOKEN_SECRET).update(exp).digest('hex');
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
function passwordValid(pw) {
  const a = crypto.createHash('sha256').update(String(pw || '')).digest();
  const b = crypto.createHash('sha256').update(CFG.password).digest();
  return crypto.timingSafeEqual(a, b);
}
const failures = new Map(); // ip -> {count, until}
function blocked(ip) {
  const f = failures.get(ip);
  return f && f.until > Date.now();
}
function noteFailure(ip) {
  const f = failures.get(ip) || { count: 0, until: 0 };
  f.count += 1;
  if (f.count >= 5) { f.until = Date.now() + 15 * 60 * 1000; f.count = 0; }
  failures.set(ip, f);
}

// ------------------------------------------------------------------ web server
const app = express();
app.disable('x-powered-by');
app.get('/health', (req, res) => res.json({ ok: true, model: CFG.coachModel, speech: CFG.sarvamModel }));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
}));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1 << 20 });

// ------------------------------------------------------------------ question detection
function similar(a, b) { // small edit distance, for names the translation may misspell
  if (Math.abs(a.length - b.length) > 2) return false;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length] <= (a.length > 5 ? 2 : 1);
}
function looksLikeQuestion(text, name) {
  const t = text.trim().toLowerCase();
  if (!t) return false;
  if (t.includes('?')) return true;
  const n = (name || '').trim().toLowerCase();
  if (n && n.length >= 3 && t.split(/[^a-z]+/).some((w) => w && similar(w, n))) return true;
  return /^(so |and |but |okay |ok )?(what|why|how|when|where|who|which|can you|could you|would you|will you|do you|did you|are you|is there|is it|have you|shall we|should we|any (update|thoughts|comments|questions))\b/.test(t)
    || /\b(what do you think|your (view|opinion|thoughts|take|comments)|can you (explain|clarify|confirm|share|tell)|please (explain|clarify|confirm)|tell (me|us))\b/.test(t);
}

// Echo: without a headset your mic re-hears the meeting through the speakers, so the same sentence
// arrives on both streams. Compare a line from your mic with what the others said around the same time.
const words = (t) => String(t).toLowerCase().replace(/[^a-z0-9\u0900-\u097f\s]/g, ' ').split(/\s+/).filter(Boolean);
function isEcho(meText, themTexts) {
  const mw = words(meText);
  if (!mw.length) return false;
  for (const t of themTexts) {
    const tw = new Set(words(t));
    if (!tw.size) continue;
    const hit = mw.filter((w) => tw.has(w)).length;
    if (mw.length < 3 ? hit === mw.length : hit / mw.length >= 0.6) return true;
  }
  return false;
}

// ------------------------------------------------------------------ prompts
const LABEL = { me: null, them: 'Others', room: 'Speaker' };
function systemPrompt(s) {
  const name = s.name || 'Me';
  return `You are a silent, private meeting coach for ${name}. Only ${name} can see what you write; the other participants cannot.
${s.context ? `Background about ${name} and this meeting:\n${s.context}\n` : ''}Rules:
- Be brief. Everything after SAY must be natural spoken English that ${name} can read aloud in under 20 seconds.
- Base your answer on the conversation and the background only. Never invent figures, dates, prices, names or commitments. If the facts are not available, suggest an honest holding answer, for example offering to confirm and come back by a specific time.
- For difficult or pushy questions, keep ${name} calm, factual and polite, and avoid risky commitments.
- The transcript is produced live by speech recognition and machine-translated into English from a mix of English and Hindi. Expect small errors and read it sensibly; ignore obvious noise.
- Follow the requested output format exactly. No preamble.`;
}
function transcriptText(lines, name, maxChars = 6000) {
  const out = [];
  let n = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    const s = `${l.who === 'me' ? (name || 'Me') : LABEL[l.who]}: ${l.text}`;
    if (n + s.length > maxChars) break;
    out.unshift(s);
    n += s.length;
  }
  return out.join('\n') || '(nothing said yet)';
}
function userPrompt(kind, question, lines, s) {
  const name = s.name || 'Me';
  const tr = transcriptText(lines, s.name);
  if (kind === 'answer') {
    const q = question
      ? `Someone in the meeting just said: "${question}"\nSuggest how ${name} should answer.`
      : `Suggest what ${name} should say right now in response to the latest discussion.`;
    return `Live transcript (most recent last):\n${tr}\n\n${q}\n\nReply in exactly this format:
SAY: <1 to 3 sentences ${name} can say out loud now>
POINTS:
- <supporting point>
- <supporting point>
WATCH: <one short caution, e.g. what not to commit to>`;
  }
  return `Live transcript (most recent last):\n${tr}\n\nGive ${name} useful contributions for the next few minutes of this meeting.\n\nReply in exactly this format:
POINTS:
- <talking point>
- <talking point>
- <talking point>
ASK: <one good question ${name} could ask>`;
}
function friendlyError(e) {
  const status = e && e.status;
  if (status === 401) return 'The Claude API key was rejected. Check ANTHROPIC_API_KEY in the server .env file.';
  if (status === 402 || /credit balance/i.test(String(e && e.message))) return 'Your Anthropic account is out of credit. Add credit in the Anthropic Console.';
  if (status === 404) return `The coach model "${CFG.coachModel}" was not found. Check COACH_MODEL in the server .env file.`;
  if (status === 429) return 'Too many requests to Claude right now. Try again in a moment.';
  if (status === 529 || status === 503) return 'Claude is busy right now. Try again in a moment.';
  return 'Coach error: ' + ((e && e.message) || String(e)).slice(0, 200);
}

// ------------------------------------------------------------------ one live speech stream to Sarvam
const STREAM_IDS = { 0: 'me', 1: 'them', 2: 'room' };

class SarvamStream {
  constructor(session, who) {
    this.session = session;
    this.who = who;
    this.queue = [];
    this.retries = 0;
    this.closing = false;
    this.billedSeconds = 0;
    this.open();
  }
  url() {
    const q = new URLSearchParams({
      language_code: CFG.sarvamLanguage,
      model: CFG.sarvamModel,
      mode: CFG.sarvamMode,
      sample_rate: '16000',
      encoding: 'linear16',
    });
    return `${CFG.sarvamUrl}?${q}`;
  }
  open() {
    this.ready = false;
    const ws = new WebSocket(this.url(), { headers: { 'Api-Subscription-Key': CFG.sarvamKey } });
    this.ws = ws;
    ws.on('open', () => {
      if (ws !== this.ws) return;
      this.ready = true;
      this.retries = 0;
      for (const m of this.queue) ws.send(m);
      this.queue = [];
      this.session.send({ type: 'stream', who: this.who, state: 'live' });
    });
    ws.on('message', (d) => { if (ws === this.ws) this.onMessage(d); });
    ws.on('error', (e) => {
      log(`[${this.session.id}] speech ${this.who} error: ${e.message}`);
      if (/401|403/.test(e.message)) {
        this.fatal = true;
        this.session.error('The speech service rejected the API key. Check SARVAM_API_KEY in the server .env file.');
      }
    });
    ws.on('close', (code, reason) => {
      if (ws !== this.ws) return;
      this.ready = false;
      if (this.closing) return;
      const why = reason ? reason.toString() : '';
      log(`[${this.session.id}] speech ${this.who} closed ${code} ${why}`);
      if (this.fatal || code === 1003 || code === 4000) {
        if (!this.fatal) {
          this.session.error(code === 1003
            ? 'The speech service refused the connection: API key invalid, or account out of credit/quota. Check your Sarvam dashboard.'
            : `The speech service rejected a setting (${why || 'code 4000'}). Check SARVAM_* settings in the server .env file.`);
        }
        this.session.send({ type: 'stream', who: this.who, state: 'failed' });
        return;
      }
      if (this.retries >= 6) {
        this.session.error('Lost the connection to the speech service. Press Stop, then Start listening again.');
        this.session.send({ type: 'stream', who: this.who, state: 'failed' });
        return;
      }
      this.retries += 1;
      this.session.send({ type: 'stream', who: this.who, state: 'reconnecting' });
      setTimeout(() => { if (!this.closing) this.open(); }, Math.min(8000, 500 * 2 ** this.retries));
    });
  }
  onMessage(d) {
    let m;
    try { m = JSON.parse(d.toString()); } catch { return; }
    switch (m.event) {
      case 'transcript.partial':
        this.session.send({ type: 'partial', who: this.who, idx: m.utterance_idx, text: m.text || '' });
        break;
      case 'transcript.final':
        this.session.onFinal(this.who, m);
        break;
      case 'vad.speech_start':
        this.session.onSpeechStart(this.who);
        break;
      case 'session.end':
        this.billedSeconds += Number(m.audio_duration_s) || 0;
        break;
      case 'error':
        log(`[${this.session.id}] speech ${this.who} service error ${m.code}: ${m.message}`);
        if (m.is_fatal) this.session.error(`Speech service error: ${m.message || m.code}`);
        break;
      default:
        break;
    }
  }
  sendAudio(buf) {
    this.session.speechSec += buf.length / 32000; // 16 kHz x 2 bytes
    const msg = JSON.stringify({ event: 'audio_input', audio: buf.toString('base64') });
    if (this.ready && this.ws.readyState === WebSocket.OPEN) this.ws.send(msg);
    else if (this.queue.length < 50) this.queue.push(msg); // ~5 s buffer while (re)connecting
  }
  ping() {
    if (this.ready && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ event: 'ping' }));
  }
  close() {
    this.closing = true;
    const ws = this.ws;
    try { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event: 'end' })); } catch { /* ignore */ }
    setTimeout(() => { try { ws.close(); } catch { /* ignore */ } }, 2000);
  }
}

// ------------------------------------------------------------------ one browser connection
let nextId = 1;
class Session {
  constructor(ws, ip) {
    this.id = nextId++;
    this.ws = ws;
    this.ip = ip;
    this.authed = false;
    this.streams = new Map();
    this.lines = [];
    this.settings = { name: '', context: '', autoAnswer: true, echoFilter: true };
    this.held = [];        // your mic's lines waiting for the echo check
    this.recentThem = [];  // what the others said recently
    this.speechSec = 0;    // audio sent to Sarvam (all time, this connection)
    this.billedSpeechSec = 0;
    this.sess = { inr: 0, speechSec: 0, suggestions: 0, echoes: 0 };
    this.costTimer = setInterval(() => this.tickCost(), 5000);
    this.genSeq = 0;
    this.gen = null;
    this.lastAuto = 0;
    this.pendingQ = null; // {texts:[], timer}
    this.startedAt = 0;
    this.pingTimer = setInterval(() => {
      for (const s of this.streams.values()) s.ping();
      if (this.startedAt && Date.now() - this.startedAt > CFG.maxSessionMin * 60000) {
        this.error(`Listening stopped automatically after ${CFG.maxSessionMin} minutes (cost safety limit). Press Start listening to continue.`);
        this.stop();
      }
    }, 20000);
  }
  send(obj) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }
  error(message) { this.send({ type: 'error', message }); }

  handleText(raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!this.authed) {
      if (m.type !== 'auth') return;
      if (blocked(this.ip)) { this.send({ type: 'auth_fail', message: 'Too many wrong passwords. Try again in 15 minutes.' }); return; }
      if ((m.token && tokenValid(m.token)) || (m.password && passwordValid(m.password))) {
        this.authed = true;
        log(`[${this.id}] signed in from ${this.ip}`);
        this.send({ type: 'auth_ok', token: makeToken(), model: CFG.coachModel });
        this.sendCost();
      } else {
        if (m.password) noteFailure(this.ip);
        this.send({ type: 'auth_fail', message: m.password ? 'Wrong password.' : 'Please sign in.' });
      }
      return;
    }
    switch (m.type) {
      case 'settings':
        this.settings = {
          name: String(m.name || '').slice(0, 60),
          context: String(m.context || '').slice(0, 4000),
          autoAnswer: m.autoAnswer !== false,
          echoFilter: m.echoFilter !== false,
        };
        break;
      case 'start':
        this.start(Array.isArray(m.streams) ? m.streams : []);
        break;
      case 'stop':
        this.stop();
        break;
      case 'clear':
        this.lines = [];
        break;
      case 'suggest':
        if (m.kind === 'points' || m.kind === 'answer') this.suggest(m.kind, m.kind === 'answer' ? this.lastOtherText() : '');
        break;
      default:
        break;
    }
  }
  handleAudio(buf) {
    if (!this.authed || buf.length < 2) return;
    const who = STREAM_IDS[buf[0]];
    const s = who && this.streams.get(who);
    if (s) s.sendAudio(buf.subarray(1));
  }
  start(list) {
    this.stop(true);
    const wanted = list.filter((w) => ['me', 'them', 'room'].includes(w));
    for (const who of wanted) this.streams.set(who, new SarvamStream(this, who));
    this.startedAt = Date.now();
    this.sess = { inr: 0, speechSec: 0, suggestions: 0, echoes: 0 };
    this.sendCost();
    log(`[${this.id}] listening: ${wanted.join(', ')}`);
  }
  stop(quiet) {
    this.tickCost();
    for (const h of this.held) { clearTimeout(h.timer); this.processFinal('me', h.text, h.idx, h.t); }
    this.held = [];
    if (this.streams.size) {
      for (const s of this.streams.values()) s.close();
      this.streams.clear();
      log(`[${this.id}] stopped listening after ${Math.round((Date.now() - this.startedAt) / 1000)} s`);
    }
    this.startedAt = 0;
    if (!quiet) this.send({ type: 'stopped' });
  }
  onSpeechStart(who) {
    // The other side kept talking: wait for them to finish (at most 8 s) before answering.
    if (this.pendingQ && who !== 'me') {
      clearTimeout(this.pendingQ.timer);
      this.pendingQ.timer = setTimeout(() => this.firePending(), 8000);
    }
  }
  firePending() {
    if (!this.pendingQ) return;
    const question = this.pendingQ.texts.join(' ');
    this.pendingQ = null;
    if (Date.now() - this.lastAuto < 4000) return;
    this.lastAuto = Date.now();
    this.suggest('answer', question);
  }
  onFinal(who, m) {
    const text = String(m.text || '').trim();
    if (!text) return;
    const t = Date.now();
    const idx = m.utterance_idx;
    if (who === 'them') {
      this.recentThem.push({ text, t });
      this.recentThem = this.recentThem.filter((r) => t - r.t < 20000);
      // A line from your mic that is still waiting may turn out to be this same sentence.
      this.held = this.held.filter((h) => {
        if (!isEcho(h.text, [text])) return true;
        clearTimeout(h.timer);
        this.dropEcho(h.idx);
        return false;
      });
    }
    if (who === 'me' && this.settings.echoFilter && this.streams.has('them')) {
      if (isEcho(text, this.recentThem.filter((r) => t - r.t < 15000).map((r) => r.text))) { this.dropEcho(idx); return; }
      // The others' copy of a sentence can arrive a little later, so wait 3 s before showing it.
      const h = { text, idx, t };
      h.timer = setTimeout(() => {
        this.held = this.held.filter((x) => x !== h);
        this.processFinal('me', text, idx, t);
      }, 3000);
      this.held.push(h);
      return;
    }
    this.processFinal(who, text, idx, t);
  }
  dropEcho(idx) {
    this.sess.echoes += 1;
    this.send({ type: 'echo_drop', who: 'me', idx });
  }
  processFinal(who, text, idx, t) {
    const m = { utterance_idx: idx };
    const line = { who, text, t };
    this.lines.push(line);
    if (this.lines.length > 500) this.lines.splice(0, this.lines.length - 500);
    const q = who !== 'me' && looksLikeQuestion(text, this.settings.name);
    this.send({ type: 'final', who, idx: m.utterance_idx, text, t: line.t, q });

    if (who === 'me') { // you started answering: no auto suggestion needed
      if (this.pendingQ) { clearTimeout(this.pendingQ.timer); this.pendingQ = null; }
      return;
    }
    if (!this.settings.autoAnswer) return;
    if (q || this.pendingQ) {
      if (!this.pendingQ) this.pendingQ = { texts: [] };
      this.pendingQ.texts.push(text);
      clearTimeout(this.pendingQ.timer);
      this.pendingQ.timer = setTimeout(() => this.firePending(), 1200);
    }
  }
  lastOtherText() {
    const out = [];
    for (let i = this.lines.length - 1; i >= 0 && out.length < 3; i--) {
      if (this.lines[i].who === 'me') { if (out.length) break; continue; }
      out.unshift(this.lines[i].text);
    }
    return out.join(' ');
  }
  async suggest(kind, question) {
    const my = ++this.genSeq;
    if (this.gen) { try { this.gen.abort(); } catch { /* ignore */ } this.gen = null; }
    this.send({ type: 'suggest_start', id: my, kind, question });
    const t0 = Date.now();
    let stream = null;
    try {
      stream = anthropic.messages.stream({
        model: CFG.coachModel,
        max_tokens: 400,
        system: systemPrompt(this.settings),
        messages: [{ role: 'user', content: userPrompt(kind, question, this.lines, this.settings) }],
      });
      this.gen = stream;
      stream.on('text', (t) => { if (my === this.genSeq) this.send({ type: 'suggest_delta', id: my, text: t }); });
      const msg = await stream.finalMessage();
      this.addClaudeCost(msg && msg.usage);
      if (my === this.genSeq) this.send({ type: 'suggest_end', id: my, ms: Date.now() - t0 });
    } catch (e) {
      const aborted = (e && (e.name === 'APIUserAbortError' || /abort/i.test(e.message || ''))) || my !== this.genSeq;
      try { if (stream && stream.currentMessage) this.addClaudeCost(stream.currentMessage.usage); } catch { /* ignore */ } // partly-run answers are still billed
      if (!aborted) {
        log(`[${this.id}] coach error: ${e && (e.status || '')} ${e && e.message}`);
        this.send({ type: 'suggest_error', id: my, message: friendlyError(e) });
      }
    } finally {
      if (my === this.genSeq) this.gen = null;
    }
  }
  addClaudeCost(usage) {
    if (!usage) return;
    const [pin, pout] = claudePrice();
    const inTok = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    const inr = ((inTok * pin + (usage.output_tokens || 0) * pout) / 1e6) * CFG.usdInr;
    this.sess.inr += inr;
    this.sess.suggestions += 1;
    addCost(inr, 0, 1);
    this.sendCost();
  }
  tickCost() {
    const delta = this.speechSec - this.billedSpeechSec;
    if (delta <= 0) return;
    this.billedSpeechSec = this.speechSec;
    const inr = (delta / 3600) * CFG.sarvamInrPerHour;
    this.sess.inr += inr;
    this.sess.speechSec += delta;
    addCost(inr, delta, 0);
    this.sendCost();
  }
  sendCost() {
    if (!this.authed) return;
    const t = ledgerTotals();
    this.send({ type: 'cost', meetingInr: this.sess.inr, speechMin: this.sess.speechSec / 60, suggestions: this.sess.suggestions,
      echoes: this.sess.echoes, todayInr: t.todayInr, monthInr: t.monthInr, model: CFG.coachModel });
  }
  close() {
    this.tickCost();
    clearInterval(this.costTimer);
    for (const h of this.held) clearTimeout(h.timer);
    clearInterval(this.pingTimer);
    if (this.pendingQ) clearTimeout(this.pendingQ.timer);
    if (this.gen) { try { this.gen.abort(); } catch { /* ignore */ } }
    this.stop(true);
    this.lines = [];
    log(`[${this.id}] disconnected`);
  }
}

wss.on('connection', (ws, req) => {
  const ip = req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
  const session = new Session(ws, ip);
  ws.on('message', (data, isBinary) => {
    if (isBinary) session.handleAudio(Buffer.isBuffer(data) ? data : Buffer.from(data));
    else session.handleText(data.toString());
  });
  ws.on('close', () => session.close());
  ws.on('error', () => { /* closed below */ });
});

server.listen(CFG.port, () => {
  log(`Meeting Coach server running on port ${CFG.port} (coach model: ${CFG.coachModel}, speech: ${CFG.sarvamModel}/${CFG.sarvamMode}/${CFG.sarvamLanguage})`);
});
