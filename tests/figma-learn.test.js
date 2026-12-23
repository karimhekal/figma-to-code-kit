/* eslint-disable */
/**
 * figma-learn.test — names are learned only when REST proves them, and figma-extract then uses them.
 * Also covers what else the extractor took from the official MCP: repeats, interactions, notes.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { createProject } = require('./helpers/project');

const LIB = 'VariableID:abc123/5:1';
const alias = (id) => ({ type: 'VARIABLE_ALIAS', id });
const WHITE = { r: 1, g: 1, b: 1, a: 1 };
const RED = { r: 1, g: 0, b: 0, a: 1 };
const paint = (color, id) => ({ type: 'SOLID', color, ...(id ? { boundVariables: { color: alias(id) } } : {}) });
const node = (id, name, extra = {}) => ({
  id,
  name,
  type: 'FRAME',
  absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 40 },
  ...extra,
});
const text = (id, characters, extra = {}) =>
  node(id, characters, { type: 'TEXT', characters, style: { fontSize: 14, fontWeight: 400, lineHeightPx: 20 }, ...extra });

function setup(root, entry = {}) {
  const p = createProject();
  p.writeJson('nodes.json', { nodes: { '1:1': { document: root, ...entry } } });
  p.setStub({ nodes: p.file('nodes.json') });
  return p;
}
const div = (id, cls) => `<div className="${cls}" data-node-id="${id}">`;
const transcript = (code, input = { fileKey: 'FILE', nodeId: '1-1' }) =>
  [
    { message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__figma__get_design_context', input }] } },
    { message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: code }] }] } },
  ]
    .map((l) => JSON.stringify(l))
    .join('\n');
function learn(root, code) {
  const p = setup(root);
  p.write('log.jsonl', transcript(code));
  const res = p.run('figma-learn.js', ['log.jsonl']);
  const names = p.exists('figma-variable-names.json') ? p.readJson('figma-variable-names.json').names : null;
  return { p, res, names };
}

// ─── learning ─────────────────────────────────────────────────────────────────

test('learns fill, stroke, radius and gap names, including escaped slashes', () => {
  const corner = (id) =>
    Object.fromEntries(
      ['TOP_LEFT', 'TOP_RIGHT', 'BOTTOM_LEFT', 'BOTTOM_RIGHT'].map((c) => [`RECTANGLE_${c}_CORNER_RADIUS`, alias(id)]),
    );
  const root = node('1:1', 'Root', {
    fills: [paint(WHITE, LIB)],
    strokes: [paint(RED, 'VariableID:abc/2')],
    cornerRadius: 16,
    itemSpacing: 8,
    boundVariables: { itemSpacing: alias('VariableID:abc/3'), rectangleCornerRadii: corner('VariableID:abc/4') },
  });
  const { res, names } = learn(
    root,
    div(
      '1:1',
      'bg-[var(--surface-page,white)] border-[var(--border-error,#ff0000)] gap-[var(--ui\\/gaps\\/gap-m,8px)] rounded-[var(--radius-l,16px)]',
    ),
  );
  assert.equal(res.status, 0, res.out);
  assert.deepEqual(names, {
    [LIB]: 'surface-page',
    'VariableID:abc/2': 'border-error',
    'VariableID:abc/3': 'ui/gaps/gap-m',
    'VariableID:abc/4': 'radius-l',
  });
});

test('a value REST does not agree with teaches nothing', () => {
  const { names, res } = learn(node('1:1', 'Root', { fills: [paint(RED, LIB)] }), div('1:1', 'bg-[var(--surface-page,#0c272d)]'));
  assert.deepEqual(names, {});
  assert.match(res.stdout, /1 mention\(s\) skipped/);
});

test('two paints on one layer are ambiguous, so neither is named', () => {
  const root = node('1:1', 'Root', { fills: [paint(WHITE, LIB), paint(WHITE, 'VariableID:abc/2')] });
  assert.deepEqual(learn(root, div('1:1', 'bg-[var(--a,white)]')).names, {});
});

test('one variable seen under two names is reported and not saved', () => {
  const root = node('1:1', 'Root', { fills: [paint(WHITE, LIB)], children: [node('1:2', 'Kid', { fills: [paint(WHITE, LIB)] })] });
  const { res, names } = learn(root, div('1:1', 'bg-[var(--a,white)]') + div('1:2', 'bg-[var(--b,white)]'));
  assert.deepEqual(names, {});
  assert.match(res.stderr, /conflicting names, not saved/);
});

test('a font size is not mistaken for a text color', () => {
  const root = text('1:1', 'Hi', { fills: [paint(WHITE, LIB)] });
  const code = '<p className="text-[color:var(--text-primary,white)] text-[length:var(--type-size,14px)]" data-node-id="1:1">';
  assert.deepEqual(learn(root, code).names, { [LIB]: 'text-primary' });
});

test('earlier names survive a later run', () => {
  const { p } = learn(node('1:1', 'Root', { fills: [paint(WHITE, LIB)] }), div('1:1', 'bg-[var(--a,white)]'));
  p.writeJson('nodes.json', { nodes: { '1:1': { document: node('1:1', 'Root', { fills: [paint(RED, 'VariableID:abc/9')] }) } } });
  p.write('log.jsonl', transcript(div('1:1', 'bg-[var(--b,#f00)]')));
  assert.equal(p.run('figma-learn.js', ['log.jsonl']).status, 0);
  assert.deepEqual(p.readJson('figma-variable-names.json').names, { [LIB]: 'a', 'VariableID:abc/9': 'b' });
});

test('a saved reply needs its file key, then works', () => {
  const p = setup(node('1:1', 'Root', { fills: [paint(WHITE, LIB)] }));
  p.write('reply.txt', `export default function A() { return ${div('1:1', 'bg-[var(--a,white)]')} }`);
  const bad = p.run('figma-learn.js', ['reply.txt']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--file/);
  assert.equal(p.run('figma-learn.js', ['reply.txt', '--file', 'FILE']).status, 0);
  assert.deepEqual(p.readJson('figma-variable-names.json').names, { [LIB]: 'a' });
});

test('a transcript with no design reply fails and says what to do', () => {
  const p = setup(node('1:1', 'Root'));
  p.write('log.jsonl', '{"message":{"content":"hello"}}\nnot json');
  const res = p.run('figma-learn.js', ['log.jsonl']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Call the Figma MCP/);
  assert.equal(p.exists('figma-variable-names.json'), false);
});

// ─── the extractor using them ─────────────────────────────────────────────────

function extractWith(names, id, tokens = 'exports.colors = { text: "#FFFFFF", white: "#FFFFFF", plain: "#FFFFFF", textPrimary: "#FFFFFF" };') {
  const p = setup(node('1:1', 'Root', { fills: [paint(WHITE, id)] }));
  p.write('tok.js', tokens);
  p.patchConfig((c) => {
    c.paths.tokensDir = null;
    c.tokens.index = [{ path: 'tok.js', exports: ['colors'] }];
  });
  if (names) p.writeJson('figma-variable-names.json', { names });
  return p.run('figma-extract.js', ['1:1', '--file', 'FILE']).stdout;
}

test('a learned name prints, and the token named like it leads the shortlist', () => {
  const out = extractWith({ [LIB]: 'content/text-primary' }, LIB);
  assert.match(out, /✓bound  figma:content\/text-primary  ⇒ token: colors\.textPrimary \(same name\) \| colors\.text \| colors\.white \| \+1 more/);
});

// Other projects nest, case and index their tokens differently; each row is one real convention.
for (const [style, figmaName, tokens, winner] of [
  ['flat camelCase', 'text-primary', 'exports.colors = { a: "#FFFFFF", textPrimary: "#FFFFFF" };', 'colors.textPrimary'],
  ['nested groups', 'text-primary', 'exports.colors = { bg: { primary: "#FFFFFF" }, text: { primary: "#FFFFFF" } };', 'colors.text.primary'],
  ['nested in Figma, flat in code', 'text/primary', 'exports.colors = { a: "#FFFFFF", textPrimary: "#FFFFFF" };', 'colors.textPrimary'],
  ['numeric ramp', 'color/brand/500', 'exports.colors = { red: { 500: "#FFFFFF" }, brand: { 500: "#FFFFFF" } };', 'colors.brand[500]'],
  ['kebab-case keys', 'Surface/On Surface', 'exports.colors = { a: "#FFFFFF", "on-surface": "#FFFFFF" };', 'colors.on-surface'],
  ['screaming snake', 'text-primary', 'exports.colors = { A: "#FFFFFF", TEXT_PRIMARY: "#FFFFFF" };', 'colors.TEXT_PRIMARY'],
]) {
  test(`same-name match works for ${style}`, () => {
    const out = extractWith({ [LIB]: figmaName }, LIB, tokens);
    assert.ok(out.includes(`⇒ token: ${winner} (same name)`), out);
    assert.equal(out.match(/#FFFFFF.*/)[0].match(/\(same name\)/g).length, 1);
  });
}

