#!/usr/bin/env node
// Apex GP multiplayer server — dependency-free Node 22 (node:http + a minimal RFC 6455 WebSocket, ws.mjs).
//
//   node server/server.mjs [--port 8787] [--host 0.0.0.0] [--game path/to/apex-gp.html] [--src path/to/src] [--quiet]
//   (tests: --qlen s,s,s --qbrk s = qualifying session / break lengths)
//
// Rooms have 6-digit join codes. The host picks the number of human places when creating the room (humanSlots, the
// room is full at that many drivers) and, in the lobby, the circuit, laps, AI racers (aiCount; humans + AI up to 20),
// weather, time of day, AI difficulty, penalty level, contact / ghosting and the mode (race or multiplayer time trial).
// Each player's car setup (front / rear wing per circuit) is sent with 'me' and stays private (never in room messages).
// Race mode: the server runs the race with the game's own logic modules (src/*.js: Race, Physics, AI, Weather — loaded
// exactly like tools/load.mjs does), i.e. lights, timing, positions, gaps, penalties, pit stops, weather and AI cars are
// authoritative here; each client drives its own car and streams it at 30 Hz (NetCore STATE), the server relays all cars
// (NetCore SNAP, 30 Hz near / 10 Hz far) and race data (RACE 5 Hz + JSON diffs + events). Time trial: every client runs
// its own solo session; the server relays the others as live ghosts, keeps the best-lap leaderboard and each player's
// best-lap ghost (download to race against it).
// Also serves the game page at / when it finds it (--game, server/public/index.html or ../apex-gp.html), plus
// /health and /status.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { acceptUpgrade, WSConn as WS } from './ws.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARG = (() => { const a = process.argv.slice(2), o = {}; for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const k = a[i].slice(2); o[k] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; } return o; })();
const PORT = +(ARG.port || process.env.PORT || 8787);
const HOST = ARG.host || process.env.HOST || '0.0.0.0';
const QUIET = !!ARG.quiet || process.env.AGP_QUIET === '1';
const log = (...a) => { if (!QUIET) console.log(new Date().toISOString().slice(11, 19), ...a); };
const now = () => performance.now();

// ---------------------------------------------------------------- game logic (same code as the browser)
const LOGIC = ['util.js', 'names.js', 'config.js', 'livery.js', 'tracks_data.js', 'track.js', 'weather.js', 'physics.js', 'damage.js', 'racecontrol.js', 'ai.js', 'race.js', 'devtools.js', 'quali.js', 'ghost.js', 'netcore.js'];
function loadLogic() {
  const bundle = path.join(HERE, 'logic.js');
  let src;
  if (!ARG.src && fs.existsSync(bundle)) src = fs.readFileSync(bundle, 'utf8');
  else {
    const dir = ARG.src || process.env.AGP_SRC || path.join(HERE, '..', 'src');
    src = LOGIC.map(f => `// ===== ${f}\n` + fs.readFileSync(path.join(dir, f), 'utf8')).join('\n;\n');
  }
  const names = ['U', 'NAMES', 'CFG', 'SURF', 'COMPOUNDS', 'TEAMS', 'Livery', 'DIFFICULTY', 'POINTS', 'TRACK_DATA', 'buildTrack', 'Weather', 'Physics', 'createCar', 'Damage', 'RaceControl', 'AI', 'Race', 'DevTools', 'Quali', 'Ghost', 'NetCore'];
  return new Function(src + '\n;return {' + names.map(n => `${n}: typeof ${n} !== 'undefined' ? ${n} : undefined`).join(',') + '};')();
}
const L = loadLogic();
const { U, NAMES, CFG, SURF, COMPOUNDS, TEAMS, DIFFICULTY, TRACK_DATA, buildTrack, Weather, Physics, Damage, RaceControl, AI, Race, DevTools, Quali, Ghost, NetCore: N } = L;   // (RaceControl: the info block's r.rc - it was never bound here, clients got no flags)
// a player's custom livery (src/livery.js): sanitised here (hex colours, name / code lengths, a known pattern), shown to
// everyone (room players, race entry list, time-trial roster / leaderboard); the car keeps its team slot (p.team)
const LV = L.Livery, cleanLivery = o => (o && LV ? LV.clean(o) : null);
const TRACK_IDS = U.trackIds(TRACK_DATA);   // the shared circuit order (util.js TRACK_ORDER: real circuits by the 2026 calendar, then the fictional)
const trackCache = {};
const getTrack = id => trackCache[id] || (trackCache[id] = buildTrack(TRACK_DATA[id]));
const STEP = 1 / CFG.physicsHz, STEPMS = 1000 / CFG.physicsHz;
const IDLE = { throttle: 0, brake: 1, steer: 0, boost: false, aeroPress: false, hold: true };
const MAX_ROOMS = +(process.env.AGP_MAX_ROOMS || 200), MAX_IN_ROOM = 20, RECONNECT_S = 60, LOAD_TIMEOUT = 15000, AFK_MS = 3000;
const AI_NEAR = 20, AI_CLOSE = 8;   // m: an AI car this close to another drives at 30 Hz / 60 Hz on the server, else 20 Hz (RaceSim.aiInput)
const QGRID_WAIT = 12000;   // qualifying over: ms the lights wait for every racer's 'loaded' (the grid built, the result read)
const EMO_TXT = new Map(N.EMOTES);   // quick emotes: key -> text (NetCore.EMOTES, the same list the page shows)
// fast relay: a human car's state goes to the drivers near it the moment it arrives (the 30 Hz snapshot carries the AI
// and far cars); --batch sends everything with the snapshots only (+0-33 ms)
const FAST = !ARG.batch;
// --perf (tests / measuring): every 5 s per race room, the update cost (ms per call, p99, max), physics steps run / dropped,
// the step cost, and what each client is sent (KB/s, messages / s)
const PERF = ARG.perf ? (sim, t, ms, k) => {
  const P = sim._perf || (sim._perf = { t0: t, n: 0, ms: 0, a: [], steps: 0, lag0: sim.lag || 0, b0: null, c0: process.cpuUsage() });
  if (!P.b0) { P.b0 = new Map(); for (const p of sim.room.players) if (p.ws) P.b0.set(p, [p.ws.bytesOut, p.ws.msgsOut]); }
  P.n++; P.ms += ms; P.a.push(ms); P.steps += k;
  if (t - P.t0 < 5000) return;
  const s = (t - P.t0) / 1000, a = P.a.sort((x, y) => x - y), kb = [], mg = [];
  for (const [p, b] of P.b0) if (p.ws) { kb.push((p.ws.bytesOut - b[0]) / 1024 / s); mg.push((p.ws.msgsOut - b[1]) / s); }
  console.log(`PERF room ${sim.room.code} ${sim.race ? sim.race.phase : sim.mode}: update ${(P.ms / P.n).toFixed(3)} ms avg, p99 ${a[Math.floor(a.length * 0.99)].toFixed(2)}, max ${a[a.length - 1].toFixed(2)}; steps ${(P.steps / s).toFixed(0)}/s, ${(P.steps ? P.ms / P.steps : 0).toFixed(3)} ms/step (incl. sends), dropped ${(sim.lag || 0) - P.lag0}; cpu ${(P.ms / s / 10).toFixed(1)} % (process ${(u => ((u.user + u.system) / 1e4 / s).toFixed(1) + ' %, sys ' + (u.system / 1e4 / s).toFixed(1))(process.cpuUsage(P.c0))} %); per client ${kb.map(x => x.toFixed(1)).join('/')} KB/s, ${mg.map(x => x.toFixed(0)).join('/')} msg/s`);
  sim._perf = null;
} : null;
if (PERF) process.on('SIGTERM', () => process.exit(0));
// --cpu-quota f (tests): a small cloud instance's CPU limit (Linux CFS: f x 100 ms of CPU per 100 ms; a process that has
// used it is frozen until it is earned back): a token bucket checked after each loop wake, message and HTTP request.
// e.g. --cpu-quota 0.1 = Render's free instance (0.1 CPU) on a core as fast as this one
const QUOTA = +ARG['cpu-quota'] > 0 ? Math.min(1, +ARG['cpu-quota']) : 0;
const quota = QUOTA ? (() => {
  const sab = new Int32Array(new SharedArrayBuffer(4)), cap = QUOTA * 100;
  let tok = cap, tL = now(), c0 = process.cpuUsage();
  return () => {
    const t = now(), u = process.cpuUsage(c0); c0 = process.cpuUsage();
    tok = Math.min(cap, tok + (t - tL) * QUOTA) - (u.user + u.system) / 1000; tL = t;
    if (tok < 0) { Atomics.wait(sab, 0, 0, -tok / QUOTA); tok = 0; tL = now(); c0 = process.cpuUsage(); }
  };
})() : null;   // (--perf: a clean exit, so node --cpu-prof writes its profile)
// tests only: --qlen 60,90,30 (s per qualifying session) / --qbrk 60 (s per break) instead of the room's lengths
const QLEN = typeof ARG.qlen === 'string' ? ARG.qlen.split(',').map(Number).filter(x => x >= 5) : null, QBRK = +ARG.qbrk > 0 ? +ARG.qbrk : null;

// ---------------------------------------------------------------- game page
function findGame() {
  for (const p of [ARG.game, path.join(HERE, 'public', 'index.html'), path.join(HERE, '..', 'apex-gp.html')]) if (p && typeof p === 'string' && fs.existsSync(p)) return p;
  return null;
}
let gameCache = null;
function gamePage() {
  const p = findGame();
  if (!p) return null;
  const st = fs.statSync(p);
  if (!gameCache || gameCache.m !== st.mtimeMs || gameCache.p !== p) {
    // mark the page as served by a multiplayer server: the lobby then defaults to this server's address
    const html = fs.readFileSync(p, 'utf8').replace('<script type="module">', '<script>window.AGP_NET_SERVED = 1;</script>\n<script type="module">');
    gameCache = { p, m: st.mtimeMs, html: Buffer.from(html) };
  }
  return gameCache.html;
}

// ---------------------------------------------------------------- players & rooms
const rooms = new Map();      // code -> Room
const byToken = new Map();    // reconnect token -> Player
let nextPid = 1;
const stats = { started: Date.now(), conns: 0, races: 0 };

function send(p, o) { if (p && p.ws && p.ws.open) p.ws.send(typeof o === 'string' ? o : JSON.stringify(o)); }
function sendAll(room, o, except) { const s = JSON.stringify(o); for (const p of room.players) if (p !== except) send(p, s); }
const connected = p => !!(p.ws && p.ws.open);

// names on screen (p.dname): two or more drivers in a room with the same typed name (case-insensitive) are numbered
// "Player 1", "Player 2", … in join order (NAMES.numbered); the 3-letter tower codes stay unique as before (PLA, PLX).
// Every client gets the server's names. In the lobby (no session running) the numbers follow the join order; while a
// race / time trial runs nobody is renamed: someone leaving keeps everyone else's number, and a newcomer (or a driver
// who changes their name) gets a number not used in the room or in that session.
const nameKey = n => String(n == null ? '' : n).trim().toLowerCase();
const dname = p => p.dname || p.name;
const numbered = (n, k) => (NAMES && NAMES.numbered ? NAMES.numbered(n, k) : k > 0 ? n + '\u00a0' + k : n);   // ("Player" + 2 -> "Player 2", a no-break space)
function numberNames(room) {
  const sim = room.sim && !room.sim.stopped ? room.sim : null, groups = new Map();
  for (const p of room.players) { const k = nameKey(p.name); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); }
  let changed = false;
  for (const [k, list] of groups) {
    if (!sim) list.forEach((p, i) => { p.nameNo = list.length > 1 ? i + 1 : 0; });
    else {
      const inSim = n => !!(sim.names && sim.names.has(nameKey(numbered(list[0].name, n)))), taken = new Set(), redo = [];
      let plain = false;
      for (const p of list) {   // (keeps the name it showed: same name typed, that number / the plain name not claimed by an earlier one)
        if (p.nameKey !== k || (p.nameNo ? taken.has(p.nameNo) : plain)) { redo.push(p); continue; }
        if (p.nameNo) taken.add(p.nameNo); else plain = true;
      }
      for (const p of redo) {
        if (list.length === 1 && !inSim(0)) { p.nameNo = 0; continue; }
        let n = plain || inSim(0) ? 2 : 1;
        while (taken.has(n) || inSim(n)) n++;
        p.nameNo = n; taken.add(n);
      }
    }
    for (const p of list) { p.nameKey = k; const d = numbered(p.name, p.nameNo); if (p.dname !== d) { p.dname = d; changed = true; } }
  }
  if (changed && sim && sim.mode === 'timetrial') { sim.roster(); sim.leaderboard(true); }
  return changed;
}
// online / away, for every client (room message: conn + away / lobby; urgent when it changes). awayOf: 1 = in the running
// session but not at the wheel (race: the AI drives their car — tab in the background, idle 3 s; time trial: tab in the
// background or no state for 3 s), 2 = went back to the lobby mid-race (the AI brings their car home), 0 = otherwise
function awayOf(room, p) {
  const sim = room.sim;
  if (!sim || sim.stopped || !connected(p) || !sim.has(p)) return 0;
  if (sim.mode === 'race') { const n = sim.byPid.get(p.id).net; return n && n.afk ? (n.lobby ? 2 : 1) : 0; }
  const e = sim.ent.get(p.id);
  return e && e.active && (e.away || (e.rep && now() - e.recvT > AFK_MS)) ? 1 : 0;
}

