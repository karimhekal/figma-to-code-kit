/* eslint-disable */
/**
 * figma-extract-fidelity.test — what the printout must SAY about a screen, beyond bound/literal.
 *
 * Each case here was once silently absent or wrong: the spec looked complete, so the agent built
 * from it and guessed the rest. The shapes (bindings nested per corner, a bound-only `fills` list,
 * `cornerRadius` missing when corners differ) are copied from real REST responses.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { createProject } = require('./helpers/project');

const alias = (id) => ({ type: 'VARIABLE_ALIAS', id });
const RED = { r: 1, g: 0, b: 0, a: 1 };
const solid = (extra = {}) => ({ type: 'SOLID', color: RED, ...extra });
const box = (x, y, width, height) => ({ absoluteBoundingBox: { x, y, width, height } });
const node = (name, extra = {}) => ({ id: `1:${name}`, name, type: 'FRAME', ...box(0, 0, 100, 40), ...extra });

/** Extract one hand-built root node. `entry` adds the response's components/componentSets. */
function extract(root, { args = [], entry = {}, tokens = false, stub = {} } = {}) {
  const p = createProject();
  if (tokens) assert.equal(p.run('build-tokens.js').status, 0);
  p.writeJson('nodes.json', { nodes: { '1:1': { document: root, ...entry } } });
  p.setStub({ nodes: p.file('nodes.json'), ...stub });
  return p.run('figma-extract.js', ['1:1', ...args]);
}
/** The printed block for one node: its header line plus its property lines. */
function block(out, name) {
  const lines = out.split('\n');
  const at = lines.findIndex((l) => l.trim().startsWith(`• ${name} [`));
  assert.ok(at > -1, `no "${name}" in:\n${out}`);
  const end = lines.findIndex((l, i) => i > at && (l.trim().startsWith('•') || !l.trim()));
  return lines.slice(at, end === -1 ? undefined : end).join('\n');
}

// ─── hidden layers ────────────────────────────────────────────────────────────

const withHidden = () =>
  node('Root', {
    children: [
      node('Draft', {
        visible: false,
        fills: [solid()],
        children: [node('Draft child', { cornerRadius: 3 })],
      }),
      node('Badge', { visible: false, componentPropertyReferences: { visible: 'Show badge#1:2' } }),
      node('Real'),
    ],
  });

test('a hidden layer is one line: no subtree, no values, nothing tallied', () => {
  const { stdout } = extract(withHidden());
  assert.match(stdout, /• Draft \[FRAME\] \(HIDDEN\)/);
  assert.match(stdout, /• Real \[FRAME\] 100×40/);
  assert.doesNotMatch(stdout, /Draft child/);
  assert.doesNotMatch(stdout, /UNBOUND styled value/);
});

test('a hidden layer driven by a prop names the prop — it is a state, not a leftover', () => {
  assert.match(extract(withHidden()).stdout, /• Badge \[FRAME\] \(HIDDEN — shown by prop "Show badge"\)/);
});

test('--hidden expands hidden layers and still marks them', () => {
  const { stdout } = extract(withHidden(), { args: ['--hidden'] });
  assert.match(stdout, /• Draft \[FRAME\] 100×40.*\(HIDDEN — does not render\)/);
  assert.match(stdout, /• Draft child/);
});

test('asking for a hidden node directly still prints its spec', () => {
  const { stdout } = extract(node('Root', { visible: false, children: [node('Kid')] }));
  assert.match(stdout, /• Root \[FRAME\] 100×40 \(HIDDEN — does not render\)/);
  assert.match(stdout, /• Kid/);
});

// ─── instances ────────────────────────────────────────────────────────────────

test('an instance prints its component, its variant and its props', () => {
  const root = node('Root', {
    children: [
      node('Save', {
        type: 'INSTANCE',
        componentId: '9:1',
        componentProperties: {
          State: { type: 'VARIANT', value: 'Disabled' },
          'Show icon#1:1': { type: 'BOOLEAN', value: true },
          'Icon#1:2': { type: 'INSTANCE_SWAP', value: '9:2' },
          'Label#1:3': { type: 'TEXT', value: 'Save it' },
          'Body#1:4': { type: 'SLOT', value: { any: 'object' } },
        },
      }),
    ],
  });
  const { stdout } = extract(root, {
    entry: {
      components: {
        '9:1': { name: 'State=Disabled', componentSetId: '9:0' },
        '9:2': { name: 'icon/check' },
      },
      componentSets: { '9:0': { name: 'Button' } },
    },
  });
  // Without this a disabled button prints exactly like an enabled one.
  assert.match(block(stdout, 'Save'), /of "Button" props: State=Disabled, Show icon=true, Icon=icon\/check$/m);
});

