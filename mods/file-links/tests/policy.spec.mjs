// node --test tests/*.spec.mjs — the linker and the server on a real disk (a temp home), apart from the engine's tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const HOME = mkdtempSync(join(tmpdir(), 'file-links-'));
process.env.HOME = HOME;
process.env.XDG_STATE_HOME = join(HOME, 'state');
delete process.env.CLAUDE_CONFIG_DIR;
const env = { ...process.env, CLAUDE_JOB_DIR: join(HOME, '.claude/jobs/abc') };

const { check, config, linkFor, lookup } = await import('../lib/policy.mjs');
const { handler, resolveRequest } = await import('../server/serve.mjs');

const put = (rel, body = 'x') => {
  const p = join(HOME, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, body);
  return p;
};

let gamePort;
let gameServer;
before(async () => {
  put('projects/game/tools/out/b45/volcano/sheet.png', 'PNGDATA');
  put('projects/game/tools/out/report/index.html', '<img src="img/a.png">');
  put('projects/game/tools/out/report/img/a.png', 'A');
  put('projects/game/tools/out/report/data.json', '{"token":"x"}');
  put('projects/game/.claude/state/hidden.png');
  put('notes/plain.png', 'N');
  put('notes/report/page.html', '<p>');
  put('notes/report/style.css', 'p{}');
  put('notes/report/.secret/a.png');
  put('.ssh/key.png');
  put('.claude/jobs/abc/tmp/x.png', 'JOB');
  put('outside/y.png');
  symlinkSync(join(HOME, '.ssh/key.png'), join(HOME, 'notes/escape.png'));
  // A stand-in for a dev server that already shows the game folder.
  gameServer = createServer((_, res) => res.end('game')).listen(0, '127.0.0.1');
  await new Promise((r) => gameServer.once('listening', r));
  gamePort = gameServer.address().port;
  writeFileSync(join(HOME, '.claude/settings.json'), JSON.stringify({
    pluginConfigs: { 'file-links': { options: {
      base: 'http://devbox:1',
      roots: ['~/notes', '~/.claude/jobs', '~/projects'],
      served: [`~/projects/game=http://devbox:${gamePort}`],
    } } },
  }));
});
after(() => {
  gameServer.close();
  rmSync(HOME, { recursive: true, force: true });
});

const up = (game = true) => new Map([['http://devbox:1', true], [`http://devbox:${gamePort}`, game]]);

test('a file under a served folder links to that server, live; the same file goes through ours when it is down', () => {
  const cfg = config(env);
  const cwd = join(HOME, 'projects/game');
  assert.deepEqual(linkFor('tools/out/b45/volcano/sheet.png', cfg, { cwd, env, up: up() }).url,
    `http://devbox:${gamePort}/tools/out/b45/volcano/sheet.png`);
  const viaOurs = linkFor('tools/out/b45/volcano/sheet.png', cfg, { cwd, env, up: up(false) }).url;
  assert.match(viaOurs, /^http:\/\/devbox:1\/f\/[A-Za-z0-9_-]{22}\/sheet\.png$/);
});

test('a job tmp file, ~ and file:// spellings link; one file is always one address', () => {
  const cfg = config(env);
  const a = linkFor('$CLAUDE_JOB_DIR/tmp/x.png', cfg, { cwd: '/', env, up: up() }).url;
  const b = linkFor(`file://${join(HOME, '.claude/jobs/abc/tmp/x.png')}`, cfg, { cwd: '/', env, up: up() }).url;
  assert.match(a, /^http:\/\/devbox:1\/f\/[A-Za-z0-9_-]{22}\/x\.png$/);
  assert.equal(a, b);
  assert.match(linkFor('~/notes/plain.png', cfg, { cwd: '/', env, up: up() }).url, /\/f\/[A-Za-z0-9_-]{22}\/plain\.png$/);
});

