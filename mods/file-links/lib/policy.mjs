// What may be linked and how: one module for the CLI the mod runs and for the server that answers the links, so the two
// never disagree about a file. Both read the mod's options from the Claude settings file, the only place they live.
//
// A file is linked only when it is a type a browser shows (pictures, video, audio, html, pdf), sits inside an allowed
// root after every symlink is resolved, and no folder below that root is hidden (`.ssh`, `.git`, `.env.d`). A link names
// the file by an unguessable token, so nothing on the network can list or guess what else is under a root.
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { hostname, homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { connect } from 'node:net';

export const PLUGIN = 'file-links';
export const DEFAULT_PORT = 8788;
export const DEFAULT_ROOTS = ['~', '~/.claude/jobs', '/tmp'];

/** Types a browser shows inline, by extension: the only files a link is made for. */
export const VISIBLE = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml',
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', pdf: 'application/pdf',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac',
};

/** What a linked html page may load from its own folder besides visible files: its styles, scripts and fonts. */
export const PAGE_ASSETS = {
  css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  woff: 'font/woff', woff2: 'font/woff2',
};

export const extOf = (path) => {
  const m = /\.([A-Za-z0-9]+)$/.exec(basename(path));
  return m ? m[1].toLowerCase() : '';
};

export const isPage = (path) => /^html?$/.test(extOf(path));

const home = () => process.env.HOME || homedir();

/** `~`, `~/x`, `$HOME`, `$CLAUDE_JOB_DIR` / `${CLAUDE_JOB_DIR}` and a `file://` URL, as a shell or a browser reads them. */
export function expand(raw, { cwd = process.cwd(), env = process.env } = {}) {
  let p = String(raw).trim();
  if (/^file:\/\//i.test(p)) {
    try {
      p = decodeURIComponent(new URL(p).pathname);
    } catch {
      return null;
    }
  }
  p = p.replace(/^\$\{?(HOME|CLAUDE_JOB_DIR)\}?(?=\/|$)/, (_, name) => env[name] ?? `\0`);
  if (p.includes('\0')) return null;
  if (p === '~' || p.startsWith('~/')) p = home() + p.slice(1);
  return normalize(isAbsolute(p) ? p : resolve(cwd, p));
}

function settingsPath(env = process.env) {
  return join(env.CLAUDE_CONFIG_DIR || join(home(), '.claude'), 'settings.json');
}

/** The mod's options as the settings file holds them, with the defaults the manifest declares. */
export function readOptions(env = process.env) {
  let options = {};
  try {
    const settings = JSON.parse(readFileSync(settingsPath(env), 'utf8'));
    options = settings?.pluginConfigs?.[PLUGIN]?.options ?? {};
  } catch {
    // no settings, or a half-written one: the defaults hold
  }
  const list = (v, fallback) => (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : fallback);
  return {
    base: typeof options.base === 'string' ? options.base : '',
    roots: list(options.roots, DEFAULT_ROOTS),
    served: list(options.served, []),
  };
}

const realOrNull = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

const inside = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Options turned into absolute, resolved roots; a root that does not exist is dropped. */
export function config(env = process.env) {
  const o = readOptions(env);
  const ctx = { env, cwd: '/' };
  const served = o.served.flatMap((entry) => {
    const at = String(entry).indexOf('=');
    if (at < 1) return [];
    const dir = expand(String(entry).slice(0, at), ctx);
    const url = String(entry).slice(at + 1).replace(/\/+$/, '');
    if (!dir || !/^https?:\/\/[^/\s]+$/i.test(url)) return [];
    return [{ dir, real: realOrNull(dir), url }];
  }).filter((s) => s.real);
  const roots = [...o.roots.map((r) => expand(r, ctx)), ...served.map((s) => s.dir)]
    .filter(Boolean)
    .flatMap((lexical) => {
      const real = realOrNull(lexical);
      return real ? [{ lexical, real }] : [];
    })
    .sort((a, b) => b.real.length - a.real.length);
  const port = DEFAULT_PORT;
  const base = (o.base || `http://${hostname()}:${port}`).replace(/\/+$/, '');
  return { base, roots, served };
}

/** The longest root holding `path` on that side (`lexical` before any disk access, `real` after). */
function rootOf(path, roots, side) {
  return roots.filter((r) => inside(path, r[side])).sort((a, b) => b[side].length - a[side].length)[0] ?? null;
}

const hiddenBelow = (path, root) =>
  path.slice(root.length).split(sep).some((seg) => seg.startsWith('.') && seg.length > 0);

