import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'codex-hooks-trust.mjs');

// A stand-in `codex`. `app-server`: answers initialize and hooks/list (from FAKE_HOOKS) as JSON lines on stdio.
// `app-server proxy`: the running daemon's control socket as the proxy relays it, an HTTP upgrade and then WebSocket
// frames. There every answer comes after a ping and in two fragments, the hooks/list answer is padded past 64 KiB and
// follows a server request reusing the asked id, so the script's framing and id matching are exercised.
// FAKE_PROXY_DEAD makes the proxy fail the way it does on a socket nobody listens on. Every request is logged to
// FAKE_LOG with the mode it came through.
const FAKE = String.raw`
import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
const hooks = JSON.parse(process.env.FAKE_HOOKS);
const proxy = process.argv.includes('proxy');
const log = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + '\n');
if (proxy && process.env.FAKE_PROXY_DEAD) {
  process.stderr.write('Error: failed to connect to socket: Connection refused\n');
  process.exit(1);
}
function answer(msg) {
  if (msg.method !== 'hooks/list') return { id: msg.id, result: {} };
  const data = msg.params.cwds.map((cwd) => ({ cwd, hooks: hooks.filter((h) => h.cwd === undefined || h.cwd === cwd), errors: [], warnings: [] }));
  return { id: msg.id, result: proxy ? { data, padding: 'x'.repeat(70000) } : { data } };
}
if (!proxy) {
  createInterface({ input: process.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    log({ ...msg, mode: 'app-server' });
    if (msg.id != null) process.stdout.write(JSON.stringify(answer(msg)) + '\n');
  });
} else {
  const frame = (first, data) => {
    const n = data.length;
    const head = n < 126 ? Buffer.from([first, n]) : n < 65536 ? Buffer.from([first, 126, n >> 8, n & 255]) : Buffer.alloc(10);
    if (n >= 65536) { head[0] = first; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
    return Buffer.concat([head, data]);
  };
  const send = (text) => {
    const data = Buffer.from(text);
    const cut = data.length >> 1;
    process.stdout.write(Buffer.concat([frame(0x89, Buffer.from('ping')), frame(0x01, data.subarray(0, cut)), frame(0x80, data.subarray(cut))]));
  };
  let buf = Buffer.alloc(0);
  let upgraded = false;
  process.stdin.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (!upgraded) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const key = /sec-websocket-key:\s*(\S+)/i.exec(buf.subarray(0, end).toString())[1];
      const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      process.stdout.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      upgraded = true;
      buf = buf.subarray(end + 4);
    }
    while (buf.length >= 6) {
      let n = buf[1] & 0x7f;
      let at = 2;
      if (n === 126) { n = buf.readUInt16BE(2); at = 4; } else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); at = 10; }
      if (!(buf[1] & 0x80)) throw new Error('client frame not masked');
      if (buf.length < at + 4 + n) return;
      const mask = buf.subarray(at, at + 4);
      const data = Buffer.from(buf.subarray(at + 4, at + 4 + n));
      for (let i = 0; i < n; i++) data[i] ^= mask[i & 3];
      const op = buf[0] & 0x0f;
      buf = buf.subarray(at + 4 + n);
      if (op === 10) { log({ mode: 'proxy', pong: data.toString() }); continue; }
      if (op === 8) { log({ mode: 'proxy', close: true }); continue; }
      const msg = JSON.parse(data.toString());
      log({ ...msg, mode: 'proxy' });
      if (msg.id == null) continue;
      if (msg.method === 'hooks/list') send(JSON.stringify({ id: msg.id, method: 'item/tool/requestUserInput', params: {} }));
      send(JSON.stringify(answer(msg)));
    }
  });
}
`;

const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

