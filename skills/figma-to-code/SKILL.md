---
name: figma-to-code
description: Build, align or review a component or screen against its Figma design at exact fidelity. Use whenever a task gives a Figma link or node id.
---

# Figma → code

Project facts (file keys, token modules, widths, modes, commands) are in `figma-kit.config.json`. This page is
enough for most work. Open a companion only when stuck on something it doesn't answer: [`workflow.md`](workflow.md)
(each step in detail, config fields), [`core.md`](core.md) (how Figma data behaves), `adapter-<framework>.md`
(framework rules).

## 1. Read the design, once and in full

```bash
node scripts/figma-extract.js <node> [--file <key>] > /tmp/figma-spec-<node>.txt
node scripts/figma-render.js <node> [--file <key>] --scale 2
```

Write the node id with a dash in the file name. Open the spec and the PNG with your file-reading tool (a long spec:
in two or three ranges). Printing the spec in the shell can cut it off, and `head`/`grep` drop the details you get
sent back for. Don't extract the same node twice.

- `✓exact` is the token to use. `✓bound … figma:X` is a design variable: use the project's token. `(same name)` is
  the one to take; otherwise pick the suggestion that means the same as X, semantic before palette (equal in one mode
  can differ in another).
- `⚠LITERAL` / `⚠OFF-GRID` has no token: keep the design's value, in one named constant, and mention it.
- "missing from your export": the token files are out of date. Say so; don't pass a guess off as the token.
- `↻` repeats are one component; the listed differences are its props. `props:` is the variant shown.
- On a component set, build every state and prop listed.
- `(HIDDEN)` does not render. `interaction:` lines and designers' notes are requirements.

## 2. Reuse, then build

Look in `components.index` for each `[INSTANCE]` before writing one, and check the reused component's real size,
padding, colour and text style against the spec: a matching name is not a matching value.
Each container uses its own gap and padding. Export missing icons with `scripts/figma-icon.js`, images with
`scripts/figma-asset.js`; never redraw them.

## 3. Compare before finishing — never skip

Capture the build at the design's width and put it next to the render (side by side or as a pixel diff). Fix what differs,
then compare again. When unsure of a colour or an edge, measure: `node scripts/figma-pixel.js <png> --design <width> <x> <y>`.
Check the other modes and widths in the config, run `commands.validate`, and report what still doesn't match.
For a new shared component, also do the showcase and Code Connect steps if the config sets them.
