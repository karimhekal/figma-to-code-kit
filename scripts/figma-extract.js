/* eslint-disable */
/**
 * figma-extract — print the EXACT spec of a Figma node, so an agent can port it without guessing.
 *
 *   node scripts/figma-extract.js <nodeId> [--file <fileKey>] [--screens] [--depth <n>] [--hidden]
 *   e.g. node scripts/figma-extract.js 1234:5678
 *
 * WHY THIS EXISTS
 * Dumping a raw Figma node tree at a model is worse than useless: it is enormous, most of it is
 * noise, and the few numbers that matter (radius, gap, the third fill in a stack) are buried.
 * This prints a compact spec of ONLY the properties that decide whether the built UI matches the
 * design — and, crucially, annotates each one with whether the design *intended* that value.
 *
 * For every node it prints: size and sizing mode, position where auto-layout does not decide it,
 * auto-layout (gap/padding/justify/align/wrap), corner radius (per corner when they differ), stroke,
 * fill (EVERY paint when a shape is multi-fill — they composite, and the bottom paint alone is not
 * what renders), effects, opacity, and text style. Instances also print the variant and props they
 * are set to. Hidden layers print as one line, without their subtree (--hidden expands them). For each styled value it shows
 * whether the property is BOUND TO A FIGMA VARIABLE and suggests the matching generated token to
 * reference in code. Unbound style values are flagged ⚠LITERAL — they are hardcoded in Figma and
 * must be verified with design before they are copied into code (a hand-typed radius that nobody
 * meant is a real and frequent authoring bug; so is a deliberate one-off. The flag says "ask",
 * not "wrong").
 *
 * THE BINDING CHECK NEEDS NO ENTERPRISE PLAN. `bound()` only key-tests `node.boundVariables`,
 * which the ordinary `/v1/files/:key/nodes` response carries for every node on every plan. It
 * never calls the Variables API (`/v1/files/:key/variables/local`), which is Organization/
 * Enterprise-only. So the single most valuable signal in this kit — "is this value a token or a
 * literal?" — works on a free or Professional Figma seat.
 *
 * NEITHER DOES NAMING THE VARIABLE. `boundVariables[prop]` does not just say "bound", it carries
 * the variable's ID (`{ type: 'VARIABLE_ALIAS', id: 'VariableID:1:23' }`) — and every leaf in the
 * variables export carries the SAME id under `$extensions["com.figma.variableId"]`. Verified live:
 * the Variables API 403s on lower plans, but those two do not. `build-tokens.js` joins them into
 * `<paths.tokensDir>/variable-map.generated.json` (id → the code reference the token became), and
 * this script reads it: a bound property then resolves to EXACTLY ONE token, printed `✓exact`.
 *
 * Without that map (no token build yet, or an export whose plugin dropped the ids) the script falls
 * back to what it always did — matching the RESOLVED VALUE against the project's generated token
 * modules and offering a shortlist. That fallback is a guess: `#FFFFFF` legitimately matches three
 * tokens and a human has to pick. Prefer the map; the fallback exists so nothing ever crashes.
 *
 * A bound id the map does not contain is not an error either — it means the design gained a
 * variable your export predates. Those are called out inline and tallied at the end, because they
 * say something no other signal does: the token pipeline is behind the design file.
 *
 * COMPONENT PROPERTIES ARE A CONTRACT. When the node is a component set, its
 * `componentPropertyDefinitions` are printed first as a state matrix: every VARIANT axis with all
 * its options, plus BOOLEAN/TEXT/INSTANCE_SWAP props and the number of variant combinations. That
 * list is the definition of done — implement (and Code-Connect-map) every state, not the subset
 * that happens to be on screen.
 *
 * SPACING IS A PER-PROJECT FACT, NOT A FIGMA FACT. Many design systems never bind variables to
 * gap/padding, so those values can never come back ✓bound and the ramp is code-owned; some systems
 * do bind them. `tokens.spacing.tokenizedInFigma` says which world you are in: when false, each
 * gap/padding value is checked against the configured spacing ramp (on-ramp ⇒ the code reference;
 * off-ramp ⇒ ⚠OFF-GRID with the nearest step, summarised at the end); when true, gap/padding also
 * get the ✓bound / ⚠LITERAL treatment like every other styled value.
 *
 * Off-ramp spacing found INSIDE a component instance is reported separately and informationally:
 * that geometry is owned by the component instance, not authored in the layout you are porting.
 *
 * Every project-specific value (file keys, token module paths, the text component's name) comes
 * from `figma-kit.config.json`. With no config the script still runs as a plain extractor — the
 * suggestion features simply switch off with a one-line warning.
 */
const fs = require('fs');
const path = require('path');
const { fetchRetry, requireFigmaToken } = require('./figma-net');
const { loadConfig, resolvePath, requireFileKey, loadTokenModule } = require('./figma-config');

const cfg = loadConfig();
const rel = (p) => path.relative(cfg.__root, p) || p;
const TOKENS_BUILD_CMD =
  (cfg.commands && cfg.commands.tokensBuild) || 'node scripts/build-tokens.js';

// ── args ──────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
let nodeId = null;
let fileFlag = null;
let slot = 'default';
let depth = 99;
let showHidden = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--file') fileFlag = argv[++i];
  else if (argv[i] === '--screens') slot = 'screens';
  else if (argv[i] === '--hidden') showHidden = true;
  else if (argv[i] === '--depth') {
    const raw = argv[++i];
    depth = Number(raw);
    // NaN would fail every `depth > 0` test and print only the root, looking like an empty design.
    if (!/^\d+$/.test(raw || '')) {
      console.error(`--depth expects a whole number; got "${raw}".`);
      process.exit(1);
    }
  }
  else nodeId = argv[i];
}
if (!nodeId) {
  console.error(
    'Usage: node scripts/figma-extract.js <nodeId> [--file <fileKey>] [--screens] [--depth <n>] [--hidden]',
  );
  process.exit(1);
}
const fileKey = requireFileKey(cfg, fileFlag, slot);

