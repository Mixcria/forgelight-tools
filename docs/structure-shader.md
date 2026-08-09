# `Structure` pixel shader — composition order and arithmetic

Traced 2026-08-09 from `Structure_10_ps_4_0_off171430.asm`, the DX11 build of
`Structure.dx11efb`, the effect behind `definitionHash 3731096925`. 216
instruction slots, 10 texture bindings, 2 samplers. `fx-disasm.js Structure`
regenerates it: 28 DXBC blobs, 28 disassembled, 0 failed.

**`Structure` is 202 of the corpus's 1,258 material instances — 16.1%, the second
largest effect after `SuperStructure`'s 53.6%.** Together they are 69.7% of the
visible world.

Everything below is read from bytecode unless tagged **[INFERRED]**.

---

## 0. It is a conventional shader, and that is the headline

`SuperStructure` has **no albedo sampler** — its colour is a palette index
resolved through a gradient LUT, and the manual filtering of that index is the
first third of its program. `Structure` is not like that at all:

```
t0  g_BaseDiffuseTexture     2d      <- a real albedo
t1  g_BumpTexture            2d
t2  g_SpecTexture            2d
t3  g_TilingOverlayTexture   2d
t4  g_DetailBumpTexture      CUBE
t5  g_DetailMaskTexture      2d
t6  g_DiffuseBTexture        2d      <- second layer
t7  g_SpecBTexture           2d
t8  g_TilingOverlayBTexture  2d
t9  g_BlendMaskTexture       2d

s0  MinAnisotropic MagMipLinear WRAP
s1  MinMagMipLinear            WRAP
```

Two samplers, not eight. No palette indirection. **This one maps onto URP Lit
almost directly** — base colour, normal, spec, plus an overlay stage and a
second layer. It should be markedly cheaper to implement than `SuperStructure`
was.

## 1. Two layers, blended by a smootherstep transition

The material is layer **A** (`t0`/`t2`/`t3`) and layer **B** (`t6`/`t7`/`t8`),
chosen per texel. This is the classic facade construction — brick giving way to
plaster up a wall.

The blend factor comes from `t9` sampled on **`v2.zw`**, the *second* UV pair
packed into `TEXCOORD1`, and there are two modes selected by
`g_TransitionDirection != 0`:

```
directional  (g_TransitionDirection != 0):
    t = v1.z / g_TransitionWidth * g_TransitionDirection
        - g_TransitionOffset / g_TransitionWidth
        + 2*blendMask + (1 - g_TransitionSharpness) - 1
    t = saturate( t / (2 * (1 - g_TransitionSharpness)) )

mask only   (g_TransitionDirection == 0):
    t = saturate( (blendMask - g_TransitionSharpness*0.5) / (1 - g_TransitionSharpness) )
```

Both then go through **Perlin's quintic smootherstep**, read directly off the
instruction stream as `t³(6t² − 15t + 10)`:

```
mul r1.x, r0.z, r0.z          t²
mul r1.x, r0.z, r1.x          t³
mad r1.y, r0.z, l(6.0), l(-15.0)
mad r0.z, r0.z, r1.y, l(10.0)     6t² - 15t + 10
mul_sat r0.z, r0.z, r1.x
```

`v1.z` is `TEXCOORD0.z` — the third component the vertex shader packs alongside
uv0. **[INFERRED]** that it is a height or gradient term, from its role as the
directional axis; nothing in the pixel shader names it.

`lt r0.x, r0.z, l(0.990000)` gates layer A: at a blend of 0.99 or above the
whole A branch is skipped. Layer B is skipped by the mirrored test.

## 2. The tiling overlay samples on **UV1**, and the maths is hard light

This is the part that matters most right now, because it is the same conclusion
`SuperStructure` reached and it makes both shaders depend on the same missing
input.

```
sample r5.xyzw, v2.xyxx, t3.xyzw, s0      <- v2.xy = TEXCOORD1 = the SECOND UV set
```

Layer B's overlay (`t8`) samples on `r2.zw`, a computed set — uv0 scaled by
`g_DetailFreqB`. **[INFERRED]** from `r2` being built out of `v1.xy` and the
detail-frequency constants.

