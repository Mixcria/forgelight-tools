# Audio

*Install this as `docs/audio.md`.*

H1Z1's audio is **Wwise**, and all of it ships inside the `.pack` archives. The
game folder's own `Resources/Audio/pc9/SoundBanks/` is **empty** — the only
thing beside it is `SoundbanksInfo.xml`, and that file turns out to be worth
more than the directory it is documenting.

This note carries the measured findings. The pipeline itself is described in
`INSTALL.md`, beside this file.

---

## The corpus

| bank | media | what |
| --- | --- | --- |
| `Main` | 14 | the hierarchy: 885 events, 1,099 actions, 10,099 sounds |
| `Main_SFX` | 1,257 | UI, squibs, explosions, doors, animals |
| `Player` | 1,213 | footsteps, foley, bodyfalls, breathing |
| `Zombies` | 666 | |
| `Weapons` | 433 | |
| `Ambience_Ext` | 359 | beds, loops, one-shots |
| `Vehicles` | 249 | |
| `Zomb_Screamer` | 226 | |
| `Ambience_Interior` | 91 | |
| `MX_JustSurvive` | 65 | the survival game's music |
| `MX_KotK` | 35 | **King of the Kill's music — the menu theme is here** |
| `Init` | 0 | 20 buses, 6 states, 7 FX share sets |
| `Weather` | 0 | a 32-byte stub |

**4,608 media, 234.5 minutes, 417 MB compressed.** Every one of them resolves
to an authored name.

**`SoundbanksInfo.xml` is the whole reason this corpus is usable.** A bank
stores media as numbered blobs — id, offset, size — and the ids are FNV hashes
that carry no meaning, so a raw extract is 4,608 files called `91775537.wem`.
That XML maps every id to the path the sound designer authored it under
(`SFX\Weapons\AK47\WPN_AK47_SHOOT_CLOSE_EXT_01.wav`), and it names all 966
events. Coverage is **4,608 of 4,608**, checked rather than hoped for.

---

## The codec, and the two things that were wrong about it

**There is no Vorbis here.** 4,602 of 4,608 media are format `0x0002`, Wwise IMA
ADPCM; one is PCM; four are CrankcaseAudio REV engine models; one is a
convolution-reverb impulse response. That single fact is what made this
tractable — Wwise Vorbis ships with its codebooks stripped and needs ww2ogg's
external table, while IMA needs only the two standard tables. `wem2wav.js` is a
hundred lines and has no dependencies.

Both mistakes below produce **audio**, not an error. Each decodes to
recognisably the right sound with a rasp over it that passes for "2016 ADPCM",
and neither is detectable by ear.

### The block header predictor IS a sample

A block is `blockAlign` bytes and opens with a 4-byte header per channel — int16
predictor, uint8 step index, uint8 pad. The natural reading is that the header
is the state the block resumes from and only the nibbles are output, giving 64
samples from a 36-byte mono block.

**The metadata says exactly that, and the metadata is wrong.**

```
36000 samples/s / 64 samples/block * 36 bytes/block = 20250 bytes/s
```

which is `nAvgBytesPerSec` to the byte. But Wwise computes that field from the
nibble count alone. The audio disagrees, and it can be asked directly: compare
the median sample-to-sample step ACROSS a block boundary against the median step
INSIDE a block.

| reading | interior step | boundary step | ratio |
| --- | --- | --- | --- |
| 64/block (header dropped) | 34 | 71 | **2.09** |
| 65/block (header emitted) | 34 | 38 | **1.12** |

Dropping the header splices the signal once per block — every 1.33 ms at 48 kHz.
`nAvgBytesPerSec` is therefore kept as a check on the block **geometry**, which
it does pin, and not on the sample count, which it does not.

### Multi-channel is per-channel sub-blocks, not the MS IMA interleave