// ── color helpers ───────────────────────────────────────────────────────────────
function fmtColor(c, opacity) {
  const a = opacity != null ? opacity : c.a != null ? c.a : 1;
  const [r, g, b] = ['r', 'g', 'b'].map((k) => Math.round(c[k] * 255));
  return a >= 0.999
    ? '#' +
        [r, g, b]
          .map((v) => v.toString(16).padStart(2, '0'))
          .join('')
          .toUpperCase()
    : `rgba(${r}, ${g}, ${b}, ${Math.round(a * 1000) / 1000})`;
}
// Format ONE paint. A gradient prints its stops; an image has no color — print its type.
function onePaint(p) {
  if (p.type === 'SOLID') return fmtColor(p.color, p.opacity);
  const alpha = p.opacity != null && p.opacity < 0.999 ? ` opacity=${disp(p.opacity)}` : '';
  if (!p.gradientStops) return p.type + alpha;
  const stops = p.gradientStops.map((g) => {
    const name = variableName(aliasId((g.boundVariables || {}).color));
    return `${fmtColor(g.color)}${name ? ` (figma:${name})` : ''} ${Math.round(g.position * 100)}%`;
  });
  return `${p.type}(${stops.join(', ')})${alpha}`;
}
// A paint toggled off in Figma is still in the array but paints nothing — so it earns no token.
const HIDDEN_PAINT = ' (HIDDEN — does not render)';

// ── variable map (variable id -> code reference) ─────────────────────────────────
/**
 * The exact half of token resolution. `build-tokens.js` writes this next to the generated tokens,
 * keyed by the very same `VariableID:…` that `node.boundVariables` hands us here — so a bound
 * property names one token instead of every token that happens to share its value.
 *
 * Every failure mode degrades to the value-matching fallback with ONE `[warn]`: no tokensDir, no
 * file yet, unreadable JSON, or a map with no entries. None of them are worth stopping an extract
 * for, and a silent switch-off would be worse than either.
 */
const VARIABLE_MAP_FILE = 'variable-map.generated.json';
let variableMap = null; // { "VariableID:1:23": { ref, figmaPath, values } }

(function loadVariableMap() {
  const dir = resolvePath(cfg, cfg.paths.tokensDir);
  if (!dir) {
    console.warn(
      '[warn] paths.tokensDir is not set — no variable map, so tokens are suggested by VALUE (can tie).',
    );
    return;
  }
  const file = path.join(dir, VARIABLE_MAP_FILE);
  if (!fs.existsSync(file)) {
    console.warn(
      `[warn] no variable map at ${rel(file)} — tokens are suggested by VALUE (can tie). ` +
        `Run \`${TOKENS_BUILD_CMD}\` to generate it and get exact resolution.`,
    );
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const vars = parsed && parsed.variables;
    if (!vars || typeof vars !== 'object' || !Object.keys(vars).length) {
      throw new Error('it contains no "variables" entries');
    }
    variableMap = vars;
  } catch (e) {
    console.warn(
      `[warn] could not read the variable map (${rel(file)}): ${e.message} — ` +
        'tokens are suggested by VALUE instead.',
    );
  }
})();

// ── variable names (variable id -> the name design gave it) ──────────────────────
/**
 * Written by `figma-learn.js`. Weaker than the map (a Figma name is not a code reference) but it
 * needs no export, and it settles the case that hurts: one color, three tokens, each of which goes
 * a different way in the other theme.
 */
let variableNames = {};
(function loadVariableNames() {
  const file = resolvePath(cfg, cfg.paths.variableNames);
  if (!file || !fs.existsSync(file)) return;
  try {
    variableNames = JSON.parse(fs.readFileSync(file, 'utf8')).names || {};
  } catch (e) {
    console.warn(`[warn] could not read the learned variable names (${rel(file)}): ${e.message}`);
  }
})();
/** A local variable's id is only unique inside its file, so those are stored under the file key. */
function variableName(id) {
  return (id && (variableNames[id] || variableNames[`${fileKey}#${id}`])) || null;
}

// ── generated-token index (value -> code reference) ──────────────────────────────
// The FALLBACK for anything the variable map cannot resolve: index the project's own generated
// token modules by VALUE, and offer whatever code reference produces the value we found. Treat a
// result as a shortlist — several tokens can share one value, which is exactly what the map fixes.
const index = new Map(); // normalized value -> Set(reference)
function addIdx(value, ref) {
  const key = String(value).toUpperCase();
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(ref);
}
function walkTokens(obj, prefix) {
  for (const [k, v] of Object.entries(obj)) {
    const ref = /^\d+$/.test(k) ? `${prefix}[${k}]` : `${prefix}.${k}`;
    if (v && typeof v === 'object') walkTokens(v, ref);
    else addIdx(v, ref);
  }
}
/** Index one export of a loaded module under `prefix` (the way it is written in code). */
function indexExport(mod, name, prefix, label) {
  const value = mod[name];
  if (value == null) {
    console.warn(`[warn] ${label}: no export named "${name}" — skipped.`);
    return;
  }
  if (typeof value === 'object') walkTokens(value, prefix);
  else addIdx(value, prefix);
}
/**
 * `nested` handles a per-mode wrapper: a themes module keyed by mode, each mode holding the same
 * shape. Code references those slots mode-agnostically (the mode-aware accessor picks the mode at
 * runtime), so EVERY mode is indexed under the SAME reference prefix — light and dark both map
 * their `components.*` values onto `components.*`.
 */
function indexNested(mod, spec, label) {
  const root = mod[spec.export];
  if (root == null || typeof root !== 'object') {
    console.warn(`[warn] ${label}: no object export named "${spec.export}" — skipped.`);
    return;
  }
  const buckets = spec.perMode ? Object.values(root) : [root];
  for (const bucket of buckets) {
    if (!bucket || typeof bucket !== 'object') continue;
    const picks = spec.pick && spec.pick.length ? spec.pick : Object.keys(bucket);
    for (const p of picks) {
      const v = bucket[p];
      if (v && typeof v === 'object') walkTokens(v, p);
      else if (v != null) addIdx(v, p);
    }
  }
}
const tokenIndexSpec = Array.isArray(cfg.tokens.index) ? cfg.tokens.index : [];
if (!tokenIndexSpec.length) {
  console.warn(
    '[warn] no tokens.index configured — running as a plain extractor (no token suggestions).',
  );
}
for (const entry of tokenIndexSpec) {
  const abs = resolvePath(cfg, entry && entry.path);
  const label = (entry && entry.path) || '(entry with no path)';
  if (!abs) {
    console.warn(`[warn] tokens.index entry has no path — skipped.`);
    continue;
  }
  // One try/catch PER entry: a single unbuildable module must not cost you every other suggestion.
  try {
    const mod = loadTokenModule(abs);
    if (Array.isArray(entry.exports)) {
      for (const name of entry.exports) indexExport(mod, name, name, label);
    } else if (entry.exports && typeof entry.exports === 'object') {
      for (const [name, prefix] of Object.entries(entry.exports)) {
        indexExport(mod, name, prefix, label);
      }
    }
    for (const spec of entry.nested || []) indexNested(mod, spec, label);
  } catch (e) {
    console.warn(`[warn] could not index ${label} for suggestions: ${e.message}`);
  }
}
const MAX_MATCHES = 3;
/** Any naming style → its words: `colors.text.primary`, `textPrimary`, `text-primary`, `brand[500]`. */
const nameWords = (s) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => (w === 'bg' ? 'background' : w));
/**
 * Does this code reference end with the Figma variable's own name? Nesting differs per project, so
 * words are compared, not spelling. A one-word name (`primary`, `500`) is shared by unrelated
 * tokens, so it also needs its group to agree: `brand/500` is `palette.brand[500]`, not `red[500]`.
 */
