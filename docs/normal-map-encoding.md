# Normal map encoding — branch on the DDS format, not the suffix

`asset.json` records the DDS format per texture, and now records `normalEncoding`
outright. Use it. The rule below is per-format; a `_N` suffix does not decide it.

## DXT5 normal maps are DXT5nm and must be unswizzled

X in alpha, Y in green, with Z reconstructed as `sqrt(1 − x² − y²)`. The layout exists
because DXT5's alpha block compresses independently and better than its colour blocks.

`dds2png.js` decodes faithfully, so the PNGs on disk are still swizzled; handing one to
Unity directly reads X from red and every surface lights as though its normal pointed one
fixed way — wrong in a way that looks merely flat rather than broken.

Verified across ten sampled maps: alpha means 126–132 *with* spread (a signed component,
not the 255 of an unused channel), the unit-pair test fits 96–100%, and reading them as
plain RGB fits 0–17%. The `SuperStructure` pixel shader confirms it in bytecode rather than
by fit — it expands alpha and green as `2v − 1` and touches nothing else.

## The swizzle is per-format, not per-suffix

Reading every DDS header in the corpus (7,772 files) gives:

| format | files |
| --- | --- |
| DXT5 | 6,095 |
| DXT1 | 1,226 |
| uncompressed 32bpp | 311 |
| DXT3 | 137 |
| 8bpp | 3 |

and **no BC5/ATI2 anywhere**, so a two-channel BC5 reading has nothing to apply to.

But of the 929 files named `_N`, **108 are uncompressed 32bpp and do not use the swizzle at
all**: they store X in red, Y in green, Z in blue, with alpha a constant 255. An
uncompressed texture has no separately-compressed alpha block and so no reason to move X
there.

Feeding one of those to the DXT5nm path yields `x = 2·(255/255) − 1 = +1` on **every
texel** — a normal pointing hard along +X across the whole surface, which is worse than the
flat-lit failure the swizzle was added to fix, and just as silent.

## Red and blue are NOT "carrying nothing"

This corrects an earlier reading that cost real signal. Red is non-constant in 5 of 6
sampled maps, sd 47.7, median 72 distinct values.

The `SuperStructure` shader reads both, and says what they are: it lerps each through a
min/max pair the vertex shader fills from named constants —

```
mad r2.xy, r4.xzxx, r2.xyxx, v7.xzxx
  against  o7.xy = g_TOverlayMin/Max
           o7.zw = g_WSOverlayMin/Max
```

So **`_N` red is the tiling-overlay blend mask and `_N` blue is the world-space-overlay
blend mask**, and the same two masks gate those layers' specular via `g_TilingSpecOpacity`
and `g_WSSpecOpacity`. They are half of what makes a ForgeLight surface look like one, and
they were being discarded.

`extract-overlay-masks.js` writes them out as `<stem>.overlayTiling.png` and
`<stem>.overlayWS.png`; the min/max remap is deliberately *not* baked in, because those
constants are per material and the raw mask is the reusable thing. Over the region's 299
normal maps, 214 carry a live tiling mask and 60 a live world-space mask.

Full shader trace in `_reports/superstructure-composition.md`.

## Terrain normals are the exception

Terrain normals need **no** DXT5nm correction, unlike the prop normals above:
`terrain-layers.js` already recombines X from the `_cnx` alpha and Y from the `_sbny` alpha
and writes a conventional RGB map. See [terrain-splat.md](terrain-splat.md).

## Related: a texture's role comes from its semanticHash

Never from slot index or filename suffix. The first slot *is* usually the colour map, so a
slot-based reading produces a plausible material for most assets and a silently wrong one
for the rest.

The `.adr` binds every texture with a Jenkins hash of its semantic name, and that hash is
the only thing that says whether a texture is albedo, a normal or a detail map
(`resolve-asset.js`, `jenkins.js`). It resolves cleanly: 94 observed hashes across the
corpus, of which none of the 33 distinct values admits two different source strings, and 13
texture semantics are known by name. 17 rows corpus-wide carry no `semanticHash` at all,
which is the case to handle rather than the rule to infer from. One texture may legally
appear twice under two different semantics, which is exactly what a slot- or suffix-based
reading cannot express.

**`_DS` means Detail Select, not Diffuse+Specular.** The expansion matters because it
changes what the file *is*: a detail-selection map is not an albedo, so binding it as base
colour ships the wrong texture in the most important slot on the 32 models whose first slot
carries one.
