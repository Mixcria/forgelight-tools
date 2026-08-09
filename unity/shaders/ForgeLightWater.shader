// -----------------------------------------------------------------------------
// Water for the zone's lake and river planes.
//
// WHY THIS EXISTS AT ALL. Z2 places 297 water surfaces — 276 copies of
// Common_Props_Water_Lake128 (a bare 128 x 128 m quad, four vertices, two
// triangles), one Lake01 and twenty puddles — and every one of them arrived in
// Unity with no material. Their .adr declares six textures and not one of them
// carries a colour semantic: they are water_ripple, water_twirl90,
// water_caustic3_C, water_caustic_N, water_foam_C and water_foam_N, which are
// the inputs to a procedural water shader rather than the surface of one.
// ZoneMaterialLibrary is right to refuse to invent an albedo from them, so the
// prefabs fell through to URP's default Lit and every lake and river in the map
// rendered as an opaque mid-grey slab lying over the terrain.
//
// So the surface has to be composed rather than sampled, which is what this
// does. It is deliberately NOT a decode of ForgeLight's own water shader — that
// has not been traced — and the numbers in the material are chosen against the
// 2017 footage, not measured. What is taken from the source data is the input
// set: the two scrolling normals and the foam are the game's own textures.
//
// THE TANGENT BASIS IS BUILT FROM WORLD AXES, NOT FROM THE MESH. These quads
// carry no tangents — ZoneModelLibrary.WriteMesh calls RecalculateNormals and
// nothing else, because the .obj has neither — so tangent-space normal mapping
// off the mesh would read whatever Unity leaves in the buffer. For a horizontal
// plane the basis is known exactly (+X, +Z, +Y) and needs no buffer at all,
// which is both correct and cheaper. It is why this shader must not be put on
// anything that is not flat and horizontal.
//
// DEPTH DRIVES EVERYTHING. Colour, opacity and the shoreline foam all come from
// how far the scene surface behind this pixel is from the water surface, which
// is what makes a lake read as a volume rather than a blue sheet — shallows go
// clear and warm over the visible bank, the middle goes opaque and cold. The
// alternative, a flat colour with constant alpha, reads as coloured glass and
// gives every shore a hard line where the plane meets the ground.
// -----------------------------------------------------------------------------

