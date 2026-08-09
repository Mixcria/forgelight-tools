# The terrain splat — decoding the per-tile surface blend

The ground is blended from several surfaces per tile. `TerrainSplatBuilder`
(`Assets/Editor/Terrain/`, menu **Noth1z1 → Terrain → Build And Assign Splat Layers**)
builds the 23 `TerrainLayer` assets the zone's eco table names and writes a per-terrain
alphamap into all 25 `TerrainData` assets. It reads `$FORGELIGHT_DATA/terrain-unity/`,
produced by `terrain-layers.js` and `terrain-alphamap.js`.

## `layerTextures` is not the layer list

This is the trap the whole decode turned on. Every CNK0 tile carries a `layerTextures` byte
array that looks exactly like one, and is not — the mask channels weight the tile's own
**`ecos`** array instead. Channel *k* carries the weight of `ecos[k+1]`, and `ecos[0]` is
the base, taking the remainder `1 − Σ(channels)`.

Scoring resolved eco→weight vectors across shared tile boundaries puts the eco-array
reading at **0.171 mean L1** against a same-tile floor of **0.108** and a chance level of
**1.08**, while every reading based on `layerTextures` sits at chance. The same test ranks
R,G,B,A first of all 24 channel orders.

## Where the masks live

**`<chunk>_0.ctg_pc`** — one length-prefixed DDS per tile in CNK0 tile order, 128×128 each
— DXT1 when the tile needs three channels, DXT5 when it needs four.

The CNK0 field formerly called `unknown3` is now **`maskChannelCount`** and equals
`max(ecoCount − 1, 0)`, which predicts that DXT1/DXT5 choice exactly (`parse-cnk.js`).

## Row order

**Alphamap rows run the same way heightmap rows do.** `terrain-alphamap.js` writes row
`(tile.y − baseTY)` and derives the terrain's world `posZ` from that same `baseTY`, and
`cnk-terrain-grid.js` indexes its heightmap identically — so file row 0 is minimum world Z,
which is where Unity's `alphamap[0, x]` sits.

Hence `FlipVertically` is false in both importers, and the two must agree or the splat
slides off the landform it was painted for. All 25 `posX`/`posZ` agree between
`placement.json` and `alphamaps.json`.

## Resolution and layer count

**Each terrain gets only the layers it uses** — 8 to 14 of the 23, in the order
`alphamaps.json` packed the control channels. Binding all 23 everywhere would cost every
terrain extra shader passes, since URP's terrain shader blends four layers per pass, for
layers whose weight is zero across the whole tile.

**The alphamap is 2048² per 2048 m terrain — 1 m/texel, not the source's 0.5.** The masks
are 128² per 64 m tile, so matching them exactly would need 4096², and the constraint that
rules it out is **VRAM, not disk**: splatmaps stay resident for every loaded terrain, and
75 control textures at 4096² RGBA is ~4.7 GiB of GPU memory before a single terrain or prop
texture. At 2048² it is 1.17 GiB, and at the old 1024² it was 300 MiB. Note `.asset` is not
LFS-tracked, so each re-import writes the whole lot into git history again.

The 75 control PNGs are **decoded, not imported**: they are 71 MB of intermediate data
whose only destination is `TerrainData`'s own alphamap, so `TerrainSplatBuilder` carries a
small PNG reader rather than committing them to the repo. Reading the file directly also
keeps the row order the generator's, instead of splitting the vertical convention between
that and Unity's bottom-up texture space.

## Layer tiling is per-surface, and the number is not in the shader

The effects declare a per-layer `float4 detailScale` at `cb1[6]` (and `detailScale5` at
`cb1[7]`), and `Terrain3LayerLod`'s pixel shader scales each layer's UV by its own
component — `cb1[6].xxyy` feeds layers 0 and 1, `.zzzz` feeds layer 2. But every value
compiled into the effect is `0x3f800000` = 1.0, an HLSL default: **the bytecode gives the
semantic, the `.zone` gives the number.**

The authored values are a fixed tail in each eco record, immediately after the `_sbny`
string — a `uint32`, then `detailScale`, then a `specMinMax` float4.

### `tileSize = 1 / detailScale`, not `64 / detailScale`

It was the latter for a while, on the reasoning that the shader scales a 1/64 base.
Disassembling `Terrain3LayerLod` and `Terrain5LayerLod` shows that conflated two different
UV paths, and both exist:

- **TEXCOORD0** is `gridIndex · uvScale · fPositionScale + uvOffset`, where `uvScale` is
  `0x3c800000` = 1/64. It samples `t0`, the `detailMaskTexture`, and nothing else —
  `cb0[0]` appears in exactly two vertex-shader instructions and both write `o2`.
- **TEXCOORD1** is `m44World · (grid · fPositionScale, height · 0.03125, …)` — world
  position in **metres**, the `0.03125` being the same counts-to-metres constant
  `cnk-terrain-grid.js` uses. The pixel shader multiplies it by `detailScale` and samples
  the albedo and spec textures with that.

So the 1/64 is real but belongs to the blend mask, and every layer was **64× too coarse** —
a median 22 texels per metre, which cannot read as a surface and was a large part of why
the ground looked painted.

### What is NOT established

