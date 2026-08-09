# Audio drop-in — install

Unity-side companion to the audio decoders in the repository root. The Node
half pulls H1Z1's Wwise banks out of the `.pack` archives, decodes the media to
WAV and writes an import list; this half imports that into a Unity project and
wires it up.

Nothing here ships any audio. You extract it from your own copy.

---

## 1. Run the Node half first

From the repository root, with `FORGELIGHT_GAME` pointing at a 2017 H1Z1
install (`node doctor.js` will tell you if it does):

```bash
node extract-audio.js       # the Wwise banks out of the .pack archives
node extract-wem.js         # the media, named from SoundbanksInfo.xml
node wem2wav.js --dir "$FORGELIGHT_DATA/audio/wem" --out "$FORGELIGHT_DATA/audio/wav" --verify
node bnk-events.js          # the event graph
node build-audio-map.js     # the import list Unity reads
```

and then the decoder check, which should stay sample-exact:

```bash
node verify-wem-decode.js "$FORGELIGHT_DATA/audio/wem" --limit 400
```

What you end up with, on a full H1Z1 archive:

| output | where | what it is |
| --- | --- | --- |
| 13 Wwise banks | `$FORGELIGHT_DATA/audio/banks/` | 417 MB, pulled from the `.pack` files |
| 4,608 media | `$FORGELIGHT_DATA/audio/wem/` | named from `SoundbanksInfo.xml`, **0 unnamed** |
| 4,603 decoded | `$FORGELIGHT_DATA/audio/wav/` | 16-bit PCM, 234.5 minutes |
| the event graph | `$FORGELIGHT_DATA/audio/audio-events.json` | 885 events, 619 reaching media |
| the import list | `$FORGELIGHT_DATA/audio/audio-import.json` | 202 game sounds over 1,151 clips |

The five media that do not decode are not audio: four CrankcaseAudio REV engine
models and one convolution-reverb impulse response, all Wwise plugin data.

`NOTES.md` is the format write-up — why the decoder exists and what it caught.

---

## 2. Copy into a Unity project

```
Scripts/*.cs                   ->  Assets/Scripts/Audio/
Editor/*.cs                    ->  Assets/Editor/Audio/
../Editor/ForgeLightPaths.cs   ->  Assets/Editor/
```

`ForgeLightPaths.cs` is shared by every Editor drop-in in this folder and is
what tells the importer where your extraction output is. Copy it once.

Do **not** copy `.meta` files. There are none here; Unity generates them.

### Point Unity at the data

Either set `FORGELIGHT_DATA` before launching the Editor, or use the menu:

```
ForgeLight > Set Data Folder...
ForgeLight > Where Is My Data?      (prints what resolved, and from where)
```

---

## 3. Import

```
Noth1z1 > Audio > Import Audio                # ~389 MB of WAV into Assets/H1Z1/Audio
Noth1z1 > Audio > Install Audio Into Scenes   # rig into scenes, components onto the player prefab
```

or headless, with the Editor closed:

```
Unity.exe -batchmode -quit -projectPath <project> \
  -executeMethod Noth1z1.EditorTools.Audio.AudioSceneInstaller.InstallBatch
```

Both are re-runnable and both find what they need by component, never by name.

---

## 4. What it expects from your project

This is the part to read before you copy anything, because the runtime
components observe a player controller that is **not** in this repository. They
were written against the movement module in `../movement`, and each reads only
public state:

| component | reads | goes on |
| --- | --- | --- |
| `PlayerFootstepAudio` | `Grounded`, `VerticalVelocity`, `PlanarSpeed`, `Gait`, `Stance` | player prefab |
| `PlayerBodyAudio` | `StaminaFraction`, `Exhausted`, `PlayerResources.HealthChanged` | player prefab |
| `WeaponAudio` | `PlayerWeapon.ShotCount`, `Reloading`, `Weapon` | player prefab |
| `MenuAudio` | `MainMenuPage.ItemClicked`, `MainMenuFlow.StageChanged`, `ActionInvoked` | menu controller object |
| `HudAudio` | `InventoryScreen` active state | HUD canvas |
| `AudioDirector` / `MusicDirector` / `AudioRigBootstrap` | — | a root `AudioRig` object per scene |

**The bottom three rows are the portable ones.** `AudioDirector`, `MusicDirector`,
`AudioRigBootstrap`, `AudioBus`, `SoundBank`, `SoundEvent`, `SurfaceKind` and
`SurfaceResolver` have no dependency on any of the above and will compile in any
project. The player, weapon, menu and HUD components reference types that came
from the original game project — expect to either delete them or repoint them at
your own equivalents. They are small and the state they want is obvious from the
table.

Delete any component and its sound goes away and nothing else changes.

### Known gap: hit markers have no call site

`UI_Hit_Flesh_Body` and its four siblings import, and
`HudAudio.PlayHitMarker(headshot, armoured)` is ready, but nothing calls it.
The server decides a hit and there is no message back to the shooter saying so.
That needs a `TargetRpc` — a real change to the netcode's shape — so it was left
out rather than smuggled in. See `NOTES.md`.

---

## 5. Size

389 MB of 16-bit WAV lands in `Assets/H1Z1/Audio/`. Route it through Git LFS, or
better, do not commit it at all — it is the publisher's. Unity compresses to
Vorbis on import, so the build is far smaller; the WAV is the source of truth.

| category | MB | why |
| --- | --- | --- |
| music | 155.8 | 15 cues, minutes each, imported as **Streaming** |
| ambience | 78.6 | long loops, also Streaming |
| weapon | 45.4 | 50 sounds over layered takes |
| ui | 43.6 | 42 sounds |
| impact | 30.5 | 13 sounds |
| footstep | 22.7 | 44 sounds, ~15 takes each, forced mono |
| player | 12.5 | 23 sounds |

To import less, cut entries from `audio-map.json` in the repository root and
re-run `build-audio-map.js` — it reports the size before Unity sees any of it.