function world(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-hooks-trust-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'hooks.json'), '{"hooks":{}}\n');
  const fake = join(root, 'fake-app-server.mjs');
  writeFileSync(fake, FAKE);
  const project = (name, { email, dirty, git: inGit = true } = {}) => {
    const dir = join(root, name);
    mkdirSync(join(dir, '.codex'), { recursive: true });
    writeFileSync(join(dir, '.codex', 'hooks.json'), '{"hooks":{}}\n');
    if (inGit) {
      git(dir, 'init', '-q');
      git(dir, 'config', 'user.email', 'owner@example.com');
      git(dir, 'config', 'user.name', 'owner');
      git(dir, 'add', '.');
      git(dir, '-c', `user.email=${email ?? 'owner@example.com'}`, 'commit', '-q', '-m', 'hooks');
      if (dirty) writeFileSync(join(dir, '.codex', 'hooks.json'), '{"hooks":{"Stop":[]}}\n');
    }
    return dir;
  };
  const configure = ({ codexProjects = [], claudeProjects = [] }) => {
    writeFileSync(join(codexHome, 'config.toml'), codexProjects
      .map(([dir, trust]) => `[projects.'${dir}']\ntrust_level = "${trust}"\n`).join('\n'));
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(claudeProjects.map((d) => [d, {}])) }));
  };
  const hook = (file, event, status = 'untrusted', extra = {}) => ({
    key: `${file}:${event}:0:0`, sourcePath: file, source: 'project', trustStatus: status,
    currentHash: `sha256:${event}`, isManaged: false, ...extra,
  });
  const log = join(root, 'requests.jsonl');
  const env = {};
  const run = (hooks, ...args) => {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, CODEX_BIN: fake, FAKE_HOOKS: JSON.stringify(hooks), FAKE_LOG: log, ...env },
    });
    let requests = [];
    try { requests = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { /* none */ }
    rmSync(log, { force: true });
    return { ...result, requests, written: requests.find((r) => r.method === 'config/batchWrite')?.params };
  };
  // A running daemon shows itself by its control socket; the stand-in proxy only needs the path to exist.
  const daemon = () => {
    mkdirSync(join(codexHome, 'app-server-control'), { recursive: true });
    writeFileSync(join(codexHome, 'app-server-control', 'app-server-control.sock'), '');
  };
  const stamp = () => JSON.parse(readFileSync(join(codexHome, 'hooks-trust.stamp.json'), 'utf8'));
  return { root, home, codexHome, env, project, configure, hook, run, daemon, stamp };
}

const calls = (result) => result.requests.filter((r) => r.method);

await test('trusts the user hooks file and hooks the owner committed, never a foreign or uncommitted one', (t) => {
  const w = world(t);
  const own = w.project('own');
  const foreign = w.project('foreign', { email: 'stranger@example.com' });
  const dirty = w.project('dirty', { dirty: true });
  w.configure({ claudeProjects: [own, foreign, dirty] });
  const userHook = { ...w.hook(join(w.codexHome, 'hooks.json'), 'session_start', 'modified'), source: 'user' };
  const hooks = [
    userHook,
    w.hook(join(own, '.codex', 'hooks.json'), 'pre_tool_use'),
    w.hook(join(own, '.codex', 'hooks.json'), 'stop', 'trusted'),
    w.hook(join(foreign, '.codex', 'hooks.json'), 'pre_tool_use'),
    w.hook(join(dirty, '.codex', 'hooks.json'), 'pre_tool_use'),
    w.hook(join(own, '.codex', 'hooks.json'), 'post_tool_use', 'untrusted', { pluginId: 'some-plugin' }),
    w.hook(join(own, '.codex', 'hooks.json'), 'session_end', 'untrusted', { isManaged: true }),
  ];
  const result = w.run(hooks);
  assert.equal(result.status, 0, result.stderr);
  const list = result.requests.find((r) => r.method === 'hooks/list');
  assert.ok(list.params.cwds.includes(own) && list.params.cwds.includes(foreign));
  assert.deepEqual(result.written.edits[0].keyPath, 'hooks.state');
  assert.deepEqual(result.written.edits[0].value, {
    [userHook.key]: { trusted_hash: 'sha256:session_start' },
    [hooks[1].key]: { trusted_hash: 'sha256:pre_tool_use' },
  });
  assert.match(result.stdout, /skipped: .*foreign.* — last commit by someone else/);
  assert.match(result.stdout, /skipped: .*dirty.* — uncommitted change/);
});