function sameName(ref, figmaName) {
  const all = nameWords(figmaName);
  const last = nameWords(figmaName.split('/').pop());
  const want = last.length > 1 ? last : all.slice(-2);
  const have = nameWords(ref);
  return want.length > 0 && want.every((w, i) => w === have[have.length - want.length + i]);
}
/**
 * Code references that produce `value`, best first, capped at three with the overflow counted. A
 * candidate named like the Figma variable leads and says so; it never bypasses the value match.
 */
function valueMatches(value, prefer, figmaName) {
  const hit = [...(index.get(String(value).toUpperCase()) || [])];
  // 8 is a radius, a gap and a font size at once. When some candidates are named for this property,
  // the others are noise; when none are, keep them all rather than hide a match.
  const named = prefer ? hit.filter((ref) => prefer.test(ref)) : [];
  const all = named.length ? named : hit;
  const same = figmaName ? all.filter((ref) => sameName(ref, figmaName)) : [];
  const ordered = [...same.map((ref) => `${ref} (same name)`), ...all.filter((ref) => !same.includes(ref))];
  const shown = ordered.slice(0, Math.max(MAX_MATCHES, same.length));
  if (ordered.length > shown.length) shown.push(`+${ordered.length - shown.length} more`);
  return shown;
}
function suggest(value, prefer, figmaName) {
  const hits = valueMatches(value, prefer, figmaName);
  return hits.length ? '  ⇒ token: ' + hits.join(' | ') : '';
}

// ── spacing ramp → code reference ────────────────────────────────────────────────
// The ramp keys drive the reference, so both shapes work: a ramp keyed by its own value renders
// `space[8]`, a named ramp renders `space.md` — whatever `refTemplate` says, with {n} = the key.
const SPACING = cfg.tokens.spacing || {};
const SPACING_TOKENIZED = SPACING.tokenizedInFigma === true;
const SPACE_REF_TEMPLATE = SPACING.refTemplate || 'space[{n}]';
let SPACE_RAMP = []; // sorted unique numeric steps
const SPACE_REF = new Map(); // numeric step -> code reference
if (SPACING.rampPath) {
  try {
    const mod = loadTokenModule(resolvePath(cfg, SPACING.rampPath));
    const ramp = mod[SPACING.rampExport || 'space'];
    if (!ramp || typeof ramp !== 'object') {
      throw new Error(`no object export named "${SPACING.rampExport || 'space'}"`);
    }
    for (const [k, v] of Object.entries(ramp)) {
      const n = Number(v);
      if (Number.isNaN(n)) continue;
      // First key wins: aliases pointing at the same step keep the canonical name in suggestions.
      if (!SPACE_REF.has(n)) SPACE_REF.set(n, SPACE_REF_TEMPLATE.replace('{n}', k));
    }
    SPACE_RAMP = [...SPACE_REF.keys()].sort((a, b) => a - b);
  } catch (e) {
    console.warn(`[warn] could not load the spacing ramp (${SPACING.rampPath}): ${e.message}`);
  }
} else {
  console.warn('[warn] no tokens.spacing.rampPath configured — off-grid spacing checks are off.');
}
function nearestSpace(px) {
  return SPACE_RAMP.reduce(
    (best, v) => (Math.abs(v - px) < Math.abs(best - px) ? v : best),
    SPACE_RAMP[0],
  );
}
const spaceRef = (px) => SPACE_REF.get(px) || String(px);
function suggestSpace(px) {
  if (px == null || px === 0 || !SPACE_RAMP.length) return '';
  if (SPACE_REF.has(px)) return ` ⇒ ${spaceRef(px)}`;
  return ` ⚠OFF-GRID (≈ ${spaceRef(nearestSpace(px))})`;
}

// ── typography ramp → text-style suggestion ──────────────────────────────────────
const TYPO = cfg.tokens.typography || {};
let textRamp = {};
if (TYPO.rampPath) {
  try {
    const mod = loadTokenModule(resolvePath(cfg, TYPO.rampPath));
    textRamp = mod[TYPO.rampExport || 'textStyles'] || {};
    if (!Object.keys(textRamp).length) {
      console.warn(`[warn] typography ramp ${TYPO.rampPath} exported nothing usable.`);
    }
  } catch (e) {
    console.warn(`[warn] could not load the typography ramp (${TYPO.rampPath}): ${e.message}`);
  }
} else {
  console.warn('[warn] no tokens.typography.rampPath configured — text-style suggestions are off.');
}
function weightName(w) {
  if (w >= 750) return 'black';
  if (w >= 650) return 'bold';
  if (w >= 450) return 'medium';
  return 'regular';
}
// Match a Figma text node's metrics to a project text style and render the code suggestion.
// Size alone is ambiguous (several styles share a size), so lineHeight disambiguates when present.
function suggestText(st) {
  if (!st || !Object.keys(textRamp).length) return '';
  const size = Math.round(st.fontSize);
  const lh = Math.round((st.lineHeightPx || 0) * 10) / 10;
  let names = Object.entries(textRamp).filter(([, v]) => Math.round(v.fontSize) === size);
  if (names.length > 1 && lh) {
    const byLh = names.filter(([, v]) => Math.abs(v.lineHeight - lh) < 0.6);
    if (byLh.length) names = byLh;
  }
  // A ramp that carries fontWeight can tie-break on it: styles often share size + line height.
  if (names.length > 1 && st.fontWeight) {
    const byWeight = names.filter(([, v]) => Number(v.fontWeight) === st.fontWeight);
    if (byWeight.length) names = byWeight;
  }
  if (!names.length) {
    // No style at this size means the mock is off-system. Inventing a close-enough style here is
    // how a design system quietly grows a twelfth heading size — make a human decide instead.
    return `  ⚠ no DS text style at ${size}px — confirm with design (do NOT invent; use a DS variant)`;
  }
  const variant = names.map(([k]) => k).join('|');
  const weight = weightName(st.fontWeight || 400);
  const template = TYPO.component
    ? TYPO.suggestionTemplate || '<{component} variant={variant} weight={weight}>'
    : '{variant} (weight {weight})';
  const rendered = template
    .replace(/\{component\}/g, TYPO.component || '')
    .replace(/\{variant\}/g, variant)
    .replace(/\{weight\}/g, weight);
  return `  ⇒ ${rendered}`;
}

