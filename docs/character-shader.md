# `Character` pixel shader — the cosmetics and tint system

Traced 2026-08-09 from `Character_02_ps_4_0_off121890.asm`, the DX11 build of
`Character.dx11efb`, the effect behind `definitionHash 2201291178`. 537
instruction slots, 13 texture bindings. `fx-disasm.js Character` regenerates it:
**86 DXBC blobs, 86 disassembled, 0 failed** — three times the variant count of
`SuperStructure` or `Structure`.

**`Character` is 166 of 1,258 material instances — 13.2%.** With
`SuperStructure` (53.6%) and `Structure` (16.1%) that is **82.8% of the corpus
traced**.

Everything below is read from bytecode unless tagged **[INFERRED]**.

---

## 0. This is the skin system, not a character shader

The name is misleading in the way this project keeps being warned about. The
bindings are not "skin, hair, cloth" — they are a **four-stage tint
compositor**, which is how a handful of base garments became hundreds of
cosmetic variants:

```
t8  g_BaseDiffuseTexture          t9  g_BumpTexture         t10 g_SpecTexture
t11 g_DetailBumpTexture (CUBE)    t12 g_DetailMaskTexture

t0  g_TilingTintTexture           stage 2 — a tiling tint layer
t1  g_DecalTintTexture            stage 3 — a placed decal
t2  g_PatternTintMaskTexture      stage 4 — pattern/camo mask
t3  g_PatternTint0Texture         stage 4 — first pattern
t4  g_PatternTint1Texture         stage 4 — second pattern
t5  g_PatternDetailBumpTexture
t6  g_TintWearCavityTexture       wear in the cavities
t7  g_TintGrungeTexture           grunge
```

`Character_78` adds `g_PrintTextureTexture` and `g_GlowTextureTexture` — printed
graphics and emissive — at 15 textures and 562 instructions.

Each stage carries its own **three-band ramp** (Shadow / Midtone / Highlight) as
`float4` constants, plus a `g_Show*` boolean gate:

| stage | gate | bands | transform |
| --- | --- | --- | --- |
| base | — | `g_BaseTint{Shadow,Midtone,Highlight}A` **and a full B set** | — |
| tiling tint | `g_ShowTilingTint` | `g_TilingTint{Shadow,Midtone,Highlight}` | translation, rotation, scale, translucency |
| decal tint | `g_ShowDecalTint` | `g_DecalTint{Shadow,Midtone,Highlight}` | translation, scale, rotation, punch-through + feather, `g_DecalMainUV` |
| pattern tint | `g_ShowPatternTint` | 3 base colours + 3 per pattern, two patterns via `g_bUseSecondPattern` | — |

**Everything a garment's colour scheme is lives in these constants, not in its
textures.** That is why imported wearables read flat: the base diffuse is a
greyscale-ish substrate and the DMAT parameters are the outfit.

## 1. It does NOT need the second UV set

Every base texture samples on `v1.xy` — `TEXCOORD0`, uv0:

```
sample r0, v1.xyxx, t9   Bump
sample r1, v1.xyxx, t10  Spec
sample r2, v1.xyxx, t8   BaseDiffuse
sample r4, v1.xyxx, t12  DetailMask
sample r7, v1.xyxx, t6   TintWearCavity
sample r9, v1.xyxx, t2   PatternTintMask
```

The tint layers sample on **computed** registers (`r6`, `r7.yw`, `r0.zw`,
`r1.xw`) built from uv0 by the translation/rotation/scale constants above, not
from a second stored channel.

So the `.uv1` sidecar added on 2026-08-09 is **not** needed for characters. It
matters for `SuperStructure` and `Structure` — 69.7% of the corpus — and stops
there.

## 2. The base tint is a QUADRATIC BÉZIER, and the names do not say so

This is the finding that would have been got wrong from the parameter list.
`SuperStructure`'s ramp turned out to be a symmetric ramp pivoting at mid-grey.
`Character`'s is a different shape again — read directly off lines 386–397:

```
r3.yzw = 1 - base                        (1-t)
r4.xyz = (1-base)²                       (1-t)²
r3.yzw = base * (1-base)                 t(1-t)
r3.yzw = t(1-t) * cb1[1].xyz             * Midtone
r3.yzw = 2 * that                        2·M·t(1-t)
r3.yzw += (1-t)² * cb1[2].xyz            + S·(1-t)²
r4.xyz = base²                           t²
r3.yzw += t² * cb1[0].xyz                + H·t²
r3.yzw -= base
r3.yzw = mask * r3.yzw + base            lerp by mask strength
```

`cb1[0]` is `g_BaseTintHighlightA` (offset 0), `cb1[1]` `g_BaseTintMidtoneA`
(16), `cb1[2]` `g_BaseTintShadowA` (32) — so:

> **tinted = base + mask · ( S·(1−t)² + 2·M·t(1−t) + H·t² − base )**, per channel,
> with `t` the base colour channel itself.

`S(1−t)² + 2M·t(1−t) + H·t²` is a **quadratic Bézier** with control points
Shadow, Midtone, Highlight. Not a piecewise gradient, not a lerp pair, and not
`SuperStructure`'s symmetric pivot. Three shaders, three different ramp shapes,
all with similar parameter names.

## 3. The A/B tint sets are selected by the bump map's red channel

```
mad     r0.xyw, r0.xwxy, l(2,2,0,2), l(-1,-1,0,-1)   remap Bump to [-1,1]
mov_sat r2.w, r0.x                                    positive part -> set A
mov_sat r0.x, -r0.x                                   negative part -> set B
```

One signed channel drives both sets: positive magnitude is the A ramp's mask,
negative magnitude is the B ramp's. A texel at exactly 0.5 receives neither.
**[INFERRED]** that this is deliberate authoring — one painted channel selecting
between two tintable regions of a garment — from the symmetry of the two
branches; nothing names it.

## 4. The band ALPHA drives a hard light on gloss

Each ramp band is a `float4`, and the fourth component is not opacity:

```
r4.x = Highlight.a - 0.5
r4.y = Midtone.a   - 0.5
r4.z = Shadow.a    - 0.5
r4.xyz = mask * r4.xyz + 0.5        contrast scale about mid-grey
... then the same explicit hard light as Structure §2, against the spec term
```

**That is the third independent sighting of the same idiom** — contrast scale
about mid-grey, then hard light — after `SuperStructure` §3 and `Structure` §2.
Write it once as a shared helper and all three shaders use it.

## 5. Details worth not rediscovering

- **`sample r7.xyzw, v1.xyxx, t6.yxzw, s0`** — the wear/cavity texture is read
  with a **swizzle**: `result.x` is the texture's **green** channel and
  `result.y` its red. Sampling it straight gives wear in the wrong channel, and
  the result is plausible rather than obviously broken.
- `g_DetailBumpiness` defaults to `0` here as it does in `Structure`. Check the
  DMAT before implementing detail bump at all.
- `g_SubsurfaceSmoothing` is used and has no analogue in URP Lit. **[INFERRED]**
  it is the skin softening term; not traced.
- The constant offsets restart at 0 several times because these are **separate
  constant buffers** per stage, not one block.

## 6. What to implement, in order

1. **Base diffuse, normal, spec on uv0.** Conventional.
2. **The base tint Bézier with the A/B split.** This is what turns a grey
   garment into a coloured one and it needs no new textures — only the DMAT
   constants, which `material-params.js` already resolves.
3. **The shared hard-light overlay helper**, reused across all three shaders.
4. Pattern and decal stages, gated by `g_ShowPatternTint` / `g_ShowDecalTint` —
   many garments will have them off.
5. Detail bump and subsurface last.

## The rule, again

Three shaders now, three ramp shapes, and all three sets of parameters are named
Shadow / Midtone / Highlight. The names were the same and the arithmetic was
different every time. **Read the instructions.**