function newCode() {
  for (let k = 0; k < 1000; k++) { const c = String(100000 + crypto.randomInt(900000)); if (!rooms.has(c)) return c; }
  return null;
}
function freeTeam(room, want, self) {
  const taken = new Set(room.players.filter(p => p !== self).map(p => p.team));
  if (want >= 0 && want < TEAMS.length && !taken.has(want)) return want;
  for (let i = 0; i < TEAMS.length; i++) if (!taken.has(i)) return i;
  return -1;
}
function freeNumber(room, want, self) {
  const taken = new Set(room.players.filter(p => p !== self).map(p => p.number));
  if (want >= 1 && want <= 99 && !taken.has(want)) return want;
  for (let i = 2; i <= 99; i++) if (!taken.has(i)) return i;
  return 1;
}
function applyMe(room, p, me) {
  if (!me || typeof me !== 'object') return;
  if (me.name != null) { const n = N.cleanName(me.name); if (n !== p.name) { p.name = n; if (p.room === room) numberNames(room); } }
  if (me.team != null && room.phase === 'lobby') { const t = freeTeam(room, me.team | 0, p); if (t >= 0) p.team = t; }
  if (me.number != null) p.number = freeNumber(room, me.number | 0, p);
  if (me.livery !== undefined && (room.phase === 'lobby' || !(room.sim && room.sim.has(p)))) p.livery = cleanLivery(me.livery);   // (null: the team's own; fixed while in a session)
  if (me.compound != null && (N.COMP.includes(me.compound) || me.compound === 'A')) p.compound = me.compound;   // ('A' = AUTO: suitCompound at the start)
  if (me.setups != null) p.setups = N.cleanSetups(me.setups, TRACK_IDS);   // (private: only this player's own car uses it)
  if (me.ready != null) p.ready = !!me.ready;
}
function roomMsg(room, p) {
  const sim = room.sim;
  return {
    t: 'room', code: room.code, locked: !!room.locked, phase: room.phase, host: room.host ? room.host.id : null, you: p.id, settings: room.settings, tracks: TRACK_IDS,
    players: room.players.map(q => { const a = awayOf(room, q); return { id: q.id, name: dname(q), team: q.team, livery: q.livery || undefined, number: q.number, compound: q.compound, ready: q.ready, ping: q.ping | 0,
      conn: connected(q), away: a > 0, lobby: a === 2, host: q === room.host, inRace: !!(sim && sim.has(q)) }; }),   // (name: as shown, numbered when shared)
    race: sim && sim.brief ? sim.brief() : null,
  };
}
// the OPEN ROOMS list (the join screen asks for it every few seconds): host, circuit, drivers / places, phase, locked;
// rid joins an open room (a locked one also needs its code); the code itself is never listed
function roomList() {
  const o = [];
  for (const r of rooms.values()) if (r.players.length) o.push({ rid: r.rid, host: r.host ? dname(r.host) : '', track: r.settings.trackId, mode: r.settings.mode,
    n: r.players.length, cap: Math.min(MAX_IN_ROOM, r.settings.humanSlots || MAX_IN_ROOM), phase: r.phase, locked: !!r.locked });
  return o.sort((a, b) => (a.phase === 'lobby' ? 0 : 1) - (b.phase === 'lobby' ? 0 : 1) || b.n - a.n);
}
function sendRoom(room) { room.dirty = false; room.urgent = false; room.sentT = now(); for (const p of room.players) send(p, roomMsg(room, p)); }

// The room's circuit is prepared in the lobby, in small pieces with pauses between them (a 0.1-CPU host stays responsive):
// built, race control's layout, the per-circuit race / AI data (~0.5 s of CPU on a fast core the first time: ~5 s on a
// 0.1-CPU host, which START used to wait for), then 14 s of a 2-car race from the grid (the lights, the start, race
// control: the code a race runs is compiled before it, not in its first seconds; also once at boot on the first circuit).
// At once for a new room, 1.5 s after the host's last circuit change; skipped while a race runs on this server (no hitch
// for it: START then does the work, as before)
const warmed = new Set();
const raceBusy = () => { for (const r of rooms.values()) if (r.sim && !r.sim.stopped) return true; return false; };
function warmTrack(id, damage, alive) {
  if (!TRACK_DATA[id] || warmed.has(id) || raceBusy()) return;
  warmed.add(id);
  const t0 = now(), G = { track: null, cars: [], player: null, race: null, world: null, events: [], weather: null, brains: new Map(), attract: false, time: 0, input: null, settings: { mode: 'race', laps: 3 } };
  let k = 0;
  const parts = [
    () => { G.track = getTrack(id); G.weather = makeWeather({}, G.track, 1); },
    () => Race.create(G, { mode: 'race', laps: 3, difficulty: 'medium', playerTeam: 0, playerCompound: 'M', seed: 1, field: [0, 1], fieldSize: 2 }),
    () => {
      G.world = { track: G.track, cars: G.cars, race: G.race, events: G.events, weather: G.weather, assists: { tc: true, abs: true }, wearPerMetre: 0, damage: typeof Damage !== 'undefined' ? Damage.worldFor(damage || 'full') : null };
      for (const c of G.cars) { c.isPlayer = false; c.assists = { tc: true, abs: true }; G.brains.set(c, AI.create(c, DIFFICULTY.medium, 1 + c.id, G)); }
      if (G.race.awaitConfirm) Race.confirmGrid(G);
    },
  ];
  for (let n = 0; n < 28; n++) parts.push(() => {   // (14 s: grid, lights, a few seconds of racing; 0.5 s a piece)
    for (let i = 0; i < 60; i++) {
      for (const c of G.cars) { let inp = Race.controlOverride(G, c); if (!inp && (G.race.phase === 'grid' || G.race.phase === 'lights')) inp = IDLE; Physics.step(c, inp || AI.drive(G.brains.get(c), c, G, STEP), STEP, G.world); }
      Physics.collide(G.cars, STEP, G.events, G.world); Race.update(G, STEP); G.events.length = 0;
    }
  });
  const next = () => {
    if ((alive && !alive()) || raceBusy()) return;   // (the room gone / a race started meanwhile: what is done is kept)
    try { parts[k++](); } catch (e) { log(`warm ${id} failed: ${e.message}`); return; }
    if (k < parts.length) setTimeout(next, 20); else log(`circuit ${id} prepared in ${Math.round(now() - t0)} ms`);
  };
  next();
}
function warmSoon(room, ms = 1500) {
  clearTimeout(room.warmT);
  room.warmT = setTimeout(() => { if (rooms.has(room.code) && !room.sim) warmTrack(room.settings && room.settings.trackId, room.settings && room.settings.damage, () => rooms.has(room.code)); }, ms);
}
setTimeout(() => warmTrack(N.DEF.trackId), 2000);   // (boot: the default circuit and the race code)
// the room's weather seed (netcore raceSeed: the next race's weather; the lobby shows its forecast): drawn here only - at
// creation, at each race start (for the next one) and on the host's SHUFFLE ('wxshuf'); a client's settings never set it
const newWxSeed = old => { for (;;) { const w = N.wxSeedOf(crypto.randomInt(1, 2 ** 31 - 1)); if (w !== old) return w; } };
// lock = { on, code? }: a locked room is listed with a lock and joined only with its code (the host's own 6 digits, or a
// random one); an open room is joined from the list (its rid) without one. The 6-digit code always works on its own.
function createRoom(host, settings, me, lock) {
  if (rooms.size >= MAX_ROOMS) return send(host, { t: 'error', msg: 'Server is full, try again later' });
  const locked = !!(lock && typeof lock === 'object' && lock.on);
  let code = null;
  if (locked && lock.code != null && String(lock.code) !== '') {
    code = N.cleanCode(String(lock.code));
    if (code.length !== 6) return send(host, { t: 'error', code: 'hcode', msg: 'Room codes have 6 digits' });
    if (rooms.has(code)) return send(host, { t: 'error', code: 'hcode', msg: 'That code is in use: pick another one' });
  }
  code = code || newCode();
  if (!code) return send(host, { t: 'error', msg: 'No free room code' });
  const room = { code, rid: crypto.randomBytes(6).toString('hex'), locked, host, players: [], settings: N.roomSettings(Object.assign({}, settings, { wxSeed: newWxSeed() }), TRACK_IDS, 1), phase: 'lobby', sim: null, dirty: true, urgent: true, sentT: 0, created: Date.now() };
  rooms.set(code, room);
  joinRoom(room, host, me);
  warmSoon(room, 0);
  log(`room ${code} created by #${host.id} ${dname(host)}`);
}
function joinRoom(room, p, me) {
  if (room.kicked && room.kicked.has(p.token)) { send(p, { t: 'error', code: 'kicked', msg: 'The host removed you from room ' + N.fmtCode(room.code) }); return false; }   // (dev tools: kicked)
  const cap = Math.min(MAX_IN_ROOM, room.settings.humanSlots || MAX_IN_ROOM);
  if (room.players.length >= cap && !room.players.includes(p)) { send(p, { t: 'error', code: 'full', msg: `Room ${N.fmtCode(room.code)} is full: ${room.players.length} of ${cap} drivers`, cap }); return false; }
  if (p.room && p.room !== room) leaveRoom(p, 'switch');
  if (!room.players.includes(p)) { room.players.push(p); p.nameKey = null; p.nameNo = 0; p.dname = null; }   // (a newcomer here: numbered afresh)
  p.room = room; p.ready = false; p.loaded = false;
  p.team = freeTeam(room, me && me.team != null ? me.team | 0 : p.team, p);
  p.number = freeNumber(room, me && me.number != null ? me.number | 0 : p.number, p);
  applyMe(room, p, Object.assign({}, me, { team: undefined, number: undefined }));
  numberNames(room);
  if (!room.host || !room.players.includes(room.host)) room.host = p;
  room.urgent = true;
  if (room.sim && room.sim.onJoin) room.sim.onJoin(p);
  return true;
}
function leaveRoom(p, why) {
  const room = p.room;
  if (!room) return;
  room.players = room.players.filter(q => q !== p);
  p.room = null; p.carId = null;
  if (room.sim && room.sim.onLeave) room.sim.onLeave(p);
  if (room.host === p) room.host = room.players.find(connected) || room.players[0] || null;
  room.urgent = true;
  numberNames(room);   // (lobby: the others' numbers follow the join order again; mid-session nobody is renamed)
  log(`#${p.id} ${dname(p)} left room ${room.code} (${why})`);
  if (!room.players.length) { if (room.sim) room.sim.stop(); rooms.delete(room.code); log(`room ${room.code} closed`); }
}

// ---------------------------------------------------------------- race session (server-authoritative)
// the typed name -> first name(s) + surname and the 3-letter code (NAMES.split / NAMES.code: a one-word name is just that word, bold)
const makeCode = (last, first) => (NAMES && NAMES.code ? NAMES.code(last, first) : (String(last || '').replace(/[^A-Za-z]/g, '').toUpperCase() + String(first || '').replace(/[^A-Za-z]/g, '').toUpperCase() + 'XXX').slice(0, 3));
function splitName(n) {
  if (NAMES && NAMES.split) { const o = NAMES.split(n); return { first: o.first, last: o.last || 'Player' }; }
  const parts = String(n).trim().split(/\s+/); return parts.length > 1 ? { first: parts[0], last: parts.slice(1).join(' ') } : { first: '', last: parts[0] || 'Player' };
}
function makeWeather(S, track, seed) {
  const mode = S.weather || 'dry', tq = Weather && Weather.sessionTod ? Weather.sessionTod(S, track && track.id || S.trackId) : null, tod = tq ? tq.tod : ['day', 'dusk', 'night'].includes(S.timeOfDay) ? S.timeOfDay : 'day';   // ('dynamic': the circuit's own time)
  if (!Weather || !Weather.create) { const wet = { dry: 0, damp: 0.5, snow: 0.5, wet: 1 }[mode] || 0; return { wet, rain: wet >= 1 ? 1 : wet > 0 ? 0.35 : 0, timeOfDay: tod }; }
  // (a race's seed comes from the room's wxSeed: this seed is then exactly wxSeed, the lobby's forecast - netcore raceSeed)
  return Weather.create({ mode, timeOfDay: tod, track, laps: S.mode === 'timetrial' ? 0 : S.laps, seed: (seed ^ N.WX_K) >>> 0,
    custom: { start: S.weatherStart || 'dry', end: S.weatherEnd || 'wet', when: S.weatherWhen || 'mid' } });
}
const wearPerMetre = (S, track) => (S.mode === 'timetrial' || S.tyreWear === 'off' ? 0 : (S.tyreWear === 'high' ? 2 : 1) / (Math.max(S.laps, CFG.tyre.minRefLaps) * track.length));
// START TYRE AUTO ('A'): the tyre the conditions call for at the start (= Weather.startChoice: the wet / dry crossover;
// dynamic weather: Race's start call from the forecast). A picked tyre is always fitted exactly as picked.
function suitCompound(race, c) {
  const isWet = x => x === 'I' || x === 'W';
  if (race.wx && Weather.cat) return Weather.cat(c) === Weather.cat(race.wxStart) ? c : race.wxStart;
  const x = Weather && Weather.crossovers ? Weather.crossovers() : { I: 0.25, W: 0.75 }, w = race.wet || 0;
  const need = w >= x.W ? 'W' : w >= x.I ? 'I' : null;
  return need || (isWet(c) ? 'M' : c);
}

// a player's car epochs run on from session to session (and phase to phase): a STATE packet from an earlier race or
// qualifying never matches the car's epoch now. Every race started its cars at epoch 1: the last race's cool-down lap, still
// streaming behind the next race's loading screen, became the new race's car (its pose far along the track, its worn
// tyres) and the new session's states were dropped (seq from 1 again: 'older'); no report for 3 s at lights out -> the AI
// drove the car from there, and the player's car jumped to it with those tyres (2026-10-20). Epoch 0 is never used
const nextEpoch = p => (p.ep = ((p.ep | 0) % 255) + 1);

// one-car SNAP to every racer within NEAR of `car` (car: {id, x, z}; rep = its fresh state sample)
const _relay = Buffer.allocUnsafe(N.SNAP_HEAD + N.SNAP_CAR), _relayDv = new DataView(_relay.buffer, _relay.byteOffset, _relay.byteLength);
function relayNear(sim, car, rep, epoch, t, raceT) {
  let made = false;
  for (const q of sim.room.players) {
    if (!connected(q)) continue;
    const o = sim.mode === 'race' ? sim.byPid.get(q.id) : sim.ent.get(q.id);
    if (!o || o.id === car.id) continue;
    const ox = sim.mode === 'race' ? o.x : o.rep && o.rep.x, oz = sim.mode === 'race' ? o.z : o.rep && o.rep.z;
    if (ox == null) continue;
    const dx = ox - car.x, dz = oz - car.z;
    if (dx * dx + dz * dz > N.NEAR * N.NEAR) continue;
    // (whole ms: the receiver's sample time = head time - age must be exactly rep.t — a truncated head time with a
    // rounded age put half the samples 1 ms early, an 8 cm jump at 300 km/h)
    if (!made) { const T = Math.round(t); N.writeSnapHead(_relayDv, 1, 0, T, raceT); N.writeSnapCar(_relayDv, N.SNAP_HEAD, car.id, epoch, 1, T - rep.t, rep, false); made = WS.frame(_relay); }
    if (q.ws.sendFrameVolatile) q.ws.sendFrameVolatile(made); else q.ws.sendVolatile(_relay);
  }
}