MS IMA ADPCM WAV puts all the channel headers first and then alternates 4-byte
groups between channels. Wwise does not. A block divides into `channels`
**independent sub-blocks** of `blockAlign / channels` bytes, each with its own
header followed by that one channel's nibbles run contiguously:

```
[ch0 hdr][ch0 nibbles ...][ch1 hdr][ch1 nibbles ...]
```

**Mono cannot tell the two apart** — it is the same bytes either way — so the
mistake survives 3,857 of the 4,602 files and only shows up on the 381 stereo
ones, where each channel is decoded out of the other channel's data. Measured on
`MX_KotK_Bod_01`:

| layout | ch0 ratio | ch1 ratio |
| --- | --- | --- |
| MS IMA 4-byte groups | 29.8 | 145.9 |
| nibble-interleaved | 21.4 | ~21 |
| **per-channel sub-blocks** | **1.06** | **1.02** |

Stereo is 35 of 35 King of the Kill music files and 182 weapon files, so this is
not an edge case.

### Verification

`verify-wem-decode.js` runs two checks, because neither covers both unknowns.

**Against ffmpeg, exactly.** Because each channel is an independent sub-block,
one channel's sub-blocks concatenated **are** a standard mono MS IMA ADPCM
stream. So a `fmt ` chunk is written in front of them — not one audio byte
altered — and ffmpeg's own `adpcm_ima_wav` decodes it. Any difference is a
difference between the two decoders and nothing else. It also verifies the
interleave indirectly but strictly: a wrong sub-block split would hand ffmpeg a
mixture of two channels and could not match.

**The seam ratio**, which needs no reference at all, and which is the only thing
that can settle the header question — ffmpeg cannot, because asking it to decode
a whole Wwise stereo file asks for a layout it does not have.

Current state, 400 files sampled across the corpus (340 mono, 57 stereo, 1
four-channel):

```
1. vs ffmpeg    : 398 / 398 sample-exact, worst abs diff 0
2. seam ratio   : 386 / 386 under 1.6, worst 1.500
   geometry     : 398 / 398 agree with nAvgBytesPerSec
```

Twelve files are too quiet to measure a ratio on and are reported as skipped
rather than passed. `FS_RUN_CONCRETE_04` is the worked case: mostly digital
silence between transients, so its median step is **1** — the smallest non-zero
value there is — and a seam of 2 reads as a ratio of exactly 2.0 while the file
is byte-identical to ffmpeg's decode. Hence the amplitude floor.

**A single differing sample is a decoder bug, not a tolerance to widen.**

---

## The event graph

`Main.bnk` holds the entire hierarchy and every other bank is pure media, so one
bank answers "what does `UI_KotK_Select` play". Its 14,535 objects consume the
HIRC section **to the byte**, which is the check that the table is being stepped
correctly — a wrong stride desynchronises within a few objects.

Only what can be independently validated is read:

| parsed | result |
| --- | --- |
| Events | 885 of 885, every action id resolving to an Action |
| Actions | 1,089 of 1,099 targets resolve; the 10 that do not are state/switch groups |
| Sounds | 10,044 of 10,099 source ids are real media |

The 55 that are not are **source plugins** — 50 Wwise Silence, 5 CrankcaseAudio
REV — which generate their audio rather than referencing a file, so looking for
media is a category error. One consequence is worth recording: **`Play_Loading_Music`
plays Wwise Silence.** It is genuinely stubbed out in this build, not a file we
failed to find, and its `inMemorySize` of 0 corroborates it.

**Children are found by scanning, not by walking.** A container's child list
sits behind `NodeBaseParams`, whose positioning, aux and state blocks are exactly
the part that moved between Wwise versions — so walking it means guessing, and a
guess one byte out yields a plausible list of wrong ids. Instead every offset is
tested for "a count followed by that many ids of playable nodes in this bank".

The scan is only worth trusting because it can be checked globally, and it
checks out: of 10,099 Sounds, **10,089 get exactly one parent and none get two.**
A scan finding spurious lists would show up immediately as sounds owned by
several containers.

