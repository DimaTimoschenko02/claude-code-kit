#!/usr/bin/env node
// Answers the links file-links makes: GET /f/<token>/<name> streams the one file that token was made for, after the same
// checks the link passed (type, root, no hidden folder), redone on every request — a file swapped for a symlink since
// is refused. A linked html page may also load files from its own folder (`/f/<token>/<relative path>`), under the
// same checks. Nothing else is served: no listing, no path in the address.
//
// Port: FILE_LINKS_PORT, else the port of the `base` option, else 8788. Listen on every interface; who may reach it is
// the firewall's business (keep it to the LAN and the VPN).
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { DEFAULT_PORT, PAGE_ASSETS, VISIBLE, basename, check, config, dirname, extOf, isPage, join, lookup, normalize } from '../lib/policy.mjs';

/** Which file a request names, or why none: pure, so a test drives it without a socket. */
export function resolveRequest(pathname, cfg, env = process.env) {
  const m = /^\/f\/([^/]+)\/(.+)$/.exec(pathname);
  if (!m) return { status: 404 };
  const path = lookup(m[1], env);
  if (!path) return { status: 404 };
  let rest;
  try {
    rest = decodeURIComponent(m[2]);
  } catch {
    return { status: 400 };
  }
  const own = check(path, cfg);
  if (!own.real) return { status: 410, reason: own.reason };
  if (rest === basename(own.real) || rest === basename(path)) return { status: 200, file: own.real };
  if (!isPage(own.real)) return { status: 404 };
  // A page's own asset: a relative path below the page's folder, no `..` and no hidden step.
  if (rest.split('/').some((seg) => seg === '' || seg === '.' || seg === '..' || seg.startsWith('.'))) return { status: 404 };
  const asset = normalize(join(dirname(own.real), rest));
  const checked = check(asset, cfg, { asset: true });
  return checked.real ? { status: 200, file: checked.real } : { status: 404 };
}

const TYPES = { ...VISIBLE, ...PAGE_ASSETS };

function send(req, res, file) {
  const size = statSync(file).size;
  const headers = {
    'content-type': TYPES[extOf(file)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'bytes',
    'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(basename(file))}`,
  };
  // A page runs in an opaque origin: its scripts work, but it can reach nothing of this server's beyond plain loads.
  if (isPage(file)) headers['content-security-policy'] = 'sandbox allow-scripts allow-popups allow-forms';
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && size > 0) {
    let start = range[1] === '' ? size - Number(range[2]) : Number(range[1]);
    let end = range[1] === '' || range[2] === '' ? size - 1 : Number(range[2]);
    start = Math.max(0, start);
    end = Math.min(size - 1, end);
    if (start > end) return res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'content-length': size });
  if (req.method === 'HEAD') return res.end();
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

export function handler(env = process.env) {
  return (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405, { allow: 'GET, HEAD' }).end();
    let pathname;
    try {
      pathname = new URL(req.url, 'http://x').pathname;
    } catch {
      return res.writeHead(400).end();
    }
    if (pathname === '/health') return res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
    const r = resolveRequest(pathname, config(env), env);
    if (r.status !== 200) {
      const body = r.status === 410 ? `This link no longer opens: ${r.reason}.\n` : 'Not found.\n';
      return res.writeHead(r.status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end(body);
    }
    try {
      send(req, res, r.file);
    } catch {
      res.writeHead(404).end();
    }
  };
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  let port = Number(process.env.FILE_LINKS_PORT || 0);
  if (!port) {
    try {
      port = Number(new URL(config().base).port) || DEFAULT_PORT;
    } catch {
      port = DEFAULT_PORT;
    }
  }
  createServer(handler()).listen(port, '0.0.0.0', () => process.stdout.write(`file-links: serving on :${port}\n`));
}