test('refused: outside the roots, hidden folders, a symlink out, other types, missing files, the server down', () => {
  const cfg = config(env);
  const at = (raw, u = up()) => linkFor(raw, cfg, { cwd: HOME, env, up: u }).reason;
  assert.equal(at('outside/y.png'), 'outside the shared folders');
  assert.equal(at('.ssh/key.png'), 'outside the shared folders');
  assert.equal(at('projects/game/.claude/state/hidden.png'), 'inside a hidden folder');
  assert.equal(at('notes/report/.secret/a.png'), 'inside a hidden folder');
  assert.equal(at('notes/escape.png'), 'a link out of the shared folders');
  assert.equal(at('projects/game/tools/out/report/data.json'), '.json is not a type a browser shows');
  assert.equal(at('notes/none.png'), 'no such file');
  assert.equal(at('/etc/passwd'), '.? is not a type a browser shows');
  assert.equal(at('/etc/x.png'), 'outside the shared folders');
  assert.match(at('notes/plain.png', new Map([['http://devbox:1', false]])), /link server is not running/);
});

test('the server streams the linked file, a page its own assets, and nothing else', async () => {
  const cfg = config(env);
  const plain = linkFor('~/notes/plain.png', cfg, { cwd: '/', env, up: up() }).url;
  const page = linkFor('~/notes/report/page.html', cfg, { cwd: '/', env, up: up() }).url;
  const path = (u) => new URL(u).pathname;
  const tokenPage = path(page).split('/')[2];
  assert.equal(resolveRequest(path(plain), cfg, env).file, join(HOME, 'notes/plain.png'));
  assert.equal(resolveRequest(`/f/${tokenPage}/style.css`, cfg, env).file, join(HOME, 'notes/report/style.css'));
  assert.equal(resolveRequest(`/f/${tokenPage}/.secret/a.png`, cfg, env).status, 404);
  assert.equal(resolveRequest(`/f/${tokenPage}/..%2F..%2F.ssh%2Fkey.png`, cfg, env).status, 404);
  assert.equal(resolveRequest(`${path(plain).replace(/plain\.png$/, '')}other.png`, cfg, env).status, 404);
  assert.equal(resolveRequest('/f/AAAAAAAAAAAAAAAAAAAAAA/x.png', cfg, env).status, 404);
  assert.equal(resolveRequest(`/f/../../etc/passwd`, cfg, env).status, 404);

  const server = createServer(handler(env)).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await fetch(base + path(plain));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.equal(await r.text(), 'N');
    const part = await fetch(base + path(plain), { headers: { range: 'bytes=0-0' } });
    assert.equal(part.status, 206);
    const html = await fetch(base + path(page));
    assert.match(html.headers.get('content-security-policy'), /^sandbox/);
    assert.equal((await fetch(base + '/')).status, 404);
    assert.equal((await fetch(base + path(plain), { method: 'POST' })).status, 405);
  } finally {
    server.close();
  }
});

test('a file swapped for a symlink after its link was made is refused at the door', () => {
  const cfg = config(env);
  const p = put('notes/swap.png', 'S');
  const url = linkFor('~/notes/swap.png', cfg, { cwd: '/', env, up: up() }).url;
  rmSync(p);
  symlinkSync(join(HOME, '.ssh/key.png'), p);
  const r = resolveRequest(new URL(url).pathname, cfg, env);
  assert.equal(r.status, 410);
  assert.equal(lookup(new URL(url).pathname.split('/')[2], env), p);
});

test('the CLI prints one link per line and names what it refused', () => {
  const cli = new URL('../bin/file-link.mjs', import.meta.url).pathname;
  const out = execFileSync('node', [cli, '--json', '--cwd', HOME, '--', 'notes/plain.png', 'outside/y.png'], { env, encoding: 'utf8' });
  const { results } = JSON.parse(out);
  assert.equal(results[1].reason, 'outside the shared folders');
  // Nothing listens on devbox:1 here, so even the good file gets no link: a dead address is never handed out.
  assert.match(results[0].reason, /link server is not running/);
  assert.equal(check(join(HOME, 'notes/plain.png'), config(env)).real, join(HOME, 'notes/plain.png'));
});

test('a bare name is found beside a file the same text named in full', () => {
  put('notes/sheet/1_a.png', 'A');
  put('notes/sheet/sheet.png', 'S');
  const cli = new URL('../bin/file-link.mjs', import.meta.url).pathname;
  const out = execFileSync('node', [cli, '--json', '--cwd', join(HOME, 'notes'), '--', 'sheet/sheet.png', '1_a.png', '2_b.png'], { env, encoding: 'utf8' });
  const { results } = JSON.parse(out);
  // Without a running link server every answer is a reason; the reason tells which file was found.
  assert.match(results[1].reason, /link server is not running/);
  assert.equal(results[2].reason, 'no such file');
});