class RaceSim {
  constructor(room) {
    this.room = room; this.mode = 'race';
    const S = this.S = Object.assign({}, room.settings);
    const track = this.track = getTrack(S.trackId);
    const humans = this.humans = room.players.filter(connected);
    const n = Math.min(TEAMS.length, Math.max(humans.length, N.gridSize(S, humans.length)));   // humans + the lobby's AI racers
    // the AI fill: random teams (not the next ones in order), so all 20 liveries turn up; every client gets this list
    const field = humans.map(p => p.team), rest = [];
    for (let i = 0; i < TEAMS.length; i++) if (!field.includes(i)) rest.push(i);
    for (let i = rest.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1), t = rest[i]; rest[i] = rest[j]; rest[j] = t; }
    for (let i = 0; i < rest.length && field.length < n; i++) field.push(rest[i]);
    field.sort((a, b) => a - b);
    const seed = this.seed = N.raceSeed(S.wxSeed) || crypto.randomInt(1, 2 ** 31 - 1);   // (from the room's weather seed: the lobby's forecast is this race's weather)
    // (qualifying: Quali.start reads its lengths / day from G.settings, after Race.create bound the race weather — the
    // clients build the same quali weather the same way, netcore qualiPatch)
    const G = this.G = { track, cars: [], player: null, race: null, world: null, events: [], weather: null, brains: new Map(), attract: false, time: 0, input: null,
      settings: { mode: 'race', penaltyLevel: S.penaltyLevel, penalties: S.penalties, laps: S.laps, qualiLen: S.qualiLen, qualiCustom: S.qualiCustom, qualiDay: S.qualiDay } };
    const qf = S.grid === 'qfull' && !!Quali;   // Q1 / Q2 / Q3 before the race (docs/QUALI_PLAN.md §7)
    G.weather = makeWeather(S, track, seed);
    const diffId = DIFFICULTY[S.difficulty] ? S.difficulty : 'medium';
    this.diff = DIFFICULTY[diffId];
    Race.create(G, { mode: 'race', laps: S.laps, difficulty: diffId, playerTeam: humans.length ? humans[0].team : field[0], playerCompound: 'M', tyreWear: S.tyreWear, twoCompound: S.twoCompound,
      penalties: S.penalties, penaltyLevel: S.penaltyLevel, boostMode: S.boostMode, pitExitPen: S.pitExitPen === true, investigations: S.investigations !== false, weather: S.weather, grid: qf ? 'qfull' : 'random', seed, field, fieldSize: n, raceControl: S.raceControl });
    const race = this.race = G.race;
    if (ARG['rc-pre'] && race.rc && !race.qs) race.rc.preF = 1;   // (tests only: --rc-pre, tools/rc_mp_test.mjs - the rain red flag before the start, RaceControl.preRain)
    this.brainQ = [];
    if (race.qs) {
      race.qs.mp = true;   // (no garage speed-up; humans drive in at a session's end)
      if (QLEN) race.qs.len = race.qs.len.map((x, i) => QLEN[Math.min(i, QLEN.length - 1)]);
      if (QBRK) race.qs.brk = race.qs.brk.map(() => QBRK);
    }
    G.player = null;
    const usedNum = new Set(humans.map(p => p.number)), usedCode = new Set();
    for (const car of G.cars) {
      car.isPlayer = false; car.assists = { tc: true, abs: true }; car.stability = 1;
      const p = humans.find(h => h.team === car.teamIndex);
      if (p) {
        // the names on screen from the shown name (numbered when two drivers typed the same: "Player 2" -> '' + 'Player 2'),
        // the 3-letter code from the typed one (two "Player": PLA and PLX below); fixed for the whole race
        const nm = splitName(p.name), dn = splitName(dname(p));
        car.driver = { first: dn.first, last: dn.last, code: makeCode(nm.last, nm.first), number: p.number };   // (the tower code comes from the player's name, livery or not)
        if (p.livery && LV) car.team = LV.team(p.livery);   // (same car: perf 1 = the AI's neutral pace when it drives a dropped player)
        car.code = car.driver.code; car.name = dn.last; car.number = p.number; car.firstName = dn.first; car.lastName = dn.last;
        car.net = { p, dname: dname(p), typed: nm, epoch: nextEpoch(p), auth: 'client', why: null, rep: null, prev: null, recvT: now(), afk: false, lobby: false, brain: null, bad: 0, stale: 0, n: 0, rep0: null, ex: 0, ez: 0, eh: 0 };
        car.pitManual = true;   // (Race: the player drives the pit entry road; the autopilot takes the car at the limiter line)
        car.strategy = { auto: false, stops: [], plan: '', pending: null }; car.wantPit = false; car.pitSpeedingChance = 0;
        const c = N.COMP.includes(p.compound) ? p.compound : suitCompound(race, 'M');   // (a picked tyre exactly; AUTO 'A': the one the conditions call for)
        car.tyre.compound = c; car.tyre.wear = 0; car.compoundsUsed = [c]; car.grip = COMPOUNDS[c].grip; car._startC = c;   // (_startC: the race start tyre after qualifying)
        if (CFG.setup && CFG.setup.apply) CFG.setup.apply(car, CFG.setup.forTrack(track, (p.setups && p.setups[S.trackId]) || null));   // (none saved: the engineer's)   // the player's own wings (lobby setup)
        p.carId = car.id; p.loaded = false;
      } else this.brainQ.push(car);   // (AI brains: made while the clients load, makeBrains)
    }
    // unique codes / numbers (humans keep theirs; two humans with the same code: the later one to join gets an alternative,
    // so "Player 1" is PLA and "Player 2" PLX)
    for (const p of humans) {
      const car = G.cars.find(c => c.net && c.net.p === p);
      if (!car) continue;
      if (usedCode.has(car.code)) {
        const L2 = (car.net.typed.last || '').replace(/[^A-Za-z]/g, '').toUpperCase() + 'XXX', F = ((car.net.typed.first || '').replace(/[^A-Za-z]/g, '').toUpperCase() || 'X');
        const alt = [L2.slice(0, 2) + F[0], L2[0] + L2.slice(2, 4), L2.slice(0, 2) + L2.slice(-4, -3), F.slice(0, 3)].find(c => c.length === 3 && !usedCode.has(c));
        if (alt) { car.code = alt; car.driver.code = alt; }
      }
      usedCode.add(car.code);
    }
    for (const car of G.cars) {
      if (car.net) continue;
      if (usedCode.has(car.code)) { const b = car.code.slice(0, 2); for (let k = 0; k < 26; k++) { const c = b + String.fromCharCode(65 + k); if (!usedCode.has(c)) { car.code = c; car.driver.code = c; break; } } }
      usedCode.add(car.code);
      if (usedNum.has(car.number)) { for (let k = 2; k < 100; k++) if (!usedNum.has(k)) { car.number = k; car.driver.number = k; break; } }
      usedNum.add(car.number);
    }
    G.world = { track, cars: G.cars, race, events: G.events, weather: G.weather, assists: { tc: true, abs: true }, wearPerMetre: Race.wearPerMetre ? Race.wearPerMetre(race, track) : wearPerMetre(S, track),
      grassSlip: CFG.grass ? CFG.grass.val(S.grassSlip) : undefined,   // (the room's grass slipperiness: every car, AI included)
      damage: S.mode !== 'timetrial' && typeof Damage !== 'undefined' ? Damage.worldFor(S.damage) : null };   // (contact damage: authoritative here; 'none' = off)
    this.byPid = new Map(); for (const car of G.cars) if (car.net) this.byPid.set(car.net.p.id, car);
    this.names = new Set(humans.map(p => nameKey(dname(p))));   // (numberNames: names in this race are not given to a newcomer)
    this.ghost = S.contact === 'ghost';
    this.t0 = now(); this.steps = 0; this.snapSeq = 0; this.snapT = this.t0; this.raceT = this.t0; this.infoT = this.t0; this.wxT = this.t0;
    this.phase = 'loading'; this.loadT0 = this.t0; this.sched = null; this.goSent = false; this.endT = null; this.evq = [];
    this.infoKey = new Map(); this.rKey = ''; this.results = null;
    this.q = race.qs ? { seq: -1, idx: -1, st: '', sentT: 0, resT: 0, resKey: [], chkT: 0, gridT: null, grid: null } : null;   // qualifying: what was sent
    this._st = N.newState(); this._pr = {}; this._ex = {}; this._ex2 = {}; this._stN = N.newState();
    for (const p of humans) send(p, this.setupMsg(p));
    stats.races++;
    log(`room ${room.code}: race on ${track.id}, ${S.laps} laps, ${G.cars.length} cars (${humans.length} human), ${S.contact}`);
  }
  has(p) { return this.byPid.has(p.id); }
  // the AI cars' brains (deterministic: each from its own seed, all made before the first step)
  makeBrains(n) { const q = this.brainQ; while (q.length && n-- > 0) { const car = q.shift(); this.G.brains.set(car, AI.create(car, this.diff, this.seed + car.id * 7919, this.G)); } }
  // the loop's next wake for this race (server ms): each snapshot (30 Hz: the due physics steps run, then the snapshot goes
  // out with the newest state); loading: soon
  nextT(t) { return this.stopped ? Infinity : this.phase === 'loading' ? t + 15 : this.snapT + 1000 / N.HZ.snap; }
  brief() {
    const lead = this.race.order.find(c => !(c.dnf && !c.finished)) || this.race.order[0], qs = this.race.qs, q = qs && qs.st !== 'done' ? (qs.st === 'break' ? 'BREAK' : qs.fmt.names[qs.idx]) : null;   // (q: the qualifying session running)
    return { mode: 'race', phase: this.race.phase, lap: lead ? Math.min(this.race.laps, Math.max(1, lead.lap | 0)) : 0, laps: this.race.laps, track: this.track.id, q: q || undefined };
  }
  setupMsg(p, resume) {
    const G = this.G, car = this.byPid.get(p.id);
    return {
      t: 'race', mode: 'race', seed: this.seed, settings: this.S, field: this.race.field.slice(), you: car ? car.id : -1, resume: !!resume,
      cars: G.cars.map(c => ({ id: c.id, team: c.teamIndex, pid: c.net ? c.net.p.id : null, name: c.net ? c.net.dname : null, first: c.firstName || '', last: c.lastName || c.name,
        code: c.code, number: c.number, compound: c._race && c.compoundsUsed ? c.compoundsUsed[0] : c.tyre.compound, grid: c.grid, livery: (c.net && c.net.p.livery) || undefined })),
      epoch: car && car.net ? car.net.epoch : 0, sched: this.sched, t0: this.goSent ? this.raceT0 : null,
      mySetup: car && car.setup ? { fw: car.setup.fw, rw: car.setup.rw } : null,   // (only this player's own)
      quali: this.race.qs ? { len: this.race.qs.len, brk: this.race.qs.brk, day: this.race.qs.day, key: this.race.qs.key, done: this.race.qs.st === 'done' } : null,   // (Q1 / Q2 / Q3: netcore qualiPatch)
    };
  }
  onJoin() {}
  onLeave(p) { const car = this.byPid.get(p.id); if (car && car.net) car.net.left = true; }
  stop() { this.stopped = true; }
  // ---- messages from a racing client
  // (a client's race built: the whole picture at once - race control's state too (the medical car, the safety car, the flags), not
  // only what changes from now on: a page that built its race late - a slow load, a rematch built behind the last race - kept its own
  // medical car behind the grid while the server's was round the lap or parked, user 2026-10-24. As resume: the others' keys kept)
  onLoaded(p) {
    p.loaded = true;
    if (!this.race || !this.byPid.has(p.id) || !connected(p)) return;
    const k = new Map(this.infoKey), rk = this.rKey; this.info(true, p); this.infoKey = k; this.rKey = rk;
  }
  onState(p, dv) {
    const car = this.byPid.get(p.id); if (!car) return;
    const n = car.net, s = N.readState(dv, this._st);
    if (!s) return;
    if (n.auth !== 'client' || s.epoch !== n.epoch) { n.stale++; return; }
    if (n.rep && ((s.seq - n.rep.seq) & 0xffff) >= 0x8000) return;   // older than the last one
    const t = now();
    s.t = Math.round(Math.min(t, Math.max(t - 1000, s.t)));   // a client with a bad clock estimate: keep the sample time sane (whole ms)
    const why = N.plausible(this.track, n.rep, s, n.rep ? s.t - n.rep.t : 33, this._pr);
    if (why) { n.bad++; if (n.bad % 30 === 1) log(`room ${this.room.code}: #${p.id} implausible state (${why}) x${n.bad}`); return; }
    const rep = n.rep || (n.rep = N.newState());
    if (n.n && !n.rep0) { const q = n.rep0 = n.rep0b || (n.rep0b = {}); q.x = rep.x; q.z = rep.z; q.h = rep.h; q.vx = rep.vx; q.vz = rep.vz; q.r = rep.r; q.t = rep.t; q.acc = n.acc || 0; }   // (netPose: the prediction before this report)
    const dtr = n.n ? (s.t - rep.t) / 1000 : 0;   // (speed change per s between the last two reports, for the dead reckoning)
    n.acc = dtr > 0.01 && dtr < 0.25 ? U.clamp((Math.hypot(s.vx, s.vz) - Math.hypot(rep.vx, rep.vz)) / dtr, -60, 25) : 0;
    N.copyState(s, rep); rep.s = this._pr.s; rep.idx = this._pr.idx;
    n.recvT = t; n.n++;
    if (FAST) relayNear(this, car, rep, n.epoch, t, this.race.t);
    const pc = s.pitc & 15;
    if (pc >= 1 && pc <= 5) { car.nextCompound = N.COMP[pc - 1]; car.wxStop = true; }
    const fc = (s.pitc >> 4) & 3;
    car.fwCall = fc > 2 ? 0 : fc;   // (the driver's front-wing call, Damage.pitRepair)
    if (!car.kinematic) { car.tyre.wear = U.clamp(s.wear, 0, 1); car.battery = s.bat * (car.batteryCap || CFG.energy.cap); }
  }
  onReclaim(p) { const car = this.byPid.get(p.id); if (car && car.net && car.net.afk) { car.net.afk = false; car.net.lobby = false; car.net.recvT = now(); } }
  // the player's tab went to the background / they went back to the lobby (m.lobby): the AI drives at once (not after
  // AFK_MS of a frozen car); any key back in the race reclaims it, as after a drop
  onAway(p, m) {
    const car = this.byPid.get(p.id); if (!car || !car.net) return;
    if (m && m.lobby) car.net.lobby = true;   // (awayOf: the others see them in the lobby, their car as away)
    if (!car.net.afk && (this.race.phase === 'racing' || this.race.phase === 'quali')) { car.net.afk = true; log(`room ${this.room.code}: #${p.id} ${dname(p)} away -> AI drives`); }   // (qualifying: on track the AI drives it in, a car in its garage stays)
  }
  // ---- qualifying (Quali; docs/QUALI_PLAN.md §7): GO OUT {c, fw, rw} (refused: {t: 'qgo', ok: false, why, wait}),
  // RETURN TO GARAGE (in the garage at once, locked in for the drive back: car.q.lock), READY {v} in a break, host CONTINUE
  onQ(p, m) {
    const G = this.G, race = this.race, qs = race.qs, car = this.byPid.get(p.id);
    if (!qs || race.phase !== 'quali' || qs.st === 'done' || this.phase !== 'run') return;
    if (m.t === 'qcont') { if (this.room.host === p && qs.st === 'break') { Quali.cont(G); log(`room ${this.room.code}: host continued the break`); } return; }
    if (!car || !car.net) return;
    if (m.t === 'qready') { if (qs.st === 'break' && car.qOut < 0) { Quali.ready(G, p.id, m.v !== false); this.qReadyCheck(); } return; }
    if (m.t === 'qgo') {
      car.net.afk = false; car.net.lobby = false;   // (at the wheel)
      const sel = { compound: N.COMP.includes(m.c) ? m.c : undefined, fw: m.fw != null ? +m.fw : undefined, rw: m.rw != null ? +m.rw : undefined };
      if (!(sel.fw >= 1 && sel.fw <= 11)) delete sel.fw; if (!(sel.rw >= 1 && sel.rw <= 11)) delete sel.rw;
      const r = Quali.goOut(G, car, sel);
      if (!r.ok) send(p, { t: 'qgo', ok: false, why: r.why, wait: r.wait != null ? Math.round(r.wait * 10) / 10 : undefined });   // (the race starts on the last wings)
      return;
    }
    if (m.t === 'qret') { const r = Quali.returnToGarage(G, car); if (r && r.ok) { car.wantPit = false; this.qSend(); } }
  }
  // a break ends when every human still in qualifying and online (not back in the lobby) is READY
  qReadyCheck() {
    const qs = this.race.qs;
    if (!qs || qs.st !== 'break') return;
    const want = this.G.cars.filter(c => c.net && c.qOut < 0 && this.online(c));
    if (want.length && want.every(c => qs.ready[c.net.p.id])) { Quali.cont(this.G); log(`room ${this.room.code}: everyone ready, next session`); }
  }
  online(car) { const n = car.net; return !!n && connected(n.p) && n.p.room === this.room && !n.left && !n.lobby; }
  // reset ghost (rewind agent; Physics.ghost*): the player reset to the track -> a ghost for everyone until up to speed
  // (contact skipped in Physics.collide, never judged, AI cars drive through it); 'rg' {id, on} tells every client
  onReset(p) {
    const car = this.byPid.get(p.id);
    if (!car || car.kinematic || car.finished || this.race.phase !== 'racing') return;
    if (!car.ghosted) sendAll(this.room, { t: 'rg', id: car.id, on: 1 });
    Physics.ghostStart(car);
  }
  // tyre choice made in the pit lane (after the limiter line the server drives: no STATE packets carry it then)
  // contact damage: a client's own wall hit (its car's physics runs there); judged here: the car is client-driven, racing / qualifying,
  // next to a wall, the numbers plausible; at most 8 per message, ~20 a second
  onWallHit(p, m) {
    const car = this.byPid.get(p.id), w = this.G.world, race = this.race;
    if (!car || !w || !w.damage || !car.net || car.net.auth !== 'client' || (race.phase !== 'racing' && race.phase !== 'quali') || !Array.isArray(m.h)) return;   // (qualifying too, HANDOFF "Damage in qualifying")
    const n = car.net, tNow = now();
    if (tNow - (n.whT || 0) > 1000) { n.whT = tNow; n.whN = 0; }
    const T = this.track, i = car.idx >= 0 ? car.idx : T.idxAt(car.s), cor = T.corridor(car.s, car.d, { min: 0, max: 0, pit: false });
    if (Math.min(cor.max - car.d, car.d - cor.min) > 3.5) return;   // (not near a wall)
    for (const h of m.h.slice(0, 8)) {
      if (!Array.isArray(h) || h.length < 6 || !h.every(x => typeof x === 'number' && isFinite(x)) || n.whN++ > 20) continue;
      const [lx, lz, nlx, nlz, vn, vt] = h;
      if (Math.abs(lx) > 3.2 || Math.abs(lz) > 1.4 || !(vn > 0) || vn > Math.max(5, (car.speed || 0) * 1.3 + 5) || Math.abs(vt) > 110) continue;
      Damage.hit(car, lx, lz, nlx, nlz, vn, vt, w, 'wall', null);
    }
  }
  onBarHit(p, m) {   // (race control, phase 6: a client's car pushed a tyre wall / TecPro / armco back; RaceControl.barHit judges it)
    const car = this.byPid.get(p.id), n = car && car.net, race = this.race;
    if (!car || !n || n.auth !== 'client' || !race || (race.phase !== 'racing' && race.phase !== 'quali') || !Array.isArray(m.h)) return;
    const tNow = now();
    if (tNow - (n.bhT || 0) > 1000) { n.bhT = tNow; n.bhN = 0; }
    for (const h of m.h.slice(0, 8)) if (n.bhN++ < 40) RaceControl.barHit(this.G, car, h);
  }
  // the pause menu's RETIRE (a client's own car, racing): DNF, the car pulls over (retired.pull, dnf 2 in the race packet: the client drives it
  // off, race control on: the server from now on); the race goes on for the others and the client watches it to the results
  onRetire(p) {
    const car = this.byPid.get(p.id), race = this.race;
    if (!car || !car.net || !race || race.phase !== 'racing' || race.qs || this.phase !== 'run' || car.dnf || car.finished || car.kinematic || car.inPitLane
      || (car._race && car._race.pit) || (race.rc && race.rc.on && race.rc.rf)) return;
    Race.retire(this.G, race, car, 'Retired');
    if (car.retired) car.retired.pull = 1;
    log(`room ${this.room.code}: #${p.id} ${dname(p)} retired`);
  }
  // (user 2026-11-10) the red flag: the restart's wings for the player's own car (clamped, fitted on the grid: RaceControl
  // chooseWings / Race rfGrid); the accepted wings go back to that player only ('rfw': private, the client fits them too)
  onRfw(p, m) {
    const car = this.byPid.get(p.id);
    if (!car || !m || typeof RaceControl === 'undefined' || !RaceControl.chooseWings) return;
    const w = RaceControl.chooseWings(this.G, car, m.fw, m.rw);
    send(p, w ? { t: 'rfw', ok: true, fw: w.fw, rw: w.rw } : { t: 'rfw', ok: false });
  }
  onRft(p, m) { const car = this.byPid.get(p.id); if (car && N.COMP.includes(m.c) && typeof RaceControl !== 'undefined') RaceControl.chooseTyre(this.G, car, m.c); }   // (the red flag: the restart's tyres)
  onRcx(p, m) {   // (tests only: node server.mjs --rc-test, tools/rc_mp_test.mjs) race control on demand: m.cfg the switches, m.n AI cars (<= 3) retired where they are
    const race = this.race, G = this.G;
    if (!ARG['rc-test'] || !race || !race.rc || !race.rc.on || race.phase !== 'racing' || typeof RaceControl === 'undefined') return;
    if (m.cfg && typeof m.cfg === 'object') race.rc.cfg = RaceControl.clean(m.cfg);
    const T = G.track, onT = c => { const i = T.idxAt(c.s); return Math.abs(c.d || 0) < T.halfW[i] - 2 ? 0 : 1; };   // (well on the asphalt first: it stops on the track)
    const L = G.cars.filter(c => !c.net && !c.dnf && !c.finished && !c.inPitLane && !(c._race && c._race.pit)).sort((a, b) => onT(a) - onT(b));
    for (const c of L.slice(0, Math.min(3, m.n | 0))) Race.retire(G, race, c, 'Engine');
  }
  // (tests only: node server.mjs --rules-test, tools/mp_rules_test.mjs) the room rules as this race applies them (N.rulesOf), the
  // seed / field, and the plans they make from the race seed: race control's mechanical failures, the AI's own crashes
  onRulesQ(p) {
    const G = this.G, race = this.race, tmp = race.rc ? { cfg: race.rc.cfg } : null;
    if (tmp && RaceControl.hzPlan) RaceControl.hzPlan(G, race, tmp);
    const mk = AI._mk && AI._mk.plan ? AI._mk.plan(G, race) : null;
    send(p, { t: 'rulesq', d: N.rulesOf(G), seed: this.seed, field: race.field.slice(), laps: race.laps, hz: tmp ? tmp.hz : null,
      mk: mk ? { on: mk.on, lv: mk.lv || 0, avoid: !!mk.avoid, lam: mk.lam, ev: mk.ev.map(e => [e.c, Math.round(e.d)]) } : null, cars: G.cars.map(c => ({ id: c.id, team: c.teamIndex, human: !!c.net, wear: c.tyre.wear, c: c.tyre.compound, dist: c.raceDist || 0, pit: !!(c.inPitLane || c.dnf || (c._race && c._race.pit)) })) });
  }
  // human's car: its client does the own-car part (loc). Battery / repair / yellow without a car: the host's own car
  onDev(p, m) {
    const G = this.G, race = this.race, op = m.op, O = DevTools && DevTools.OPS[op];
    if (!O || O[3] || op === 'kick') return send(p, { t: 'devr', op, why: 'not a tool' });
    let car = m.id != null && m.id >= 0 ? G.cars.find(c => c.id === (m.id | 0)) || null : null;
    if (m.id != null && m.id >= 0 && !car) return send(p, { t: 'devr', op, why: 'no such car' });
    if (!car && (O[2] === 1 || op === 'yel')) car = this.byPid.get(p.id) || null;
    const r = DevTools.apply(G, op, car, { who: 'Host', srv: true });
    if (!r.ok) return send(p, { t: 'devr', op, why: r.why });
    if (op === 'last') this.rKey = '';   // (the race block with the new lap count goes out now)
    const W = op === 'wx' ? (race.phase === 'quali' && race.qs && race.qs.W) || race.wx || G.weather : null;
    sendAll(this.room, { t: 'devn', op, id: car ? car.id : -1, txt: r.txt, loc: r.loc || undefined, k: r.k });
    if (W) sendAll(this.room, { t: 'wx', x: W.x || 0, wet: W.wet, rain: W.rain, trend: W.trend || 0 });
    log(`room ${this.room.code}: dev ${op}${car ? ' #' + car.id : ''} (host #${p.id})`);
  }
  onPgo(p) { const car = this.byPid.get(p.id); if (car && car.pitHold) car.pitGo = true; }   // (held in the box for traffic: the player goes anyway, Race releaseStep)
  onPitc(p, m) { const car = this.byPid.get(p.id); if (car && N.COMP.includes(m.c)) { car.nextCompound = m.c; car.wxStop = true; } }
  onPitw(p, m) { const car = this.byPid.get(p.id); if (car && (m.w === 0 || m.w === 1 || m.w === 2)) car.fwCall = m.w; }   // (the front-wing call changed in the lane)
  // ---- control hand-over (epochs): the client ignores / the server rejects everything from an older epoch
  ctl(car, stT) {   // stT: the time of the car's state (its last physics step) when handing it back
    const n = car.net, msg = { t: 'ctl', id: car.id, epoch: n.epoch, auth: n.auth, why: n.why };
    if (stT != null) msg.st = { t: stT, x: car.x, z: car.z, h: car.h, vx: car.vx, vz: car.vz, r: car.r || 0, gear: car.gear, rpm: car.rpm, battery: car.battery, batteryCap: car.batteryCap,
      compound: car.tyre.compound, wear: car.tyre.wear, aeroLock: !!car.aeroLock, s: car.s, d: car.d };
    send(n.p, msg);
  }
  netPose(car, n, tNow, dt) {
    const race = this.race, track = this.track;
    if (n.rep) {
      // (pre: on the grid. A report from after this step - the steps run in batches - is not where the car was then: a car
      // that left at lights out would be a jump start on a step still before it. Qualifying: placed at the step's time like
      // in the race - it took the newest report as it was, the batches would put up to 33 ms of noise in the laps)
      const r = n.rep, pre = race.phase === 'grid' || race.phase === 'lights' || !!(race.rc && race.rc.rf === 3);   // (rf 3: a red flag's standing restart, on the grid)
      if (pre && r.t > tNow + 1) return;
      // (dead reckoning as the clients do it: N.MAX_EXTRAP, the speed change between the last two reports carried on)
      // (e < 0: a report newer than this step - the steps run in batches at each snapshot, up to 33 ms after their time -
      // moved back along its arc to the step's time)
      const e = pre ? 0 : U.clamp((tNow - r.t) / 1000, -0.05, N.MAX_EXTRAP), x = N.extrap(r.x, r.z, r.h, r.vx, r.vz, r.r, e, this._ex, n.acc || 0);
      // a new report moves the extrapolated pose by the old one's prediction error: that change is blended out (~60 ms)
      // instead of a hop at every packet (AI cars alongside collide with / race against this pose; penalties judge it)
      if (n.rep0) {
        const q = n.rep0, y = N.extrap(q.x, q.z, q.h, q.vx, q.vz, q.r, pre ? 0 : U.clamp((tNow - q.t) / 1000, -0.05, N.MAX_EXTRAP), this._ex2, q.acc || 0);
        n.ex += y.x - x.x; n.ez += y.z - x.z; n.eh += U.wrapAngle(y.h - x.h); n.rep0 = null;
        if (n.ex * n.ex + n.ez * n.ez > 16 || Math.abs(n.eh) > 0.5 || r.reset) n.ex = n.ez = n.eh = 0;   // (a reset to the track: no blend)
      }
      const k = Math.exp(-dt / 0.06); n.ex *= k; n.ez *= k; n.eh *= k;
      car.x = x.x + n.ex; car.z = x.z + n.ez; car.h = U.wrapAngle(x.h + n.eh); car.vx = x.vx; car.vz = x.vz; car.r = r.r;
      car.throttle = r.throttle; car.brake = r.brake; car.steer = r.steer; car.gear = r.gear; car.rpm = r.rpm; car.aeroT = r.aeroT;
      car.aero = r.straight ? 'straight' : 'corner'; car.boosting = r.boosting; car.harvesting = r.harvesting; car.onKerb = r.onKerb; car.reverse = r.reverse;
      if (pre && Math.hypot(car.vx, car.vz) < 0.05) { car.vx = 0; car.vz = 0; }
    } else { car.x += car.vx * dt; car.z += car.vz * dt; }   // just handed back: dead reckoning until the client's first report
    const p = track.project(car.x, car.z, car.idx, this._pr, true, car.d > 2500 || car.d < -2500);   // (with the pit roads, as Physics: Race's pit lane path on a road is in road coordinates - QUEUE 9, Monaco's garage road)
    car.s = p.s; car.d = p.d; car.idx = p.idx; car.lv = track.lvl ? track.lvl[p.idx] : 0;   // (a crossing's level: Physics.lvX)
    const ch = Math.cos(car.h), sh = Math.sin(car.h);
    car.speed = Math.hypot(car.vx, car.vz); car.vLong = car.vx * ch + car.vz * sh; car.vLat = -car.vx * sh + car.vz * ch;
    car.surface = track.surface(car.s, car.d);
    car.offTrack = car.surface === SURF.GRASS || car.surface === SURF.GRAVEL || car.surface === SURF.RUNOFF;
    if ((race.phase === 'racing' || race.phase === 'quali') && !n.afk && tNow - n.recvT > AFK_MS) { n.afk = true; log(`room ${this.room.code}: #${n.p.id} ${n.dname} idle -> AI drives`); }
  }
  // One physics step (120 Hz: every car's physics, the human cars' reported poses, contact). The control - the autopilots'
  // inputs (held for the pair's second step, a one-shot aero press dropped) and Race.update (timing, race control, the SC,
  // penalties: crossing times are interpolated) - runs every second step (60 Hz); the AI's driving (aiInput) at 60 Hz
  // with another car within AI_CLOSE m, 30 Hz within AI_NEAR m, else 20 Hz (staggered by car id; its last input held), its
  // dt the time since its last call. Deterministic: the rate follows the race state only
  // (2026-10-20: was 60 Hz within 20 m, else 30 Hz, and every 30 Hz call was given half its dt - k - _aiK >= 4 counted as
  // 'fresh': the AI's own clocks ran slow and the multiplayer AI was ~0.6 % a lap quicker than single player's 120 Hz AI.
  // Node, the server's stepping, 10 AI cars: 4 tracks x 2 seeds x 3 laps, 120 Hz 97.371 s avg best / 295.22 s winner,
  // old 96.761 / 293.68, now 97.418 / 295.28; 6 tracks x 3 seeds x 2 laps contacts 12 (old rate, right dt) -> 5; AI.drive
  // calls -30 %)
  heldInput(car, inp, k) {
    const h = car._hin || (car._hin = { throttle: 0, brake: 0, steer: 0, boost: false, aeroPress: false, hold: false, kb: undefined, reverse: false });
    h.throttle = inp.throttle || 0; h.brake = inp.brake || 0; h.steer = inp.steer || 0; h.boost = !!inp.boost; h.aeroPress = !!inp.aeroPress;
    h.hold = !!inp.hold; h.kb = inp.kb; h.reverse = !!inp.reverse; car._hinS = k;
    return inp;
  }
  heldNext(car, k) { const h = car._hin; if (!h || car._hinS !== k - 1) return null; h.aeroPress = false; return h; }
  // the AI's input for control step k: a fresh one when due (its 20 Hz turn, its 30 Hz turn with a car near, every control
  // step with one close, nothing held / a gap: after the pit lane, a hand-over), else its last
  aiInput(car, brain, k) {
    const cars = this.G.cars, q = (k >> 1) + car.id;
    const fresh = car._aiK == null || k < car._aiK || k - car._aiK > 6 || !car._ain;   // (k < _aiK: the steps restarted, at the lights)
    let due = fresh || q % 3 === 0;
    if (!due) {
      let m = 0;
      for (let j = 0; j < cars.length; j++) { const o = cars[j]; if (o === car) continue; const dx = o.x - car.x, dz = o.z - car.z, d2 = dx * dx + dz * dz; if (d2 < AI_CLOSE * AI_CLOSE) { m = 2; break; } if (d2 < AI_NEAR * AI_NEAR) m = 1; }
      due = m === 2 || (m === 1 && q % 2 === 0);
    }
    if (!due) { const h = car._ain; h.aeroPress = false; return h; }
    const inp = AI.drive(brain, car, this.G, (fresh ? 2 : k - car._aiK) * STEP);
    car._aiK = k;
    const h = car._ain || (car._ain = {});
    h.throttle = inp.throttle || 0; h.brake = inp.brake || 0; h.steer = inp.steer || 0; h.boost = !!inp.boost; h.aeroPress = !!inp.aeroPress; h.hold = !!inp.hold; h.kb = inp.kb; h.reverse = !!inp.reverse;
    return inp;
  }
  step(tNow) {
    const G = this.G, race = this.race, dt = STEP, cars = G.cars, pre = race.phase === 'grid' || race.phase === 'lights', gm = Physics.ghostAny(cars);   // (gm: reset ghosts, the AI drives through them)
    const k = this.steps, ctl = (k & 1) === 1;   // (control steps: odd; Race.update after the even ones)
    for (let i = 0; i < cars.length; i++) {
      const car = cars[i], n = car.net;
      if (n) {
        const on = connected(n.p) && n.p.room === this.room && !n.left;
        // (race control on: a retired car stays where it stopped and its job moves it - the server has it from then on, 'rc')
        // (a red flag: the server has every car until it stands on its restart grid slot - the AI drives it in, race control lines it
        // up; at rf 3 the player has it back before the lights, as at the start: a jump start is judged on it, user 2026-11-10)
        const want = race.rc && race.rc.on && race.rc.rf && race.rc.rf !== 3 && !car.dnf ? 'rc' : car.dnf && car.retired && race.rc && race.rc.on ? 'rc' : car.kinematic ? 'pit' : !on || n.afk ? 'ai' : null;
        if (want && n.auth === 'client') { n.auth = 'server'; n.why = want; n.epoch = nextEpoch(n.p); this.ctl(car); }
        else if (want && n.why !== want) { n.why = want; this.ctl(car); }
        else if (!want && n.auth === 'server') { n.auth = 'client'; n.why = null; n.epoch = nextEpoch(n.p); n.rep = null; n.rep0 = null; n.ex = n.ez = n.eh = 0; n.n = 0; n.recvT = tNow; if (race.qs) car.wantPit = false; this.ctl(car, tNow - STEPMS); }
        if (n.auth === 'client') { this.netPose(car, n, tNow, dt); continue; }
        if (car.kinematic) continue;
        if (race.phase === 'quali' && race.qs) car.wantPit = true;   // (qualifying: away / offline on track -> the AI drives it to its garage)
        let inp = ctl ? null : this.heldNext(car, k);
        if (!inp) {
          inp = Race.controlOverride(G, car);
          if (!inp && pre) inp = IDLE;
          if (!inp) { if (!n.brain) { n.brain = AI.create(car, this.diff, this.seed + car.id * 131, G); car._aiK = null; } if (gm) Physics.ghostMask(cars, true, car); inp = this.aiInput(car, n.brain, k); if (gm) Physics.ghostMask(cars, false); }
          this.heldInput(car, inp, k);
        }
        Physics.step(car, inp, dt, G.world);
        continue;
      }
      let inp = ctl ? null : this.heldNext(car, k);
      if (!inp) {
        inp = Race.controlOverride(G, car);
        if (!inp && pre && !(race.releaseEarly && race.releaseEarly.has(car))) inp = IDLE;
        if (!inp) { const b = G.brains.get(car); if (gm) Physics.ghostMask(cars, true, car); inp = b ? this.aiInput(car, b, k) : IDLE; if (gm) Physics.ghostMask(cars, false); }
        this.heldInput(car, inp, k);
      }
      Physics.step(car, inp, dt, G.world);
    }
    // ghosting: human cars touch nobody (AI cars still race each other); contact: everyone collides
    if (this.ghost) for (const c of cars) if (c.net && !c.kinematic) { c._gk = true; c.kinematic = true; }
    Physics.collide(cars, dt, G.events, G.world);
    if (this.ghost) for (const c of cars) if (c._gk) { c._gk = false; c.kinematic = false; }
    if (gm) for (const c of cars) if (c.ghosted && !Physics.ghostStep(c, cars, this.track, dt)) sendAll(this.room, { t: 'rg', id: c.id, on: 0 });   // (reset ghost over)
    const wasRacing = race.phase === 'racing';
    if (!ctl) {
      Race.update(G, 2 * dt); this.ruT = tNow;   // (ruT: the time of race control's vehicles in the snapshots)
      if (this.q) this.qStep(tNow);   // (qualifying: nobody left in it -> the rest simulated; everyone READY in a break)
    }
    G.time += dt;
    if (!wasRacing && race.phase === 'racing' && !this.goSent) {   // lights out: the race clock's zero on the server clock
      this.goSent = true; this.raceT0 = tNow - race.t * 1000;
      sendAll(this.room, { t: 'go', t0: this.raceT0 });
    }
    if (ctl) return;   // (the pair's first step: its events - contacts, damage - wait for Race.update, which judges them)
    for (let i = 0; i < G.events.length; i++) {
      const ev = G.events[i];
      if (ev.type === 'raceEnd') this.onRaceEnd(tNow);
      if (this.q && ev.type[0] === 'q') this.qEvent(ev, tNow);
      const o = N.packEvent(ev);
      if (o) this.evq.push(o);
    }
    G.events.length = 0;
  }
  // the lights: step k runs at t0 + k * STEPMS, so Race's phase clock matches this schedule (after loading, or once the
  // grid after qualifying is loaded)
  startLights(t) {
    const race = this.race, R = CFG.race, g = t;
    if (race.awaitConfirm) Race.confirmGrid(this.G);
    this.t0 = t; this.steps = 0;
    this.sched = { grid: g, lights: [0, 1, 2, 3, 4].map(k => g + (R.lightsDelay + k * R.lightsInterval) * 1000), out: g + (R.lightsDelay + 4 * R.lightsInterval + race.holdT) * 1000 };
    for (const car of this.G.cars) if (car.net) car.net.recvT = t;
    sendAll(this.room, { t: 'sched', sched: this.sched });
    this.room.phase = 'race'; this.room.urgent = true;
  }
  // ---- qualifying (Quali runs in Race.update; clients mirror it: 'qs' state + clock stamp, 'qres' session rows,
  // 'qgrid' the grid; car fields in 'info')
  qStep(tNow) {
    const G = this.G, race = this.race, qs = race.qs;
    if (race.phase !== 'quali' || !qs || qs.st === 'done' || race.awaitConfirm || tNow - this.q.chkT < 100) return;
    this.q.chkT = tNow;
    if (!Quali.humansIn(G, c => this.online(c))) {   // every online human knocked out / gone: the rest at once (events sim: true)
      log(`room ${this.room.code}: no human left in ${qs.st === 'break' ? 'qualifying' : qs.fmt.names[qs.idx]}, the rest simulated`);
      Quali.simulateRest(G);
      return;
    }
    if (qs.st === 'break') this.qReadyCheck();
  }
  qEvent(ev, tNow) {
    const G = this.G, car = ev.car;
    if (ev.type === 'qEnd') { this.qSendRes(ev.idx, true); this.qSend(); }
    else if (ev.type === 'qBest') this.qSendRes(this.race.qs.idx);   // (a new time on every client's board at once; laps counted: qTick)
    else if (ev.type === 'qElim' && car && car.net && car.q && car.q.st !== 'garage' && car.q.st !== 'parked') Quali.returnToGarage(G, car);   // (knocked out: a spectator, the car in its garage)
    else if (ev.type === 'qDone') {
      for (const c of G.cars) { if (c.net) c.net.brain = null; else G.brains.set(c, AI.create(c, this.diff, this.seed + c.id * 7919, G)); }   // (race brains: launch from the grid)
      for (const p of this.humans) p.loaded = false;
      this.qSend();
      const qs = this.race.qs, r3 = v => (v == null ? null : Math.round(v * 1000) / 1000);
      this.q.grid = { t: 'qgrid', cars: G.cars.map(c => ({ id: c.id, grid: c.grid, compound: c.tyre.compound })), pen: qs.pen, warn: qs.warn, imp: qs.imp,
        final: (qs.final || []).map(r => ({ id: r.id, pos: r.pos, grid: r.grid, q: r.q.map(r3), pen: r.pen, why: r.why })) };
      sendAll(this.room, this.q.grid);
      // a human still driving (the in-lap) is on the grid now: a new epoch and the grid pose (after the grid message, so the
      // client has placed its car there itself), else its in-lap states - in flight, or sent until its client has the
      // grid - were this car's pose on the grid and every grid state after them a 'jump' (refused): the AI took the car
      // at lights out from the in-lap pose, with the qualifying tyres' wear (2026-10-20)
      for (const c of G.cars) { const n = c.net; if (!n || n.auth !== 'client') continue; n.epoch = nextEpoch(n.p); n.rep = n.rep0 = null; n.ex = n.ez = n.eh = 0; n.n = 0; n.recvT = tNow; this.ctl(c, tNow); }
      this.q.gridT = tNow;
      log(`room ${this.room.code}: qualifying over, pole ${G.race.order[0] ? G.race.order[0].code : '?'}`);
    }
  }
  qMsg() {
    const qs = this.race.qs, m = Quali.stateMsg(this.G);
    return { t: 'qs', i: m.i, st: m.st, qt: m.t, clock: m.clock, ts: Math.round((this.ruT != null ? this.ruT : this.t0 + this.steps * STEPMS) * 10) / 10, flagAt: m.flagAt, g: m.g, f: m.f, inS: m.inS, out: m.out,
      ready: m.ready, pen: m.pen, warn: m.warn, seq: m.seq, sbs: qs.sbs, best: qs.best, imp: qs.imp };
  }
  qSend(only) {
    const m = this.qMsg();
    if (only) return send(only, m);
    this.q.seq = this.race.qs.seq; this.q.sentT = now();
    sendAll(this.room, m);
  }
  // a session's rows (ms, sent when they change: a new best, a lap counted)
  qSendRes(idx, force, only) {
    const r = Quali.resMsg(this.G, idx), r3 = v => (v == null ? null : Math.round(v * 1000) / 1000);
    if (!r) return;
    const rows = r.rows.map(x => ({ id: x.id, best: r3(x.best), s: (x.s || []).map(r3), at: x.at == null ? null : Math.round(x.at * 10) / 10, c: x.c, laps: x.laps, del: x.del }));
    const m = { t: 'qres', i: idx, rows, out: r.out }, k = JSON.stringify(m);
    if (only) return send(only, m);
    if (!force && this.q.resKey[idx] === k) return;
    this.q.resKey[idx] = k;
    sendAll(this.room, m);
  }
  qTick(t) {
    const qs = this.race.qs, q = this.q;
    if (this.phase !== 'run') return;
    if (qs.st !== 'done') {
      if (qs.seq !== q.seq || t - q.sentT >= 1000) this.qSend();
      if (t - q.resT >= 400) { q.resT = t; this.qSendRes(qs.idx); }
    } else if (q.gridT != null && !this.sched) {   // the grid: the lights once every racer has it (or after QGRID_WAIT)
      const all = this.G.cars.every(c => !c.net || c.net.p.loaded || !this.online(c));
      if (all || t - q.gridT > QGRID_WAIT) this.startLights(t);
    }
  }
  onRaceEnd(tNow) {
    if (this.results) return;
    const race = this.race, G = this.G;
    this.results = {
      t: 'res',
      rows: (race.results || []).map(r => ({ id: r.car.id, pos: r.pos, laps: r.laps, rawTime: r.rawTime, penalty: r.penalty, time: r.time, dnf: r.dnf, lapsDown: r.lapsDown, gap: r.gap, gapText: r.gapText,
        bestLap: r.bestLap, points: r.points, fastestLap: r.fastestLap, grid: r.grid, pitStops: r.pitStops, penaltyServed: r.penaltyServed, compounds: r.compounds, estimated: r.estimated })),
      cars: G.cars.map(c => ({ id: c.id, lapTimes: c.lapTimes, lapHist: c.lapHist, bestLap: c.bestLap, lastLap: c.lastLap, finishTime: c.finishTime, pitStops: c.pitStops, penalty: c.penalty,
        penaltyServed: c.penaltyServed, finished: c.finished, dnf: c.dnf, compoundsUsed: c.compoundsUsed, lapsDone: c.lapsDone })),
      fl: race.fastestLap ? [race.fastestLap.car.id, race.fastestLap.time, race.fastestLap.lap] : null,
    };
    this.flush();
    for (const q of this.room.players) send(q, this.resFor(q));
    this.endT = tNow;
    this.room.phase = 'lobby'; this.room.urgent = true;
    for (const p of this.room.players) p.ready = false;
    log(`room ${this.room.code}: race finished, winner ${race.results && race.results[0] ? race.results[0].car.code : '?'}`);
  }
  // results for player q: the other humans' wing levels are left out of their lap history (setups stay private)
  resFor(q) {
    const mine = this.byPid.get(q.id), hide = c => c.net && c !== mine;
    return Object.assign({}, this.results, { cars: this.results.cars.map((o, i) => {
      const c = this.G.cars[i];
      return c && hide(c) && Array.isArray(o.lapHist) ? Object.assign({}, o, { lapHist: o.lapHist.map(e => { const x = Object.assign({}, e); delete x.fw; delete x.rw; return x; }) }) : o;
    }) });
  }
  flush() { if (this.evq.length) { sendAll(this.room, { t: 'ev', e: this.evq }); this.evq = []; } }
  update(t) {
    if (this.stopped) return;
    if (!PERF) return this.update1(t);
    const t0 = now(), s0 = this.steps;
    this.update1(t);
    PERF(this, t, now() - t0, this.steps - s0);
  }
  update1(t) {
    const race = this.race;
    if (this.phase === 'loading') {   // wait for every racing client to build the circuit, then start the lights
      const all = this.humans.every(p => p.loaded || !connected(p) || p.room !== this.room);
      this.makeBrains(all ? Infinity : 4);   // (the AI brains meanwhile, a few per wake: the 'race' message went out at once)
      if (!all && t - this.loadT0 < LOAD_TIMEOUT) return;
      this.phase = 'run';
      if (race.qs) {   // qualifying first: Q1 green now (the clock runs from this step on), no lights
        Race.confirmGrid(this.G); this.t0 = t; this.steps = 0;
        for (const car of this.G.cars) if (car.net) car.net.recvT = t;
        this.room.phase = 'race'; this.room.urgent = true;
        log(`room ${this.room.code}: qualifying ${race.qs.fmt.names.join(' ')} (${race.qs.len.map(x => Math.round(x / 60)).join(' / ')} min)`);
      } else this.startLights(t);
    }
    const want = Math.floor((t - this.t0) / STEPMS);
    let k = 0;
    while (this.steps < want && k < 60) { this.steps++; this.step(this.t0 + this.steps * STEPMS); k++; }   // (catch-up: up to 0.5 s, e.g. after a small host's CPU throttling)
    if (this.steps < want) {
      this.lag = (this.lag || 0) + (want - this.steps); this.steps = want;
      // the server can't run the race in real time (too little CPU for this many cars: ~1 ms per 20-car step on a fast
      // core, AI driving 3/4 of it): the race goes slow motion and every car stutters. Said once a minute
      if (!(t - this.lagW0 < 5000)) { this.lagW0 = t; this.lagW = this.lag; }   // (dropped steps per 5 s window)
      if (this.lag - this.lagW > 60 && !(t - this.lagT < 60000)) { this.lagT = t; log(`room ${this.room.code}: server overloaded (${this.lag} steps dropped)`); sendAll(this.room, { t: 'error', msg: 'Server overloaded: the race runs slowed down. Fewer AI racers (or a bigger server) will fix it', code: 'slow' }); }
    }
    this.flush();
    if (this.q) this.qTick(t);
    if (t - this.snapT >= 1000 / N.HZ.snap) { this.snapT = Math.max(this.snapT + 1000 / N.HZ.snap, t - 100); this.snapshots(t); }
    if (t - this.raceT >= 1000 / N.HZ.race) { this.raceT = Math.max(this.raceT + 1000 / N.HZ.race, t - 200); this.raceBlock(); this.info(); }
    const W = race.qs && race.qs.st !== 'done' && race.phase === 'quali' ? race.qs.W : race.wx;   // (qualifying: its own weather, time clock wt)
    if (W && W.dynamic && t - this.wxT >= 1000) { this.wxT = t; sendAll(this.room, { t: 'wx', x: W.x, wet: W.wet, rain: W.rain, trend: W.trend, wt: W.clock === 'time' ? Math.round(W.t * 100) / 100 : undefined, xa: W.clock !== 'time' && W.xAdd > 0 ? Math.round(W.xAdd * 1e4) / 1e4 : undefined }); }   // (xa: the race clock's offset - red flags' stoppages / rain fast-forward, Weather.skip)
    if (this.endT != null && t - this.endT > 45000) this.stop();   // cool-down laps done
  }
  snapshots(t) {
    const cars = this.G.cars, seq = ++this.snapSeq, raceT = this.race.t, race = this.race, SC = N.SNAP_CAR;
    // sample times to the ms: the head time is whole ms and each car's age makes its sample time exact — a relayed human
    // state keeps its own stamp, a car simulated here is at the last physics step (up to 8 ms before t: stamping it t
    // made the AI cars jump up to 0.7 m back and forth at 300 km/h), moved to that step's nearest whole ms
    const T = Math.round(t), tp = this.t0 + this.steps * STEPMS, tq = Math.round(tp), dq = (tq - tp) / 1000;
    // every car's record is written once (the same bytes for every client), then each client gets its selection.
    // Cars simulated here: a car moved by placement (race control's push / tow / crane, the pit autopilot: zero physics
    // velocity) gets its velocity from its last two snapshot poses, so clients interpolate it smoothly instead of a 30 Hz
    // stop-go; a car standing still with an unchanged record (parked, retired, on the grid) goes out only twice a second
    const nV = 2, cap = cars.length + nV;
    if (!this._rec || this._rec.length < cap * SC) { this._rec = Buffer.alloc(cap * SC); this._recDv = new DataView(this._rec.buffer, this._rec.byteOffset, this._rec.length); this._sb = Buffer.alloc(N.SNAP_HEAD + cap * SC); this._sbDv = new DataView(this._sb.buffer, this._sb.byteOffset, this._sb.length); this._still = new Uint16Array(cap); this._pv = []; }
    const rec = this._rec, rdv = this._recDv, still = this._still, use = this._use || (this._use = []);
    for (let i = 0; i < cars.length; i++) {
      const car = cars[i], nn = car.net, o = i * SC;
      let flags = 0, age, s, stale = false;
      if (nn) { flags |= 1; if (nn.auth === 'server') flags |= 2; if (nn.why === 'ai') flags |= 8; }
      if (car.kinematic) flags |= 4;
      const client = nn && nn.auth === 'client';
      if (client && !nn.rep) { use[i] = 0; continue; }
      if (client) { s = nn.rep; age = T - s.t; stale = t - nn.recvT > 300; }
      else {
        s = N.stateFromCar(car, this._stN); age = T - tq;
        const pv = this._pv[i] || (this._pv[i] = { x: car.x, z: car.z, h: car.h, t: tp });
        const dt = (tp - pv.t) / 1000, mx = car.x - pv.x, mz = car.z - pv.z;
        if ((car.kinematic || car.dnf) && s.vx * s.vx + s.vz * s.vz < 0.09 && dt > 0.01 && dt < 0.25 && mx * mx + mz * mz < 25 && mx * mx + mz * mz > 1e-4) { s.vx = mx / dt; s.vz = mz / dt; s.r = U.wrapAngle(car.h - pv.h) / dt; }
        pv.x = car.x; pv.z = car.z; pv.h = car.h; pv.t = tp;
        s.x += s.vx * dq; s.z += s.vz * dq; s.h += s.r * dq;
      }
      N.writeSnapCar(this._sbDv, N.SNAP_HEAD, car.id, nn ? nn.epoch : 0, flags, age, s, stale);
      const same = !client && s.vx * s.vx + s.vz * s.vz < 0.0025 && this._sb.compare(rec, o + 6, o + SC, N.SNAP_HEAD + 6, N.SNAP_HEAD + SC) === 0 && this._sb.compare(rec, o, o + 4, N.SNAP_HEAD, N.SNAP_HEAD + 4) === 0;
      still[i] = same ? Math.min(60000, still[i] + 1) : 0;
      this._sb.copy(rec, o, N.SNAP_HEAD, N.SNAP_HEAD + SC);
      use[i] = 1;
    }
    // race control's safety car / medical car out of their park: ids 250 / 251 (clients interpolate them like a car)
    const rc = race.rc, vh = this._vh || (this._vh = [{ h: 0, x: 0, z: 0, t: -1 }, { h: 0, x: 0, z: 0, t: -1 }]);
    let nv = 0;
    for (let k = 0; k < nV; k++) {
      const V = rc && rc.on ? (k ? rc.mc : rc.sc) : null, o = (cars.length + nv) * SC;
      if (!V || !(V.st >= 1 && V.st < 4)) { vh[k].t = -1; continue; }
      // (its velocity from its last two snapshot poses: V.v is its speed along s, not in the world - 22 vs 23-31 m/s in a
      // pit lane / off the centre line - and an interpolation with V.v put it 0.2-0.4 m back and forth every frame)
      const tv = this.ruT != null ? this.ruT : tp, tvq = Math.round(tv), dqv = (tvq - tv) / 1000;   // (moved by Race.update: at its time)
      const v = this._vS || (this._vS = N.newState()), p = vh[k], dt = (tv - p.t) / 1000, fd = p.t >= 0 && dt > 0.01 && dt < 0.25;
      const fx = fd ? (V.x - p.x) / dt : 0, fz = fd ? (V.z - p.z) / dt : 0, ok = fd && fx * fx + fz * fz < 120 * 120;
      v.vx = ok ? fx : V.v * Math.cos(V.h); v.vz = ok ? fz : V.v * Math.sin(V.h); v.r = ok ? U.clamp(U.wrapAngle(V.h - p.h) / dt, -2, 2) : 0;
      p.h = V.h; p.x = V.x; p.z = V.z; p.t = tv;
      v.x = V.x + v.vx * dqv; v.z = V.z + v.vz * dqv; v.h = V.h + v.r * dqv; v.boosting = !!V.li; v.throttle = v.steer = 0; v.brake = V.bl ? 1 : 0; v.gear = 1; v.rpm = 0;
      N.writeSnapCar(rdv, o, N.VEH_ID + k, 0, 2 | 4, T - tvq, v, false); nv++;
    }
    const sb = this._sb, sdv = this._sbDv;
    for (const p of this.room.players) {
      if (!connected(p)) continue;
      const me = this.byPid.get(p.id);
      if (!me) continue;   // (waiting in the lobby: not in this race)
      let o = N.SNAP_HEAD, n = 0;
      for (let i = 0; i < cars.length; i++) {
        if (!use[i]) continue;
        const car = cars[i], nn = car.net;
        if (car === me && nn.auth === 'client') continue;   // the client drives it itself
        if (car !== me) {
          const dx = car.x - me.x, dz = car.z - me.z, far = dx * dx + dz * dz > N.NEAR * N.NEAR;
          if (far && (seq + car.id) % N.FAR_EVERY) continue;
          if (!far && FAST && nn && nn.auth === 'client' && nn.rep && t - nn.recvT < 200) continue;   // (relayed on arrival)
          if (still[i] > 2 && (seq + car.id) % 15) continue;   // (standing still, nothing changed: 2 Hz)
        }
        rec.copy(sb, o, i * SC, i * SC + SC); o += SC; n++;
      }
      if (nv) { rec.copy(sb, o, cars.length * SC, (cars.length + nv) * SC); o += nv * SC; n += nv; }
      N.writeSnapHead(sdv, n, seq, T, raceT);
      p.ws.sendVolatile(sb.subarray(0, o));   // (ws copies it into the frame: the buffer is reused)
    }
  }
  raceBlock() {
    const cars = this.G.cars, buf = Buffer.allocUnsafe(N.RACE_HEAD + cars.length * N.RACE_CAR);
    const len = N.writeRace(new DataView(buf.buffer, buf.byteOffset, buf.byteLength), this.snapSeq, this.race.t, cars);
    const b = buf.subarray(0, len);
    for (const p of this.room.players) if (connected(p)) p.ws.sendVolatile(b);
  }
  info(full, only) {
    const race = this.race, ch = [];
    for (const car of this.G.cars) {
      const o = N.infoOf(car), k = JSON.stringify(o);
      if (full || this.infoKey.get(car) !== k) { this.infoKey.set(car, k); ch.push(o); }
    }
    const r = { phase: race.phase, laps: race.laps, leaderLap: race.leaderLap, fl: race.fastestLap ? [race.fastestLap.car.id, race.fastestLap.time, race.fastestLap.lap] : null,
      sbs: race.sessionBestSectors, lf: !!race.leaderFinished, tca: !!race.twoCompoundActive, t: race.t };
    if (this.G.world && this.G.world.damage && typeof Damage !== 'undefined') r.db = Damage.packDebris(race);   // (contact damage: debris)
    if (race.rc && typeof RaceControl !== 'undefined') r.rc = RaceControl.pack(race);   // (race control: the zone flags, decided here)
    if (Race.invPack) r.inv = Race.invPack(race);   // (investigations: the open cases - the towers' '!' badges; null: none in this race)
    const rk = JSON.stringify([r.phase, r.leaderLap, r.fl, r.sbs, r.lf, r.tca, r.db, r.inv, r.rc && r.rc[0], r.rc && r.rc[8] ? r.rc[8][0] : 0, r.rc && (r.rc[5] || r.rc[6]) ? Math.floor(race.t * 2) : 0, r.rc ? Math.floor(race.t / 2) : 0]);   // (r.rc[8][0]: the movable barriers' version; under a VSC / SC 2 Hz: the deltas, which clients' own followers correct to; race control on: every 2 s anyway - a client that missed a change, e.g. the medical car parked while its page was still building the race, is put right)
    const msg = { t: 'info', c: ch };
    if (full || rk !== this.rKey) { this.rKey = rk; msg.r = r; }
    if (!ch.length && !msg.r) return;
    if (only) send(only, msg); else sendAll(this.room, msg);
  }
  // a player came back (reconnect): the whole picture again
  resume(p) {
    const car = this.byPid.get(p.id);
    if (!car) return;
    car.net.left = false; car.net.afk = false; car.net.lobby = false;
    send(p, this.setupMsg(p, true));
    const k = new Map(this.infoKey), rk = this.rKey; this.info(true, p); this.infoKey = k; this.rKey = rk;   // (the others' keys kept: a change not yet sent to them still goes out)
    if (this.q && this.race.qs.st !== 'done') { this.qSend(p); for (let i = 0; i <= this.race.qs.idx; i++) this.qSendRes(i, true, p); }   // (qualifying: the whole picture)
    if (car.net.auth === 'server') this.ctl(car);   // (the server has the car — garage / pit lane / AI: a fresh page follows it)
    if (this.results) send(p, this.resFor(p));
  }
}

