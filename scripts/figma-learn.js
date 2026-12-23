/* eslint-disable */
/**
 * figma-learn.js — learn the real NAMES of Figma variables from official-MCP replies, once.
 *
 * The nodes endpoint says WHICH variable a property is bound to, as an opaque id. The name behind
 * the id needs the Enterprise-only Variables API, or an export from the exact library the design
 * uses (a duplicated library renumbers every id, so its export never joins). The official MCP's
 * `get_design_context` prints the opposite half: `data-node-id="1:2"` next to
 * `bg-[var(--surface-page,#0c272d)]` — a name, but no id. Same node in both ⇒ id → name.
 *
 * The result is saved to `paths.variableNames` and figma-extract reads it from then on, so the MCP
 * is needed again only for variables nobody has met yet.
 *
 * NOTHING IS LEARNED ON TRUST. A pair is kept only when the value the MCP printed equals the value
 * REST reports for that same property, the property has exactly one candidate variable, and every
 * sighting agrees on the name. Anything else is skipped and counted.
 *
 * Usage:
 *   node scripts/figma-learn.js                        newest Claude Code transcript of this project
 *   node scripts/figma-learn.js <transcript.jsonl>     a specific transcript
 *   node scripts/figma-learn.js <reply.txt> --file <fileKey> [--node <nodeId>]   one saved reply
 *
 * A transcript is only scanned for get_design_context replies; nothing else in it is used, and the
 * only thing sent anywhere is the usual nodes request to Figma.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fetchRetry, requireFigmaToken } = require('./figma-net');
const { loadConfig, resolvePath } = require('./figma-config');

const cfg = loadConfig();
const fail = (msg) => {
  console.error(`[figma-learn] ${msg}`);
  process.exit(1);
};

const argv = process.argv.slice(2);
let input = null;
let fileFlag = null;
let nodeFlag = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--file') fileFlag = argv[++i];
  else if (argv[i] === '--node') nodeFlag = argv[++i];
  else input = argv[i];
}
const nodeIdOf = (raw) => String(raw).replace(/(\d)-(\d)/g, '$1:$2');

/** Claude Code keeps one folder per project, named after its path with every symbol as `-`. */
function newestTranscript() {
  const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const dir = path.join(home, 'projects', cfg.__root.replace(/[^a-zA-Z0-9]/g, '-'));
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return files[0] || null;
}

const textOf = (content) =>
  Array.isArray(content) ? content.map((c) => (c && c.text) || '').join('\n') : String(content || '');

/** Every get_design_context reply in a transcript, with the file and node it was asked about. */
function repliesFromTranscript(raw) {
  const asked = new Map();
  const replies = new Map();
  for (const line of raw.split('\n')) {
    if (!line.includes('get_design_context') && !line.includes('data-node-id')) continue;
    let content;
    try {
      content = JSON.parse(line).message.content;
    } catch {
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b.type === 'tool_use' && /get_design_context$/.test(b.name || '') && b.input) {
        asked.set(b.id, b.input);
      } else if (b.type === 'tool_result' && asked.has(b.tool_use_id)) {
        const q = asked.get(b.tool_use_id);
        const text = textOf(b.content);
        if (q.fileKey && q.nodeId && text.includes('data-node-id')) {
          replies.set(b.tool_use_id, { fileKey: q.fileKey, nodeId: nodeIdOf(q.nodeId), text });
        }
      }
    }
  }
  return [...replies.values()];
}

function replyFromFile(raw) {
  let text = raw;
  try {
    const parsed = JSON.parse(raw);
    text = textOf(Array.isArray(parsed) ? parsed : parsed.content);
  } catch {
    /* plain text */
  }
  if (!fileFlag) fail('a saved reply does not say which file it came from — pass --file <fileKey>.');
  // Extracted sub-components print first, so the screen's root is the first id of the default export.
  const main = text.slice(Math.max(0, text.indexOf('export default')));
  const root = nodeFlag || (main.match(/data-node-id="([^"]+)"/) || [])[1];
  if (!root) fail('no data-node-id in that file — is it a get_design_context reply?');
  return [{ fileKey: fileFlag, nodeId: nodeIdOf(root), text }];
}

// ─── what one element of the reply claims ─────────────────────────────────────
const PROPERTY = { bg: 'fills', text: 'fills', border: 'strokes', rounded: 'radius', gap: 'gap' };
const CLASS_VAR =
  /(?<![\w-])(bg|text|border|rounded|gap)-\[(?:color:|length:)?var\(--((?:\\.|[^,)\\])+),([^()]*?)\)\]/g;