**Restricting children to playable node types is what made it correct, and the
looser version was demonstrably wrong.** `NodeBaseParams` carries an
`OverrideBusId` right after a field that often reads as 1, so "a count of 1
followed by one valid id" matched it — and the id was a **bus**. On
`Play_M4_Shoot` that false candidate sits at payload offset 32 and the real
child list at 55, so the M4, the shotgun, the M9, the .308 and the R51 all
resolved to no audio at all while every other gun worked. A bus is not a
playable node; saying so removes the whole class of false positive.

### Wwise's name hash, and reading it backwards

Event ids are **FNV-1 32-bit over the lowercased name**, verified against all
966 names in `SoundbanksInfo.xml` — every one hashes to the id the file states.
That makes it usable in reverse, which is how the buses got their names back:
they are stored as bare hashes with no string table, so candidate names are
hashed and matched. **11 of 22 recovered**, and these are the game's own
groupings rather than ones invented here:

`Master Audio Bus`, `Master Secondary Bus`, `Music`, `UI`, `Ambience`,
`Vehicles`, `Zombie`, `Explosions`, `Reverb`, `Breathing`, `Reactions`.

---

## A GUNSHOT IS FIVE SOUNDS, AND FLATTENING IT IS AUDIBLE

This is the finding that most shapes the runtime.

H1Z1 does not author a gunshot as a sound. `WPN_AK47_Shoot` is a switch of two
branches, each a **layer** of six elements, most with five recorded takes:

```
switch (1st / 3rd person)
  layer
    random x5   WPN_AK47_SHOOT_CLOSE_EXT     the near report
    random x5   WPN_AK47_DIST_SHOOT          the distant tail
    random x5   WPN_AK47_SHOOT_MECH          the bolt
    switch      WPN_AK47_SHOOT_REFLECT_INT   interior reflection
    random x1   WPN_AK47_SHOOT_LOW           the low thump
    random x8   WPN_.223_SHELL_CASING        the casing hitting the ground
```

Flatten that to 51 alternatives and pick one and most shots play **only the
ejected shell casing**. So `flattenLayers` honours three rules — a `layer`
contributes every child, a `random` contributes one layer of alternatives, and a
`switch` descends into one branch and applies the rules to it — and
`SoundEvent` carries layers rather than a clip list.

Footsteps have the same shape one level up: `Play_Run_Concrete` is a switch of
four branches by footwear (boots, boots, **BARE**, **SILENT**), each an inner
switch, each ending in fifteen takes. The switch parameter itself is unreadable
— it lives behind `NodeBaseParams` — so branch 0 is taken and `branchLabels`
reports what the alternatives were, derived from the filename tokens unique to
each branch.

Some switches reserve their first slot for a state that plays nothing;
`Play_RX_Breathing_Slow` is one, and taking branch 0 literally made a six-clip
event resolve to silence. The flattener falls through to the first branch that
holds media.

---

## The footstep matrix is the game's own

Four gaits over ten surfaces, and that list is **not a design choice** — it is
what the corpus contains, checked over the 1,213 files in `Player.bnk`:

```
Play_{Walk,Run,Jump,Land}_{Concrete, Dirt, Grass, Wood, Metal,
                           Metal_Grate, Metal_Hollow, Water,
                           Chain_Link, Barbed_Wire}
```

There are **no snow, gravel, sand or carpet footsteps**, so a surface table must
fold those into one of the ten rather than invent an eleventh.
`Player_FS_*_Water_Shallow` is a separate authored set — wading, against
standing in it.

**Sprint uses the run set.** H1Z1 recorded three gaits of footstep, not four, so
a sprint step is a run step at a shorter interval. The source's own arrangement,
not a shortcut.

### Surface detection is a heuristic, and it is labelled as one

