# What a frame capture of the running client settled

2026-08-09. An 806 MB RenderDoc capture of the real 2017 client, 864 draws,
taken in-world on the private server in `C:\h1z1project`. Extracted headlessly
by `h1z1-tools/renderdoc-extract.py`; raw output in
`$FORGELIGHT_DATA/_reports/renderdoc-extract.json`, which is not version controlled and
is reproducible by re-running the script.

**The disassembly gives the arithmetic. Only a capture gives the values.** Three
questions turned on values, and two are now closed.

---

## 1. Every texture is bound LINEAR. Nothing is sRGB.

```
sRGB-bound textures: 0
```

Across three runs sampling terrain, atmosphere and structure draws, not one
texture in the frame carries an `_SRGB` format. Everything is plain `_UNORM`:

| HLSL name | format |
| --- | --- |
| `g_BaseDiffuseTexture` | `B8G8R8A8_UNORM` |
| `g_colorTexture` | `BC2_UNORM` |
| `g_BumpTexture` | `BC3_UNORM` |
| `g_SpecTexture` | `BC3_UNORM` |
| `g_OverlayTexture` | `B8G8R8A8_UNORM` |
| `g_DetailMaskTexture` | `B8G8R8A8_UNORM` |
| `detailBlendTexture1..3` | `BC3_UNORM` |

`g_BaseDiffuseTexture` and `g_colorTexture` are unambiguously albedo, so this is
not a case of masks being linear and colour being sRGB. **ForgeLight binds
everything linear and does any colour-space handling inside the shader.**

### Why this matters, and what it corrects

`ZoneMaterialLibrary` imports the grunge overlays through
`TextureKind.BaseColour`, which marks them sRGB. The shader property they
replace defaults to `linearGrey`, and that shader's own comment is emphatic that
the overlay arithmetic needs 0.5 **as the shader reads it**, because the value is
contrast-scaled about mid-grey and then hard-lit.

Both were measured on 2026-08-09 against `ref-ground-street.png` (luma 113.9,
saturation 0.169):

| import | luma | saturation |
| --- | ---: | ---: |
| sRGB | 118.9 (+5.0) | 0.255 (+0.086) |
| linear | 99.7 (−14.2) | 0.232 (+0.063) |

Linear was better on saturation and much worse on luma, so the change was
reverted as "taste with a number attached". **That reversion was wrong.** The
format says linear, and the luma regression is therefore a *separate* fault
rather than evidence against it — most probably the ambient and exposure fit,
which was tuned while every overlay was being decoded in the wrong space.

Fixing the import and then re-fitting ambient is the correct order. Fixing
ambient first would bake the decode error into the light.

## 2. `g_OverlayTexture` is real, and `3033118253` is proved

`TwoSided`'s overlay was identified earlier the same day by correspondence
alone: the semantic appears on 26 material instances and `TwoSided` has 26. That
was strong evidence and explicitly *not* proof.

The capture shows `g_OverlayTexture` bound in a live draw alongside the rest of
the `TwoSided` set — `g_BaseDiffuseTexture`, `g_BumpTexture`, `g_SpecTexture`,
`g_DetailBumpTexture`, `g_DetailMaskTexture` — in exactly the roles
`docs/formats/tail-shaders.md` traced from bytecode. Correspondence upgraded to
observation.

## 3. FOV — still open

The projection matrix was not extracted; the script reads bound resources, not
constant buffers. `UserOptions.ini`'s `VerticalFOV=72` remains the source for
the camera, and the derived 1.49 m boom rests on it. Adding a constant-buffer
read to the extractor is the obvious next step and needs no new capture.

---

## The tool, and the four ways it failed first

`renderdoc-extract.py` is reusable and the traps are not obvious:

1. **Sampling the heaviest draws gets shadow passes.** Depth-only, nothing bound
   to the pixel stage — 11 of 12 draws came back empty.
2. **Sampling evenly forward gets terrain.** The budget filled with
   `detailBlendTextureN` / `specTextureN` before reaching any structure.
3. **`for i in sorted(picks)` silently undid a reverse ordering.** The list was
   built back-to-front and then re-sorted ascending.
4. **A bare `g_` prefix matches the fog and sky-light passes**, which use the
   same convention.

It also probes `GetRootActions` vs `GetDrawcalls`, both `OpenCapture` return
shapes, and three names for the resource-id field, because the API moved across
1.14 and the 1.3x descriptor rework. Verified on RenderDoc v1.45.

## The standing lesson

Four times on 2026-08-09 the running client answered something faster than
reasoning did: `VerticalFOV=72` against an assumed 75 horizontal (a 40% error in
the camera boom), `RenderDistance=500` against a 2000 m far plane being tuned,
`g_OverlayTexture` against a correspondence argument, and this. **Route open
rendering questions through the oracle before deriving them.**