// ── fetch + walk ─────────────────────────────────────────────────────────────────
const literals = []; // unbound styled values to flag
const offGrid = []; // flow-authored auto-layout gap/padding not on the spacing ramp
const offGridDS = []; // off-ramp gap/padding INSIDE a component instance (component-owned — info)

// Round a px value for DISPLAY only — membership tests (SPACE_REF.has) use the raw value.
const disp = (v) => Math.round(v * 100) / 100;

/**
 * Is this property bound to a Figma variable? A key-test on `node.boundVariables` only — no
 * Variables API call, so this works on every Figma plan (see the header). Substring matching keeps
 * it robust to Figma's per-property key names (`itemSpacing`, `paddingTop`, `fills`, `strokes`,
 * `topLeftRadius`, …) without enumerating them.
 */
function bound(node, ...keys) {
  const bv = node.boundVariables || {};
  return keys.some((k) => Object.keys(bv).some((bk) => bk.toLowerCase().includes(k)));
}

const unnamedTies = new Set(); // bound, value fits several tokens, and nobody knows its name
const staleBindings = []; // bound to a variable id the export doesn't know about

/** `{ type: 'VARIABLE_ALIAS', id }` → the id. Anything else → null. */
function aliasId(entry) {
  return entry && typeof entry.id === 'string' && entry.id ? entry.id : null;
}

/** The variable id bound to ONE scalar property (`itemSpacing`, `paddingLeft`, …), by key name. */
function boundVariableId(node, keys) {
  const bv = node.boundVariables || {};
  for (const bk of Object.keys(bv)) {
    if (!keys.some((k) => bk.toLowerCase().includes(k))) continue;
    const id = aliasId(bv[bk]);
    if (id) return id;
  }
  return null;
}

/**
 * The variable id bound to one paint's COLOR. The paint's own `boundVariables.color` is the
 * authority. The node-level `fills`/`strokes` array is NOT parallel to the paint stack: Figma lists
 * only the bound entries, so in `[IMAGE, SOLID]` the solid's variable sits at index 0. Use that
 * array only where it cannot be misread: every paint is solid and there is one entry per paint.
 */
function paintVariableId(node, key, i) {
  const paints = node[key] || [];
  const own = paints[i] && paints[i].boundVariables && aliasId(paints[i].boundVariables.color);
  if (own) return own;
  const list = (node.boundVariables || {})[key];
  const parallel =
    Array.isArray(list) &&
    list.length === paints.length &&
    paints.every((p) => p.type === 'SOLID' && !(p.boundVariables && p.boundVariables.color));
  return parallel ? aliasId(list[i]) : null;
}

/** true/false = the paint's color is bound/hardcoded; null = it has no color to bind (an image). */
function paintBound(node, key, i) {
  const p = node[key][i];
  if (p.type === 'SOLID') return !!paintVariableId(node, key, i);
  if (!p.gradientStops) return null;
  return p.gradientStops.every((g) => aliasId((g.boundVariables || {}).color));
}
const markOf = (b) => (b === null ? '' : b ? ' ✓bound' : ' ⚠LITERAL');

const CORNERS = ['TOP_LEFT', 'TOP_RIGHT', 'BOTTOM_RIGHT', 'BOTTOM_LEFT']; // rectangleCornerRadii order
/**
 * Corner radii with their bindings. REST nests the bindings per corner
 * (`rectangleCornerRadii.RECTANGLE_TOP_LEFT_CORNER_RADIUS`), and omits `cornerRadius` entirely when
 * corners differ — so a sheet rounded only at the top is invisible to anything reading that alone.
 */
function radiusSpec(n) {
  const radii = n.rectangleCornerRadii || (n.cornerRadius != null ? Array(4).fill(n.cornerRadius) : null);
  if (!radii) return null;
  const nested = (n.boundVariables || {}).rectangleCornerRadii;
  const single = nested ? null : boundVariableId(n, ['radius', 'corner']);
  const ids = CORNERS.map((c) => (nested ? aliasId(nested[`RECTANGLE_${c}_CORNER_RADIUS`]) : single));
  const uniform = radii.every((r) => r === radii[0]);
  // A square corner needs no variable, so only rounded ones decide the flag.
  const rounded = radii.map((r, i) => (r || uniform ? i : -1)).filter((i) => i >= 0);
  return {
    text: uniform ? `${disp(radii[0])}` : `[TL${disp(radii[0])} TR${disp(radii[1])} BR${disp(radii[2])} BL${disp(radii[3])}]`,
    bound: rounded.every((i) => ids[i]),
    values: [...new Set(rounded.map((i) => radii[i]))],
    ids: [...new Set(rounded.map((i) => ids[i]))],
  };
}

/**
 * The token line for one styled property, in descending order of trust:
 *   exact — the bound id is in the map: that IS the token; no shortlist, no judgement call.
 *   stale — bound, but the map has never heard of the id: your export predates this variable. Say
 *           which id, tally it, and still offer the value match so the run stays useful.
 *   none  — no map, or the property isn't bound: exactly what this script did before the map.
 */
function tokenFor(node, prop, id, value, prefer) {
  const name = variableName(id);
  const figma = name ? `  figma:${name}` : '';
  if (!variableMap || !id) {
    if (id && !name && valueMatches(value, prefer).length > 1) unnamedTies.add(id);
    return figma + suggest(value, prefer, name);
  }
  const entry = variableMap[id];
  if (entry && entry.ref) return `  ⇒ token: ${entry.ref} ✓exact`;
  staleBindings.push(`${node.name}: ${prop} → ${id}`);
  const hits = valueMatches(value, prefer, name);
  return (
    `${figma}  ⇒ ⚠ bound to a variable missing from your export (${id}) — re-export variables` +
    (hits.length ? `; value match: ${hits.join(' | ')}` : '')
  );
}

/**
 * Gap gets the same treatment, but keeps the code-ramp check: a variable-bound gap can still be a
 * step your own ramp does not have, and losing that warning would trade one signal for another.
 */
