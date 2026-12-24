// chat-audit :: tool-typed — prompts the user's own programs type into a session.
//
// A program that wakes a session (a CI watcher, a task launcher) writes into it the way the user does, and Claude Code labels the
// record origin "human", promptSource "typed": no field tells it from the user's words, only its opening does. Those openings
// belong to the machine, not to this package, so the machine names them: ~/.claude/chat-audit/tool-typed.mjs (or the file in
// $CHAT_AUDIT_TOOL_TYPED) exports `isToolTyped(text)`. No such file — nothing is judged by its text.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promptText, turnAuthor as authorByRecord } from './origin.mjs';

const FILE = process.env.CHAT_AUDIT_TOOL_TYPED ?? path.join(os.homedir(), '.claude', 'chat-audit', 'tool-typed.mjs');
// lstat: a link that lost its target is an error, not a machine without the file. The error has no code of its own: a caller
// would take ERR_MODULE_NOT_FOUND for a package that is not installed.
const load = () => import(pathToFileURL(path.resolve(FILE)).href).catch((cause) => { throw new Error(`${FILE}: ${cause.message}`, { cause }); });
const own = FILE && fs.lstatSync(FILE, { throwIfNoEntry: false }) ? await load() : null;
if (own && typeof own.isToolTyped !== 'function') throw new Error(`${FILE} must export isToolTyped(text)`);

export const isToolTyped = (text) => Boolean(own?.isToolTyped(text));

/** turnAuthor of origin.mjs, with a prompt typed by one of the user's programs told apart: it is a 'program', not the 'user'. */
export function turnAuthor(o) {
  const author = authorByRecord(o);
  return author !== 'harness' && isToolTyped(promptText(o)) ? 'program' : author;
}