The imported world carries no surface data. ForgeLight's `.adr` declares
textures and collision, not a material type, and nothing in the conversion
invents one — so unlike the coordinate conversion or the vertex layout, there is
no measured answer to recover.

Three sources in strict order:

1. **A `SurfaceTag` component.** Explicit, authored, always right. It exists so a
   wrong guess is a one-component fix rather than a reason to widen a pattern and
   break twenty other props.
2. **Terrain.** Better than a guess: the tile's own eco layers are named
   (`z2_asphalt`, `z2_grass_field`, `z2_river`) and those names come from the
   source data. Sampled 1×1 at the footfall — `GetAlphamaps` allocates what it
   returns and these terrains are 2048² over 23 layers, which is 385 MB for a
   whole map.
3. **The object's name**, matched against `SurfaceTable.PropRules`. A guess with
   a stated basis: the corpus follows its naming convention closely across 789
   model types. **Order matters** — `metal_grate` must precede `metal`, or every
   grate in the map reads as sheet metal.

### Steps come from distance, not a timer

A timer detaches the cadence from the speed, so a decelerating player keeps
stepping at the sprint rate. Animation events would be exact but would couple
footsteps to clips generated from the MRN decode and put the matrix inside the
animation layer's rebuild.

A stride is a fixed length, so a step every `stride` metres scales with speed for
free and stays right through acceleration. The stride numbers are **taste**, set
against the measured gait speeds in `docs/movement-model.md` — sprint 4.75 m/s
over a 2.05 m stride is 2.3 steps a second — and are marked as such.

The remainder is carried rather than zeroed: at a frame rate low enough that one
frame covers more than a stride, zeroing loses steps, so the cadence would thin
out exactly when the frame rate drops. That reads as the audio breaking under
load.

### Landing must latch the fall speed

By the time `Grounded` goes true the vertical velocity has already been zeroed by
the ground contact, so reading it then always gives roughly nothing and every
landing sounds like stepping off a kerb. The fall speed is latched while still
airborne.

Volume rises with the drop; **pitch does not**. These are recorded impacts, and
pitching one down to suggest weight makes it sound like a different, larger
object rather than the same one landing harder.

---

## Runtime shape

**Nothing existing was modified.** Every component reads state that is already
public for the HUD and the animation layer.

`WeaponAudio` watches `PlayerWeapon.ShotCount`, which is already the animation
layer's edge source and is incremented inside `DrawShot` — the one point both
firing paths run through, the owner's predicted shot and the observers'
broadcast. So audio fires for exactly the shots that were drawn, on every peer,
with the muzzle flash's timing. CLAUDE.md's reason for it being a counter rather
than a bool applies unchanged: at 500 rpm a bool would have to be cleared inside
a window shorter than one frame at low frame rates, so shots would go silent
precisely when the frame rate is worst.

`PlayerBodyAudio` reads `StaminaFraction`, which is **predicted** — stamina gates
sprinting, so it is part of the simulation the owner runs and the server
reconciles. The breath therefore changes on the frame sprinting actually becomes
impossible. Health is the opposite: a plain SyncVar, so `HealthChanged` is the
right and only edge for pain and death.

### A dedicated server must not make a sound, and must not cost anything

`AudioDirector.Enabled` is false until something can hear, and every entry point
returns immediately. Callers do **not** check — a footstep component on a
server-side player just calls `Play` and nothing happens. A rule enforced at one
choke point cannot be forgotten at the twentieth call site. A headless run never
builds the voice pool, so it never allocates the sixty AudioSources either.

**`Enabled` is not latched at Awake, and that is the whole reason it is a
property.** The listener does not exist yet when the director wakes: in the game
scene it arrives on the player's own camera, which `PlayerCameraRig` spawns from
a prefab seconds after Fish-Net connects. Deciding once at Awake answers "no
listener" and stays there forever — a game that is permanently, silently mute
with nothing in the log at all. The pool is built by a slow poll instead, which
is also what makes `AudioRigBootstrap` safe: it must **not** gate on `Enabled`,
because it is the thing that creates the listener the director is waiting for,
and gating deadlocks the two.

