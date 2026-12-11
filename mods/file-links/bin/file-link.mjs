#!/usr/bin/env node
// Turns file paths into http links that open on the machine the owner reads from.
//
//   file-link <path>...                         one link per line; a path that gets none goes to stderr with why (exit 1)
//   file-link --json [--cwd <dir>] -- <path>... {"results":[{"input","url"}|{"input","reason"}]} for the mod
//
// A path may be relative (to --cwd, else the current folder), `~/…`, `$CLAUDE_JOB_DIR/…` or a `file://` URL.
import { config, linkFor, servers } from '../lib/policy.mjs';

const args = process.argv.slice(2);
let json = false;
let cwd = process.cwd();
const inputs = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--') {
    inputs.push(...args.slice(i + 1));
    break;
  }
  if (a === '--json') json = true;
  else if (a === '--cwd') cwd = args[++i] ?? cwd;
  else inputs.push(a);
}

const cfg = config();
const up = await servers(cfg);
const results = inputs.map((input) => {
  try {
    const r = linkFor(input, cfg, { cwd, up });
    return r.url ? { input, url: r.url } : { input, reason: r.reason };
  } catch (err) {
    return { input, reason: `failed: ${err?.message ?? err}` };
  }
});

if (json) {
  process.stdout.write(JSON.stringify({ results }) + '\n');
} else {
  for (const r of results) {
    if (r.url) process.stdout.write(r.url + '\n');
    else process.stderr.write(`${r.input}: ${r.reason}\n`);
  }
  if (!inputs.length) process.stderr.write('usage: file-link <path>...\n');
  process.exitCode = !inputs.length || results.some((r) => !r.url) ? 1 : 0;
}