// ─── layout ───────────────────────────────────────────────────────────────────

test('alignment, wrap and per-axis sizing are printed', () => {
  const root = node('Root', {
    layoutMode: 'HORIZONTAL',
    itemSpacing: 8,
    primaryAxisAlignItems: 'CENTER',
    counterAxisAlignItems: 'MAX',
    layoutWrap: 'WRAP',
    counterAxisSpacing: 4,
    layoutSizingHorizontal: 'FILL',
    layoutSizingVertical: 'HUG',
  });
  const b = block(extract(root).stdout, 'Root');
  assert.match(b, /100×40 FILL×HUG/);
  assert.match(b, /justify=CENTER align=MAX wrap\(crossGap=4\)/);
});

test('space-between has no gap: the leftover itemSpacing is neither printed nor flagged', () => {
  const root = node('Root', {
    layoutMode: 'HORIZONTAL',
    itemSpacing: 187,
    primaryAxisAlignItems: 'SPACE_BETWEEN',
  });
  const { stdout } = extract(root);
  assert.match(stdout, /gap=auto justify=SPACE_BETWEEN/);
  assert.doesNotMatch(stdout, /187/);
});

test('position is printed only where auto-layout is not placing the node', () => {
  const root = node('Root', {
    ...box(10, 10, 100, 100),
    layoutMode: 'VERTICAL',
    children: [
      node('Flow', box(10, 30, 50, 20)),
      node('Close', {
        ...box(90, 14, 16, 16),
        layoutPositioning: 'ABSOLUTE',
        constraints: { horizontal: 'RIGHT', vertical: 'TOP' },
      }),
    ],
  });
  const { stdout } = extract(root);
  assert.match(block(stdout, 'Close'), /ABSOLUTE @80,4 pin=RIGHT\/TOP/);
  assert.doesNotMatch(block(stdout, 'Flow'), /@/);
});

// ─── radius ───────────────────────────────────────────────────────────────────

const corner = (c, id) => ({ [`RECTANGLE_${c}_CORNER_RADIUS`]: alias(id) });

test('corners that differ are printed one by one, though Figma omits cornerRadius then', () => {
  const { stdout } = extract(node('Sheet', { rectangleCornerRadii: [24, 24, 0, 0] }));
  assert.match(stdout, /radius=\[TL24 TR24 BR0 BL0\] ⚠LITERAL/);
});

test('radius bindings nested per corner resolve ✓exact; square corners need no variable', () => {
  const { stdout } = extract(
    node('Sheet', {
      rectangleCornerRadii: [8, 8, 0, 0],
      boundVariables: {
        rectangleCornerRadii: {
          ...corner('TOP_LEFT', 'VariableID:20:801'),
          ...corner('TOP_RIGHT', 'VariableID:20:801'),
        },
      },
    }),
    { tokens: true },
  );
  assert.match(stdout, /radius=\[TL8 TR8 BR0 BL0\] ✓bound {2}⇒ token: cornerRadius\[8\] ✓exact/);
});

test('one bound corner does not make the whole radius bound', () => {
  const { stdout } = extract(
    node('Card', {
      cornerRadius: 8,
      boundVariables: { rectangleCornerRadii: corner('TOP_LEFT', 'VariableID:20:801') },
    }),
  );
  assert.match(stdout, /radius=8 ⚠LITERAL/);
});

// ─── strokes, fills, effects ──────────────────────────────────────────────────