The composition, decoded instruction by instruction:

```
strength = BumpTexture.r * g_TOverlayAlpha           (cb0[6].x = offset 96)
o        = (overlay - 0.5) * strength + 0.5          <- contrast scale about mid-grey
result   = hardLight(base, o)
```

and the hard light is spelled out rather than called:

```
add     r5, r5, l(-0.5)                    o - 0.5
mad     r6, r1.xxxx, r5, l(0.5)            o' = (o-0.5)*strength + 0.5
add     r7, r6, r6                         2o'
mov_sat r7, r7                             saturate(2o')
mul     r5.xyz, r3.xyzx, r7.xyzx           base * saturate(2o')
mad_sat r6, r6, l(2.0), l(-1.0)            saturate(2o' - 1)
mad     r7.xyz, -r3.xyzx, r7.xyzx, l(1.0)  1 - base*saturate(2o')
mad     r3.xyz, r6.xyzx, r7.xyzx, r5.xyzx
```

Substituting confirms it is exactly hard light:

| branch | reduces to | which is |
| --- | --- | --- |
| `o' < 0.5` | `2·base·o'` | multiply |
| `o' ≥ 0.5` | `2·base + 2o' − 2·base·o' − 1` | screen |

**Two independent confirmations of things already recorded for `SuperStructure`,
now seen in a second shader:**

- **The overlay samples on the second UV set.** The `.uv1` sidecar added to
  `dme2obj` on 2026-08-09 therefore unblocks the overlay for **both** families —
  69.7% of the world, not 53.6%.
- **`_N` red is the tiling-overlay blend mask.** `strength` reads
  `BumpTexture.r`, exactly as the SuperStructure trace states. That was a
  finding from one shader; it is now a finding from two.

The overlay is applied to the spec pair as well, through the same hard light on
`saturate(spec.xy * 10)` — so the weathering darkens gloss along with albedo.

## 3. The tint ramps are UNUSED in this variant

`g_TilingShadow`, `g_TilingMidtoneLow`, `g_TilingMidtoneHigh`,
`g_TilingHighlight` and the whole `g_Overlay*` band set are all marked
`[unused]` by the compiler in `Structure_10`. Only `g_TOverlayAlpha` survives.

So `Structure` applies the overlay as a **straight masked hard light with a
scalar strength**, with none of `SuperStructure`'s four-band ramp. Do not port
the ramp code across; it is not in this path.

`Structure_12` has the same binding table and instruction count and is the same
program; `_02` through `_08` are 7-texture variants at 206–207 instructions
(single layer, **[INFERRED]** no B set); `_14`/`_16` are 3-texture 44-instruction
depth or shadow paths; `_20` is 4 instructions and writes nothing.

## 4. Detail bump is three cube samples

`t4` is a **cube** map, sampled three times per layer against vectors built from
the tangent frame and `g_DetailFreq`, weighted by `t5` `g_DetailMaskTexture` on
uv0. **[INFERRED]** that this is a triplanar projection, from the three samples
with swizzled vectors; the weighting arithmetic was not traced instruction by
instruction because it is a second-order surface detail and not on the critical
path for matching the reference.

`g_DetailBumpiness` defaults to `0x00000000` — **zero** — so on a material that
does not override it the detail bump contributes nothing. Worth checking against
the DMAT parameters before implementing it at all.

## 5. What to implement, in order

1. **Base colour, normal, spec from `t0`/`t1`/`t2` on uv0.** Conventional; URP
   Lit already does this. This alone should move 202 materials off grey.
2. **The overlay on uv1** — `strength = _N.r * g_TOverlayAlpha`, contrast scale
   about mid-grey, hard light. Shared with `SuperStructure`, so write it once.
3. **The A/B layer blend** with the smootherstep transition.
4. Detail bump, last, and only if the DMAT parameters show a non-zero
   `g_DetailBumpiness`.

## The rule this trace kept

Names are not evidence. `g_TilingHighlight` and its three siblings are present,
named, and defaulted to plausible values in this shader's constant buffer — and
the compiler says the instructions never read them. A reading taken from the
parameter list would have ported a four-band tint ramp that this path does not
have.