// ---------------------------------------------------------------- multiplayer time trial (clients time themselves)
class TTSim {
  constructor(room) {
    this.room = room; this.mode = 'timetrial';
    this.S = Object.assign({}, room.settings);
    this.free = this.S.mode === 'freeroam';   // free roam: the same session without laps or a leaderboard; cars may leave the track (plausible free), solid (contact on the clients, 'rg' reset ghosts relayed)
    this.track = getTrack(this.S.trackId);
    this.seed = crypto.randomInt(1, 2 ** 31 - 1);
    this.ent = new Map();          // pid -> entry
    this.slots = [];               // car id -> entry
    this.snapSeq = 0; this.snapT = now(); this.lbKey = '';
    this._st = N.newState(); this._pr = {};
    this.minLap = this.track.length / 95;   // m/s cap of the fastest possible lap (anything quicker is not a lap)
    this.names = new Set();        // names shown in this session (numberNames: not given to a newcomer)
    for (const p of room.players.filter(connected)) this.add(p);
    log(`room ${room.code}: ${this.free ? 'free roam' : 'time trial'} on ${this.track.id}`);
  }
  has(p) { return this.ent.has(p.id); }
  nextT() { return this.stopped ? Infinity : this.snapT + 1000 / N.HZ.snap; }
  brief() { return { mode: this.free ? 'freeroam' : 'timetrial', track: this.track.id, drivers: this.ent.size }; }
  add(p) {
    let e = this.ent.get(p.id);
    if (!e) {
      let id = this.slots.findIndex(x => !x);
      if (id < 0) id = this.slots.length;
      if (id >= 40) return null;
      e = { id, p, rep: null, recvT: 0, prog: 0, lastS: null, best: null, bestS: null, bs: null, laps: 0, last: null, ghost: null, ghostT: null, active: true };
      this.slots[id] = e; this.ent.set(p.id, e);
    }
    e.active = true; e.away = false;
    p.carId = e.id;
    this.names.add(nameKey(dname(p)));
    send(p, this.setupMsg(p));
    this.roster(); this.leaderboard(true);
    return e;
  }
  setupMsg(p) {
    const e = this.ent.get(p.id);
    const su = p.setups && p.setups[this.S.trackId];
    return { t: 'race', mode: 'timetrial', free: this.free || undefined, seed: this.seed, settings: this.S, you: e ? e.id : -1, players: this.rosterList(), mySetup: su ? { fw: su.fw, rw: su.rw } : null,
      cars: [{ id: e ? e.id : 0, team: p.team, pid: p.id, name: dname(p), number: p.number, compound: p.compound, grid: 1, livery: p.livery || undefined }] };
  }
  rosterList() { return this.slots.filter(Boolean).map(e => ({ id: e.id, pid: e.p.id, name: dname(e.p), team: e.p.team, livery: e.p.livery || undefined, number: e.p.number, active: e.active && connected(e.p), gh: this.free && e.gh ? 1 : undefined })); }
  roster() { sendAll(this.room, { t: 'roster', players: this.rosterList() }); }
  onJoin() {}
  onLeave(p) { const e = this.ent.get(p.id); if (e) { e.active = false; this.roster(); } }
  onBack(p) { const e = this.ent.get(p.id); if (e) { e.active = false; e.away = false; this.roster(); } }
  stop() { this.stopped = true; }
  onLoaded() {}
  onReclaim() {}
  onAway(p) { const e = this.ent.get(p.id); if (e && e.active) e.away = true; }   // (tab in the background: away until its next state)
  onState(p, dv) {
    const e = this.ent.get(p.id); if (!e || !e.active) return;
    const s = N.readState(dv, this._st); if (!s) return;
    if (e.rep && ((s.seq - e.rep.seq) & 0xffff) >= 0x8000) return;
    const t = now();
    s.t = Math.round(Math.min(t, Math.max(t - 1000, s.t)));
    if (N.plausible(this.track, e.rep, s, e.rep ? s.t - e.rep.t : 33, this._pr, this.free)) { e.rep = null; e.lastS = null; return; }   // (a reset or teleport starts over)
    const rep = e.rep || (e.rep = N.newState());
    N.copyState(s, rep); rep.s = this._pr.s; rep.idx = this._pr.idx;
    if (e.lastS != null) { const ds = this.track.deltaS(e.lastS, rep.s); if (ds > 0 && ds < 60) e.prog += ds; }
    e.lastS = rep.s; e.recvT = t; e.away = false;
    if (FAST) relayNear(this, { id: e.id, x: rep.x, z: rep.z }, rep, 0, t, 0);
  }
  onRg(p, m) {   // free roam: this player's car is a reset ghost (on) / solid again (off): every client
    const e = this.ent.get(p.id), on = m.on ? 1 : 0;
    if (!e || !this.free || (e.gh | 0) === on) return;
    e.gh = on; sendAll(this.room, { t: 'rg', id: e.id, on });
  }
  onLap(p, m) {
    const e = this.ent.get(p.id); if (!e || this.free) return;
    const time = +m.time, L = this.track.length;
    const sec = Array.isArray(m.s) ? m.s.map(Number) : null;
    const ok = m.valid !== false && isFinite(time) && time >= this.minLap && time < 1800 && e.prog >= 0.9 * L && e.prog <= 1.25 * L &&
      (!sec || (sec.length === 3 && Math.abs(sec[0] + sec[1] + sec[2] - time) < 0.08));
    e.prog = 0;
    if (!ok) return;
    // (kept until the next lap: the client withdraws a lap deleted for track limits only after the line -> onLapDel)
    e.undo = { time, laps: e.laps, last: e.last, bs: e.bs ? e.bs.slice() : null, best: e.best, bestS: e.bestS, ghost: e.ghost, ghostT: e.ghostT };
    e.laps++; e.last = time;
    // [UF sectors] each sector's best of every valid lap (not only the best lap's): everyone's purple sectors follow it
    if (sec) { const b = e.bs || (e.bs = [null, null, null]); for (let k = 0; k < 3; k++) if (sec[k] > 0 && !(b[k] > 0 && b[k] <= sec[k])) b[k] = sec[k]; }
    if (e.best == null || time < e.best) { e.best = time; e.bestS = sec; e.ghost = null; e.ghostT = time; }
    this.leaderboard();
  }
  onLapDel(p, m) {   // that lap no longer counts: the board goes back to before it (best, sectors, ghost)
    const e = this.ent.get(p.id), u = e && e.undo;
    if (!u || !(Math.abs(+m.time - u.time) < 0.002)) return;
    e.undo = null;
    e.laps = u.laps; e.last = u.last; e.bs = u.bs; e.best = u.best; e.bestS = u.bestS; e.ghost = u.ghost; e.ghostT = u.ghostT;
    this.leaderboard(true);
  }
  onGhost(p, m) {
    const e = this.ent.get(p.id);
    if (!e || this.free || typeof m.data !== 'string' || m.data.length > 400000 || e.best == null || Math.abs(+m.time - e.best) > 0.002) return;
    const lap = Ghost.deserialize(m.data);
    if (!lap || lap.n < 10 || Math.abs(lap.time - e.best) > 0.01) return;
    e.ghost = m.data; this.leaderboard(true);
  }
  getGhost(p, m) {
    const e = [...this.ent.values()].find(x => x.p.id === (m.pid | 0));
    if (!e || !e.ghost) return send(p, { t: 'ghost', pid: m.pid | 0, data: null });
    send(p, { t: 'ghost', pid: e.p.id, name: dname(e.p), team: e.p.team, livery: e.p.livery || undefined, time: e.best, data: e.ghost });
  }
  leaderboard(force) {
    const rows = [...this.ent.values()].filter(e => e.best != null).sort((a, b) => a.best - b.best)
      .map(e => ({ pid: e.p.id, id: e.id, name: dname(e.p), team: e.p.team, livery: e.p.livery || undefined, number: e.p.number, best: e.best, s: e.bestS, bs: e.bs || undefined, laps: e.laps, ghost: !!e.ghost }));
    const k = JSON.stringify(rows);
    if (!force && k === this.lbKey) return;
    this.lbKey = k;
    sendAll(this.room, { t: 'lb', rows });
  }
  update(t) {
    if (this.stopped) return;
    if (t - this.snapT < 1000 / N.HZ.snap) return;
    this.snapT = Math.max(this.snapT + 1000 / N.HZ.snap, t - 100);
    const seq = ++this.snapSeq, live = this.slots.filter(e => e && e.active && e.rep && t - e.recvT < 3000);
    for (const p of this.room.players) {
      if (!connected(p)) continue;
      const me = this.ent.get(p.id);
      const buf = Buffer.allocUnsafe(N.SNAP_HEAD + live.length * N.SNAP_CAR), dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      let o = N.SNAP_HEAD, n = 0;
      for (const e of live) {
        if (e === me) continue;
        if (me && me.rep) {
          const dx = e.rep.x - me.rep.x, dz = e.rep.z - me.rep.z, far = dx * dx + dz * dz > N.NEAR * N.NEAR;
          if (far ? (seq + e.id) % N.FAR_EVERY : FAST && t - e.recvT < 200) continue;
        }
        o = N.writeSnapCar(dv, o, e.id, 0, 1, Math.round(t) - e.rep.t, e.rep, t - e.recvT > 300); n++;   // (whole ms: sample time = rep.t exactly)
      }
      N.writeSnapHead(dv, n, seq, Math.round(t), 0);
      p.ws.sendVolatile(buf.subarray(0, o));
    }
  }
}

