#!/usr/bin/env node
// Trusts the owner's own Codex hooks, so a changed hooks.json does not wait for a click in `/hooks` in every folder
// on every machine. Codex keeps the trust as `hooks.state.<key>.trusted_hash` in config.toml; the hash is computed by
// Codex itself: this script asks a `codex app-server` for `hooks/list` and writes back `currentHash` through
// `config/batchWrite`, the same two calls the TUI's `/hooks` makes.
//
// A hook is trusted only when the owner wrote it:
//   - the user hooks file, $CODEX_HOME/hooks.json;
//   - a project `.codex/hooks.json` that git tracks, has no uncommitted change, and whose last commit was made with
//     this machine's `git config user.email`;
//   - a project `.codex/hooks.json` outside any git repo, in a folder the owner marked `trust_level = "trusted"` in
//     Codex.
// A cloned foreign repo's hooks stay untrusted. Plugin and managed hooks are never touched.
//
// Open chats. An app-server reads hooks and their trust once per chat, when it loads the chat, and again only when it
// reloads its own config. Codex Desktop keeps one app-server running for weeks as a daemon, so a hook written or
// removed today would not reach a chat it already holds. When the daemon's control socket
// ($CODEX_HOME/app-server-control/app-server-control.sock) is there, the script therefore makes its calls to the daemon
// itself, through `codex app-server proxy`, and its `config/batchWrite` with `reloadUserConfig` re-reads the hooks of
// every open chat. A change with nothing left to trust (a hook removed) still sends one batchWrite with no edits, for
// the reload. Without a daemon, or when it does not answer, a private `codex app-server` takes the calls: that reaches
// only chats loaded later.
//
// Projects come from Codex's `[projects.*]` and Claude's ~/.claude.json, plus every --cwd. A stamp of the hooks
// files' sizes and mtimes skips Codex entirely when nothing changed in the last day and the last change reached the
// running daemon.
//
//   codex-hooks-trust.mjs [--cwd <dir>]... [--dry-run] [--force]
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const args = process.argv.slice(2);
const extra = [];
let dryRun = false;
let force = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--cwd' && args[i + 1]) extra.push(args[++i]);
  else if (args[i] === '--dry-run') dryRun = true;
  else if (args[i] === '--force') force = true;
  else {
    console.error('Usage: codex-hooks-trust.mjs [--cwd <dir>]... [--dry-run] [--force]');
    process.exit(2);
  }
}

const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex');
const USER_HOOKS = join(CODEX_HOME, 'hooks.json');
const STAMP = join(CODEX_HOME, 'hooks-trust.stamp.json');
// Where a running app-server daemon listens; the same path on every OS (Codex's `app_server_control_socket_path`).
const SOCKET = join(CODEX_HOME, 'app-server-control', 'app-server-control.sock');
const DAY = 24 * 60 * 60 * 1000;
const win = process.platform === 'win32';
const key = (path) => (win ? path.replaceAll('\\', '/').toLowerCase() : path);
const read = (file) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };

