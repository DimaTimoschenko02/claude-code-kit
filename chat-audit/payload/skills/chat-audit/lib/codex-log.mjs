// Codex session logs as they lie on disk: which files there are, and their bytes whatever the packing.
//
// Codex writes `rollout-<time>-<id>.jsonl` and after about a week of silence packs it into `….jsonl.zst`. A reader that
// matches `.jsonl` alone loses all but the last week without an error: on one machine 1896 of 2110 logs were packed.
// So every reader takes the list and the bytes from here. Rules:
//   - live (sessions/) and archived (archived_sessions/) logs are one list; a log found twice — packed and not, or in
//     both folders — is one session, and the unpacked file wins, because that is the one Codex is appending to;
//   - reading a packed log on a Node without zstd is an error with the way out, never an empty log. Listing is not:
//     a tool that looks at the last days only never opens a packed one.
// Only node: imports, so the file can be copied as it is.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { pipeline, Transform } from 'node:stream';
import zlib from 'node:zlib';

const LOG = /^rollout-.*\.jsonl(?:\.zst)?$/;
const CHUNK = 1 << 20, HEAD = 1 << 16;
// Compressed bytes read at a time: the first line is nearly always in the first step, the last step is the whole file.
const STEPS = [1 << 15, 1 << 18, Infinity];

export const isPacked = (file) => file.endsWith('.zst');
export const isCodexLog = (file) => LOG.test(path.basename(file));
/** Name of a log without its packing and extension: the same before and after Codex packs the file. */
export const logName = (file) => path.basename(file).replace(/\.jsonl(?:\.zst)?$/, '');

const NO_ZSTD = 'ERR_NO_ZSTD';
function needZstd(file) {
  if (zlib.zstdDecompressSync && zlib.createZstdDecompress) return;
  throw Object.assign(new Error(`${file} is packed with zstd and Node ${process.versions.node} cannot unpack it: run on Node 22.15+ (or 23.8+)`),
    { code: NO_ZSTD });
}
/** Node unpacks a cut file without an error and returns less, so the length is checked against the frame header. */
function whenCut(file, got, expected) {
  return got < (expected ?? 0) ? new Error(`${file}: packed log is cut, ${got} of ${expected} bytes unpacked`) : null;
}
/** An unpack error says «unexpected end of file» and not of which one; system errors name the file already. */
function named(file, error) {
  if (!error.message.includes(file)) error.message = `${file}: ${error.message}`;
  return error;
}
/** For a loop over many logs: one broken log is reported and passed over, a Node that can read none of them is not. */
export function skipBroken(error) {
  if (error.code === NO_ZSTD) throw error;
  console.error(`skip ${error.message}`);
}

export function codexLogDirs(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  return [path.join(codexHome, 'sessions'), path.join(codexHome, 'archived_sessions')];
}

function* logsUnder(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* logsUnder(p);
    else if (LOG.test(e.name)) yield p;
  }
}

/** Every Codex log under the folders, one file per session log. */
export function codexLogs(dirs = codexLogDirs()) {
  const found = new Map();
  for (const dir of dirs) {
    for (const file of logsUnder(dir)) {
      const known = found.get(logName(file));
      if (!known || (isPacked(known) && !isPacked(file))) found.set(logName(file), file);
    }
  }
  return [...found.values()];
}

/**
 * The latest time a transcript can have been written to, ms: when it is inside a window, read the log and go by its records.
 * Codex on Windows leaves the start of the session as mtime, so a chat that went on for hours looks untouched since it was
 * opened. ctime is the file system's own and no program sets it. A packed log gets the time of the packing, about a week after
 * its last record: it costs a read there, so this is not the age of a chat. Elsewhere mtime is right, packed or not.
 */
export function lastWrite(file, st = fs.statSync(file), platform = process.platform) {
  return platform === 'win32' && isCodexLog(file) ? Math.max(st.mtimeMs, st.ctimeMs) : st.mtimeMs;
}

/** Unpacked size from the zstd frame header (RFC 8878, 3.1.1.1), or null when the header does not carry it. */
function frameSize(head) {
  if (head.length < 18 || head.readUInt32LE(0) !== 0xfd2fb528) return null;
  const flags = head[4], single = (flags >> 5) & 1;
  const at = 5 + (single ? 0 : 1) + [0, 1, 2, 4][flags & 3];
  if (flags >> 6 === 0) return single ? head[at] : null;
  if (flags >> 6 === 1) return head.readUInt16LE(at) + 256;
  return flags >> 6 === 2 ? head.readUInt32LE(at) : Number(head.readBigUInt64LE(at));
}

function readHead(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(bytes, fs.fstatSync(fd).size));
    let read = 0;
    for (let n; read < buf.length && (n = fs.readSync(fd, buf, read, buf.length - read, read)) > 0;) read += n;
    return { data: buf.subarray(0, read), whole: read < bytes };
  } finally { fs.closeSync(fd); }
}

/** Size of the log's text in bytes: what an audit has to read, not what the file takes on disk. */
export function logBytes(file) {
  const { size } = fs.statSync(file);
  return isPacked(file) ? frameSize(readHead(file, 18).data) ?? size : size;
}

function* packedChunks(file) {
  needZstd(file);
  let given = 0;
  for (const step of STEPS) {
    const { data, whole } = readHead(file, step);
    // Output in one buffer of the known size: collecting it in pieces doubles the peak on a large log.
    const chunkSize = whole ? Math.max(CHUNK, Math.min(frameSize(data) ?? 0, 1 << 30) + 64) : CHUNK;
    let text;
    try { text = zlib.zstdDecompressSync(data, { chunkSize, ...(whole ? {} : { finishFlush: zlib.constants.ZSTD_e_continue }) }); }
    catch (e) { throw named(file, e); }
    if (text.length > given) yield text.subarray(given);
    given = text.length;
    if (!whole) continue;
    const cut = whenCut(file, given, frameSize(data));
    if (cut) throw cut;
    return;
  }
}

function* plainChunks(file) {
  const fd = fs.openSync(file, 'r');
  try {
    // A small first part: most callers want the first line only.
    let buf = Buffer.allocUnsafe(HEAD);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
      yield buf.subarray(0, n);
      if (buf.length < CHUNK) buf = Buffer.allocUnsafe(CHUNK);
    }
  } finally { fs.closeSync(fd); }
}

/**
 * Bytes of any log, unpacked, synchronously. A chunk is valid until the next one is asked for. Stopping early is cheap:
 * the head of a packed log is unpacked first, the rest only when it is needed. Node has no synchronous streaming
 * unpacker, so a packed log read to the end is held whole — one log at a time; openLog streams.
 */
export const logChunks = (file) => (isPacked(file) ? packedChunks(file) : plainChunks(file));

/** Bytes of any log, unpacked, as a stream; a read or unpack error reaches the consumer. */
export function openLog(file, options) {
  if (isPacked(file)) needZstd(file);
  const source = fs.createReadStream(file, options);
  if (!isPacked(file)) return source;
  let got = 0;
  const count = new Transform({
    transform(chunk, _, done) { got += chunk.length; done(null, chunk); },
    flush(done) { done(whenCut(file, got, frameSize(readHead(file, 18).data))); },
  });
  return pipeline(source, zlib.createZstdDecompress(), count, () => { /* the consumer gets the error from the stream */ });
}

/** Lines of any log. readline alone ends quietly on a broken file; this one throws. */
export async function* logLines(file) {
  const input = openLog(file);
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  input.on('error', () => lines.close());
  try {
    yield* lines;
    if (input.errored) throw named(file, input.errored);
  } finally { lines.close(); input.destroy(); }
}