Shader "Noth1z1/ForgeLight Water"
{
    Properties
    {
        [Header(Colour)]
        _ShallowColor ("Shallow colour", Color) = (0.30, 0.50, 0.48, 1)
        _DeepColor    ("Deep colour",    Color) = (0.035, 0.13, 0.16, 1)
        _DepthFade    ("Depth to full colour (m)", Float) = 4.0

        /// Opacity at the shoreline and in open water. Water is never fully
        /// opaque in the reference — the lake beds read through in the shallows.
        _ShallowAlpha ("Shallow alpha", Range(0,1)) = 0.25
        _DeepAlpha    ("Deep alpha",    Range(0,1)) = 0.92

        [Header(Surface)]
        [Normal] _RippleMap ("Ripple normal", 2D) = "bump" {}
        [Normal] _SwellMap  ("Swell normal",  2D) = "bump" {}
        _RippleScale ("Ripple tiling (m per repeat)", Float) = 6.0
        _SwellScale  ("Swell tiling (m per repeat)",  Float) = 23.0
        _RippleSpeed ("Ripple speed", Vector) = (0.035, 0.021, 0, 0)
        _SwellSpeed  ("Swell speed",  Vector) = (-0.012, 0.008, 0, 0)
        _NormalStrength ("Normal strength", Range(0,2)) = 0.55
        _Smoothness  ("Smoothness", Range(0,1)) = 0.93

        [Header(Shore)]
        _FoamMap      ("Foam", 2D) = "black" {}
        _FoamColor    ("Foam colour", Color) = (0.82, 0.87, 0.86, 1)
        _FoamDistance ("Foam width (m)", Float) = 1.6
        _FoamScale    ("Foam tiling (m per repeat)", Float) = 5.0
        _FoamSpeed    ("Foam speed", Range(0,1)) = 0.05
    }

    SubShader
    {
        Tags
        {
            "RenderType"   = "Transparent"
            "Queue"        = "Transparent"
            "RenderPipeline" = "UniversalPipeline"

            /* Excluded from URP's own depth prepass rather than merely
             * ZWrite Off. A transparent surface that wrote depth would occlude
             * everything behind it in _CameraDepthTexture — including the lake
             * bed this shader reads back out of that texture to decide how deep
             * the water is, which would make every pixel report zero depth and
             * collapse the whole effect to the shallow colour. */
            "IgnoreProjector" = "True"
        }

        LOD 200

        Pass
        {
            Name "ForwardLit"
            Tags { "LightMode" = "UniversalForward" }

            Blend SrcAlpha OneMinusSrcAlpha
            ZWrite Off

            /* Two-sided. A player standing in a lake sees the underside of the
             * plane, and a back-face-culled water surface simply vanishes from
             * below — which reads as the water having disappeared rather than as
             * the camera being under it. */
            Cull Off

            HLSLPROGRAM
            #pragma vertex Vert
            #pragma fragment Frag
            #pragma target 3.0

            // -----------------------------------------------------------------
            // _CLUSTER_LIGHT_LOOP IS NOT OPTIONAL. Unity 6's URP defaults to
            // Forward+ and signals it with this keyword; a shader that does not
            // declare it never compiles the matching variant, so
            // USE_CLUSTER_LIGHT_LOOP is undefined, GetMainLight takes the legacy
            // branch of RealtimeLights.hlsl and reads distanceAttenuation from
            // unity_LightData.z — per-object data only the classic forward path
            // fills, so under Forward+ it is 0 and the sun arrives with ZERO
            // attenuation. Not dimmed; absent.
            //
            // On water that failure is worse than on an opaque prop, because the
            // specular glint off the sun is most of what makes the surface read
            // as water at all. Without it the lake is a flat coloured sheet and
            // the natural conclusion is that the colours are wrong.
            //
            // This is the same omission that left every imported prop, building
            // and road lit by ambient alone; see the note in
            // ForgeLightTintRamp.shader for the measurement that named it.
            #pragma multi_compile _ _CLUSTER_LIGHT_LOOP

            #pragma multi_compile _ _MAIN_LIGHT_SHADOWS _MAIN_LIGHT_SHADOWS_CASCADE
            #pragma multi_compile_fragment _ _ADDITIONAL_LIGHT_SHADOWS
            #pragma multi_compile _ _ADDITIONAL_LIGHTS_VERTEX _ADDITIONAL_LIGHTS
            #pragma multi_compile_fog

            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Lighting.hlsl"
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/DeclareDepthTexture.hlsl"

            CBUFFER_START(UnityPerMaterial)
                half4  _ShallowColor;
                half4  _DeepColor;
                float  _DepthFade;
                half   _ShallowAlpha;
                half   _DeepAlpha;

                float4 _RippleMap_ST;
                float4 _SwellMap_ST;
                float4 _FoamMap_ST;

                float  _RippleScale;
                float  _SwellScale;
                float4 _RippleSpeed;
                float4 _SwellSpeed;
                half   _NormalStrength;
                half   _Smoothness;

                half4  _FoamColor;
                float  _FoamDistance;
                float  _FoamScale;
                half   _FoamSpeed;
            CBUFFER_END

            TEXTURE2D(_RippleMap); SAMPLER(sampler_RippleMap);
            TEXTURE2D(_SwellMap);  SAMPLER(sampler_SwellMap);
            TEXTURE2D(_FoamMap);   SAMPLER(sampler_FoamMap);

            struct Attributes
            {
                float4 positionOS : POSITION;
                float3 normalOS   : NORMAL;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct Varyings
            {
                float4 positionCS : SV_POSITION;
                float3 positionWS : TEXCOORD0;
                float3 normalWS   : TEXCOORD1;
                float  fogCoord   : TEXCOORD2;
                float4 screenPos  : TEXCOORD3;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            Varyings Vert(Attributes input)
            {
                Varyings output = (Varyings)0;

                UNITY_SETUP_INSTANCE_ID(input);
                UNITY_TRANSFER_INSTANCE_ID(input, output);

                VertexPositionInputs positions = GetVertexPositionInputs(input.positionOS.xyz);

                output.positionCS = positions.positionCS;
                output.positionWS = positions.positionWS;
                output.normalWS   = TransformObjectToWorldNormal(input.normalOS);
                output.fogCoord   = ComputeFogFactor(positions.positionCS.z);
                output.screenPos  = ComputeScreenPos(positions.positionCS);

                return output;
            }

            /// <summary>
            /// One scrolling normal layer, sampled in WORLD space.
            ///
            /// World space rather than through the mesh's own UVs, and that is a
            /// correctness point rather than a convenience. The lake quads are
            /// 128 m across with UVs running roughly -10.5 to 11.5, so the
            /// authored scale differs between the lake, the single Lake01 and the
            /// puddles; driving the ripples from UV would give three different
            /// wave sizes for one body of water and a visible seam wherever two
            /// 128 m tiles meet. Metres are metres everywhere, so adjacent tiles
            /// agree by construction.
            /// </summary>
            half3 SampleWaveNormal(TEXTURE2D_PARAM(tex, samp), float2 worldXZ,
                                   float metresPerRepeat, float2 speed)
            {
                float2 uv = worldXZ / max(0.01, metresPerRepeat) + speed * _Time.y;
                return UnpackNormal(SAMPLE_TEXTURE2D(tex, samp, uv));
            }

            half4 Frag(Varyings input) : SV_Target
            {
                UNITY_SETUP_INSTANCE_ID(input);

                float2 screenUV = input.screenPos.xy / max(1e-6, input.screenPos.w);

                /* How far the opaque scene behind this pixel is from the water
                 * surface, along the view ray. Both are eye depths, so the
                 * difference is a distance THROUGH the water rather than a
                 * vertical one — which is what makes the shore fade widen
                 * correctly when the lake is viewed at a grazing angle.
                 *
                 * Clamped at zero because the term goes negative wherever an
                 * opaque object stands in the water: a dock post's own pixels are
                 * nearer than the surface they interrupt, and an unclamped
                 * negative would wrap the colour ramp back to the deep end and
                 * ring every post with a dark halo. */
                float sceneEye   = LinearEyeDepth(SampleSceneDepth(screenUV), _ZBufferParams);
                float surfaceEye = LinearEyeDepth(input.positionCS.z, _ZBufferParams);
                float through    = max(0.0, sceneEye - surfaceEye);

                float depth01 = saturate(through / max(0.01, _DepthFade));

                // -------- surface normal ----------------------------------
                float2 worldXZ = input.positionWS.xz;

                half3 ripple = SampleWaveNormal(TEXTURE2D_ARGS(_RippleMap, sampler_RippleMap),
                                                worldXZ, _RippleScale, _RippleSpeed.xy);
                half3 swell  = SampleWaveNormal(TEXTURE2D_ARGS(_SwellMap, sampler_SwellMap),
                                                worldXZ, _SwellScale, _SwellSpeed.xy);

                /* Two layers combined by summing their tangent-space slopes
                 * rather than by averaging the vectors. Averaging two unit
                 * normals pulls the result toward vertical — two opposed 30
                 * degree slopes average to flat — so a second layer would flatten
                 * the first instead of adding to it. Summing xy keeps both
                 * contributions and is the standard whiteout blend. */
                half3 waveTS = normalize(half3(ripple.xy + swell.xy, 1.0));
                waveTS.xy *= _NormalStrength;
                waveTS = normalize(waveTS);

                /* Tangent to world, with the basis taken from the world axes for
                 * the reason in the file header: these meshes carry no tangents,
                 * and for a horizontal plane the answer is known without them.
                 *
                 * T = +X, B = +Z, N = +Y, so a tangent-space (x, y, z) becomes a
                 * world (x, z, y) — the y and z components swap, which is exactly
                 * the transposition that is invisible if you get it wrong: the
                 * surface still shimmers, it just shimmers along the wrong axis,
                 * and the sun's glint sits in the wrong place on the lake.
                 *
                 * The facing comes off the interpolated normal rather than a
                 * literal +Y so a plane authored upside down, or seen from
                 * beneath through the two-sided Cull Off above, still lights from
                 * the side the camera is on. */
                float facing = input.normalWS.y >= 0.0 ? 1.0 : -1.0;
                half3 normalWS = normalize(half3(waveTS.x, waveTS.z * facing, waveTS.y));

                // -------- colour ------------------------------------------
                half3 body = lerp(_ShallowColor.rgb, _DeepColor.rgb, depth01);
                half  alpha = lerp(_ShallowAlpha, _DeepAlpha, depth01);

                /* Shore foam, driven by the same through-water distance so it
                 * follows the real waterline rather than a painted one — it bends
                 * around every rock and post standing in the lake for free. The
                 * wave normal offsets the lookup so the foam breathes with the
                 * ripples instead of sitting still on a moving surface. */
                float shore = 1.0 - saturate(through / max(0.01, _FoamDistance));
                if (shore > 0.001)
                {
                    float2 foamUV = worldXZ / max(0.01, _FoamScale)
                                  + waveTS.xy * 0.15
                                  + _FoamSpeed * _Time.y;

                    half foam = SAMPLE_TEXTURE2D(_FoamMap, sampler_FoamMap, foamUV).r;

                    /* Squared so the band hugs the waterline instead of hazing
                     * the whole shallow zone, which at a 1.6 m width covers a
                     * lot of a gently shelving bank. */
                    half mask = saturate(foam * shore * shore * 2.0);

                    body  = lerp(body, _FoamColor.rgb, mask);
                    alpha = saturate(alpha + mask * 0.6);
                }

                // -------- lighting ----------------------------------------
                SurfaceData surface = (SurfaceData)0;
                surface.albedo     = body;
                surface.metallic   = 0.0h;
                surface.smoothness = _Smoothness;
                surface.occlusion  = 1.0h;
                surface.alpha      = 1.0h;

                InputData inputData = (InputData)0;
                inputData.positionWS = input.positionWS;

                /* The cluster light loop bins lights by depth and reads the bin
                 * from here; (InputData)0 leaves it at zero, which is not a
                 * plausible clip position. */
                inputData.positionCS = input.positionCS;

                inputData.normalWS = normalWS;
                inputData.viewDirectionWS = SafeNormalize(GetCameraPositionWS() - input.positionWS);
                inputData.shadowCoord = TransformWorldToShadowCoord(input.positionWS);
                inputData.fogCoord = input.fogCoord;
                inputData.bakedGI = SampleSH(inputData.normalWS);
                inputData.normalizedScreenSpaceUV = screenUV;

                half4 color = UniversalFragmentPBR(inputData, surface);

                /* Alpha applied after lighting, not through SurfaceData.alpha.
                 * UniversalFragmentPBR would fold it into the diffuse term and
                 * take the specular down with it, and the sun glint is the one
                 * part of this that has to survive at low opacity — a nearly
                 * clear shallow should still sparkle. */
                color.a = alpha;
                color.rgb = MixFog(color.rgb, inputData.fogCoord);

                return color;
            }
            ENDHLSL
        }

        /* No ShadowCaster and no DepthOnly pass, deliberately.
         *
         * A water plane that cast shadows would put a hard-edged 128 m rectangle
         * of shade on the lake bed underneath it, and one that wrote to the depth
         * texture would hide the bed from the depth read this shader depends on.
         * Both are the same mistake — treating a transparent surface as opaque
         * geometry — and both are silent. */
    }

    FallBack Off
}