// Codex project tables: `[projects.'C:\x']` (literal) or `[projects."/x"]` (basic string), each with its trust level.
function codexProjects() {
  const text = read(join(CODEX_HOME, 'config.toml')) ?? '';
  const out = [];
  const header = /^\[projects\.(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\][ \t]*$/gm;
  let m;
  while ((m = header.exec(text))) {
    const path = m[1] ?? JSON.parse(`"${m[2]}"`);
    const body = text.slice(header.lastIndex).split(/^\[/m)[0];
    out.push({ path, trusted: /^\s*trust_level\s*=\s*"trusted"\s*$/m.test(body) });
  }
  return out;
}

function claudeProjects() {
  try { return Object.keys(JSON.parse(read(join(homedir(), '.claude.json')) ?? '{}').projects ?? {}); } catch { return []; }
}

const codex = codexProjects();
const trustedFolders = new Set(codex.filter((p) => p.trusted).map((p) => key(resolve(p.path))));
const real = (file) => { try { return realpathSync(file); } catch { return null; } };
const userHooks = key(real(USER_HOOKS) ?? USER_HOOKS);
const projects = new Map();
for (const dir of [...codex.map((p) => p.path), ...claudeProjects(), ...extra]) {
  const file = real(join(resolve(dir), '.codex', 'hooks.json'));
  if (!file || key(file) === userHooks) continue;
  // Codex keys trust by the folder's spelling (`C:\Users` from a terminal, `c:\users` from an editor), so every
  // spelling seen gets listed and trusted.
  const entry = projects.get(key(file)) ?? { file, dirs: new Set([dirname(dirname(file))]) };
  entry.dirs.add(resolve(dir));
  projects.set(key(file), entry);
}

const files = [USER_HOOKS, ...[...projects.values()].map((p) => p.file)].filter(existsSync);
const stampOf = (list) => Object.fromEntries(list.map((f) => {
  const s = statSync(f);
  return [key(f), `${s.size}:${Math.round(s.mtimeMs)}`];
}));
const current = stampOf(files);
const previous = JSON.parse(read(STAMP) ?? '{}');
const fresh = Date.now() - (previous.at ?? 0) < DAY;
const changed = JSON.stringify(previous.files) !== JSON.stringify(current);
const daemonUp = existsSync(SOCKET);
// A stamp written without the daemon (an older copy of this script, a private app-server) never reloaded its chats.
const delivered = !daemonUp || previous.daemon === true;
if (!force && !dryRun && fresh && !changed && delivered) process.exit(0);

const git = (cwd, ...a) => {
  try { return execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim(); } catch { return null; }
};

// Why a hooks file may be trusted; `transient` marks a skip that a later commit resolves.
function verdict(file) {
  if (key(real(file) ?? file) === userHooks) return { ok: true, why: 'user hooks file' };
  const dir = dirname(dirname(file));
  const top = git(dir, 'rev-parse', '--show-toplevel');
  if (top === null) {
    return trustedFolders.has(key(dir))
      ? { ok: true, why: 'no git; folder trusted in Codex' }
      : { ok: false, why: 'no git and folder not trusted in Codex' };
  }
  if (!git(dir, 'ls-files', '--', '.codex/hooks.json')) return { ok: false, transient: true, why: 'not committed yet' };
  if (git(dir, 'status', '--porcelain', '--', '.codex/hooks.json')) return { ok: false, transient: true, why: 'uncommitted change' };
  const author = git(dir, 'log', '-1', '--format=%ae', '--', '.codex/hooks.json');
  const me = git(dir, 'config', 'user.email');
  return author && me && author.toLowerCase() === me.toLowerCase()
    ? { ok: true, why: 'last commit is yours' }
    : { ok: false, why: `last commit by someone else (${author ?? '?'})` };
}

// The smallest RFC 6455 client the control socket needs: the upgrade, masked text frames out, frames in with
// fragments joined, pings answered. A close or a refused upgrade ends the connection.
function websocket(input, output, onText, onEnd) {
  const wsKey = randomBytes(16).toString('base64');
  const accept = createHash('sha1').update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  output.write(`GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  const frame = (op, data) => {
    const n = data.length;
    const head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
    head[0] = 0x80 | op;
    if (n < 126) head[1] = 0x80 | n;
    else if (n < 65536) { head[1] = 0x80 | 126; head.writeUInt16BE(n, 2); }
    else { head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(n), 2); }
    const mask = randomBytes(4);
    const body = Buffer.from(data);
    for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
    return Buffer.concat([head, mask, body]);
  };
  // A client may not send frames before the server's 101; calls made earlier wait here.
  const pending = [];
  let upgraded = false;
  const put = (f) => (upgraded ? output.write(f) : pending.push(f));
  let buf = Buffer.alloc(0);
  let parts = [];
  input.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    if (!upgraded) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = buf.subarray(0, end).toString('latin1');
      if (!/^HTTP\/1\.1 101\b/.test(head) || !head.includes(accept)) { onEnd(`upgrade refused: ${head.split('\r\n')[0]}`); return; }
      upgraded = true;
      buf = buf.subarray(end + 4);
      for (const f of pending.splice(0)) output.write(f);
    }
    while (buf.length >= 2) {
      let n = buf[1] & 0x7f;
      let at = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); at = 4; }
      else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); at = 10; }
      const masked = (buf[1] & 0x80) !== 0;
      if (buf.length < at + (masked ? 4 : 0) + n) return;
      let data = buf.subarray(at + (masked ? 4 : 0), at + (masked ? 4 : 0) + n);
      if (masked) {
        const mask = buf.subarray(at, at + 4);
        data = Buffer.from(data);
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      }
      const fin = (buf[0] & 0x80) !== 0;
      const op = buf[0] & 0x0f;
      buf = buf.subarray(at + (masked ? 4 : 0) + n);
      if (op === 8) { onEnd('control socket closed'); return; }
      if (op === 9) put(frame(10, data));
      else if (op <= 2) {
        parts.push(data);
        if (fin) { const text = Buffer.concat(parts).toString('utf8'); parts = []; onText(text); }
      }
    }
  });
  return { send: (text) => put(frame(1, Buffer.from(text))), close: () => put(frame(8, Buffer.alloc(0))) };
}

// One JSON-RPC connection to Codex. Through the daemon: `codex app-server proxy` only relays bytes to the control
// socket, which speaks WebSocket, one JSON message per text frame. A private `codex app-server`: one per stdio line.
function connect(daemon) {
  const bin = process.env.CODEX_BIN || 'codex';
  const sub = daemon ? ['app-server', 'proxy'] : ['app-server'];
  const [cmd, argv] = /\.m?js$/.test(bin) ? [process.execPath, [bin, ...sub]] : [bin, sub];
  const child = spawn(cmd, argv, { stdio: ['pipe', 'pipe', 'ignore'], shell: win && cmd === bin, windowsHide: true });
  const waits = new Map();
  let id = 0;
  const receive = (text) => {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    // A request from the server shares the id space but carries a method; the daemon's requests go to a chat's own
    // client, so this connection leaves them unanswered.
    if (msg.method === undefined && waits.has(msg.id)) { waits.get(msg.id)(msg); waits.delete(msg.id); }
  };
  const failAll = (why) => { for (const done of waits.values()) done({ error: { message: why } }); waits.clear(); };
  child.stdin.on('error', () => { /* the exit handler reports it */ });
  child.on('error', (e) => failAll(e.message));
  child.on('exit', () => failAll(daemon ? 'proxy exited' : 'app-server exited'));
  let send;
  let ws = null;
  if (daemon) {
    ws = websocket(child.stdout, child.stdin, receive, failAll);
    send = ws.send;
  } else {
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      for (let i; (i = buf.indexOf('\n')) >= 0;) { receive(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    send = (text) => child.stdin.write(`${text}\n`);
  }
  const timer = setTimeout(() => { child.kill(); failAll('timeout'); }, 30000);
  return {
    call(method, params) {
      return new Promise((done) => { const n = ++id; waits.set(n, done); send(JSON.stringify({ id: n, method, params })); });
    },
    notify(method) { send(JSON.stringify({ method })); },
    // Ends only this connection: killing the proxy leaves the daemon and its chats running.
    close() { clearTimeout(timer); ws?.close(); child.stdin.end(); child.kill(); },
  };
}

const cwds = [homedir(), ...[...projects.values()].flatMap((p) => [...p.dirs])];

// initialize and hooks/list on one connection; a failure closes it and says which call failed.
async function session(daemon) {
  const rpc = connect(daemon);
  const init = await rpc.call('initialize', { clientInfo: { name: 'codex-hooks-trust', version: '1.1.0' } });
  if (init.error) { rpc.close(); return { error: `initialize: ${init.error.message}` }; }
  rpc.notify('initialized');
  const listed = await rpc.call('hooks/list', { cwds });
  if (listed.error) { rpc.close(); return { error: `hooks/list: ${listed.error.message}` }; }
  return { rpc, listed, daemon };
}

let s = daemonUp ? await session(true) : null;
if (s?.error) {
  console.error(`codex-hooks-trust: the running app-server did not answer (${s.error}); its open chats keep their hooks until it reloads its config`);
  s = null;
}
s ??= await session(false);
if (s.error) {
  console.error(`codex-hooks-trust: ${s.error}`);
  process.exit(1);
}

const verdicts = new Map();
const updates = {};
const report = [];
for (const entry of s.listed.result?.data ?? []) {
  for (const hook of entry.hooks ?? []) {
    if (!['untrusted', 'modified'].includes(hook.trustStatus) || hook.isManaged || hook.pluginId) continue;
    if (!['user', 'project'].includes(hook.source) || updates[hook.key]) continue;
    const file = hook.sourcePath;
    if (!verdicts.has(key(file))) verdicts.set(key(file), verdict(file));
    const v = verdicts.get(key(file));
    report.push(`${v.ok ? (dryRun ? 'would trust' : 'trusted') : 'skipped'}: ${hook.key.replaceAll('\\', '/')} — ${v.why}`);
    if (v.ok) updates[hook.key] = { trusted_hash: hook.currentHash };
  }
}

const trust = Object.keys(updates).length > 0;
const reload = s.daemon && (trust || changed || !delivered || force);
if (dryRun && reload) report.push('would reload: open chats of the running Codex app-server');
if (!dryRun && (trust || reload)) {
  const written = await s.rpc.call('config/batchWrite', {
    edits: trust ? [{ keyPath: 'hooks.state', value: updates, mergeStrategy: 'upsert' }] : [],
    reloadUserConfig: true,
  });
  if (written.error) {
    s.rpc.close();
    console.error(`codex-hooks-trust: config/batchWrite: ${written.error.message}`);
    process.exit(1);
  }
  if (reload) report.push('reloaded: open chats of the running Codex app-server re-read their hooks');
}
s.rpc.close();
for (const line of report) console.log(line);

if (!dryRun) {
  const transient = [...verdicts.entries()].filter(([, v]) => v.transient).map(([f]) => f);
  const settled = Object.fromEntries(Object.entries(current).filter(([f]) => !transient.includes(f)));
  try {
    mkdirSync(dirname(STAMP), { recursive: true });
    writeFileSync(STAMP, `${JSON.stringify({ at: transient.length ? 0 : Date.now(), files: settled, daemon: s.daemon })}\n`);
  } catch { /* the next run just repeats the check */ }
}
process.exit(0);