// ---------------------------------------------------------------- message handling
function onText(p, raw) {
  let m;
  try { m = JSON.parse(raw); } catch (e) { return; }
  if (!m || typeof m.t !== 'string') return;
  const t = now();
  p.budget = Math.min(80, (p.budget ?? 80) + (t - (p.budgetT || t)) * 0.06); p.budgetT = t;   // ~60 messages / s sustained
  if ((p.budget -= 1) < 0) return;
  const room = p.room, host = room && room.host === p, sim = room && room.sim;
  switch (m.t) {
    case 'ping': send(p, { t: 'pong', c: m.c, s: now() }); if (m.p != null) { const v = Math.round(+m.p) || 0; if (Math.abs(v - (p.ping | 0)) >= 3 && room) room.dirty = true; p.ping = v; } break;   // (ping: non-urgent room update)
    case 'host': if (m.me && m.me.name) p.name = N.cleanName(m.me.name); createRoom(p, m.settings, m.me, m.lock); break;
    case 'rooms': if (t - (p.listT || 0) > 300) { p.listT = t; send(p, { t: 'rooms', rooms: roomList() }); } break;
    case 'join': {
      let r = null;
      if (m.rid != null) {   // (from the OPEN ROOMS list; a locked room: with its code)
        for (const x of rooms.values()) if (x.rid === String(m.rid)) { r = x; break; }
        if (!r) return send(p, { t: 'error', msg: 'That room has closed', code: 'noroom' });
        if (r.locked && !r.players.includes(p) && N.cleanCode(String(m.code || '')) !== r.code) return send(p, { t: 'error', msg: 'Wrong code for this room', code: 'badcode' });
      } else r = rooms.get(N.cleanCode(String(m.code || '')));
      if (!r) return send(p, { t: 'error', msg: 'No room with code ' + N.fmtCode(N.cleanCode(String(m.code || ''))), code: 'noroom' });
      if (m.me && m.me.name) p.name = N.cleanName(m.me.name);
      if (joinRoom(r, p, m.me)) log(`#${p.id} ${dname(p)} joined room ${r.code} (${r.players.length})`);
      break;
    }
    case 'me': if (room) {
      if (m.number != null) {   // (CAR NUMBER: 1-99, not one another driver in the room has: refused, the number stays)
        const n = +m.number, q = room.players.find(x => x !== p && x.number === n);
        if (!(n >= 1 && n <= 99 && n === Math.floor(n)) || q) { send(p, { t: 'error', code: 'number', msg: q ? `#${n} is taken by ${dname(q)}` : 'Car numbers go from 1 to 99' }); m.number = null; }
      }
      applyMe(room, p, m); room.urgent = true;
    } break;
    case 'settings': if (host && room.phase === 'lobby' && m.settings && typeof m.settings === 'object') {
      const upd = Object.assign({}, m.settings);
      if ('penalties' in upd && !('penaltyLevel' in upd)) upd.penaltyLevel = upd.penalties === false ? 'off' : room.settings.penaltyLevel !== 'off' ? room.settings.penaltyLevel : 'standard';   // (older clients: on / off)
      const tr0 = room.settings.trackId;
      upd.wxSeed = room.settings.wxSeed;   // (the server's: SHUFFLE is 'wxshuf')
      if (upd.raceControl && typeof upd.raceControl === 'object') upd.raceControl = Object.assign({}, room.settings.raceControl, upd.raceControl);   // (a partial race control change keeps the room's other switches)
      room.settings = N.roomSettings(Object.assign({}, room.settings, upd), TRACK_IDS, room.players.length); room.urgent = true; for (const q of room.players) if (q !== p) q.ready = false;
      if (room.settings.trackId !== tr0) warmSoon(room);
    } break;
    case 'wxshuf': if (host && room.phase === 'lobby') {   // host: SHUFFLE (a new forecast for the race; a setting change: the others un-ready)
      room.settings = Object.assign({}, room.settings, { wxSeed: newWxSeed(room.settings.wxSeed) }); room.urgent = true;
      for (const q of room.players) if (q !== p) q.ready = false;
    } break;
    case 'start': {
      if (!host || room.phase !== 'lobby') return;
      const waiting = room.players.filter(q => q !== p && connected(q) && !q.ready);
      if (waiting.length && !m.force) return send(p, { t: 'error', msg: 'Waiting for ' + waiting.map(dname).join(', ') + ' to be ready', code: 'notready' });
      room.settings = N.roomSettings(room.settings, TRACK_IDS, room.players.filter(connected).length);
      if (room.sim) room.sim.stop();
      room.sim = null; numberNames(room);   // (a new session starts from the lobby's numbering, in join order)
      p.ready = true;
      try { room.sim = room.settings.mode === 'timetrial' || room.settings.mode === 'freeroam' ? new TTSim(room) : new RaceSim(room); }
      catch (e) { console.error(e); room.sim = null; return send(p, { t: 'error', msg: 'Could not start: ' + e.message }); }
      if (room.sim.mode === 'race') room.settings = Object.assign({}, room.settings, { wxSeed: newWxSeed(room.settings.wxSeed) });   // (this race has its weather: the lobby shows the next one's)
      room.phase = room.sim.mode === 'timetrial' ? 'tt' : 'loading';
      room.urgent = true;
      break;
    }
    case 'back': {   // host: end the session for everyone (back to the lobby)
      if (!host || !sim) return;
      sim.stop(); room.sim = null; room.phase = 'lobby'; room.urgent = true; numberNames(room);
      for (const q of room.players) q.ready = false;
      sendAll(room, { t: 'end' });
      break;
    }
    case 'ttjoin': if (sim && sim.mode === 'timetrial') sim.add(p); break;
    case 'ttleave': if (sim && sim.onBack) sim.onBack(p); break;
    case 'loaded': if (sim) sim.onLoaded(p); break;
    case 'reclaim': if (sim) sim.onReclaim(p); break;
    case 'away': if (sim && sim.onAway) sim.onAway(p, m); break;   // (m.lobby: went back to the lobby)
    case 'pitc': if (sim && sim.onPitc) sim.onPitc(p, m); break;
    case 'pgo': if (sim && sim.onPgo) sim.onPgo(p); break;
    case 'pitw': if (sim && sim.onPitw) sim.onPitw(p, m); break;
    case 'retire': if (sim && sim.onRetire) sim.onRetire(p); break;   // (the pause menu's RETIRE)
    case 'rft': if (sim && sim.onRft) sim.onRft(p, m); break;   // (the red flag: a tyre choice for the restart)
    case 'rfw': if (sim && sim.onRfw) sim.onRfw(p, m); break;   // (the red flag: the wings for the restart)
    case 'rcx': if (sim && sim.onRcx) sim.onRcx(p, m); break;   // (tests only: --rc-test)
    case 'rulesq': if (ARG['rules-test'] && sim && sim.onRulesQ) sim.onRulesQ(p); break;   // (tests only: --rules-test)
    case 'wh': if (sim && sim.onWallHit) sim.onWallHit(p, m); break;   // (contact damage: a client's wall hit)
    case 'bh': if (sim && sim.onBarHit) sim.onBarHit(p, m); break;   // (race control: a client's push into a movable barrier)
    case 'rst': if (sim && sim.onReset) sim.onReset(p); break;
    case 'rg': if (sim && sim.onRg) sim.onRg(p, m); break;   // (free roam: the client's own reset ghost)   // (reset ghost: the player pressed R)
    case 'qgo': case 'qret': case 'qready': case 'qcont': if (sim && sim.onQ) sim.onQ(p, m); break;   // (qualifying)
    case 'lap': if (sim && sim.onLap) sim.onLap(p, m); break;
    case 'lapdel': if (sim && sim.onLapDel) sim.onLapDel(p, m); break;
    case 'ghost': if (sim && sim.onGhost) sim.onGhost(p, m); break;
    case 'getghost': if (sim && sim.getGhost) sim.getGhost(p, m); break;
    case 'emote': if (room && EMO_TXT.has(m.k) && t - (p.emoteT || 0) > 800) { p.emoteT = t; sendAll(room, { t: 'emote', pid: p.id, k: m.k, txt: EMO_TXT.get(m.k) }); } break;
    case 'honk':   // (honk.js: sound index, relayed to the others in the room, at most ~1 a second a player; an old client's `e` effect field is accepted and ignored)
      if (room && room.sim && Number.isInteger(m.s) && m.s >= 0 && m.s < 16 && t - (p.honkT || 0) >= 450) { p.honkT = t; sendAll(room, { t: 'honk', pid: p.id, s: m.s }, p); }
      break;
    case 'devc': break;   // (dev tools are single player only: a multiplayer server ignores them, 2026-10-21)
    case 'leave': if (room) leaveRoom(p, 'left'); send(p, { t: 'left' }); break;
    default: break;
  }
}

