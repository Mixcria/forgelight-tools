# unity — the importing side

The decoders in the repository root read ForgeLight's formats. This folder is
the other half: the Unity code that consumed them, kept because some of it is
useful on its own and none of it needs H1Z1 to be interesting.

Nothing here is a Unity package. They are loose scripts to copy into
`Assets/`, which is how they were used. No `.meta` files — Unity generates
them.

**Portability is stated per folder below rather than promised in general**,
because it genuinely differs: one of these four compiles anywhere, and the
other three expect things.

---

## `movement/` — deterministic locomotion, the reusable one

The piece most worth taking, and the only one with no strings attached.

`PlayerMovement.Move(state, input, tuning, collider, dt) -> newState` is static
and side-effect free: no `Time.deltaTime`, no `UnityEngine.Random`, no reaching
into the scene. Physics arrives through `IMovementCollider` rather than being
called for. That is what lets a client predict a tick locally and a server
replay the same tick and agree on the result, which is the whole point.

- **Depends on:** Unity + `FishNet.Runtime`, and nothing else. The asmdef says
  so and is the enforcement, not a comment.
- **Ships with tests.** `Tests/MovementInvariantTests.cs` is edit-mode NUnit and
  needs no scene. `Editor/MovementSelfCheck.cs` is the in-Editor equivalent.
- **Swap the model out.** The stance/gait structure is H1Z1's, but
  `MovementTuning` is a plain ScriptableObject of numbers. Change them and it is
  your game's movement with H1Z1's determinism properties.

Why the numbers are what they are — measured off the feet of the animation
because H1Z1's player speeds are server-side and not in the client archive at
all — is `../docs/movement-model.md`. That document is worth reading before
changing a value, and it is explicit about which numbers are measured and which
were simply chosen.

```
Scripts/  ->  Assets/Scripts/Movement/
Editor/   ->  Assets/Editor/MovementChecks/
Tests/    ->  Assets/Tests/EditMode/
```

The asmdefs reference each other **by name**, so they drop in as-is.

---

## `audio/` — Wwise import and playback

Imports the decoded WAV and wires playback. See `audio/INSTALL.md`, which is
specific about which components are portable and which are not:

- **Portable:** `AudioDirector`, `MusicDirector`, `AudioRigBootstrap`,
  `AudioBus`, `SoundBank`, `SoundEvent`, `SurfaceKind`, `SurfaceResolver`.
- **Expects the original project:** `PlayerFootstepAudio`, `PlayerBodyAudio`,
  `WeaponAudio`, `MenuAudio`, `HudAudio` reference a player controller, weapon
  and HUD that are not in this repository. Small, and the state each one reads
  is tabulated in `INSTALL.md`, so repointing them is straightforward — but it
  is work, not a copy.

`audio/NOTES.md` is the measured write-up.

---

## `terrain/` — heightmaps, splat layers and flora

Editor importers for the `.cnk` terrain: the heightmap grid, the blend layers,
the splat control maps, and the flora detail meshes.

- **Depends on:** Unity only.
- **Expects:** output from `cnk-terrain-grid.js`, `terrain-layers.js`,
  `terrain-alphamap.js` and `terrain-flora.js`, and TerrainData assets named
  `Z2_terrain_{i}_{j}`. Read `FLORA-IMPORT.md` before running the flora one.

The splat blend is the part that is easy to get wrong, and
`../docs/terrain-splat.md` says exactly how: `layerTextures` is not the layer
list.

---

## `shaders/` — two ForgeLight effects, reimplemented

`ForgeLightTintRamp.shader` and `ForgeLightWater.shader`, written against the
DXBC traced instruction by instruction in `../docs/character-shader.md` and
`../docs/structure-shader.md`.

The tint ramp is the interesting one. It is H1Z1's cosmetics system: the base
tint is a **quadratic Bézier** over Shadow/Midtone/Highlight, not the linear
lerp the parameter names suggest. Three ForgeLight effects use identically-named
ramp parameters and all three compute a different curve. If you are
reimplementing any of them, read the instructions and not the names.

- **Depends on:** URP.

---

## `Editor/ForgeLightPaths.cs` — shared, copy it once

Every Editor script in `audio/` and `terrain/` finds your extraction output
through this. It resolves the same way `paths.js` does on the tools side:

1. the `FORGELIGHT_DATA` environment variable
2. an EditorPrefs value, set from `ForgeLight > Set Data Folder...`
3. `<project>/../forgelight-data`

`ForgeLight > Where Is My Data?` prints what resolved and which of the three it
came from — which is the difference between "the extraction did not run" and
"you are looking in the wrong place". Those want different fixes.
