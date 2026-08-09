// -----------------------------------------------------------------------------
// DROP-IN. Copy to:  Assets/H1Z1/Shaders/ForgeLightTintRamp.shader
//
// ForgeLight's four-band tint ramp, on top of URP Lit's standard inputs.
//
// Written as a hand-authored shader rather than Shader Graph on purpose. The
// arithmetic below is transcribed from DXBC disassembly and has to stay exactly
// what it is; a graph stores as binary YAML that cannot be diffed, reviewed, or
// checked against the disassembly, and its Lerp/Step nodes would have to be
// trusted to compile to the same sequence. Nine lines of HLSL can be read
// against the original instruction for instruction.
// -----------------------------------------------------------------------------

Shader "Noth1z1/ForgeLight Tint Ramp"
{
    Properties
    {
        [MainTexture] _BaseMap("Base Map", 2D) = "white" {}
        [MainColor]   _BaseColor("Base Color", Color) = (0.5, 0.5, 0.5, 1)

        [Normal] _BumpMap("Normal Map", 2D) = "bump" {}
        _BumpScale("Normal Scale", Float) = 1.0

        _MetallicGlossMap("Metallic/Smoothness", 2D) = "white" {}
        _Smoothness("Smoothness", Range(0,1)) = 1.0
        _Metallic("Metallic", Range(0,1)) = 0.0

        // R = base tint mask, G = tiled tint mask. Extracted from the source
        // normal map, whose UIName states "base tint mask in R, tiled tint mask
        // in B" — the two channels the DXT5nm unswizzle discards as non-normal
        // data. Neutral 0.5 means "no tint applied" for every band set.
        _TintMask("Tint Mask (R=WS, G=Tiling)", 2D) = "black" {}

        // The layers the ramps actually colour. §3 of the composition trace ramps
        // g_TilingOverlayTexture (t4) and its WS counterpart (t5) — NOT the mask.
        //
        // The default has to sit at 0.5 AS THE SHADER READS IT: the ramp is
        // symmetric about mid-grey, so an unbound overlay gives t = 0, which
        // returns the sample unchanged and then hard-lights at 0.5, an exact
        // no-op. A material with no overlay then renders as if this shader were
        // not here, instead of taking the Shadow or Highlight band flat.
        //
        // "linearGrey", NOT "grey", AND THE DIFFERENCE IS THE WHOLE ARGUMENT.
        // Unity's built-in "grey" is 0.5 in GAMMA space; sampled in a linear
        // pipeline it arrives as 0.216, not 0.5. That is nowhere near the pivot,
        // and the no-op above silently becomes a heavy darkening — 0.216 is below
        // 0.5, and hard light below the pivot multiplies at double strength, so
        // each ramp scales the albedo down instead of leaving it alone. With both
        // layers live the two multiplies compounded to 0.14x.
        //
        // Measured on the villas road, whose palette resolves to a perfectly
        // reasonable asphalt grey: albedo 0.0369 linear, rendered 0.0052. It read
        // as near-black tarmac against 0.14-0.19 in the reference footage, and it
        // dragged every roof down with it. The giveaway was the hue — the lit road
        // came out BLUER than its own albedo, which no warm sun can do, because
        // what survived the two multiplies was mostly sky ambient.
        //
        // "grey" was a correct-looking choice: the comment reasoned about the
        // value 0.5 and the constant really is called grey. The pipeline's colour
        // space is the part that is not in the name. Unity keeps linearGrey
        // separate for exactly this, and a default texture that is 0.5 to the
        // ARITHMETIC is the one this shader needs, not one that is 0.5 to the eye.
        _TilingOverlayMap("Tiling Overlay", 2D) = "linearGrey" {}
        _WSOverlayMap("WS Overlay", 2D) = "linearGrey" {}

        // Bands run dark -> light. Defaults are the identity ramp, so a material
        // that never had its tints assigned renders exactly as if this shader
        // were not here.
        _WSShadow("WS Shadow", Color)             = (0, 0, 0, 1)
        _WSMidtoneLow("WS Midtone Low", Color)    = (0.5, 0.5, 0.5, 1)
        _WSMidtoneHigh("WS Midtone High", Color)  = (0.5, 0.5, 0.5, 1)
        _WSHighlight("WS Highlight", Color)       = (1, 1, 1, 1)

        _TilingShadow("Tiling Shadow", Color)            = (0, 0, 0, 1)
        _TilingMidtoneLow("Tiling Midtone Low", Color)   = (0.5, 0.5, 0.5, 1)
        _TilingMidtoneHigh("Tiling Midtone High", Color) = (0.5, 0.5, 0.5, 1)
        _TilingHighlight("Tiling Highlight", Color)      = (1, 1, 1, 1)

        [Toggle(_TINT_WS_ON)]     _TintWSOn("Apply WS tint", Float) = 0
        [Toggle(_TINT_TILING_ON)] _TintTilingOn("Apply Tiling tint", Float) = 0

        // ---------------------------------------------------------------------
        // SuperStructure's LUT base colour. 65 of the region's models ship no
        // albedo at all, because ForgeLight composes their base colour from a
        // per-texel palette INDEX resolved through a gradient, rather than from a
        // painted map. _LookupMap's green channel is the index; _GradientMap is
        // the palette. See _reports/superstructure-composition.md §1 and
        // _reports/superstructure-inputs.md.
        //
        // "black" and "grey" defaults are not arbitrary: an unassigned gradient
        // samples to 0.5, which is the hard-light identity, so a material that
        // gains the keyword without its textures renders as the untextured
        // mid-grey it already was rather than as black.
        // ---------------------------------------------------------------------
        _LookupMap("Lookup (palette index in G)", 2D) = "black" {}
        _GradientMap("Gradient (palette)", 2D) = "linearGrey" {}

        // Which row of the gradient atlas this material uses — (selection - 0.5)
        // / count, so it lands on a row centre. Computed on the C# side because
        // the alternative, a per-instance hash of a seed, has no seed to hash
        // here; see ZoneMaterialLibrary.GradientRow.
        _GradientRow("Gradient row V", Float) = 0.5

        [Toggle(_FORGELIGHT_LUT)] _ForgeLightLut("ForgeLight LUT base colour", Float) = 0

        // ---------------------------------------------------------------------
        // Debug readout for the LUT path. Off costs nothing — it is a keyword,
        // not a branch — and when on it writes the chosen quantity STRAIGHT to
        // the render target, bypassing lighting, so what you see is the value
        // and not the value times a light.
        //
        // This exists because the path's failure mode is silent. An unbound
        // sampler reads as zero, a missing _TexelSize samples at infinity, and
        // both arrive as a black surface with no console output. Inferring which
        // one from a black sphere is guesswork; these modes distinguish them in
        // one click.
        //
        //   1  lookup index          the raw .g the palette is indexed by
        //   2  palette tap           one unfiltered gradient read at (idx, row)
        //   3  gradient row          _GradientRow, flat
        //   4  lookup texel size     _LookupMap_TexelSize.zw / 1024
        //   5  mip level             the computed LOD / 8
        //   6  final LUT base        the composed result, unlit
        // ---------------------------------------------------------------------
        [Toggle(_FORGELIGHT_DEBUG)] _ForgeLightDebug("LUT debug readout", Float) = 0
        _DebugMode("  mode (1..6)", Range(1, 6)) = 1

        // Foliage rendering. Declared with the same names URP Lit uses, because
        // ZoneMaterialLibrary.ApplyFoliageRendering drives them by property ID
        // and checks HasProperty(_AlphaClip) && HasProperty(_Cull) before it
        // writes anything — a shader that omits them is refused with a warning
        // rather than silently no-op'd. 58 of 86 generated materials sit on this
        // shader, so without these every one of them draws foliage as an opaque
        // single-sided rectangle.
        //
        // _Cull is the state the pass reads; _RenderFace is the inspector-facing
        // mirror URP keeps alongside it. Both are written, so the dropdown and
        // the actual cull state cannot disagree.
        [Toggle(_ALPHATEST_ON)] _AlphaClip("Alpha Clip", Float) = 0.0
        [Enum(UnityEngine.Rendering.CullMode)] _Cull("Cull", Float) = 2.0
        [HideInInspector] _RenderFace("__renderFace", Float) = 2.0

        // 0.4 rather than URP's 0.5. The flora coverage masks are near-binary —
        // only 6.1-8.4% of texels fall between 8 and 247 across the five albedo
        // textures in use — so anywhere in that gap gives the same silhouette,
        // and the lower end keeps slightly more of each leaf card's soft edge.
        _Cutoff("Alpha Cutoff", Range(0,1)) = 0.4
        [HideInInspector] _Surface("__surface", Float) = 0.0
    }

    SubShader
    {
        Tags { "RenderType" = "Opaque" "RenderPipeline" = "UniversalPipeline" }
        LOD 300

        Pass
        {
            Name "ForwardLit"
            Tags { "LightMode" = "UniversalForward" }

            // Driven by _Cull so ApplyFoliageRendering can make a material
            // two-sided. Crossed quads are two planes seen from both faces, so
            // back-face culling drops half a tuft's cards depending on where
            // the camera stands. Default 2 (Back) leaves non-foliage unchanged.
            Cull [_Cull]

            HLSLPROGRAM
            #pragma vertex Vert
            #pragma fragment Frag
            #pragma target 3.0

            #pragma shader_feature_local_fragment _ALPHATEST_ON
            #pragma shader_feature_local_fragment _TINT_WS_ON
            #pragma shader_feature_local_fragment _TINT_TILING_ON

            /* Vertex-stage, NOT _fragment: it selects which UV set the vertex
             * shader forwards. Set by ZoneMaterialLibrary only when the mesh it
             * is being assigned to actually carries a second set, because an
             * unset uv1 is (0,0) on every vertex and would pin the whole surface
             * to one texel of the grunge atlas — a much worse artefact than the
             * coarse-but-plausible uv0 fallback it replaces. */
            #pragma shader_feature_local_vertex _OVERLAY_UV1

            /* TwoSided's overlay: hard light against the raw sample, no ramp and
             * no mask. Set by effect (definitionHash), not by which textures
             * happen to be present — the effect is what decides the arithmetic. */
            #pragma shader_feature_local_fragment _OVERLAY_UNMASKED
            #pragma shader_feature_local_fragment _FORGELIGHT_LUT
            #pragma shader_feature_local_fragment _FORGELIGHT_DEBUG
            #pragma shader_feature_local_fragment _NORMALMAP
            #pragma shader_feature_local_fragment _METALLICSPECGLOSSMAP

            // -----------------------------------------------------------------
            // _CLUSTER_LIGHT_LOOP IS NOT OPTIONAL, AND OMITTING IT SWITCHES THE
            // SUN OFF.
            //
            // Unity 6's URP defaults to the Forward+ rendering path, which the
            // pipeline signals to shaders with this keyword. A shader that does
            // not declare it never compiles the matching variant, so
            // USE_CLUSTER_LIGHT_LOOP is undefined and GetMainLight takes the
            // legacy branch of RealtimeLights.hlsl:84-93:
            //
            //     #if USE_CLUSTER_LIGHT_LOOP
            //         light.distanceAttenuation = 1.0;
            //     #else
            //         light.distanceAttenuation = unity_LightData.z;
            //     #endif
            //
            // unity_LightData is PER-OBJECT data that only the old forward path
            // populates. Under Forward+ nothing fills it, so .z is 0, and the main
            // light arrives at every surface with zero attenuation. Not dimmed —
            // absent.
            //
            // The failure is silent and reads as a material or grading problem,
            // because ambient still works: SampleSH is unaffected, so surfaces are
            // lit, just only by the sky. Every prop on this shader was rendering
            // ambient-only while the terrain beside it — on URP's own TerrainLit,
            // which declares the keyword — was lit correctly. That is what made it
            // look like the ForgeLight albedo decode was wrong rather than the
            // lighting, and it is why the roads and roofs stayed black through a
            // palette fix, an overlay fix and two grading passes.
            //
            // The measurement that named it: one road mesh, one frame, one white
            // untextured material, rendered on both shaders. URP Lit returned
            // (0.871, 0.831, 0.701) linear — warm, sun-lit. This shader returned
            // (0.220, 0.246, 0.292) — cool, and exactly the Trilight sky colour.
            // The hue is the tell; no warm sun is in that number at all.
            //
            // The general rule, since this shader borrows URP's lighting rather
            // than reimplementing it: a hand-written URP shader must declare every
            // multi_compile that the library functions it calls branch on.
            // Anything missing does not fail to build — it silently compiles the
            // wrong branch.
            #pragma multi_compile _ _CLUSTER_LIGHT_LOOP

            #pragma multi_compile _ _MAIN_LIGHT_SHADOWS _MAIN_LIGHT_SHADOWS_CASCADE
            #pragma multi_compile_fragment _ _ADDITIONAL_LIGHT_SHADOWS
            #pragma multi_compile _ _ADDITIONAL_LIGHTS_VERTEX _ADDITIONAL_LIGHTS
            #pragma multi_compile_fog

            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Lighting.hlsl"

            CBUFFER_START(UnityPerMaterial)
                float4 _BaseMap_ST;
                half4  _BaseColor;
                half   _BumpScale;
                half   _Smoothness;
                half   _Metallic;
                half   _Cutoff;

                /* Every declared property has to appear in UnityPerMaterial or
                 * the shader drops out of the SRP Batcher entirely — including
                 * the two that are only ever read as pass state. */
                half   _AlphaClip;
                half   _Cull;
                half   _RenderFace;

                half4 _WSShadow, _WSMidtoneLow, _WSMidtoneHigh, _WSHighlight;
                half4 _TilingShadow, _TilingMidtoneLow, _TilingMidtoneHigh, _TilingHighlight;

                float  _GradientRow;
                half   _ForgeLightLut;
                half   _ForgeLightDebug;
                float  _DebugMode;

                /* _TexelSize is (1/w, 1/h, w, h). The LUT's mip selection needs
                 * the pixel dimensions, and an auto-declared _TexelSize still has
                 * to appear here or the shader leaves the SRP Batcher. */
                float4 _LookupMap_TexelSize;
            CBUFFER_END

            TEXTURE2D(_BaseMap);          SAMPLER(sampler_BaseMap);
            TEXTURE2D(_BumpMap);          SAMPLER(sampler_BumpMap);
            TEXTURE2D(_MetallicGlossMap); SAMPLER(sampler_MetallicGlossMap);
            TEXTURE2D(_TintMask);         SAMPLER(sampler_TintMask);
            TEXTURE2D(_TilingOverlayMap);  SAMPLER(sampler_TilingOverlayMap);
            TEXTURE2D(_WSOverlayMap);      SAMPLER(sampler_WSOverlayMap);

            /* Samplers come from the textures' own import settings, which
             * ZoneMaterialLibrary sets explicitly: the lookup is Point/Repeat,
             * the gradient is Bilinear/Clamp.
             *
             * This was originally written with Unity's INLINE sampler states —
             * SAMPLER(sampler_point_repeat) and SAMPLER(sampler_linear_clamp) —
             * and that is what made the whole path render black. An inline
             * sampler whose name Unity does not resolve compiles without error
             * and is simply never bound, and an unbound sampler on D3D11 reads
             * as zero. No warning, no pink shader, no console line: every tap
             * returns 0, the bilinear blend of four zeros is 0, and the surface
             * comes out black. The keyword was set, the textures were assigned,
             * and the arithmetic was right.
             *
             * Deriving the sampler from the texture cannot fail that way — the
             * binding travels with the texture — and it puts the filter choice
             * in the .meta where it can be read back and verified rather than
             * inferred from a name.
             *
             * The filters are load-bearing, not preference. The lookup MUST be
             * point-sampled: its green channel is a palette INDEX, and
             * bilinear-filtering two adjacent indices yields the average index,
             * which lands on an unrelated palette entry. The gradient MUST be
             * clamped so the palette does not wrap at its ends — index 0.99 has
             * to stay the last entry rather than blending back into the first. */
            TEXTURE2D(_LookupMap);        SAMPLER(sampler_LookupMap);
            TEXTURE2D(_GradientMap);      SAMPLER(sampler_GradientMap);

            // -----------------------------------------------------------------
            // The ramp.
            //
            // Transcribed from DXBC disassembly and deliberately not "tidied":
            //
            //     t   = 2 * abs(mask - 0.5)
            //     col = mask > 0.5 ? lerp(MidtoneHigh, Highlight, t)
            //                      : lerp(MidtoneLow,  Shadow,    t)
            //     out = lerp(mask, col, t)
            //
            // Per channel, so the three components are independent and a mask can
            // select different bands in R, G and B. That is why this takes half3
            // and not half — collapsing to a single scalar t would be a different
            // function, and a plausible-looking one.
            //
            // Note the second lerp reads mask as its own base. At t = 0 (mask
            // exactly 0.5) the output is the mask, not the midtone; at t = 1 (mask
            // 0 or 1) it is entirely the band colour. The band pair only reaches
            // full strength at the extremes, which is what keeps a mid-grey mask
            // neutral regardless of what the bands are set to.
            //
            // Both interpolations run toward the OUTER band as t rises: high side
            // goes MidtoneHigh -> Highlight, low side goes MidtoneLow -> Shadow.
            // The low side therefore interpolates "backwards" relative to a naive
            // dark-to-light reading, and swapping it is the easy mistake.
            // -----------------------------------------------------------------
            // -----------------------------------------------------------------
            // The overlay's blend mask, as a contrast scale about mid-grey.
            //
            //     x = (x - 0.5) * mask + 0.5
            //
            // Read from the disassembly (superstructure-composition.md §4b),
            // where it is the line immediately before the hard light in BOTH
            // overlay paths — the tiling one at line 353 and the WS one at 430,
            // byte-identical apart from which mask they use.
            //
            // OMITTING IT IS WHY EVERY BUILDING RENDERED BLACK. The ramp runs
            // outward from mid-grey to Shadow at one end, and Shadow is authored
            // (0,0,0) on the residential atlas materials. So a texel with a low
            // mask took the full Shadow band, and hard-lighting black over any
            // base is black: below 0.5 the operator multiplies at double
            // strength, and 2*0 = 0 whatever is underneath. 250 of the 395
            // materials carry _TINT_TILING_ON, which is why it took the whole
            // street rather than one prop.
            //
            // With the scale in place the mask has the identity it is supposed
            // to have: at mask = 0 it returns exactly 0.5, and hard light at 0.5
            // is a no-op (L = sat(2*0.5) = 1, H = sat(2*0.5 - 1) = 0, so
            // BASE*1 + 0*(1 - BASE) = BASE). An unmasked texel therefore cannot
            // tint — which is the same identity the HardLight comment above
            // already records for b = 0.5, now actually reachable.
            //
            // STILL NOT RIGHT, and deliberately left visible: §3 ramps the
            // OVERLAY TEXTURE (t4, g_TilingOverlayTexture) sampled on the SECOND
            // UV set, and uses the _N channel only as this mask. We pass the mask
            // into both roles because neither input exists yet — t4 is DoNotBind
            // in ZoneMaterialLibrary.Semantics, and the OBJ export carries one vt
            // per v so there is no uv1 to sample it with. That makes the tint
            // coarser than the original, not darker.
            half3 MaskOverlay(half3 x, half3 mask)
            {
                return (x - 0.5h) * mask + 0.5h;
            }

            half3 ForgeLightTintRamp(half3 mask, half3 shadow, half3 midLow, half3 midHigh, half3 highlight)
            {
                half3 t = 2.0h * abs(mask - 0.5h);

                half3 hi = lerp(midHigh, highlight, t);
                half3 lo = lerp(midLow,  shadow,    t);
                half3 col = lerp(lo, hi, step(0.5h, mask));   // per-channel mask > 0.5

                return lerp(mask, col, t);
            }

            // -----------------------------------------------------------------
            // How a tint layer combines with what is under it.
            //
            // Transcribed from the same disassembly, Structure_06_ps lines
            // 266-271, where it appears as:
            //
            //     mad_sat r5, r4, 2, -1        u = sat(2b - 1)
            //     add     r4, r4, r4
            //     mov_sat r4, r4               d = sat(2b)
            //     sample  r6, t0               a = BaseDiffuse
            //     mul     r7, r4, r6           a*d
            //     mad     r4, -r6, r4, 1       1 - a*d
            //     mad     r4, r5, r4, r7       a*d + u*(1 - a*d)
            //
            // which is hard light: below 0.5 the blend multiplies at double
            // strength (u = 0, so a*2b), above it screens toward white (d = 1,
            // so lerp(a, 1, 2b-1)). The pattern is in all 13 pixel shaders of
            // the effect, once per blend layer.
            //
            // This replaced a plain multiply, and the difference is a stop of
            // brightness on every tinted surface. Two identities are why:
            //
            //   b = 0.5  ->  result = a      an unmasked texel cannot tint
            //   a = 0.5  ->  result = b      a neutral base yields the tint exactly
            //
            // The second is the one that matters here, and it is exact rather
            // than approximate. A model with no BaseDiffuse renders on a 0.5
            // base — see NeutralBaseColour in ZoneMaterialLibrary — so its
            // surface colour IS the ramp output, and multiplying instead halved
            // it. That is not a subtle error: where a ramp's shadow band is
            // black, half of the intended colour is near-black, which is what
            // the fences looked like.
            //
            // Do not "simplify" this to a lerp or a multiply for the no-texture
            // case. Replacing albedo happens to be right at a = 0.5 and throws
            // the texture away for every model that has one.
            // -----------------------------------------------------------------
            half3 HardLight(half3 a, half3 b)
            {
                half3 d = saturate(b + b);
                half3 u = saturate(b + b - 1.0h);
                return a * d + u * (1.0h - a * d);
            }

            // -----------------------------------------------------------------
            // SuperStructure's base colour: a palette index, resolved through a
            // gradient, filtered by hand.
            //
            // Transcribed from SuperStructure_10_ps_4_0_off227625.asm lines
            // 262-329 (see _reports/superstructure-composition.md §1). This is
            // the whole reason 65 of the region's models have no _BaseMap: their
            // colour is authored as a ramp plus a selector, not as a painted map,
            // and binding any texture as albedo for them is wrong rather than
            // approximate.
            //
            // WHY THE FILTERING IS MANUAL. You cannot hardware-filter an index.
            // So the shader point-samples four neighbouring indices, resolves
            // each through the palette, and blends the four RESULTING COLOURS —
            // filtering after the lookup instead of before it. That is 8 lookup
            // taps and 8 gradient taps, 2 mip levels by a 2x2 quad, and it is the
            // first third of the original program. It is expensive on purpose.
            // -----------------------------------------------------------------

            // One tap: index -> palette entry. The index is the lookup's GREEN
            // channel, which is why the lookup must be imported with sRGB OFF —
            // an sRGB decode would bend the index non-linearly on its way to
            // becoming a coordinate.
            half4 LutTap(float2 uv, float mip, float row)
            {
                float idx = SAMPLE_TEXTURE2D_LOD(_LookupMap, sampler_LookupMap, uv, mip).g;
                return SAMPLE_TEXTURE2D_LOD(_GradientMap, sampler_GradientMap, float2(idx, row), 0);
            }

            half3 ForgeLightLutBase(float2 uv, float row)
            {
                /* §1a — mip selection, and note it takes the SHORTER derivative.
                 *
                 * Standard trilinear takes the longer footprint (a max) to avoid
                 * aliasing. This takes the smaller, via a movc on
                 * length(ddx) < length(ddy), which biases sharp and lets the
                 * palette alias rather than blur. Substituting a max here
                 * compiles and renders and quietly changes the look, so it is
                 * reproduced as written. Compared squared lengths because the
                 * comparison is all that is needed and sqrt is not. */
                float2 dx = ddx(uv);
                float2 dy = ddy(uv);
                float2 d  = (dot(dx, dx) < dot(dy, dy)) ? dx : dy;

                /* max(_, 1) is a guard, not a clamp on real data — a lookup is
                 * never smaller than 1x1. It exists because the other way this
                 * function can silently produce black is an unpopulated
                 * _TexelSize: at zero, `size` is zero, the texel coordinates
                 * below divide by it, and every tap samples at infinity. That
                 * failure looks identical to the unbound-sampler one and would
                 * have to be diagnosed all over again. Debug mode 4 shows the
                 * value outright rather than leaving it to be inferred. */
                float2 sizeFull = max(_LookupMap_TexelSize.zw, 1.0);
                float  lod      = log2(max(length(d * sizeFull), 1.0));
                float  mipLo    = floor(lod);
                float  mipFrac  = lod - mipLo;

                half4 c[2];

                UNITY_UNROLL
                for (int m = 0; m < 2; ++m)
                {
                    /* §1b — the 2x2 texel quad at this mip. The register
                     * swizzles .xy/.xw/.zy/.zw in the original are exactly this:
                     * two u coordinates and two v coordinates. */
                    float  mip  = mipLo + m;
                    float2 size = sizeFull / exp2(mip);
                    float2 t    = uv * size - 0.5;
                    float2 f    = frac(t);
                    float2 a    = t / size;              // u0, v0
                    float2 b    = (uv * size + 0.5) / size;  // u1, v1

                    half4 g00 = LutTap(float2(a.x, a.y), mip, row);
                    half4 g01 = LutTap(float2(a.x, b.y), mip, row);
                    half4 g10 = LutTap(float2(b.x, a.y), mip, row);
                    half4 g11 = LutTap(float2(b.x, b.y), mip, row);

                    // §1c/1d — bilinear over the four PALETTE COLOURS.
                    c[m] = g00 * (1 - f.x) * (1 - f.y)
                         + g01 * (1 - f.x) * f.y
                         + g10 * f.x       * (1 - f.y)
                         + g11 * f.x       * f.y;
                }

                // §1d — and trilinear across the two mips.
                return lerp(c[0], c[1], mipFrac).rgb;
            }

            #if defined(_FORGELIGHT_DEBUG)
            // Each mode isolates ONE stage, so a black result names its own
            // cause instead of being one symptom shared by several.
            half3 ForgeLightLutDebug(float2 uv, float row, float mode)
            {
                float2 sizeFull = max(_LookupMap_TexelSize.zw, 1.0);
                float2 dx = ddx(uv), dy = ddy(uv);
                float2 d  = (dot(dx, dx) < dot(dy, dy)) ? dx : dy;
                float  lod = log2(max(length(d * sizeFull), 1.0));

                float idx = SAMPLE_TEXTURE2D(_LookupMap, sampler_LookupMap, uv).g;

                // 1 — the index itself. Black here means the lookup is not being
                //     sampled at all: unbound sampler, or no texture assigned.
                if (mode < 1.5) return idx.xxx;

                // 2 — one unfiltered palette read. Black here with a non-black
                //     mode 1 means the gradient is the unbound one, or the row
                //     lands outside the texture.
                if (mode < 2.5)
                    return SAMPLE_TEXTURE2D_LOD(_GradientMap, sampler_GradientMap, float2(idx, row), 0).rgb;

                // 3 — the row. Should be a flat mid-dark grey (0.125 on a 4-row
                //     palette). Black means _GradientRow never reached the shader.
                if (mode < 3.5) return row.xxx;

                // 4 — the texel size, scaled to something visible. Black means
                //     _LookupMap_TexelSize is unpopulated, which is the other
                //     silent route to a black surface.
                if (mode < 4.5) return float3(sizeFull / 1024.0, 0);

                // 5 — the mip level the trilinear filter selected.
                if (mode < 5.5) return saturate(lod / 8.0).xxx;

                // 6 — the composed result, unlit. Differs from the shaded
                //     surface only by the lighting, so a correct value here with
                //     a black surface puts the fault after this function.
                return ForgeLightLutBase(uv, row);
            }
            #endif

            // Is this band set the identity ramp — (0, 0.5, 0.5, 1)?
            //
            // Substituting those into the function above returns the mask
            // unchanged for every input, so the whole thing is a no-op. Skipping
            // it is not only cheaper: the ramp is not bit-exact at the identity
            // once half precision is involved, and a surface that should be
            // untouched picking up a least-significant-bit wobble is a real
            // artefact on a flat colour.
            bool IsIdentityRamp(half3 shadow, half3 midLow, half3 midHigh, half3 highlight)
            {
                const half eps = 0.001h;
                return all(abs(shadow)         < eps)
                    && all(abs(midLow  - 0.5h) < eps)
                    && all(abs(midHigh - 0.5h) < eps)
                    && all(abs(highlight - 1.0h) < eps);
            }

            struct Attributes
            {
                float4 positionOS : POSITION;
                float3 normalOS   : NORMAL;
                float4 tangentOS  : TANGENT;
                float2 uv         : TEXCOORD0;

                /* The overlay unwrap. ForgeLight samples its tiling and
                 * world-space grunge on the SECOND set — traced from bytecode for
                 * both effects that use it, SuperStructure §3 and
                 * docs/formats/structure-shader.md §2.
                 *
                 * ZoneModelLibrary fills this from the .uv1 sidecar. Models
                 * without one get (0,0) here, which is why the sampling below is
                 * behind _OVERLAY_UV1 rather than unconditional — an unset second
                 * set would pin the whole surface to one texel of the atlas. */
                float2 uv1        : TEXCOORD1;
            };

            struct Varyings
            {
                float4 positionCS  : SV_POSITION;
                float2 uv          : TEXCOORD0;
                float3 positionWS  : TEXCOORD1;
                float3 normalWS    : TEXCOORD2;
                float4 tangentWS   : TEXCOORD3;
                float  fogCoord    : TEXCOORD4;
                float2 uvOverlay   : TEXCOORD5;
            };

            Varyings Vert(Attributes input)
            {
                Varyings o = (Varyings)0;

                VertexPositionInputs p = GetVertexPositionInputs(input.positionOS.xyz);
                VertexNormalInputs n = GetVertexNormalInputs(input.normalOS, input.tangentOS);

                o.positionCS = p.positionCS;
                o.positionWS = p.positionWS;
                o.normalWS = n.normalWS;
                o.tangentWS = float4(n.tangentWS, input.tangentOS.w * GetOddNegativeScale());
                o.uv = TRANSFORM_TEX(input.uv, _BaseMap);
                o.fogCoord = ComputeFogFactor(p.positionCS.z);

                /* Deliberately NOT run through TRANSFORM_TEX: the overlay set is
                 * its own unwrap out of the DME, not a scaled copy of uv0, and
                 * applying _BaseMap's scale/offset to it would slide the grunge
                 * against the surface it is weathering. */
                #if defined(_OVERLAY_UV1)
                    o.uvOverlay = input.uv1;
                #else
                    o.uvOverlay = input.uv;
                #endif

                return o;
            }

            half4 Frag(Varyings input) : SV_Target
            {
                half4 baseSample = SAMPLE_TEXTURE2D(_BaseMap, sampler_BaseMap, input.uv);

                /* Base colour comes from ONE of two places and never from both.
                 *
                 * With the LUT keyword on, _BaseMap is not merely ignored — it
                 * is absent, because these materials have no albedo semantic to
                 * bind one from. _BaseColor is left out of the LUT path for the
                 * same reason it is applied to the texture path: there it is the
                 * neutral-grey stand-in for a missing map, and here there is
                 * nothing missing to stand in for.
                 *
                 * Alpha still comes from baseSample so the clip below behaves
                 * identically on both paths; with no _BaseMap that is the "black"
                 * default's alpha of 1, i.e. fully opaque, which is what these
                 * props are. */
                #if defined(_FORGELIGHT_LUT)
                    half3 albedo = ForgeLightLutBase(input.uv, _GradientRow);

                    /* Straight out, before lighting, tone mapping or fog touch
                     * it. A debug readout that has been through the light rig is
                     * not a readout of the value. */
                    #if defined(_FORGELIGHT_DEBUG)
                        return half4(ForgeLightLutDebug(input.uv, _GradientRow, _DebugMode), 1);
                    #endif
                #else
                    half3 albedo = baseSample.rgb * _BaseColor.rgb;
                #endif

                /* The tint masks. Sampled once and used by both layers; the source
                 * normal carried them in R and B, and the extractor moves them to
                 * R and G so the blue channel is free.
                 *
                 * Which layer reads which channel is measured, and it is not the
                 * order the properties are declared in — Tiling takes .r and WS
                 * takes .g. Getting this backwards is invisible in code review and
                 * obvious on a fence, so the evidence is here rather than in a
                 * commit message.
                 *
                 * The effect gates its Tiling layer with the normal's R and its
                 * Overlay layer with the normal's B (bump.x and bump.z in the
                 * disassembly), and the .adr's band names match the effect's
                 * constants exactly — TilingShadow/MidtoneLow/MidtoneHigh/Highlight
                 * against g_Tiling*. So Tiling binds to R by name, not by guess.
                 *
                 * The corpus says the same thing far more bluntly. Across the 58
                 * tinted models in the region that carry a normal map, R is never
                 * the empty channel; B is a single constant value on 39 of them.
                 * On Residential_Fence_Tall01_N specifically, R has sd 0.265 over
                 * 143 distinct values and visible plank structure, while B is
                 * exactly 1.0 in all 262,144 texels. Reading Tiling from .g there
                 * evaluated a coloured ramp at a constant mask of 1, which returns
                 * the Highlight band flat across the whole surface — the fence was
                 * a uniform slab with no grain, and no amount of fixing the blend
                 * arithmetic could have put the grain back. */
                #if defined(_TINT_WS_ON) || defined(_TINT_TILING_ON)
                    half4 tintMask = SAMPLE_TEXTURE2D(_TintMask, sampler_TintMask, input.uv);
                #endif

                /* Each ramp colours its OVERLAY LAYER and is then composited onto
                 * the base through its mask — composition trace §3 and §4b. The
                 * two inputs are different textures and swapping them is not a
                 * subtle error: feeding the mask into the ramp made every
                 * high-mask texel take the Highlight band flat, which on the road
                 * materials (Shadow black, Highlight white) painted the asphalt in
                 * blown white blotches, and every low-mask texel take Shadow.
                 *
                 * THE OVERLAY SET IS NOW REAL. This used to read uv0 because the
                 * OBJ export wrote one vt per vertex and there was no second set
                 * to sample; the overlay followed the atlas unwrap instead of
                 * tiling across the surface. dme2obj now exports Texcoord1 as a
                 * .uv1 sidecar and ZoneModelLibrary loads it into uv2, so
                 * `uvOverlay` is the authored unwrap wherever _OVERLAY_UV1 is set
                 * and the old uv0 fallback wherever it is not.
                 *
                 * Both effects that use these layers sample them on the second
                 * set, and both were read from bytecode rather than assumed:
                 * SuperStructure §3, and docs/formats/structure-shader.md §2. */
                #if defined(_TINT_WS_ON)
                    if (!IsIdentityRamp(_WSShadow.rgb, _WSMidtoneLow.rgb, _WSMidtoneHigh.rgb, _WSHighlight.rgb))
                    {
                        half3 wsOv = SAMPLE_TEXTURE2D(_WSOverlayMap, sampler_WSOverlayMap, input.uvOverlay).rgb;
                        albedo = HardLight(albedo,
                                           MaskOverlay(ForgeLightTintRamp(wsOv,
                                                                          _WSShadow.rgb, _WSMidtoneLow.rgb,
                                                                          _WSMidtoneHigh.rgb, _WSHighlight.rgb),
                                                       tintMask.ggg));   // normal B — the WS blend mask
                    }
                #endif

                /* TwoSided applies its overlay UNMASKED AND UNRAMPED — sampled,
                 * doubled, saturated, straight into hard light. No
                 * (o-0.5)*strength+0.5 contrast scale, no _N.r mask, no
                 * g_TOverlayAlpha. Read off TwoSided_02_ps lines 94-102; see
                 * docs/formats/tail-shaders.md.
                 *
                 * It needs its own branch rather than the masked one with a
                 * neutral mask, because the masked path multiplies by
                 * tintMask.r and _TintMask defaults to BLACK — which makes the
                 * overlay a silent no-op rather than a full-strength one. */
                #if defined(_OVERLAY_UNMASKED)
                    albedo = HardLight(albedo,
                        SAMPLE_TEXTURE2D(_TilingOverlayMap, sampler_TilingOverlayMap, input.uvOverlay).rgb);
                #elif defined(_TINT_TILING_ON)
                    if (!IsIdentityRamp(_TilingShadow.rgb, _TilingMidtoneLow.rgb, _TilingMidtoneHigh.rgb, _TilingHighlight.rgb))
                    {
                        half3 tOv = SAMPLE_TEXTURE2D(_TilingOverlayMap, sampler_TilingOverlayMap, input.uvOverlay).rgb;
                        albedo = HardLight(albedo,
                                           MaskOverlay(ForgeLightTintRamp(tOv,
                                                                          _TilingShadow.rgb, _TilingMidtoneLow.rgb,
                                                                          _TilingMidtoneHigh.rgb, _TilingHighlight.rgb),
                                                       tintMask.rrr));   // normal R — the tiling blend mask
                    }
                #endif

                SurfaceData surface = (SurfaceData)0;
                surface.albedo = albedo;
                surface.alpha = baseSample.a * _BaseColor.a;

                /* Clipped against the UNTINTED alpha, which is the coverage
                 * mask the artists authored — the ramps above modulate rgb
                 * only, so the silhouette is decided before any tint is
                 * considered and cannot drift as tints change.
                 *
                 * Behind a keyword rather than always-on: an unclipped opaque
                 * prop pays nothing, and clip() forces the early-Z path off on
                 * some hardware, so switching it on for all 58 materials to
                 * serve the flora subset would be a real cost. */
                #if defined(_ALPHATEST_ON)
                    clip(surface.alpha - _Cutoff);
                #endif

                #if defined(_METALLICSPECGLOSSMAP)
                    half4 mg = SAMPLE_TEXTURE2D(_MetallicGlossMap, sampler_MetallicGlossMap, input.uv);
                    surface.metallic = mg.r;
                    surface.smoothness = mg.a * _Smoothness;
                #else
                    surface.metallic = _Metallic;
                    surface.smoothness = _Smoothness;
                #endif

                surface.occlusion = 1.0h;

                #if defined(_NORMALMAP)
                    surface.normalTS = UnpackNormalScale(
                        SAMPLE_TEXTURE2D(_BumpMap, sampler_BumpMap, input.uv), _BumpScale);
                #else
                    surface.normalTS = half3(0, 0, 1);
                #endif

                InputData inputData = (InputData)0;
                inputData.positionWS = input.positionWS;

                /* The cluster light loop bins lights by depth and reads the bin
                 * from here. (InputData)0 leaves it at zero, which is not a
                 * plausible clip position, so it is filled in rather than left to
                 * the struct's default. */
                inputData.positionCS = input.positionCS;


                float sgn = input.tangentWS.w;
                float3 bitangent = sgn * cross(input.normalWS.xyz, input.tangentWS.xyz);
                half3x3 tangentToWorld = half3x3(input.tangentWS.xyz, bitangent, input.normalWS.xyz);

                inputData.normalWS = NormalizeNormalPerPixel(TransformTangentToWorld(surface.normalTS, tangentToWorld));
                inputData.viewDirectionWS = SafeNormalize(GetCameraPositionWS() - input.positionWS);
                inputData.shadowCoord = TransformWorldToShadowCoord(input.positionWS);
                inputData.fogCoord = input.fogCoord;
                inputData.bakedGI = SampleSH(inputData.normalWS);
                inputData.normalizedScreenSpaceUV = GetNormalizedScreenSpaceUV(input.positionCS);

                half4 color = UniversalFragmentPBR(inputData, surface);
                color.rgb = MixFog(color.rgb, inputData.fogCoord);
                return color;
            }
            ENDHLSL
        }

        // Shadows and depth come straight from URP's own passes; nothing about
        // the tint ramp affects either, and reimplementing them is how they drift.
        UsePass "Universal Render Pipeline/Lit/ShadowCaster"
        UsePass "Universal Render Pipeline/Lit/DepthOnly"
        UsePass "Universal Render Pipeline/Lit/DepthNormals"
    }

    FallBack "Universal Render Pipeline/Lit"
}