/**
 * Checks one absolute path; `{ real }` when it may be linked, else `{ reason }` in words the model and the owner read.
 * `assetOf` set: the file is loaded by that linked page, so its styles, scripts and fonts pass too.
 */
export function check(path, cfg, { asset = false } = {}) {
  if (!path || !isAbsolute(path) || path.includes('\0')) return { reason: 'not a file path' };
  const ext = extOf(path);
  const allowed = asset ? { ...VISIBLE, ...PAGE_ASSETS } : VISIBLE;
  if (!allowed[ext]) return { reason: `.${ext || '?'} is not a type a browser shows` };
  // Spelt inside a root before the disk is touched: no probing of automounts or other users' folders.
  const lexical = rootOf(path, cfg.roots, 'lexical');
  if (!lexical) return { reason: 'outside the shared folders' };
  if (hiddenBelow(path, lexical.lexical)) return { reason: 'inside a hidden folder' };
  const real = realOrNull(path);
  if (!real) return { reason: 'no such file' };
  const root = rootOf(real, cfg.roots, 'real');
  if (!root) return { reason: 'a link out of the shared folders' };
  if (hiddenBelow(real, root.real)) return { reason: 'inside a hidden folder' };
  if (!allowed[extOf(real)]) return { reason: 'a link to another type of file' };
  let st;
  try {
    st = statSync(real);
  } catch {
    return { reason: 'no such file' };
  }
  if (!st.isFile()) return { reason: 'not a file' };
  return { real, size: st.size };
}

export function stateDir(env = process.env) {
  return join(env.XDG_STATE_HOME || join(home(), '.local', 'state'), PLUGIN);
}

function secret(dir) {
  const file = join(dir, 'secret');
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' });
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err; // a parallel session wrote it first: use that one
    }
  }
  return readFileSync(file);
}

export const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;

/** The same file always gets the same token, so a link stays one address however often it is made. */
export function register(real, env = process.env) {
  const dir = stateDir(env);
  const token = createHmac('sha256', secret(dir)).update(real).digest('base64url').slice(0, 22);
  const links = join(dir, 'links');
  const entry = join(links, token);
  if (!existsSync(entry)) {
    mkdirSync(links, { recursive: true, mode: 0o700 });
    writeFileSync(entry, JSON.stringify({ path: real, at: new Date().toISOString() }), { mode: 0o600 });
  }
  return token;
}

export function lookup(token, env = process.env) {
  if (!TOKEN_RE.test(token)) return null;
  try {
    const { path } = JSON.parse(readFileSync(join(stateDir(env), 'links', token), 'utf8'));
    return typeof path === 'string' ? path : null;
  } catch {
    return null;
  }
}

// Parentheses too: a markdown link target ends at the first `)`.
const encodeSegment = (s) => encodeURIComponent(s).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodePath = (rel) => rel.split(sep).map(encodeSegment).join('/');

/** Whether something listens on the URL's port here: a link to a server that is down is as dead as a path. */
export function listening(url, timeoutMs = 300) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return Promise.resolve(false);
  }
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port });
    const end = (ok) => {
      socket.destroy();
      done(ok);
    };
    socket.setTimeout(timeoutMs, () => end(false));
    socket.once('connect', () => end(true));
    socket.once('error', () => end(false));
  });
}

/**
 * One raw spelling (`tools/out/x.png`, `~/x.png`, `$CLAUDE_JOB_DIR/tmp/x.png`, `file:///…`) to `{ url }` or `{ reason }`.
 * A file under a folder another server already shows (`served`) links there, live; every other file through ours.
 */
export function linkFor(raw, cfg, { cwd, env = process.env, up }) {
  const path = expand(raw, { cwd, env });
  if (!path) return { reason: 'not a file path' };
  const checked = check(path, cfg);
  if (!checked.real) return checked;
  const served = cfg.served.find((s) => inside(checked.real, s.real) && up.get(s.url));
  if (served) return { url: `${served.url}/${encodePath(checked.real.slice(served.real.length + 1))}`, path: checked.real };
  if (!up.get(cfg.base)) return { reason: `the link server is not running (${cfg.base})`, path: checked.real };
  const token = register(checked.real, env);
  return { url: `${cfg.base}/f/${token}/${encodeSegment(basename(checked.real))}`, path: checked.real };
}

/** Whether each server a link could point at answers, asked once per call. */
export async function servers(cfg) {
  const urls = [cfg.base, ...cfg.served.map((s) => s.url)];
  const answers = await Promise.all(urls.map((u) => listening(u)));
  return new Map(urls.map((u, i) => [u, answers[i]]));
}

export { dirname, basename, join, normalize };