function onConnection(ws) {
  stats.conns++;
  let p = null;
  const hello = setTimeout(() => { if (!p) ws.close(1008, 'no hello'); }, 10000);
  ws.onmessage = (data, bin) => {
    if (!p) {
      if (bin) return;
      let m; try { m = JSON.parse(data); } catch (e) { return; }
      if (!m || m.t !== 'hello') return;
      clearTimeout(hello);
      if (m.v !== N.VERSION) { ws.send(JSON.stringify({ t: 'error', msg: 'Game and server versions differ (' + m.v + ' vs ' + N.VERSION + '): update the game file', code: 'version' })); ws.close(1008, 'version'); return; }
      const old = m.token && byToken.get(String(m.token));
      if (old && (!old.ws || !old.ws.open || old.ws !== ws)) {   // reconnect: same player, same room / car
        if (old.ws && old.ws.open) old.ws.close(4000, 'replaced');
        p = old; p.ws = ws; p.discT = null;
        ws.send(JSON.stringify({ t: 'welcome', id: p.id, token: p.token, s: now(), resumed: !!p.room }));
        if (p.room) { p.room.urgent = true; if (p.room.sim && p.room.sim.resume) p.room.sim.resume(p); else if (p.room.sim && p.room.sim.mode === 'timetrial' && p.room.sim.has(p)) p.room.sim.add(p); }
        log(`#${p.id} ${dname(p)} reconnected`);
      } else {
        p = { id: nextPid++, token: crypto.randomBytes(12).toString('hex'), name: N.cleanName(m.name), ws, room: null, team: -1, livery: null, number: 7, compound: 'A', ready: false, ping: 0, discT: null, carId: null };
        byToken.set(p.token, p);
        ws.send(JSON.stringify({ t: 'welcome', id: p.id, token: p.token, s: now(), resumed: false }));
      }
      return;
    }
    if (bin) {
      if (data.length && data[0] === N.MT.STATE && p.room && p.room.sim) p.room.sim.onState(p, new DataView(data.buffer, data.byteOffset, data.byteLength));
      return;
    }
    onText(p, data);
  };
  if (quota) { const h = ws.onmessage; ws.onmessage = (data, bin) => { h(data, bin); quota(); }; }
  ws.onclose = () => {
    clearTimeout(hello);
    if (!p || p.ws !== ws) return;
    p.discT = Date.now();
    if (p.room) p.room.urgent = true;
    else byToken.delete(p.token);
  };
}

