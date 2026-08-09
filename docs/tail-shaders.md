# `FloraModel`, `BumpRigid`, `TwoSided` — the tail effects

Traced 2026-08-09, taking the corpus from 82.8% to **91.4%** covered. All three
are small: 63, 77–88 and 97 instruction slots against `SuperStructure`'s 309 and
`Character`'s 537. `fx-disasm.js <name>` regenerates each; all disassembled
cleanly (2, 6 and 2 DXBC blobs, 0 failed).

| effect | hash | instances | share |
| --- | --- | ---: | ---: |
| `FloraModel` | 1481035626 | 41 | 3.3% |
| `BumpRigid` | 1812334699 | 40 | 3.2% |
| `TwoSided` | 1796081103 | 26 | 2.1% |

Read from bytecode unless tagged **[INFERRED]**.

---

## `BumpRigid` — the plain one

```
t0 g_colorTexture      t1 g_bumpTexture      t4 g_specGlowTexture
t2 g_detailBumpTexture t3 g_detailMaskTexture
```

**No overlay, no tint ramp, no LUT, no second layer.** Colour, normal, and a
combined spec+glow. This maps onto URP Lit essentially one-to-one and is the
cheapest effect in the corpus to finish.

Its semantics are already known to `ZoneMaterialLibrary`: `2999197982`
BaseDiffuse (29), `789998085` Bump (38), `67211600` Spec (38), `3521712495`
SpecGlow (31) — the last already bound as `SpecGlowMetallicGloss`. So most
`BumpRigid` materials should already resolve correctly today; the gap is the
detail pair, and `g_DetailBumpiness` defaults to zero as it does everywhere else.

Variant `_04` swaps the detail pair for `g_PrintTextureTexture` and
`g_GlowTextureTexture` — the same printed-graphic and emissive pair
`Character_78` carries.

## `TwoSided` — `Structure` minus the second layer, plus a facing flag

```
t0 g_BaseDiffuseTexture  t1 g_BumpTexture   t2 g_SpecTexture
t3 g_OverlayTexture      t4 g_DetailBumpTexture (CUBE)  t5 g_DetailMaskTexture
```

Its input signature carries **`SV_IsFrontFace`**, which is the name: foliage
cards, cloth and signage drawn from both sides with the normal flipped per face.

**THE OVERLAY UV IS PACKED DIFFERENTLY HERE, AND THAT IS THE TRAP.**

```
sample r0, v1.xyxx, t0    BaseDiffuse   -> TEXCOORD0.xy
sample r1, v1.zwzz, t3    Overlay       -> TEXCOORD0.ZW
sample r3, v1.zwzz, t5    DetailMask    -> TEXCOORD0.ZW
```

`SuperStructure` and `Structure` take their overlay from `TEXCOORD1.xy`;
`TwoSided` takes it from `TEXCOORD0.zw`. That is an interpolator-packing
difference, not a different source — the vertex layout for `TwoSided` is the
16-byte stride declaring `Texcoord0, Texcoord1`, so the second set exists and
the vertex shader simply packs it into the spare `zw`. **The `.uv1` sidecar is
still the right input**; only the varying it arrives in differs. Anything reading
the pixel shader without checking the layout would conclude `TwoSided` has no
second UV set, which is false.

### `3033118253` is `g_OverlayTexture`

`ZoneMaterialLibrary` carries `3033118253` as `DoNotBind` with the comment "role
unconfirmed". The correspondence settles it: the semantic appears on **26**
material instances and `TwoSided` has **26**. Every `TwoSided` material carries
it and nothing else does.

Caveat kept honest: that count is textures-per-matching-material, so an asset
with two `TwoSided` materials counts its textures twice. The 1:1 is strong
evidence rather than proof — but it is the only effect declaring a plain
`g_OverlayTexture`, and no other effect's semantic set includes this hash.

### …but binding it is not a one-line change

`TwoSided` applies its overlay **unmasked and at full strength**:

```
sample  r1, v1.zwzz, t3            the overlay
add     r2, r1, r1                 2o
mov_sat r2, r2                     saturate(2o)
mul     r3.xyz, r0.xyzx, r2.xyzx   base * saturate(2o)
mad     r0.xyz, -r0.xyzx, r2.xyzx, l(1,1,1,0)
mad_sat r4, r1, l(2,2,2,2), l(-1,-1,-1,-1)
mad     o0.xyz, r4.xyzx, r0.xyzx, r3.xyzx
```