await test('a folder outside git is trusted only when Codex marks it trusted', (t) => {
  const w = world(t);
  const trusted = w.project('plain-trusted', { git: false });
  const untrusted = w.project('plain-untrusted', { git: false });
  w.configure({ codexProjects: [[trusted, 'trusted'], [untrusted, 'untrusted']] });
  const hooks = [w.hook(join(trusted, '.codex', 'hooks.json'), 'pre_tool_use'), w.hook(join(untrusted, '.codex', 'hooks.json'), 'pre_tool_use')];
  const result = w.run(hooks);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(Object.keys(result.written.edits[0].value), [hooks[0].key]);
  assert.match(result.stdout, /skipped: .*plain-untrusted.* — no git and folder not trusted in Codex/);
});

await test('a project reached by two paths gets a trust key under each, as Codex looks them up by spelling', (t) => {
  const w = world(t);
  const own = w.project('own');
  const link = join(w.root, 'own-link');
  symlinkSync(own, link, 'junction');
  w.configure({ claudeProjects: [own, link] });
  const hooks = [w.hook(join(own, '.codex', 'hooks.json'), 'pre_tool_use'), w.hook(join(link, '.codex', 'hooks.json'), 'pre_tool_use')];
  hooks[0].cwd = own;
  hooks[1].cwd = link;
  const result = w.run(hooks);
  const cwds = result.requests.find((r) => r.method === 'hooks/list').params.cwds;
  assert.deepEqual(cwds.filter((c) => c === own || c === link).sort(), [link, own].sort());
  assert.deepEqual(Object.keys(result.written.edits[0].value).sort(), hooks.map((h) => h.key).sort());
});

await test('an unchanged set of hooks files skips the app-server; --dry-run writes nothing', (t) => {
  const w = world(t);
  const own = w.project('own');
  w.configure({ claudeProjects: [own] });
  const hooks = [w.hook(join(own, '.codex', 'hooks.json'), 'pre_tool_use')];
  const dry = w.run(hooks, '--dry-run');
  assert.equal(dry.written, undefined);
  assert.match(dry.stdout, /would trust: .*own/);
  assert.equal(w.run(hooks).requests.length > 0, true, 'first real run asks the app-server');
  assert.equal(w.run(hooks).requests.length, 0, 'second run is stamped');
  appendFileSync(join(own, '.codex', 'hooks.json'), ' ');
  git(own, 'commit', '-q', '-am', 'change hooks');
  assert.ok(w.run(hooks).requests.length > 0, 'a changed hooks file asks again');
  assert.ok(w.run(hooks, '--force').requests.length > 0);
});

await test('an uncommitted hooks file keeps the stamp open until it is committed', (t) => {
  const w = world(t);
  const dirty = w.project('dirty', { dirty: true });
  w.configure({ claudeProjects: [dirty] });
  const hooks = [w.hook(join(dirty, '.codex', 'hooks.json'), 'pre_tool_use')];
  assert.equal(w.run(hooks).written, undefined);
  git(dirty, 'commit', '-q', '-am', 'commit hooks');
  const after = w.run(hooks);
  assert.deepEqual(Object.keys(after.written.edits[0].value), [hooks[0].key]);
});

await test('a missing or failing app-server never fails the caller badly', (t) => {
  const w = world(t);
  const own = w.project('own');
  w.configure({ claudeProjects: [own] });
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, HOME: w.home, USERPROFILE: w.home, CODEX_HOME: w.codexHome, CODEX_BIN: join(w.root, 'nope.mjs') },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /codex-hooks-trust: initialize/);
});