// ---------------------------------------------------------------- loop: all rooms, 120 Hz physics
// The loop wakes when a running session is due (every second physics step and each snapshot: ~60-90 wakes / s), else
// every 50 ms (lobbies); it was a fixed 4 ms interval (250 wakes / s, ~16 % of a race's server CPU in the timers alone)
function loop() {
  const t = now(), wall = Date.now();
  for (const room of rooms.values()) {
    if (room.sim) { try { room.sim.update(t); } catch (e) { console.error(`room ${room.code} sim error`, e); room.sim.stop(); room.sim = null; room.phase = 'lobby'; room.urgent = true; numberNames(room); sendAll(room, { t: 'error', msg: 'The session crashed on the server: ' + e.message }); sendAll(room, { t: 'end' }); } }
    if (room.sim && room.sim.stopped) { room.sim = null; if (room.phase !== 'lobby') { room.phase = 'lobby'; room.urgent = true; } if (numberNames(room)) room.urgent = true; }
    for (const p of room.players.slice()) if (p.discT && wall - p.discT > RECONNECT_S * 1000) { leaveRoom(p, 'timeout'); byToken.delete(p.token); }
    // online / away changed (a dropped connection, the AI taking a car, a tab back): everyone's room message at once
    for (const p of room.players) { const k = (connected(p) ? 1 : 0) + 2 * awayOf(room, p); if (p.netSt !== k) { p.netSt = k; room.urgent = true; } }
    // lobby changes go out at once (<= ~7 / s); ping-only updates at most every 0.5 s in the lobby, 3 s in a session
    if (rooms.has(room.code) && (room.urgent ? t - room.sentT > 150 : room.dirty && t - room.sentT > (room.sim ? 3000 : 500))) sendRoom(room);
  }
  let next = t + 50;
  for (const room of rooms.values()) if (room.sim && room.sim.nextT) next = Math.min(next, room.sim.nextT(t));
  if (quota) quota();
  setTimeout(loop, Math.max(1, Math.ceil(next - now())));
}
loop();

