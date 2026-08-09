# Characters — skeleton, skinning, and the bind-pose conversion

## The skeleton is in the DME, not in the `.mrn`

What `parse-dme.js` used to report as trailing bytes is a complete bind-pose skeleton, and
it is the whole difference between a character model and a prop. The block runs to EOF
after the draw-call table:

```
uint32  paletteCount P
P x     uint16 boneId, uint16 localIndex
uint32  boneCount B
B x     float32[12]  inverse bind matrix, 3x4 column-major
B x     float32[6]   per-bone AABB, min then max, bone-local
(B+1) x uint32       Jenkins hashes — one per bone, then one trailing
```

so the block is exactly `12 + 4P + 76B` bytes. That identity is checked on every parse
rather than trusted. Static props emit it with both counts zero, which is the 12 bytes they
were previously short of exact — **every DME now consumes to the byte**, characters and
props alike.

## Skinning is 8 extra bytes on stream 0

Stream 0 widens from 12 B to 20 B: position `float32[3]`, then 4 B of weights, then 4 B of
bone indices. Weights are `uint8` normalised to **255, not 1.0** — every vertex in every
model tested sums to exactly 255, which is what `findSkin` uses to locate the lane. Stream
1 is untouched, so the existing UV, normal and texture path carries over with no changes.

`CharacterVertColor` declares this as `BlendWeight0` (`ubyte4n`) at stream 0 offset 12 and
`BlendIndices0` (`D3dcolor`) at stream 0 offset 16 — exactly the pair the coverage test
below located by measurement. The declaration and the scanner agree on 493 meshes and
disagree on none. See [dme-vertex-layout.md](dme-vertex-layout.md).

## Per-vertex bone indices are mesh-local; the draw call is the map

Its `[boneStart, boneStart+boneCount)` window into the palette holds exactly the records
that mesh uses, and the record whose `localIndex` matches carries the skeleton `boneId`.

The index lane is identified by requiring it to **cover** that window exactly, not merely
to fall inside it — an all-zero lane is "inside" any window containing index 0, and stream
1 offset 16 is exactly that, so a containment test finds two candidates and calls the
layout ambiguous. (That lane is `Color0`, not spare bytes — see the vertex-layout note.)

## The bind matrices are absolute inverse-bind and column-major

Both measured: transform a vertex by its dominant bone's matrix and the result must sit a
limb radius from the bone origin. Column-major gives a median of **0.075 m**; row-major
gives **1.106 m** on a mesh whose diagonal is 2.296 m. Reading them row-major still yields
an orthonormal matrix that looks like a rotation, which is why this is stated rather than
left to be inferred.

## The conversion to Unity is the conjugation `M·B·M⁻¹` — measured, not derived

`verify-skin.js` scores four readings against two independent criteria over four rigs:

| reading | locality vs best | det(3×3) | verdict |
| --- | --- | --- | --- |
| `none` | 2.85× / 22.69× / 1.01× / 6.79× | +1.000 | wrong basis |
| `post` (`B·M⁻¹`) | 1.00× | −1.000 | improper |
| `pre` (`M·B`) | 2.85× / 22.69× / 1.01× / 6.79× | −1.000 | both |
| **`conjugate`** | **1.00×** | **+1.000** | **passes** |

Neither criterion decides it alone. Locality cannot separate `post` from `conjugate` — the
basis is orthogonal, so the two score *identically* — and the determinant cannot separate
`conjugate` from `none`. Only the intersection is a single reading.

The discarded `post` is the dangerous one: it renders a correct bind pose and fails only
when something tries to pose a bone, because a `det = −1` bindpose is not the inverse of
any Transform.

Locality is scored as a **ratio against the best reading, never against a fixed distance**.
An upright human is thin in both axes the swap touches and tall in the one it does not, so
the unconverted reading still scores a plausible-looking 0.210 m; the head is nearly a tie
at 1.01× because a head is close to spherical. The FPArms (22.69×) and the deer (6.79×) are
what carry that criterion, which is why it is applied across several rigs.

Corroborated from data neither criterion reads: **25,982 of 25,982** weighted vertices
across all four rigs land inside their own bone's stored AABB under the raw bind matrix —
which is what establishes those boxes, and hence the matrices, as bone-local.

The transform itself is [coordinate-conversion.md](coordinate-conversion.md).

## Weights are sorted heaviest-first on import

Not cosmetic: `QualitySettings.skinWeights` caps how many influences are evaluated and
keeps the *first* entries, so on any setting below four bones, unsorted weights discard
whichever influences happened to be stored last rather than the smallest. The DME's own
order is not sorted.

## Skinning travels in a `.skin` sidecar, not in the `.obj`