Straight into hard light. **None** of the `(o − 0.5)·strength + 0.5` contrast
scale, no `_N.r` mask, no `g_TOverlayAlpha` — all three of which
`SuperStructure` and `Structure` apply and which `ForgeLightTintRamp`'s tiling
path therefore implements.

Routed through that path, a `TwoSided` overlay is multiplied by `tintMask.r`.
`_TintMask` defaults to `"black"`, so the binding would be a **silent no-op**,
and would be actively wrong wherever a tint mask happens to exist.

Doing it correctly needs two things:

1. **An unmasked overlay path in the shader** — hard light against the raw
   sample, no ramp, no mask.
2. **`definitionHash` plumbed into material classification.** It sits in
   `asset.json` and `ZoneMaterialLibrary` does not read it at all today, so
   nothing there can tell a `TwoSided` material from a `Structure` one.
   `ZoneAlphaCutout`'s header already argues that `definitionHash` is the robust
   discriminator and that stem lists are not — so that plumbing earns its keep
   beyond this one effect, and deserves to be its own change.

Also note the first three instructions: `o.w − 0.5 < 0 → discard`. An alpha
cutout at 0.5, which is what the name implies — foliage cards and signage drawn
from both sides.

## `FloraModel` — a different lineage

```
t0 diffuseTexture   t1 bumpMap   t2 specMap   t3 diffuse2Texture
```

Note the naming: lowercase, `bumpMap` rather than `g_BumpTexture`. Every other
effect in this corpus uses the `g_*Texture` convention. **[INFERRED]** that this
is an older or separately-authored shader that predates the convention; nothing
in the bytecode dates it.

Its semantics are unlike the rest too — `170150817` (30), `678189709` (30),
`3452395312` (30) dominate, and the familiar `2999197982` / `789998085` /
`67211600` trio barely appears. **[INFERRED]** from slot order that
`170150817` is `diffuseTexture`, `3452395312` is `diffuse2Texture` and
`678189709` is one of bump or spec — but slot order is exactly the reasoning
this project bans, so these want confirming against the binding table before
anything is bound to them. 8 of its materials carry semantic `0`, unhashed.

`diffuse2Texture` is a second albedo with no blend-mask sampler alongside it,
which is unlike `Structure`'s explicit `g_BlendMaskTexture`. **[INFERRED]** it
blends on vertex colour or a channel of an existing map; not traced.

## What this means for the plan

- **`BumpRigid` needs almost nothing** — it is already bound, and finishing it is
  the detail pair at most.
- **`TwoSided` needs one table change**, and the trace supplies the missing
  semantic. It is the smallest remaining visual win.
- **`FloraModel` needs semantic work before shader work.** Its three dominant
  hashes are unresolved and its texture roles cannot be assigned from slot order
  without repeating the `_DS`-as-albedo mistake.

Coverage after these three: **91.4%**. The remaining 8.6% is eleven effects,
several of them one or two assets each.

### Implemented 2026-08-09

Both halves landed. `ZoneMaterialLibrary` now reads `definitionHash` into
`ZoneTextureSet.EffectHash`, and `ForgeLightTintRamp` gained `_OVERLAY_UNMASKED`
— hard light against the raw sample, no ramp, no mask.

Getting there took three corrections, each of which is a gate nothing else in the
file would have revealed:

1. **The keyword sat inside `if (tinting)`.** `TwoSided` has no ramps, so it
   never reached it. 3 materials.
2. **The `else if` branch then NULLED the overlay.** A material that is not
   tinting has its overlay cleared, which is correct for every other effect and
   destroys this one. `TwoSided` needed its own branch. Still 3.
3. **`wantsCustom = wantsTint || LutLive` left it on URP Lit**, which has no
   overlay stage at all — so nothing bound could ever have rendered. Adding
   `wantsUnmaskedOverlay` to that condition is what actually did it. **21.**

**21 is the correct number, not 26.** 26 counts material *entries* carrying the
effect; only 21 of them declare a `3033118253` texture. `Common_Props_BD_HighFence1x1`
is the worked example — materials 1 and 2 are both `TwoSided`, and material 2
ships only colour, normal and spec. `Classify` filters textures by
`materialIndex`, so its `TilingOverlay` is legitimately null and it correctly
stays on URP Lit.

Worth knowing when judging the result: several of these overlays are `grey.png`,
a neutral placeholder that hard-lights to near-identity. The binding is right;
the content is deliberately flat.