// ---------------------------------------------------------------- http + upgrade
const server = http.createServer((req, res) => {
  const u = (req.url || '/').split('?')[0];
  if (u === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
  if (u === '/status') {
    let players = 0; for (const r of rooms.values()) players += r.players.length;
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    return res.end(JSON.stringify({ name: 'apex-gp', version: N.VERSION, rooms: rooms.size, players, races: stats.races, uptime: Math.round((Date.now() - stats.started) / 1000) }));
  }
  if (u === '/' || u === '/index.html' || u === '/apex-gp.html') {
    const html = gamePage();
    if (html) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(html); }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Apex GP multiplayer server is running.\nOpen the game (apex-gp.html), choose MULTIPLAYER and use this server address:\n  ws://' + (req.headers.host || 'localhost:' + PORT) + '\n');
  }
  res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
});
server.on('upgrade', (req, socket, head) => acceptUpgrade(req, socket, head, onConnection));
server.on('clientError', (e, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (x) {} });
server.listen(PORT, HOST, () => {
  const g = findGame();
  console.log(`Apex GP multiplayer server on ${HOST}:${PORT}  (ws://localhost:${PORT})  circuits: ${TRACK_IDS.join(', ')}${g ? '  game page: ' + path.relative(process.cwd(), g) : ''}`);
});