OBJ has no vertex attribute for a bone weight. The sidecar (`skin-file.js`) is keyed by
position in the `.obj`'s vertex list, which is why `ReadObj` returns `SourceIndices` — it
welds on (position, texcoord), so its output order is not the source order.

glTF would carry all of this natively and was rejected deliberately: it needs a manifest
change, and it would put a second undocumented axis convention between the DME and the
mesh, which is the exact thing the hand-written OBJ reader exists to avoid.

Bind matrices are written to the sidecar in **source space**, unconverted. The handedness
conversion happens on the Unity side in `ZoneCoordinateTransform`, in one place, so
changing the setting re-imports rather than re-converts.

## The DME carries no bone hierarchy — the `.mrn` does

Every byte of the DME is accounted for and none of it is a parent index. Parents live in
the `.mrn` the `.adr`'s `<AnimationNetwork>` names, an undocumented Morpheme memory image,
partly decoded by `mrn-rig.js`, `mrn-anim.js`, `mrn-export-clip.js` in this repository.

A bind pose needs no parents — each bone's world matrix is just the inverse of its bind
matrix — so characters rendered and deformed correctly before this and simply could not be
posed.

The offsets it yields are worth stating because they are counter-intuitive: **bone-to-bone
offsets run along the parent's local X, not along world up**, even for the spine.
`spineMiddle` is `(0.127, 0, 0)`, `neck` `(0.232, 0, 0)`, `head` `(0.105, 0, 0)`, `L_knee`
`(0.417, 0, -0.005)`. An earlier reading claimed the spine offsets were 96% along Y;
measurement put that at 5.9% — the test was reading a bone-local axis and calling it world
up.

`bone-hierarchy.js` is **not** the source of the hierarchy and does not produce a shippable
one. It infers parents from co-weighting as an oracle for checking a hierarchy recovered
from elsewhere, and its header is an honest account of where inference fails — helper bones
such as `L_shoulderRoll` co-weight with both neighbours and make the tree thread the limb
through them.

Rigs are shared byte-for-byte between meshes that use them: 129 bones for the survivor body
and first-person arms (identical hashes *and* identical matrices), 80 for a head, 59 for
the deer. 63 of the head's 80 also appear in the body rig.

## Every bone can be named: the hash is Jenkins over the bone name UPPERCASED

`ThirdPersonMalePhysicsX64.mrn` carries a NUL-terminated table of 129 bone names at
`0x1dc22bf..0x1dc2890` in rig order, `worldRoot` to `camera`. Hashing them as-is matches
**1 of 130**; uppercased matches **129**, the 130th slot being `0xCD` filler — which is the
trailing hash the block layout above already accounts for. `COG` matched before only
because it is already uppercase, and that lone coincidence read as a dead end for a while.

That index is also what fixes the hash alignment: read as `hashes[i] = bone i` it names a
bone whose bounds are a populated pelvis-sized box, while a leading-extra reading names
bone 2, whose bounds are the empty sentinel.

The names settle things inference could not — `L_shoulderRoll` and `R_shoulderRoll` are the
twist bones that corrupt a co-weighting tree; the unweighted bones are `hat`, `glasses`,
`L_weapon`, `backpackUpper` and the like, equipment anchors that deform nothing; and the
five three-joint finger chains are `thumbA/B/C` through `pinkyA/B/C`.

## Animation clips decode from the `.mrn` too

`mrn-anim.js` walks the container and should read any of the 35 `.mrn` files in the corpus,
though it is verified against `ThirdPersonMalePhysicsX64.mrn` only; `mrn-rig.js` is offsets
into that one file specifically and needs its equivalents located before it reads another.

`mrn-export-clip.js` emits one clip as JSON — per-bone local TRS tracks, Unity convention,
rig bone names, resolved parent indices — to `$FORGELIGHT_DATA/anims`, so the Unity side is
a loop over `AnimationClip.SetCurve`. It deliberately does **not** write a `.anim`: Unity
YAML is off-limits by project rule.

```
node mrn-anim.js <file.mrn> --clips              # clip names and durations
node mrn-export-clip.js <file.mrn> --find run    # matching clips
node mrn-export-clip.js <file.mrn> --clip <n> [--out <dir>] [--validate]
```

Two structural points. A clip stores only channels that move — 116 of 130 positions and 97
of 130 rotations sit in one `UnchangingDataNSA` block whose pointers are struct-relative,
not chunk-relative like the rest of the file. And **channel k is rig bone k−1**, measured
over 1494 clips, so channel 0 has no bone and is dropped.

## Per-submesh materials

The `.adr` resolves the older per-submesh material gap for characters, where it actually
bites: its `TextureAliases` carry `materialIndex`, mapping textures to Head vs Body on a
2-mesh/2-material model.
