# forgelight-tools

Decoders and format notes for **ForgeLight** engine assets — the engine behind
H1Z1 and PlanetSide 2.

These are the tools and the measurements from reverse-engineering a 2017 H1Z1
client well enough to rebuild its world in another engine: meshes, skeletons,
skinning, animation, terrain, textures, materials, audio, and four of the pixel
shaders traced instruction by instruction from DXBC.

**No game assets are included, and none should be.** Every tool here reads the
`.pack` archives from a copy of the game you already own.

---

## Quick start

```bash
git clone https://github.com/Mixcria/forgelight-tools
cd forgelight-tools
node doctor.js
```

`doctor.js` finds your game install, tells you what it found, and tells you the
one thing to fix if it did not. There are no dependencies to install — the
decoders are plain Node with an empty `dependencies`.

Then:

```bash
node build-manifest.js            # index every archive; ~8s over 256 packs
node convert-asset.js SomeModel_LOD0.dme    # mesh + collision + textures
```

Two environment variables control everything, and `doctor.js` reports which of
them was used:

| variable | what it is | default |
| --- | --- | --- |
| `FORGELIGHT_GAME` | the game install — the folder containing `Resources/Assets` | auto-detected from the usual Steam locations |
| `FORGELIGHT_DATA` | where extracted output goes | `./data`, which is gitignored |

```bash
FORGELIGHT_GAME="D:/Steam/steamapps/common/H1Z1" node doctor.js
```

### Which H1Z1 — this matters

These decoders target the **2017 client, which shipped `.pack` archives**.

The H1Z1 currently on Steam ships **`.pack2`** — a later, different container.
PlanetSide 2 is `.pack2` as well. Nothing here reads it, and an install full of
`.pack2` looks entirely valid from the outside: right folders, 17 GB of
archives, and every tool reporting nothing found. `doctor.js` checks the
extensions specifically and says so rather than letting you conclude the
archive is empty. For `.pack2`, look at ps2ls.

---

## What is actually decoded

Confidence is stated per finding in `docs/`, and measured claims are separated
from inferred ones throughout. That distinction is the point — a plausible
reading that has not been checked is how you ship a wrong texture in the most
important slot.

### Geometry

- **`dme2obj.js`** — DME meshes to Wavefront OBJ.
  Vertex layouts are resolved from the **declared** `<InputLayout>` in
  `materials_3.xml`, keyed by each DMAT material's definition hash, and the
  reconstructed per-stream stride matches the stored `bytesPerVertex` on
  **7,082 of 7,140 meshes (99.19%)**. Scanners remain only as a fallback.
  Two traps worth knowing before you write your own:
  a definition names several draw styles and **the first is not always right**,
  and **no model layout stores a normal** — they store a tangent and a binormal,
  and `N = −w·(T × B)`.
  → [`docs/dme-vertex-layout.md`](docs/dme-vertex-layout.md)

- **`skin-file.js`, `verify-skin.js`** — skinning as an 8-byte addition to
  stream 0, weights `uint8` normalised to 255. The bind matrices are **absolute
  inverse-bind and column-major**, and the conversion to a Y-up left-handed
  engine is the conjugation `M·B·M⁻¹`, checked against two independent criteria
  because neither settles it alone.
  → [`docs/skinning-bind-pose.md`](docs/skinning-bind-pose.md)

- **`cdt2obj.js`** — collision volumes. Note these are open shells whose facing
  is not consistent across the corpus, which matters more than it sounds.

- **`uv1-file.js`** — the second texture coordinate set, as a sidecar, because
  OBJ carries only one. Several ForgeLight effects sample their overlay layers
  on it.

### Skeletons and animation

- **`mrn-rig.js`, `mrn-anim.js`, `mrn-export-clip.js`** — the `.mrn` carries the
  bone hierarchy the DME does not, and the animation clips.
- **`bone-names.js`** — every bone can be named: the DME's hash is **Jenkins
  over the bone name UPPERCASED**.
- The sampled-rotation quantisation is unusual and cost real time to pin down —
  the rotation means are a fixed `2/255` about `-1`, not the position range.
  → [`docs/mrn-sampled-quantisation.md`](docs/mrn-sampled-quantisation.md)

### Terrain

- **`cnk-*.js`, `terrain-*.js`** — `.cnk` heightmaps, eco tables, flora rules
  and the blend layers.
  The blend is the part people get wrong: **`layerTextures` is not the layer
  list**. Mask channel *k* weights `ecos[k+1]`, and `ecos[0]` takes the
  remainder.
  → [`docs/terrain-splat.md`](docs/terrain-splat.md)

### Textures and materials

- **`dds2png.js`** — including the part that matters: **normal-map encoding is
  per-DDS-format, not per-filename-suffix**. DXT5 normal maps are DXT5nm and
  must be unswizzled; uncompressed 32bpp ones must not, and feeding one to the
  DXT5nm path points every texel hard along +X.