### A pooled voice is never parented to what it follows

Parenting the pooled object to the emitter is the obvious way to make a sound
track it, and it permanently destroys the pool: when a player dies mid-gunshot
Unity destroys their children with them, and every voice attached at that moment
goes too. The pool shrinks over a match until the game falls silent, which reads
as a memory or mixer problem rather than an object-lifetime one. Voices hold a
transform reference and are moved in `LateUpdate` — sixty transform reads a
frame, against a pool that erodes.

### The listener is the cull-distance bug, in audio

CLAUDE.md records that `ZonePropTuning`'s entire output went to a camera that
stops rendering the moment you press Play: `PlayerCameraRig` disables the
scene's Main Camera and hands over to the player's own, spawned from a prefab.

An `AudioListener` has exactly that shape and a worse symptom — every 3D sound
mixed from a point that is no longer where the player is, usually the world
origin, so footsteps and gunfire arrive at a plausible volume from entirely the
wrong direction. It sounds like broken spatialisation rather than a dead camera.
`AudioRigBootstrap` therefore polls for the camera that is actually rendering
and moves the listener onto it.

### Voices are pooled and the pool is the budget

Unity's own voice limit is a cliff: past it, sounds are dropped by its internal
priority with no way to reason about which. The pool is smaller than that limit
so the eviction rule is ours — **the quietest audible voice is stolen**, which is
by definition the one whose loss is hardest to hear and is usually a distant tail
rather than the shot in front of the player. Stealing the oldest, the other
obvious rule, cuts off exactly the long prominent sounds a gunfight is made of.

Layers of one event share a **single pitch draw**. Drawing per layer detunes the
near report against its own distant tail, which reads as a chorus rather than as
variation.

### There is no AudioMixer asset, deliberately

A `.mixer` cannot be authored from script — Unity exposes no public API for
creating mixer groups, and the internal one would have to be reached by
reflection. This project's rules are that generated content is built by an
idempotent script and that asset YAML is never hand-written, so a mixer would be
a manual step nothing could re-create.

So the buses are arithmetic: a linear gain per bus, multiplied in when a voice
starts, persisted through `PlayerPrefs`. That gives the sliders, the persistence
and the grouping, and gives up effects and ducking. `AudioDirector` takes an
optional `AudioMixerGroup` per bus if one is ever added — and applies **either**
the group **or** the arithmetic gain, never both, since a mixer already carries
its own group volume.

---

## The ids are strings, so they get audited

`Noth1z1 > Audio > Audit Sound Ids` → `reports/audio-audit.json`.

`weapon.ak47.reload_mid` is composed at runtime from the equipped weapon's asset
name; `footstep.run.metal_grate` from a gait and a surface. Neither is checked by
the compiler, so a gap between what the code composes and what `audio-map.json`
defines is invisible until somebody picks up that gun on that surface — and it
presents as one warning in the log and silence.

So the cross product is enumerated at edit time against the same rules the
runtime uses, with the weapon keys read from `WeaponCatalogue` rather than typed
out again. **It found 46 gaps on its first run**, including every `equip` and the
whole M9 and R51 reload set.

Three findings came out of closing them:

- **Handling sounds are authored per FAMILY, not per gun.** The media behind
  `Play_M4_Equip` is literally `WPN_ASSAULT_RIFLE_EQUIP`, and behind
  `Play_1911_Equip` is `WPN_PISTOL_EQUIP`. Sharing them across the two rifles and
  the three pistols is the source's own arrangement, not a substitution — only
  the report is recorded per gun. The .308's reload is the other shape: four
  separate bolt and magazine sounds, aliased onto the generic three phases in
  order (magazine out, magazine in, bolt forward).