function claims(text) {
  const out = [];
  for (const [tag] of text.matchAll(/<\w+\s[^<]*?data-node-id=\{?[^<]*?>/g)) {
    const ids = [...tag.matchAll(/data-node-id="([^"]+)"/g)].map((m) => m[1]);
    for (const [, prefix, name, value] of tag.matchAll(CLASS_VAR)) {
      for (const id of ids) {
        out.push({ id, prefix, prop: PROPERTY[prefix], name: name.replace(/\\/g, ''), value });
      }
    }
  }
  return out;
}

function parseHex(v) {
  const named = { white: '#ffffff', black: '#000000' }[v.trim()] || v.trim();
  if (!/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(named)) return null;
  let h = named.slice(1);
  if (h.length < 5) h = [...h].map((c) => c + c).join('');
  if (h.length === 6) h += 'ff';
  return [0, 2, 4, 6].map((i) => parseInt(h.slice(i, i + 2), 16));
}
function paintBytes(p) {
  const a = p.opacity != null ? p.opacity : p.color.a != null ? p.color.a : 1;
  return [p.color.r, p.color.g, p.color.b, a].map((x) => Math.round(x * 255));
}
const idOf = (alias) => (alias && typeof alias.id === 'string' ? alias.id : null);

/** The variable id this claim is about, or null when REST does not back it up beyond doubt. */
function verifiedId(node, c) {
  const bv = node.boundVariables || {};
  if (c.prop === 'fills' || c.prop === 'strokes') {
    if (c.prefix === 'text' && node.type !== 'TEXT') return null;
    const want = parseHex(c.value);
    const paints = (node[c.prop] || []).filter((p) => p.visible !== false);
    if (!want || paints.length !== 1 || paints[0].type !== 'SOLID') return null;
    if (paintBytes(paints[0]).some((v, i) => Math.abs(v - want[i]) > 1)) return null;
    return idOf((paints[0].boundVariables || {}).color);
  }
  const px = c.value.trim().match(/^(-?[\d.]+)px$/);
  if (!px) return null;
  if (c.prop === 'gap') {
    return Number(px[1]) === (node.itemSpacing || 0) ? idOf(bv.itemSpacing) : null;
  }
  const corners = Object.values(bv.rectangleCornerRadii || {}).map(idOf);
  const same = corners.length === 4 && corners.every((id) => id && id === corners[0]);
  return same && Number(px[1]) === node.cornerRadius ? corners[0] : null;
}

(async () => {
  const src = input ? path.resolve(input) : newestTranscript();
  if (!src || !fs.existsSync(src)) {
    fail(
      input
        ? `no such file: ${input}`
        : 'no Claude Code transcript found for this project — pass a transcript, or a saved reply with --file <fileKey>.',
    );
  }
  const raw = fs.readFileSync(src, 'utf8');
  const replies = src.endsWith('.jsonl') ? repliesFromTranscript(raw) : replyFromFile(raw);
  console.log(`[figma-learn] reading ${src}`);
  if (!replies.length) {
    fail('no get_design_context reply in it. Call the Figma MCP on the screen once, then re-run.');
  }

  const token = requireFigmaToken(cfg);
  const byFile = new Map();
  for (const r of replies) byFile.set(r.fileKey, [...(byFile.get(r.fileKey) || []), r]);

  const learned = new Map(); // storage key -> Set(names)
  let skipped = 0;
  for (const [fileKey, list] of byFile) {
    const ids = [...new Set(list.map((r) => r.nodeId))];
    const url = `https://api.figma.com/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(ids.join(','))}`;
    const res = await fetchRetry(url, { headers: { 'X-Figma-Token': token } });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) fail(`Figma API error for ${fileKey}: HTTP ${res.status} ${json.err || json.message || ''}`);
    const nodes = new Map();
    const collect = (n) => {
      nodes.set(n.id, n);
      (n.children || []).forEach(collect);
    };
    for (const id of ids) {
      if (json.nodes && json.nodes[id]) collect(json.nodes[id].document);
      else console.warn(`[warn] ${id} no longer exists in ${fileKey} — its reply was skipped.`);
    }
    for (const c of list.flatMap((r) => claims(r.text))) {
      const node = nodes.get(c.id);
      const id = node && verifiedId(node, c);
      if (!id) {
        skipped++;
        continue;
      }
      // A library variable's id carries the library's key and means the same everywhere. A local
      // one (`VariableID:1:2`) is only unique inside its file.
      const key = id.includes('/') ? id : `${fileKey}#${id}`;
      if (!learned.has(key)) learned.set(key, new Set());
      learned.get(key).add(c.name);
    }
  }

  const out = resolvePath(cfg, cfg.paths.variableNames);
  let known = {};
  if (fs.existsSync(out)) {
    try {
      known = JSON.parse(fs.readFileSync(out, 'utf8')).names || {};
    } catch (e) {
      fail(`${cfg.paths.variableNames} is not valid JSON (${e.message}) — fix or delete it first.`);
    }
  }
  const before = Object.keys(known).length;
  const conflicts = [];
  for (const [key, names] of learned) {
    if (names.size > 1) {
      conflicts.push(`${key}: ${[...names].join(' / ')}`);
      continue;
    }
    const [name] = names;
    if (known[key] && known[key] !== name) console.log(`  renamed: ${known[key]} → ${name}`);
    known[key] = name;
  }
  const names = Object.fromEntries(
    Object.entries(known).sort(([ka, a], [kb, b]) => (a === b ? (ka < kb ? -1 : 1) : a < b ? -1 : 1)),
  );
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify({ $meta: { generator: 'figma-learn.js' }, names }, null, 2)}\n`);
  const total = Object.keys(names).length;
  console.log(
    `[figma-learn] ${replies.length} reply(ies): ${total - before} new name(s), ${total} known → ${cfg.paths.variableNames}`,
  );
  if (skipped) console.log(`  ${skipped} mention(s) skipped: not provable from the REST data.`);
  for (const c of conflicts) console.warn(`[warn] conflicting names, not saved — ${c}`);
})().catch((e) => fail(e.message));