test('with an empty config, learning and naming still work', () => {
  const p = setup(node('1:1', 'Root', { fills: [paint(WHITE, LIB)] }));
  p.writeJson('figma-kit.config.json', {});
  p.write('log.jsonl', transcript(div('1:1', 'bg-[var(--surface-page,white)]')));
  assert.equal(p.run('figma-learn.js', ['log.jsonl']).status, 0);
  const res = p.run('figma-extract.js', ['1:1', '--file', 'FILE']);
  assert.equal(res.status, 0, res.out);
  assert.match(res.stdout, /fill=#FFFFFF ✓bound  figma:surface-page\n/);
});

test('a one-word name from another group is not called the same', () => {
  const out = extractWith({ [LIB]: 'button/primary' }, LIB, 'exports.colors = { text: { primary: "#FFFFFF" } };');
  assert.doesNotMatch(out, /primary \(same name\)/);
});

test('a name never invents a token: the value still has to match', () => {
  const out = extractWith({ [LIB]: 'text-primary' }, LIB, 'exports.colors = { textPrimary: "#000000", white: "#FFFFFF" };');
  assert.match(out, /figma:text-primary  ⇒ token: colors\.white\n/);
});

test('an unnamed tie is tallied with the way to settle it', () => {
  assert.match(extractWith(null, LIB), /1 variable\(s\) fit several tokens and have no known name/);
});

test("a local variable's name does not leak into another file", () => {
  assert.match(extractWith({ 'FILE#VariableID:1:2': 'mine' }, 'VariableID:1:2'), /figma:mine/);
  assert.doesNotMatch(extractWith({ 'OTHER#VariableID:1:2': 'theirs' }, 'VariableID:1:2'), /figma:theirs/);
});

// ─── repeats ──────────────────────────────────────────────────────────────────

const row = (i, label, extra = {}, textExtra = {}) =>
  node(`2:${i}`, `Row ${i}`, {
    children: [node(`3:${i}`, 'Dot'), text(`4:${i}`, label, { fills: [paint(WHITE)], ...textExtra })],
    ...extra,
  });
const extractRoot = (root, entry) => setup(root, entry).run('figma-extract.js', ['1:1']).stdout;

test('repeated rows are announced with their differences AND still print in full', () => {
  const out = extractRoot(node('1:1', 'Root', { children: [row(1, 'Uber'), row(2, 'Careem'), row(3, 'Bolt')] }));
  assert.match(out, /↻ 3× same structure, starting at "Row 1"/);
  assert.match(out, /Uber: "Uber" \| "Careem" \| "Bolt"/);
  assert.equal(out.match(/• Dot \[FRAME\]/g).length, 3);
});

test('plain frames styled differently are not called repeats', () => {
  const out = extractRoot(node('1:1', 'Root', { children: [row(1, 'In'), row(2, 'Out', {}, { fills: [paint(RED)] })] }));
  assert.doesNotMatch(out, /↻ \d/);
});

test('instances of one component are, with the styling difference listed', () => {
  const inst = { type: 'INSTANCE', componentId: '9:1' };
  const out = extractRoot(node('1:1', 'Root', { children: [row(1, 'In', inst), row(2, 'In', inst, { fills: [paint(RED)] })] }));
  assert.match(out, /↻ 2×/);
  assert.match(out, /In: .*#FFFFFF.* \| .*#FF0000/);
});

// ─── interactions and notes ───────────────────────────────────────────────────

test('interactions print trigger, destination and motion', () => {
  const root = node('1:1', 'Root', {
    children: [
      node('1:2', 'Details'),
      node('1:3', 'Button', {
        interactions: [
          {
            trigger: { type: 'ON_CLICK' },
            actions: [
              { type: 'NODE', destinationId: '1:2', navigation: 'NAVIGATE', transition: { type: 'DISSOLVE', duration: 0.2, easing: { type: 'LINEAR' } } },
            ],
          },
          { trigger: { type: 'AFTER_TIMEOUT', timeout: 3 }, actions: [{ type: 'BACK' }] },
          { trigger: { type: 'ON_DRAG' }, actions: [null] },
        ],
      }),
    ],
  });
  const out = extractRoot(root);
  assert.match(out, /interaction: ON_CLICK → NAVIGATE "Details" 1:2 \(DISSOLVE 200ms LINEAR\)/);
  assert.match(out, /interaction: AFTER_TIMEOUT after 3s → BACK/);
  assert.match(out, /interaction: ON_DRAG → NONE/);
});

test('designer notes print once for components that are visible, not for hidden ones', () => {
  const inst = (id, componentId, extra) => node(id, 'I', { type: 'INSTANCE', componentId, ...extra });
  const out = extractRoot(
    node('1:1', 'Root', { children: [inst('1:2', '9:1'), inst('1:3', '9:1'), inst('1:4', '9:2', { visible: false })] }),
    {
      components: {
        '9:1': { name: 'State=On', componentSetId: '8:1', description: 'Use for\nsettings.' },
        '9:2': { name: 'Ghost', description: 'never shown' },
      },
      componentSets: { '8:1': { name: 'Switch', description: '' } },
    },
  );
  assert.equal(out.match(/- Switch \(State=On\): Use for settings\./g).length, 1);
  assert.doesNotMatch(out, /never shown/);
});
