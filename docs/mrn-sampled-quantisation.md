# MRN sampled rotations — positions and rotations use different mean ranges

**Every animation clip decoded to a collapsed skeleton**, and the cause was one shared line
of arithmetic. `decodeSection` in `mrn-anim.js` used a single `dequant` helper for both
positions and rotations, and that helper built its per-channel mean out of the header's
**position** means range:

```js
mean[i] = ms.qMean[i] * anim.posMeans.scale[i] + anim.posMeans.offset[i];
```

For a rotation channel that is the wrong range, so every sampled rotation picked up the same
large constant offset.

**The fix.** Rotations dequantise their mean against the fixed tan-quarter-angle interval,
not against a range read from the file:

```js
mean = qMean[i] * (2 / 255) - 1
```

That is the whole interval the encoding needs: `|tqa| = tan(theta/4)`, so a component
reaches 1 at a 180° rotation and never exceeds it.

There is **no rotation means range in the file** to swap in. Every header field past `+0x50`
is a `u64` pointer — `numPosQSets`, `numQuatQSets`, then the pointer table — so there is
nothing between `posMeans` at `+0x38` and the counts for a second range to occupy. This was
checked on two clips independently.

## The symptom, and why it took a while

Not subtle, but it does not look like arithmetic. In the idle clip the spine, both legs and
both arms all decoded to within a couple of degrees of `(0, -0.86, 0.02, 0.50)` — a ~120°
rotation about −Y — and the skeleton collapsed into a **horizontal sheet at hip height**:
ankle at y = 0.994, head at y = 0.992, COG at 1.047.

That reads as a broken rig, a wrong hierarchy, or a coordinate-convention error, and every
one of those was suspected in turn. All of them were innocent:

- The container walk, chunk types and clip names are correct.
- The channel→bone mapping is correct (channel *k* is bone *k*−1).
- The key layouts are correct.
- The tan-quarter-angle reconstruction is correct.
- **The SwapXZ quaternion conjugation is correct.** `[-qz, -qy, -qx, qw]` is genuinely the
  right transform for a determinant −1 axis swap: for orthogonal *M*,
  `M R(a,θ) M⁻¹ = R(det(M)·M a, θ)`, and for the x↔z swap that gives exactly that
  component pattern. Two hours were spent enumerating quaternion component permutations and
  multiplication orders against an anatomy score; **none of them worked**, because the
  convention was never the problem.
- The **unchanging** (constant-channel) block is correct. Its positions give femur 0.4165 m
  and tibia 0.4625 m, and its zero point decodes to *exactly* identity.

The tell, once looked for directly, is unmistakable: **every sampled rotation was nearly the
same value.** A rest pose has a different local rotation per bone. One constant repeated
across the spine, both legs and both arms is not a pose, and it points straight at a shared
constant being added — which is what a wrong means range is.

## The diagnosis that named it, from the file's own redundancy

Worth recording as a technique, because it needs no outside information and no assumption
about what a character should look like.

A bone that does not move in one clip is stored **once**, in `UnchangingDataNSA`. The same
bone in another clip may be animated, and is then stored as sampled keys through an
entirely separate code path with its own quantisation. Those are **two independent
measurements of nearly the same quantity**.

Across twelve clips, **42 bones** appear in both roles. Comparing them:

| | before the fix | after |
| --- | --- | --- |
| spread within constant values | 44.0° | — |
| spread within sampled values | 69.5° | — |
| **constant vs sampled** | **126.3°** | **10.6°** |

The cleanest single case is `L_shoulderRoll`: stable to **0.4°** across the clips where it
is constant, **4.4°** across those where it is sampled, and yet the two disagreed by
**115.3°**. Both paths internally consistent, mutually contradictory — which localises the
fault to one of them without saying anything about anatomy. The unchanging path was then
ruled out by its own positions being anatomically exact.

The residual 10.6° is genuine pose difference between clips, not decode error.

## Three independent checks agree, and no wrong reading passes them together

**Anatomy.** Ankle-to-head comes out at **1.572 m**, ankle **0.076 m** off the ground, the
two feet level to **0.002 m**, stance width 0.336 m.

**Stance separation** — the check a wrong decode has no way to pass, because it requires
three different clips to be simultaneously plausible and *different*:

| clip | head Y | COG Y |
| --- | --- | --- |
| idle | 1.648 | 1.047 |
| walk | 1.637 | 1.040 |
| run | 1.502 | 0.935 |
| sprint | 1.473 | 0.923 |
| crouch walk | **1.102** | 0.824 |
| prone crawl | **0.253** | 0.238 |

A standing human, a crouching one, and a body lying at 25 cm. Nothing arrives at that by
accident.

**Frame-to-frame continuity** — the test the tan-quarter-angle note itself names as the one
that validates a rotation decode: **3.25°** per frame mean on the run cycle at 30 Hz, worst
27.55°. Loop closure on the run is 0.00°.

A fourth, weaker signal: the exporter's own `--validate` now reports constant-channel and
animated-channel rotation magnitudes as **79.2°** and **76.7°**. Before the fix those two
distributions disagreed.

## Precision of the constants

The fit cannot resolve them further. Scanning the centre over 110…145 and the inverse scale
over 100…160, scoring on the constant-vs-sampled disagreement, leaves the score flat from
about `(128, 1/128)` to `(129, 1/132)` — 8.85° against 9.72°, which is inside the genuine
pose-difference floor. The mean is a small correction next to the qSet range, so the data
simply does not pin it tighter.

`2/255` about `−1` is the exact, principled reading inside that region — it is the full
tan-quarter-angle interval over a byte — so it is preferred over the scan's noisy optimum.

## The patch

`mrn-anim.js`, in `decodeSection`. `dequant` takes the mean function as a **required
argument** rather than choosing one internally, so a future third kind of channel cannot
silently inherit the position range by omission — which is exactly how this bug happened.

```js
const dequant = (raw, ms, qsets, meanOf) => { ... mean[i] = meanOf(ms.qMean[i], i); ... };

const posMeanOf  = (b, i) => b * anim.posMeans.scale[i] + anim.posMeans.offset[i];
const quatMeanOf = b => quatMean(b);          // quatMean = b => b * (2/255) - 1
```

Positions pass `posMeanOf`, rotations pass `quatMeanOf`. `quatMean` is exported so a Unity
importer can assert against it.

## What this unblocks

Every clip in the container, which is 1512 of them. Immediately it made the locomotion
measurement in `docs/movement-model.md` possible — that work was blocked on it and had been
about to be abandoned in favour of guessing.

## Related

- `docs/formats/skinning-bind-pose.md` — the DME skeleton, and the `M·B·M⁻¹` conjugation
- `docs/formats/coordinate-conversion.md` — SwapXZ, and why it is not a mirror
- `docs/movement-model.md` — what was measured once the clips decoded