function suggestGapToken(node, gap) {
  const id = boundVariableId(node, ['itemspacing']);
  const name = variableName(id);
  const figma = name ? ` figma:${name}` : '';
  if (!variableMap || !id) return figma + suggestSpace(gap);
  const entry = variableMap[id];
  if (entry && entry.ref) {
    const offRamp = gap && SPACE_RAMP.length && !SPACE_REF.has(gap);
    return ` ⇒ ${entry.ref} ✓exact${offRamp ? ' ⚠OFF-GRID' : ''}`;
  }
  staleBindings.push(`${node.name}: gap → ${id}`);
  return `${figma} ⚠ variable missing from your export (${id})${suggestSpace(gap)}`;
}
function size(n) {
  const b = n.absoluteBoundingBox || {};
  return `${Math.round(b.width || 0)}×${Math.round(b.height || 0)}`;
}

/** `354×24 FILL×HUG`. Fixed on both axes is the unmarked case, as is text that hugs its content. */
function sizing(n) {
  const h = n.layoutSizingHorizontal;
  const v = n.layoutSizingVertical;
  if (!h || !v || (h === 'FIXED' && v === 'FIXED')) return '';
  if (n.type === 'TEXT' && h === 'HUG' && v === 'HUG') return '';
  return ` ${h}×${v}`;
}

/** Offset inside the parent — only where auto-layout is not the thing placing the node. */
function position(n, parent) {
  if (!parent || parent.type === 'COMPONENT_SET') return '';
  const abs = n.layoutPositioning === 'ABSOLUTE';
  const auto = parent.layoutMode && parent.layoutMode !== 'NONE';
  if ((auto && !abs) || n.type === 'VECTOR' || n.type === 'BOOLEAN_OPERATION') return '';
  const a = n.absoluteBoundingBox;
  const b = parent.absoluteBoundingBox;
  if (!a || !b) return '';
  const c = n.constraints || {};
  const pin =
    (c.horizontal && c.horizontal !== 'LEFT') || (c.vertical && c.vertical !== 'TOP')
      ? ` pin=${c.horizontal}/${c.vertical}`
      : '';
  return ` ${abs ? 'ABSOLUTE ' : ''}@${Math.round(a.x - b.x)},${Math.round(a.y - b.y)}${pin}`;
}

const usedComponents = new Set(); // component ids of the instances that printed
let library = { components: {}, componentSets: {} }; // names behind the ids in this response
function componentName(id) {
  const c = library.components[id];
  if (!c) return null;
  const set = library.componentSets[c.componentSetId];
  return set ? set.name : c.name;
}

/**
 * What an instance is SET TO. Without it a disabled button prints exactly like an enabled one.
 * TEXT and SLOT props are left out: their value is the content printed below.
 */
function instanceProps(n) {
  const out = [];
  for (const [raw, p] of Object.entries(n.componentProperties || {})) {
    if (p.type === 'TEXT' || typeof p.value === 'object') continue;
    const swapped = p.type === 'INSTANCE_SWAP' && library.components[p.value];
    out.push(`${raw.split('#')[0]}=${swapped ? swapped.name : p.value}`);
  }
  return out.join(', ');
}

function effectLine(e, i, n) {
  const list = (n.boundVariables || {}).effects;
  const isBound = Object.keys(e.boundVariables || {}).length || (Array.isArray(list) && aliasId(list[i]));
  const styled = n.styles && n.styles.effect;
  const shadow = e.offset
    ? ` x=${disp(e.offset.x)} y=${disp(e.offset.y)} blur=${disp(e.radius)} spread=${disp(e.spread || 0)} ${fmtColor(e.color)}`
    : ` radius=${disp(e.radius || 0)}`;
  // An effect STYLE is a shared definition, so it is not a loose literal even with no variable.
  return `${e.type}${shadow}${styled ? ' ✓style' : isBound ? ' ✓bound' : ' ⚠LITERAL'}`;
}

// ── prototype interactions ───────────────────────────────────────────────────────
const layerNames = new Map(); // node id -> name, for naming where an interaction goes

function nameLayers(n) {
  layerNames.set(n.id, n.name);
  (n.children || []).forEach(nameLayers);
}
function destinations(n, out = new Set()) {
  if (n.visible === false && !showHidden) return out;
  for (const i of n.interactions || []) {
    for (const a of i.actions || []) {
      // A CHANGE_TO target is a variant, usually in another file: not something this file can name.
      if (a && a.destinationId && a.navigation !== 'CHANGE_TO') out.add(a.destinationId);
    }
  }
  (n.children || []).forEach((c) => destinations(c, out));
  return out;
}
/** Screens this node links to are outside the response; one shallow request names them all. */
async function nameDestinations(root) {
  nameLayers(root);
  const missing = [...destinations(root)].filter((id) => !layerNames.has(id));
  if (!missing.length) return;
  try {
    const url = `https://api.figma.com/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(missing.join(','))}&depth=1`;
    const res = await fetchRetry(url, { headers: { 'X-Figma-Token': requireFigmaToken(cfg) } }, 2);
    const json = await res.json();
    for (const id of missing) {
      const doc = json.nodes && json.nodes[id] && json.nodes[id].document;
      if (doc) layerNames.set(id, doc.name);
    }
  } catch {
    /* the id alone still says where it goes */
  }
}
function actionText(a) {
  if (!a) return 'NONE';
  if (a.type !== 'NODE') return `${a.type}${a.url ? ` ${a.url}` : ''}`;
  const variant = library.components[a.destinationId];
  const name = layerNames.get(a.destinationId) || (variant && variant.name);
  const t = a.transition;
  const motion = t
    ? ` (${[t.type, t.direction, t.duration != null && `${Math.round(t.duration * 1000)}ms`, t.easing && t.easing.type]
        .filter(Boolean)
        .join(' ')})`
    : '';
  return `${a.navigation || 'NODE'} ${name ? `"${name}" ` : ''}${a.destinationId || '(no destination)'}${motion}`;
}
function interactionLines(n) {
  return (n.interactions || [])
    .filter((i) => i && i.trigger)
    .map((i) => {
      const wait = i.trigger.timeout || i.trigger.delay;
      const when = `${i.trigger.type}${wait ? ` after ${disp(wait)}s` : ''}`;
      return `interaction: ${when} → ${(i.actions || []).map(actionText).join(', then ') || 'NONE'}`;
    });
}