- **The audit has to mirror the branch the code takes.** Asking every weapon for
  the full action set reported 24 gaps that cannot happen: `reload_shell` and
  `pump` are only composed where `ReloadsOneAtATime` is set, which is the shotgun
  alone. An audit that cries wolf on two thirds of its findings is one nobody
  reads.
- **`KnownAbsent` records what was never recorded, with the reason**, and warns
  if one of them later appears in the bank so the excuse list cannot rot.

It also exposed a real defect: `WeaponAudio` built an `_unequipId` and never used
it. Most guns have no unequip of their own — only the 1911 — so the fix is
`PlayAttachedFirst`, which tries the specific id and falls back to
`weapon.generic.unequip` **without warning**, because a deliberate fallback is not
a mistake and warning at it trains the reader to ignore the warnings that matter.

Current state: **217 sounds, 153 ids asked for, 0 missing, 0 empty**, 7 covered
by the unequip fallback, and 3 absent in the source with a stated reason — the
bow's dry-fire (an empty bow makes no sound to record) and the mid and end of its
0.6 s draw.

## The importer runs in three passes, and the split is not optional

`AssetDatabase.StartAssetEditing` **defers** every import to the matching
`StopAssetEditing`, so inside that block an asset just written to disk does not
exist in the database yet — and `AssetImporter.GetAtPath` returns **null** for it.

Applying the compression settings in the same pass as the copy therefore silently
applies nothing. The first run reported 1,155 files that "did not import as
audio" while cheerfully writing 404 MB of correctly copied, entirely
unconfigured WAV: right bytes, right folders, right `SoundEvent` assets, and not
one clip set to Vorbis, streaming or mono.

It is the failure shape this repo keeps meeting — everything reports success and
the setting never reaches the asset — so the phases are now separated by what
each one *needs*: copy (no database), configure (needs the assets to exist), then
build the assets that reference them (needs the final clips). Verified by reading
the `.meta` back: music is `loadType: 2` (Streaming) with `loadInBackground: 1`,
footsteps are `forceToMono: 1` at quality 0.6, weapons stereo at 0.8.

## What is not wired yet

- **Hit markers have no call site.** The five `UI_Hit_*` sounds are imported and
  `HudAudio.PlayHitMarker(headshot, armoured)` is ready, but the server decides a
  hit inside `PlayerWeapon.ResolveHits` and there is no message back to the
  shooter. That needs a `TargetRpc`, which is a real change to the netcode's
  shape rather than an additive component, so it is left out rather than smuggled
  in.

  They are **2D** by design, and that is not a shortcut: these live in H1Z1's UI
  bank, not its weapon or impact banks. A hit marker is feedback to the shooter,
  played in their head. Positioning it would put the confirmation of a 300-metre
  shot 300 metres away, where it is inaudible — the exact failure a hit marker
  exists to prevent.

- **Inventory actions beyond open/close.** `UI_KotK_Inventory_Equip`, `_Drop`,
  `_Use`, `_Delete`, `_Shred` and `_Right_Click` are all imported and reachable
  through `HudAudio.PlayInventory(action)`. `InventoryScreen` is display-only
  today, so there is nothing to hook them to yet.

- **Bullet impacts by surface.** The `Squibs` folder holds a large per-material
  impact set that nothing spawns yet.

- **Ambient emitters are imported but not placed.** 15 ambience sounds resolve;
  attaching them to the zone's own props is a `ZoneSpawnerWindow` change.

- **Vehicles.** 249 media are extracted, but four engine sounds are
  CrankcaseAudio REV procedural models with no PCM at all — a vehicle engine
  will need the sample-based loops instead.

- **Zombies.** 892 media across two banks, extracted and named, with no game
  system to attach them to.

- **The switch parameters are unread.** Every event's 1st/3rd-person and
  interior/exterior branches exist in the data; branch 0 is taken. Reading them
  properly means parsing `NodeBaseParams`, which is the version-fragile part
  this pipeline deliberately avoids.