test('a bound stroke WEIGHT does not mark a hardcoded stroke COLOR as bound', () => {
  const { stdout } = extract(
    node('Line', {
      strokes: [solid()],
      strokeWeight: 1,
      boundVariables: { strokeWeight: alias('VariableID:20:801') },
    }),
  );
  assert.match(stdout, /stroke=1px #FF0000 ⚠LITERAL/);
  assert.match(stdout, /- Line: stroke #FF0000/);
});

test('per-side stroke weights are printed — a bottom divider is not a border', () => {
  const { stdout } = extract(
    node('Row', {
      strokes: [solid()],
      strokeWeight: 1,
      individualStrokeWeights: { top: 0, right: 0, bottom: 1, left: 0 },
    }),
  );
  assert.match(stdout, /stroke=\[T0 R0 B1 L0\]px #FF0000/);
});

test('in a mixed stack each paint is flagged and resolved by its OWN binding', () => {
  // Figma lists only the bound entries at node level, so index 0 there is NOT paint 0.
  const id = 'VariableID:35:590';
  const { stdout } = extract(
    node('Hero', {
      fills: [
        { type: 'IMAGE' },
        solid({ opacity: 0.5 }),
        solid({ boundVariables: { color: alias(id) } }),
      ],
      boundVariables: { fills: [alias(id)] },
    }),
    { tokens: true },
  );
  assert.match(stdout, /\[0\/bottom\] IMAGE$/m);
  assert.match(stdout, /\[1\/2\] rgba\(255, 0, 0, 0\.5\) ⚠LITERAL/);
  assert.match(stdout, /\[2\/top\] #FF0000 ✓bound {2}⇒ token: components\.checkbox\.color\.on ✓exact/);
  // Translucent literals are literals too.
  assert.match(stdout, /- Hero: fill\[1\] rgba\(255, 0, 0, 0\.5\)/);
});

test('a hidden paint gets no flag and no tally', () => {
  const { stdout } = extract(node('Ghost', { fills: [solid({ visible: false })] }));
  assert.match(stdout, /fill=#FF0000 \(HIDDEN — does not render\)$/m);
  assert.doesNotMatch(stdout, /UNBOUND/);
});

test('gradient stops, shadows and opacity are printed', () => {
  const { stdout } = extract(
    node('Card', {
      opacity: 0.4,
      fills: [
        {
          type: 'GRADIENT_LINEAR',
          gradientStops: [
            { position: 0, color: RED },
            { position: 1, color: { ...RED, a: 0 } },
          ],
        },
      ],
      effects: [
        { type: 'DROP_SHADOW', radius: 12, offset: { x: 0, y: 4 }, color: { ...RED, a: 0.2 } },
        { type: 'LAYER_BLUR', radius: 9, visible: false },
      ],
    }),
  );
  assert.match(stdout, /GRADIENT_LINEAR\(#FF0000 0%, rgba\(255, 0, 0, 0\) 100%\) ⚠LITERAL/);
  assert.match(stdout, /DROP_SHADOW x=0 y=4 blur=12 spread=0 rgba\(255, 0, 0, 0\.2\) ⚠LITERAL/);
  assert.match(stdout, /opacity=0\.4/);
  assert.doesNotMatch(stdout, /LAYER_BLUR/);
});

// ─── truncation and failures are never silent ─────────────────────────────────

test('--depth says what it cut, and rejects a value that is not a number', () => {
  const root = node('Root', { children: [node('A'), node('B')] });
  assert.match(extract(root, { args: ['--depth', '0'] }).stdout, /… 2 child layer\(s\) not shown/);
  const bad = extract(root, { args: ['--depth', 'x'] });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--depth expects a whole number/);
});

test('a 403 is reported as access, not as a missing node', () => {
  const res = extract(node('Root'), { stub: { nodesStatus: 403 } });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /HTTP 403/);
  assert.doesNotMatch(res.out, /Node not found/);
});

test('a days-long Retry-After fails at once with the real wait and the likely cause', () => {
  const started = Date.now();
  const res = extract(node('Root'), {
    stub: {
      nodesStatus: 429,
      nodesHeaders: { 'retry-after': '284400', 'x-figma-rate-limit-type': 'low' },
    },
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /retry after ~79\.0h/);
  assert.match(res.stderr, /View\/Collab seat/);
  assert.ok(Date.now() - started < 20000, 'it must not sleep on the header');
});

test('a failed image download is an error, not a .png holding an error body', () => {
  const p = createProject();
  p.write('a.png', 'x');
  p.setStub({ images: { '1:1': p.file('a.png') }, imageStatus: 403 });
  const res = p.run('figma-render.js', ['1:1', '--out', p.file('renders')]);
  assert.equal(res.status, 1, res.out);
  assert.match(res.stderr, /Could not download the render of 1:1: HTTP 403/);
  assert.equal(p.exists('renders', 'figma-1-1.png'), false);
});