- **`resolve-asset.js`, `jenkins.js`** — a texture's role comes from its
  **`semanticHash`**, never from slot index or filename suffix. `_DS` means
  *Detail Select*, not Diffuse+Specular; binding it as base colour ships the
  wrong texture in the most important slot.
  → [`docs/normal-map-encoding.md`](docs/normal-map-encoding.md)

### Audio

- **`extract-wem.js`, `wem2wav.js`, `verify-wem-decode.js`** — H1Z1's audio is
  Wwise and **4,602 of 4,608 media are Wwise IMA ADPCM**, not Vorbis, which
  makes the decoder about a hundred lines with no dependencies rather than a
  port of ww2ogg.

  Both obvious readings of the format are wrong, and **both produce audio rather
  than an error** — a wrong decode sounds like the right sound with a rasp that
  passes for compression:

  - **The block header predictor IS a sample** — 65 per 36-byte mono block, not
    64. `nAvgBytesPerSec` states 64 and is wrong.
  - **Multi-channel is per-channel sub-blocks**, not the MS IMA 4-byte group
    interleave. Mono cannot tell them apart, so the mistake survives thousands
    of files and breaks every stereo one.

  Verification is **sample-exact against ffmpeg**, 398 of 398 files, worst
  absolute difference 0.
  → [`docs/audio.md`](docs/audio.md)

### Shaders

- **`fx-disasm.js`** (+ `src/fx-disasm/`) — pulls an effect out of the packs and
  disassembles every DXBC shader in it.
- Four effects traced instruction by instruction, covering **91% of one game's
  material instances**:

  | note | effect |
  | --- | --- |
  | [`docs/structure-shader.md`](docs/structure-shader.md) | `Structure` — two layers blended by a quintic smootherstep, overlay on UV1 |
  | [`docs/character-shader.md`](docs/character-shader.md) | `Character` — the cosmetics system; base tint is a **quadratic Bézier** over Shadow/Midtone/Highlight |
  | [`docs/tail-shaders.md`](docs/tail-shaders.md) | `BumpRigid`, `TwoSided`, `FloraModel` |
  | [`docs/capture-findings.md`](docs/capture-findings.md) | what a live frame capture settled that bytecode could not |

  **Three effects, three different ramp shapes, all with identically-named
  parameters.** `SuperStructure` pivots symmetrically about mid-grey,
  `Structure` never reads its ramp at all, `Character` is a Bézier. If you take
  one thing from this repo: *names are not evidence, read the instructions.*

- **`renderdoc-extract.py`** — runs headless against RenderDoc's replay API and
  dumps slot → HLSL name → DXGI format for sampled draws. Useful on any game,
  not just this one. It answered a question the disassembly could not: **not one
  texture in a real frame is bound `_SRGB`** — ForgeLight binds everything
  `_UNORM` and handles colour space in the shader.

---

## The Unity side

`unity/` is the importing half — the code that consumed all of the above. It is
loose scripts to copy into an `Assets/` folder, not a package, and how portable
each part is differs enough that `unity/README.md` states it per folder.

The one worth taking on its own merits is **`unity/movement/`**: deterministic,
side-effect-free locomotion built for client prediction and server replay, with
edit-mode tests, depending on nothing but Unity and Fish-Net. The model it
implements is H1Z1's, measured off the animation, but the tuning is a plain
ScriptableObject — change the numbers and it is your game's movement with the
determinism properties intact.

Also there: the Wwise audio importer, the terrain and flora importers, and two
ForgeLight effects reimplemented from the traced DXBC.

---

## Requirements

- Node.js 16+ (the decoders are plain JS, no dependencies)
- .NET SDK and a C++ compiler only if you rebuild `src/` — see the build scripts
- RenderDoc, for `renderdoc-extract.py`
- ffmpeg, only to re-run the audio decoder verification
- Unity 6 with URP, only for `unity/`

Most scripts take a manifest built by `build-manifest.js` over your own game
install, and print usage when run with no arguments.

---

## What is deliberately not here

- **Game assets.** Models, textures, audio and the `.pack` files are the
  publisher's. Bring your own copy.
- **`ps2ls`** — a separate, third-party ForgeLight toolkit by other authors.
  Worth finding on its own terms.
- Compiled binaries. `src/` has the sources and build scripts instead.

## Status

Written for one project and published because the measurements are worth more
than the project. Some notes reference an importing game engine that is not in
this repository; the format findings stand on their own.

Nothing here is complete, and the notes say where they are not — `[INFERRED]`
tags, open questions, and the failed hypotheses that were tested and rejected.
Those rejections are often the most useful part.

The project this came out of is finished and is not being continued. Issues and
pull requests are welcome but may go unanswered; fork freely.

---

## Licence

MIT — see [`LICENSE`](LICENSE).

That covers the code and the notes in this repository. It grants nothing in
H1Z1, PlanetSide 2 or ForgeLight, and nothing in any asset these tools produce.
Those belong to their publisher. What you extract is not yours to redistribute.