// ── repeated siblings ────────────────────────────────────────────────────────────
const isLayer = (line) => line.trimStart().startsWith('•');
const layerName = (line) => line.trim().replace(/^• /, '').replace(/ \[[A-Z_]+\].*$/s, '');
/** Quoted text stays whole; everything else splits on spaces. */
function words(line) {
  const text = line.trim().match(/^(".*") (fontSize=.*)$/s);
  return text ? [text[1], ...text[2].split(' ')] : line.trim().split(' ');
}
/** For one line position across all siblings: just the part that is not shared. */
function differingParts(lines) {
  const all = lines.map(words);
  const shortest = Math.min(...all.map((w) => w.length));
  let head = 0;
  while (head < shortest && all.every((w) => w[head] === all[0][head])) head++;
  let tail = 0;
  while (tail < shortest - head && all.every((w) => w[w.length - 1 - tail] === all[0][all[0].length - 1 - tail])) tail++;
  return all.map((w) => w.slice(head, w.length - tail).join(' ').replace(/,$/, '') || '(none)');
}
/**
 * Siblings that are one component repeated, announced BEFORE they print. This is a note on top of
 * the full spec, never a replacement for it: every row still prints completely, and the differences
 * are computed from those printed lines, so nothing can differ without being listed.
 */
function repeatNotes(blocks, pad) {
  const groups = new Map();
  for (const { node, lines } of blocks) {
    const own = lines.filter((l) => !l.trimStart().startsWith('↻'));
    if (own.filter(isLayer).length < 3) continue; // an icon or a label is not worth a component
    // Instances of one component may be styled differently (that is what variants are). Plain frames
    // have no such guarantee, so they only count as repeats when every styling line is identical.
    const shape = own.map((l) => {
      if (isLayer(l)) return l.replace(/• .* \[([A-Z_]+)\].*$/s, '$1');
      if (node.componentId || /^ *(of "|props:)/.test(l)) return l.replace(/^( *)("|[^=\s"]*).*$/s, '$1$2');
      return l.replace(/^( *)".*" (fontSize=.*)$/s, '$1$2');
    });
    const key = JSON.stringify([node.componentId || node.type, shape]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(own);
  }
  const out = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const diffs = [];
    let layer = '';
    group[0].forEach((line, i) => {
      if (isLayer(line)) layer = layerName(line);
      const at = group.map((g) => g[i]);
      if (at.every((l) => l === at[0])) return;
      // A text layer is named after its text, which has its own line; only its size is news here.
      if (i && isLayer(line) && / \[TEXT\] /.test(line)) {
        const sizes = at.map((l) => l.replace(/^.* \[TEXT\] /s, ''));
        if (sizes.some((x) => x !== sizes[0])) diffs.push(`${pad}      ${layer} size: ${sizes.join(' | ')}`);
        return;
      }
      diffs.push(`${pad}      ${i === 0 ? 'the layer itself' : layer}: ${differingParts(at).join(' | ')}`);
    });
    const what = `${pad}    ↻ ${group.length}× same structure, starting at "${layerName(group[0][0])}" — one component, rendered from data.`;
    out.push(diffs.length ? `${what} In order, they differ ONLY in:` : `${what} They are identical.`, ...diffs);
  }
  return out;
}

/** What the designers wrote about the components in use. */
function componentNotes() {
  const notes = new Set();
  for (const id of usedComponents) {
    const c = library.components[id];
    if (!c) continue;
    const set = library.componentSets[c.componentSetId];
    for (const [owner, label] of [
      [set, set && set.name],
      [c, set ? `${set.name} (${c.name})` : c.name],
    ]) {
      if (!owner) continue;
      const links = (owner.documentationLinks || []).map((l) => l && l.uri).filter(Boolean);
      const text = [(owner.description || '').trim().replace(/\s+/g, ' '), ...links].filter(Boolean).join(' — ');
      if (text) notes.add(`${label}: ${text}`);
    }
  }
  return [...notes];
}

/** Print `n` and its subtree into `out`, one entry per line. */
function walk(n, ind, d, inInstance, parent, out) {
  const pad = '  '.repeat(ind);
  const head = `${pad}• ${n.name} [${n.type}]`;
  // A hidden layer does not render, and its subtree reads exactly like real spec. One line keeps
  // the tree honest; the toggling prop is named because then it is a STATE, not a leftover draft.
  if (n.visible === false && parent && !showHidden) {
    const prop = (n.componentPropertyReferences || {}).visible;
    out.push(`${head} (HIDDEN${prop ? ` — shown by prop "${prop.split('#')[0]}"` : ''})`);
    return;
  }
  const extra = [];
  // gap/padding inside a component instance belong to the component, not the flow you author —
  // once we enter an INSTANCE, its (and its descendants') spacing is informational, never
  // actionable.
  const dsCtx = inInstance || n.type === 'INSTANCE';
  if (n.layoutMode) {
    // Under space-between the free space IS the gap; itemSpacing is a leftover number that does
    // not render, so it must not be suggested, flagged or snapped.
    const autoGap = n.primaryAxisAlignItems === 'SPACE_BETWEEN';
    const gap = autoGap ? 0 : n.itemSpacing || 0;
    const pT = n.paddingTop || 0;
    const pR = n.paddingRight || 0;
    const pB = n.paddingBottom || 0;
    const pL = n.paddingLeft || 0;
    const offRamp = (v) => v && SPACE_RAMP.length && !SPACE_REF.has(v);
    const padMark = [pT, pR, pB, pL].some(offRamp) ? ' ⚠pad-off-grid' : '';
    // When the project binds spacing variables in Figma, gap/padding earn the same
    // ✓bound / ⚠LITERAL audit as any other styled value; when it doesn't, an unbound gap is
    // simply how that system works and flagging it would be pure noise.
    const gapBound = bound(n, 'itemspacing');
    const gapMark = SPACING_TOKENIZED ? (gapBound ? ' ✓bound' : ' ⚠LITERAL') : gapBound ? '✓' : '';
    const sides = [
      ['T', pT, 'paddingtop'],
      ['R', pR, 'paddingright'],
      ['B', pB, 'paddingbottom'],
      ['L', pL, 'paddingleft'],
    ];
    const padStr = sides
      .map(([label, v, key]) => {
        const mark = SPACING_TOKENIZED && v ? (bound(n, key) ? '✓' : '⚠') : '';
        return `${label}${disp(v)}${mark}`;
      })
      .join(' ');
    const gapStr = autoGap ? 'gap=auto' : `gap=${disp(gap)}${gapMark}${suggestGapToken(n, gap)}`;
    const wrap =
      n.layoutWrap === 'WRAP' ? ` wrap(crossGap=${disp(n.counterAxisSpacing || 0)})` : '';
    const justify = n.primaryAxisAlignItems ? ` justify=${n.primaryAxisAlignItems}` : '';
    const align = n.counterAxisAlignItems ? ` align=${n.counterAxisAlignItems}` : '';
    const padding = pT || pR || pB || pL ? ` pad[${padStr}]${padMark}` : '';
    extra.push(`${n.layoutMode} ${gapStr}${padding}${justify}${align}${wrap}`);
    // Same rule as the off-grid split below: spacing inside an instance is the component's, so an
    // unbound gap in there is not a binding YOU are missing. Only tally spacing you authored.
    if (SPACING_TOKENIZED && !dsCtx) {
      if (gap && !gapBound) literals.push(`${n.name}: gap=${disp(gap)} (no spacing variable)`);
      for (const [label, v, key] of sides) {
        if (v && !bound(n, key)) {
          literals.push(`${n.name}: pad${label}=${disp(v)} (no spacing variable)`);
        }
      }
    }
    const sink = dsCtx ? offGridDS : offGrid;
    for (const [label, v] of [
      ['gap', gap],
      ['padT', pT],
      ['padR', pR],
      ['padB', pB],
      ['padL', pL],
    ]) {
      if (offRamp(v)) {
        sink.push(`${n.name}: ${label}=${disp(v)}px (nearest ${spaceRef(nearestSpace(v))})`);
      }
    }
  }
  const radius = radiusSpec(n);
  if (radius) {
    // Name a token only when one value and one binding cover every rounded corner.
    const note =
      radius.values.length === 1 && radius.ids.length === 1
        ? tokenFor(n, 'cornerRadius', radius.ids[0], radius.values[0], /radi|corner|round/i)
        : '';
    extra.push(`radius=${radius.text}${markOf(radius.bound)}${note}`);
    if (!radius.bound) literals.push(`${n.name}: cornerRadius=${radius.text}`);
  }
  const sides = n.individualStrokeWeights;
  const weight = sides
    ? `[T${disp(sides.top)} R${disp(sides.right)} B${disp(sides.bottom)} L${disp(sides.left)}]`
    : n.strokeWeight != null && disp(n.strokeWeight);
  // `weight` is false only when Figma reports no weight at all; 0 is a real (invisible) stroke.
  if (n.strokes && weight !== false) {
    const dash = n.strokeDashes && n.strokeDashes.length ? ` dashed(${n.strokeDashes.join(',')})` : '';
    n.strokes.forEach((p, i) => {
      const col = onePaint(p);
      // The flag is about the COLOR: a bound strokeWeight does not make a hardcoded color a token.
      const b = paintBound(n, 'strokes', i);
      if (p.visible === false) {
        extra.push(`stroke=${weight}px ${col}${HIDDEN_PAINT}`);
        return;
      }
      const note = tokenFor(n, 'stroke', paintVariableId(n, 'strokes', i), col);
      extra.push(`stroke=${weight}px${dash} ${col}${markOf(b)}${note}`);
      if (b === false) literals.push(`${n.name}: stroke ${col}`);
    });
  }
  if (n.fills && n.fills.length) {
    const multi = n.fills.length > 1;
    if (multi) {
      // A shape can carry MULTIPLE fills, and they COMPOSITE — paints[0] is the BOTTOM layer.
      // Printing only paints[0] ships the wrong color whenever a translucent ink wash sits on top
      // of a background: the rendered result is neither paint on its own.
      extra.push(
        `fills[${n.fills.length}] — MULTI-FILL, these composite bottom→top; no single flat color`,
      );
    }
    n.fills.forEach((p, i) => {
      const col = onePaint(p);
      // Each paint carries its OWN binding, so flag and resolve per paint.
      const b = paintBound(n, 'fills', i);
      const label = multi ? `fill[${i}]` : 'fill';
      const pos = i === 0 ? 'bottom' : i === n.fills.length - 1 ? 'top' : `${i + 1}`;
      const lead = multi ? `  [${i}/${pos}] ` : 'fill=';
      if (p.visible === false) {
        extra.push(`${lead}${col}${HIDDEN_PAINT}`);
        return;
      }
      const note = tokenFor(n, label, paintVariableId(n, 'fills', i), col);
      extra.push(`${lead}${col}${markOf(b)}${note}`);
      if (b === false) literals.push(`${n.name}: ${label} ${col}`);
    });
  }
  (n.effects || []).forEach((e, i) => {
    if (e.visible !== false) extra.push(effectLine(e, i, n));
  });
  if (n.opacity != null && n.opacity < 0.999) extra.push(`opacity=${disp(n.opacity)}`);
  if (n.type === 'TEXT') {
    const s = n.style || {};
    const opt = [
      s.fontFamily && `font=${s.fontFamily}`,
      s.textAlignHorizontal && s.textAlignHorizontal !== 'LEFT' && `align=${s.textAlignHorizontal}`,
      s.textCase && s.textCase !== 'ORIGINAL' && `case=${s.textCase}`,
      s.textDecoration && s.textDecoration !== 'NONE' && `decoration=${s.textDecoration}`,
      s.textTruncation === 'ENDING' && `truncate${s.maxLines ? `(maxLines=${s.maxLines})` : ''}`,
    ].filter(Boolean);
    // The color is the fill printed just above.
    extra.push(
      `"${n.characters}" fontSize=${s.fontSize} weight=${s.fontWeight} lineHeight=${Math.round((s.lineHeightPx || 0) * 10) / 10} letterSpacing=${Math.round((s.letterSpacing || 0) * 100) / 100}${opt.length ? ' ' + opt.join(' ') : ''}${suggestText(s)}`,
    );
  }
  extra.push(...interactionLines(n));
  if (n.type === 'COMPONENT') usedComponents.add(n.id);
  if (n.type === 'INSTANCE') {
    usedComponents.add(n.componentId);
    const of = componentName(n.componentId);
    const props = instanceProps(n);
    if (props || (of && of !== n.name)) {
      extra.unshift(`${of && of !== n.name ? `of "${of}" ` : ''}${props ? `props: ${props}` : ''}`.trim());
    }
  }
  const off = n.visible === false ? ' (HIDDEN — does not render)' : '';
  out.push(`${head} ${size(n)}${sizing(n)}${position(n, parent)}${off}`);
  for (const line of extra) out.push(`${pad}    ${line}`);

  const kids = n.children || [];
  if (kids.length && d <= 0) {
    out.push(`${pad}    … ${kids.length} child layer(s) not shown (--depth)`);
    return;
  }
  const blocks = kids.map((c) => {
    const lines = [];
    walk(c, ind + 1, d - 1, dsCtx, n, lines);
    return { node: c, lines };
  });
  // A component set's children are its states, not rows of data.
  if (n.type !== 'COMPONENT_SET') out.push(...repeatNotes(blocks, pad));
  for (const b of blocks) for (const line of b.lines) out.push(line);
}

(async () => {
  const url = `https://api.figma.com/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}`;
  const res = await fetchRetry(url, { headers: { 'X-Figma-Token': requireFigmaToken(cfg) } });
  const json = await res.json().catch(() => ({}));
  // 400 is Figma's answer to a malformed node id, and 404 to a wrong file key or a missing one;
  // the rest are credentials or access, and "node not found" would send you after the wrong thing.
  if (!res.ok && res.status !== 400) {
    console.error(
      `Figma API error: HTTP ${res.status} — ${json.err || json.message || res.statusText || 'no detail'}` +
        (res.status === 403 ? '\nCheck that the token is valid and can open this file.' : '') +
        (res.status === 404 ? `\nCheck the file key (${fileKey}).` : ''),
    );
    process.exit(1);
  }
  // A node id copied out of a Figma URL uses `-` where the API uses `:` — accept both.
  const entry = json.nodes && json.nodes[nodeId.replace('-', ':')];
  if (!entry) {
    console.error('Node not found / not exportable. Response:', JSON.stringify(json).slice(0, 200));
    process.exit(1);
  }
  library = { components: entry.components || {}, componentSets: entry.componentSets || {} };
  await nameDestinations(entry.document);
  console.log(`\n=== ${entry.document.name} (${nodeId}) in ${fileKey} ===`);
  const spacingLegend = SPACING_TOKENIZED
    ? '        gap/pad ✓bound = bound to a spacing variable | ⚠LITERAL = hardcoded | ⚠OFF-GRID = not on the ramp\n'
    : `        gap/pad ⇒ ${SPACE_REF_TEMPLATE.replace('{n}', 'N')} = on the code-owned spacing ramp | ⚠OFF-GRID = not on the ramp (snap, or extend the ramp)\n`;
  // The ✓exact lines only make sense when the map is loaded; without it every suggestion is a
  // value match and saying so twice is noise.
  const exactLegend = variableMap
    ? '        ⇒ token: X ✓exact = resolved by variable id from your export — X IS the token, not a guess\n' +
      '        a suggestion WITHOUT ✓exact is a value match: several tokens can share one value\n'
    : '';
  console.log(
    'Legend: ✓bound = bound to a Figma variable (reference the token) | ⚠LITERAL = hardcoded (VERIFY!)\n' +
      exactLegend +
      (Object.keys(variableNames).length
        ? '        figma:X = the variable\'s real name in Figma | (same name) = the code token named like it: prefer it\n'
        : '') +
      spacingLegend +
      '        fills[N] = MULTI-FILL, listed bottom→top: they composite, so no single paint is the color\n' +
      '        W×H FILL×HUG = sizing per axis (none = fixed) | @x,y = offset in parent | no justify/align = start\n' +
      '        ↻ = siblings that repeat, with everything that differs between them; each one still prints in full\n' +
      `        (HIDDEN) = does not render, contents ${showHidden ? 'shown because of --hidden' : 'skipped; --hidden prints them'}\n`,
  );
  const defs = entry.document.componentPropertyDefinitions;
  if (defs && Object.keys(defs).length) {
    console.log(
      '## COMPONENT PROPERTIES (states & props) — implement AND Code-Connect-map EVERY one:',
    );
    for (const [raw, m] of Object.entries(defs)) {
      const nm = raw.split('#')[0];
      if (m.type === 'VARIANT')
        console.log(`   ${nm}  [VARIANT / state]  →  ${m.variantOptions.join(' | ')}`);
      else console.log(`   ${nm}  [${m.type}]  default=${JSON.stringify(m.defaultValue)}`);
    }
    const kids = entry.document.children || [];
    if (kids.length) {
      console.log(
        `   (${kids.length} variant combination${kids.length === 1 ? '' : 's'} in the set)`,
      );
    }
    console.log('');
  }
  const lines = [];
  walk(entry.document, 0, depth, false, null, lines);
  console.log(lines.join('\n'));
  const uniqLiterals = [...new Set(literals)];
  if (uniqLiterals.length) {
    console.log(
      `\n⚠ ${uniqLiterals.length} UNBOUND styled value(s) — verify these are intentional (not a missing variable binding):`,
    );
    for (const l of uniqLiterals) console.log('   - ' + l);
  }
  const uniqOffGrid = [...new Set(offGrid)];
  if (uniqOffGrid.length) {
    const rampNote = SPACING.rampPath ? ` (${SPACING.rampPath})` : '';
    console.log(
      `\n⚠ ${uniqOffGrid.length} OFF-GRID spacing value(s) in YOUR layout — not on the spacing ramp. Snap to the nearest step, or add a new step to the ramp${rampNote} if design truly intends it (a large fixed gap is usually a space-between layout, not a token):`,
    );
    for (const l of uniqOffGrid) console.log('   - ' + l);
  }
  const uniqOffGridDS = [...new Set(offGridDS)];
  if (uniqOffGridDS.length) {
    console.log(
      `\nℹ ${uniqOffGridDS.length} off-ramp value(s) INSIDE component instances — owned by the component instance, not authored here. Do NOT snap these; listed for reference only:`,
    );
    for (const l of uniqOffGridDS) console.log('   - ' + l);
  }
  const uniqStale = [...new Set(staleBindings)];
  if (uniqStale.length) {
    // Not a design defect and not a code defect — a PIPELINE one. The design file has variables the
    // generated tokens have never seen, so every one of these fell back to a value guess.
    console.log(
      `\n⚠ ${uniqStale.length} value(s) bound to variables MISSING from your variables export — your token pipeline is behind the design file. Re-export the variables from Figma and re-run \`${TOKENS_BUILD_CMD}\`; until then these were matched by value, which can tie:`,
    );
    for (const l of uniqStale) console.log('   - ' + l);
  }
  if (unnamedTies.size) {
    console.log(
      `\nℹ ${unnamedTies.size} variable(s) fit several tokens and have no known name. To settle most of them for good (colors that only appear inside icons stay unnamed): call the Figma MCP's get_design_context once on this node, then run \`node ${rel(path.join(__dirname, 'figma-learn.js'))}\`.`,
    );
  }
  const notes = componentNotes();
  if (notes.length) {
    console.log("\n## Designers' notes on the components used here:");
    for (const l of notes) console.log('   - ' + l);
  }
  const gotchas = Array.isArray(cfg.gotchas) ? cfg.gotchas : [];
  if (gotchas.length) {
    // The per-project ledger: incidents this library has already cost someone, delivered at the
    // exact moment an agent is about to read a spec out of it.
    console.log('\n## Known gotchas for this library:');
    for (const g of gotchas) {
      console.log('   - ' + (typeof g === 'string' ? g : JSON.stringify(g)));
    }
  }
  console.log('\nNext: render it to compare visually →  node scripts/figma-render.js ' + nodeId);
})();