await test('without a daemon a private app-server takes the calls and nothing is reloaded', (t) => {
  const w = world(t);
  const own = w.project('own');
  w.configure({ claudeProjects: [own] });
  const trusted = [w.hook(join(own, '.codex', 'hooks.json'), 'stop', 'trusted')];
  const alone = w.run(trusted);
  assert.equal(alone.status, 0, alone.stderr);
  assert.ok(calls(alone).length > 0 && calls(alone).every((r) => r.mode === 'app-server'));
  assert.equal(alone.written, undefined, 'a private app-server has no open chats to reload');
  assert.doesNotMatch(alone.stdout, /reloaded/);
  assert.equal(w.stamp().daemon, false);
});

await test('a running daemon gets the calls through the proxy, so its open chats reload their hooks', (t) => {
  const w = world(t);
  const own = w.project('own');
  w.configure({ claudeProjects: [own] });
  w.daemon();
  const hooks = [w.hook(join(own, '.codex', 'hooks.json'), 'pre_tool_use')];
  const dry = w.run(hooks, '--dry-run');
  assert.equal(dry.written, undefined);
  assert.match(dry.stdout, /would trust: .*own/);
  assert.match(dry.stdout, /would reload: open chats/);
  const result = w.run(hooks);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls(result).every((r) => r.mode === 'proxy'), 'every call went to the daemon');
  assert.ok(result.requests.some((r) => r.pong === 'ping'), 'a ping got its pong');
  assert.equal(result.written.reloadUserConfig, true);
  assert.deepEqual(result.written.edits[0].value, { [hooks[0].key]: { trusted_hash: 'sha256:pre_tool_use' } });
  assert.match(result.stdout, /trusted: .*own/);
  assert.match(result.stdout, /reloaded: open chats/);
  assert.equal(w.stamp().daemon, true);
  assert.equal(w.run(hooks).requests.length, 0, 'an unchanged set after a delivered reload is stamped');
});

await test('a removed hook leaves nothing to trust, yet the daemon reloads: one batchWrite with no edits', (t) => {
  const w = world(t);
  const own = w.project('own');
  w.configure({ claudeProjects: [own] });
  w.daemon();
  const hooks = [w.hook(join(own, '.codex', 'hooks.json'), 'stop', 'trusted')];
  assert.deepEqual(w.run(hooks).written, { edits: [], reloadUserConfig: true });
  writeFileSync(join(own, '.codex', 'hooks.json'), '{"hooks":{"Stop":[]}}\n');
  git(own, 'commit', '-q', '-am', 'remove a hook');
  const after = w.run([]);
  assert.deepEqual(after.written, { edits: [], reloadUserConfig: true });
  assert.match(after.stdout, /reloaded: open chats/);
});

await test('a stamp written without the daemon (an older copy, a private app-server) reloads the daemon once', (t) => {
  const w = world(t);
  const own = w.project('own');
  w.configure({ claudeProjects: [own] });
  const hooks = [w.hook(join(own, '.codex', 'hooks.json'), 'stop', 'trusted')];
  w.run(hooks);
  assert.equal(w.stamp().daemon, false);
  w.daemon();
  const once = w.run(hooks);
  assert.ok(calls(once).every((r) => r.mode === 'proxy'));
  assert.deepEqual(once.written, { edits: [], reloadUserConfig: true });
  assert.equal(w.run(hooks).requests.length, 0);
});

await test('a daemon that does not answer leaves the work to a private app-server', (t) => {
  const w = world(t);
  const own = w.project('own');
  w.configure({ claudeProjects: [own] });
  w.daemon();
  w.env.FAKE_PROXY_DEAD = '1';
  const hooks = [w.hook(join(own, '.codex', 'hooks.json'), 'pre_tool_use')];
  const result = w.run(hooks);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /the running app-server did not answer \(initialize: proxy exited\)/);
  assert.ok(calls(result).every((r) => r.mode === 'app-server'));
  assert.deepEqual(Object.keys(result.written.edits[0].value), [hooks[0].key]);
  assert.doesNotMatch(result.stdout, /reloaded/);
  assert.equal(w.stamp().daemon, false, 'the next run tries the daemon again');
});