That the eco tail's float reaches that uniform unchanged. The disassembly settles what the
shader does with the uniform, not what the engine puts in it, and the effects compile in
1.0 defaults so they carry no evidence either way.

It is assumed 1:1, and the assumption is visible: the correction overshoots, taking median
texel density from 22 to about 1400 against a usual 100–500. Hence a **0.25 m floor**,
which three layers hit — `z2_rock` derives 0.010 m, `z2_dirt` 0.083 m, `z2_grass_field`
0.200 m. The floor is a stopgap over the unverified mapping rather than anything the data
says, so it is logged per layer on every run and recorded in `terrain-layers.json` under
`tiling` alongside `established`, `corrected`, `unverified` and `overshoot`.

Pinning the mapping means finding where the engine sets the constant, which is in the
executable rather than in shader bytecode.

### Two things keep this honest

`layersFromEcos` **throws** when several ecos collapse onto one layer and disagree on these
constants; they agree throughout Z2, and four surfaces are named by two independent eco
records each, which is the corroboration that the tail is read correctly.

And the `uint32` ahead of `detailScale` is deliberately **not** named — it is carried as
`unknown1`, because it is not the flora count and the two `cleanroomgrid` records disagree
on it while agreeing on every float.

## `specMinMax` drives per-layer smoothness

It matches the effects' `specMinMax1..5` `(min, max, min, max)` declarations and their
`(0, 1, 0, 1)` default, which is what identifies it. `schema/terrain-blend.md` establishes
that `_sbny.r` and `.g` are a spec pair, each remapped through one of its two ranges, `.b`
is the blend/height gate and `.a` is normal Y — and leaves open which of the pair is
intensity and which is gloss.

The data settles that where the disassembly did not. Ranking the 23 surfaces by each range
puts `z_puddle` first either way, but the **second** also puts `z2_river` second while the
first drops it to sixth; the two wet surfaces coming out as the two glossiest is not
something the pipeline arranged.

So `terrain-layers.js` derives smoothness from the second range applied to the mean of
`_sbny.g`, and the spread is 0.000–0.854 against the flat 0.05 every layer used to carry.
The mean is used and not the range's maximum, which is a ceiling the texture rarely
approaches — `z_dirt`'s is 0.75 against a mean of 0.11, and binding it would make every
surface wet.

In the shipped textures **R and G hold the same image**: |R−G| averages 1.3–2.1 with a max
of 6 on DXT5, which is 5:6:5 quantisation error, while |R−B| averages 30–98. The format
allows two independent spec channels; the art stores one, and the two derived quantities
differ only through their remap ranges.

**`normalScale` is a hardcoded 1, not recovered.** There is no normal-strength field
anywhere in the eco record. It used to sit in `terrain-layers.json` as a bare `1` next to
genuinely extracted fields, which invited reading it as data; it now carries
`normalScaleSource: hardcoded-default`, and the manifest has a `materials` block saying
which of smoothness, normalScale, metallic and maskMap is derived, chosen or absent.

## `_NORMALMAP` must be enabled on a project-owned material

This is the one that made the ground read as completely flat under light, and nothing about
the layers could fix it.

URP's `TerrainLit` declares both `_NORMALMAP` and `_MASKMAP` as
`#pragma shader_feature_local`, so each variant only exists if the keyword is enabled **on
the material** — and the 25 terrains all shared URP's stock `TerrainLit.mat` straight out
of `Library/PackageCache`, whose keyword list holds only
`_TERRAIN_INSTANCED_PERPIXEL_NORMAL`. Without `_NORMALMAP`, `TerrainLitInput.hlsl` compiles
`SampleLayerNormal` to the constant `half3(0, 0, 1)`: every layer's normal map was
assigned, correctly imported as `textureType: 1` with sRGB off, full of healthy data at
6–24° mean tilt, and never read.

Editing the package-cache asset would not survive a package reimport and is not ours to
edit, so `TerrainSplatBuilder.EnsureTerrainMaterial` creates
`Assets/H1Z1/Terrain/Z2_TerrainLit.mat` with both keywords on and `AssignTerrainMaterial`
repoints every Terrain component at it.

Enabling `_MASKMAP` with no mask textures assigned is safe rather than merely harmless: the
shader reads masks through `lerp(defaultValue, maskValue, hasMask)`, where `hasMask` is the
per-layer `_LayerHasMask` Unity sets from the TerrainLayer. With no mask it is 0, so the
derived smoothness and the metallic 0 both survive and the 0.5 the shader substitutes never
reaches either. Height blending is behind a **different** keyword,
`_TERRAIN_BLEND_HEIGHT`, so this does not switch that on by accident.

**Assigning the material is the one thing here that needs a scene open.**
`materialTemplate` lives on the Terrain component, not on `TerrainData`, so there is no
asset-side route to it; all 25 are in `NetTest.unity`. `AssignTerrainMaterial` therefore
works on already-loaded scenes only and marks them dirty rather than saving — opening or
saving that scene unprompted would risk whatever else is open.

## The older fallback

`TerrainLayerBuilder` (`Assets/Editor/Zone/`) is the older single-layer dirt fallback. It
still works on a freshly built grid, and it now **refuses** when any terrain carries more
than one layer, because a lone layer takes full weight everywhere and would discard all 25
alphamaps in one click.
