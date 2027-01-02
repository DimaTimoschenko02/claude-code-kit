// Keep settings at the point of use. A later override must never relabel earlier work.
export function modelTrace() {
  const segments = [];
  const seen = new Set();
  const usage = {};
  let current = null;
  function set(ts, model, effort, turn, sidechain = false) {
    if (!current || current.model !== (model ?? null) || current.effort !== (effort ?? null)
        || current.sidechain !== sidechain || current.turn !== (turn ?? null)) {
      current = { ts, turn: turn ?? null, model: model ?? null, effort: effort ?? null, sidechain, tools: 0 };
      segments.push(current);
    }
  }
  function bill(id, data) {
    if (!data || (id && seen.has(id))) return;
    if (id) seen.add(id);
    for (const [name, value] of Object.entries(data)) {
      if (typeof value === 'number' && /tokens$/.test(name)) usage[name] = (usage[name] || 0) + value;
    }
  }
  return {
    segments, set, bill,
    get usage() { return Object.keys(usage).length ? usage : null; },
    tool(ts) { if (!current) set(ts); current.tools++; return segments.length - 1; },
    get current() { return current; },
    observe(o) {
      const p = o.payload || {};
      if (o.type === 'turn_context') set(o.timestamp, p.model, p.effort ?? p.reasoning_effort, p.turn_id);
      if (o.type === 'token_usage_record') {
        bill(p.response_id, p.usage);
        if (p.model && p.model !== current?.model) set(o.timestamp, p.model, null, p.turn_id);
      }
    },
  };
}

export function threadIdentity() {
  let meta;
  const related = new Set();
  return {
    get meta() { return meta; },
    get related() { return [...related]; },
    accept(o) {
      if (o.type === 'session_meta') {
        const p = o.payload || {};
        if (!meta) { meta = p; return true; }
        if (p.id && p.id !== meta.id) related.add(p.id);
        return false;
      }
      const thread = o.payload?.thread_id;
      if (thread && meta?.id && thread !== meta.id) return false;
      // Imported material predating a fork is context, not another action here.
      return !(meta?.forked_from_id && Date.parse(o.timestamp) < Date.parse(meta.timestamp));
    },
  };
}
