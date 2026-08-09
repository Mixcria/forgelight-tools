# Movement model — measured against H1Z1's own animation

What H1Z1's locomotion actually is, measured from the shipped game data rather than
guessed, plus an explicit list of what could **not** be measured and therefore had to be
chosen. Read this before changing a number in `MovementTuning`.

The short version: the **structure** is measured and should be treated as evidence. The
**absolute speed scale** is measured but contradicted by one external source, so it sits
behind a single knob. The **direction penalties, stamina rates and jump** are not in the
shipped data at all and are conventional choices.

## Where the numbers do not come from

Player movement speeds are **not in the client archive**. This was established rather than
assumed, and it is worth recording so nobody repeats the search:

- All **378** datasheets (`.txt` / `.lst`) were extracted from the 2017 archive at
  `C:\h2z2\Resources\Assets` and swept for movement-shaped column names.
- `MoveInfo.txt` is the obvious candidate — it is where PlanetSide 2 keeps character
  movement — and in H1Z1 it holds **34 rows that are all vehicles**: `MAX_FORWARD` 85 to
  105, `MAX_REVERSE` and `MAX_STRAFE` zero on every ground vehicle row. `Vehicles.txt`
  maps to it through `VehicleMoveInfoMappings.txt`.
- Nothing else in the corpus carries a player speed. H1Z1's are server-side, which is
  consistent with this project's own server-authoritative design.

So the animation is the best available source. That is why `SpeedScale` exists.

## The method: measuring speed off the feet

None of the locomotion clips carry root motion — `trajectory` position is **constant** in
all twelve clips checked. The capsule is moved by code and the cycle plays in place, so
each cycle was authored against an intended ground speed. A planted foot only avoids
visibly skating if

```
character speed  ==  -(rate the planted foot retreats in rig space)
```

so the foot track *measures* the speed the animator built for.

**Which frames count.** A first pass took every frame where the ankle sat in the bottom
fifth of its vertical range and used the median. It reported run at 2.0 m/s against a
visible plateau at 4.1, and split left foot against right by 2.24 m/s — because the window
swept in heel strike and toe-off, where the foot is pivoting rather than planted.

The physical definition is narrower: at **mid-stance** the foot is flat and genuinely
stationary on the ground, and only then does its body-frame velocity equal −V. So a frame
counts when the **ball** of the foot (the contact patch, not the ankle, which keeps moving
while the foot rolls beneath it) is both

- low in its own vertical range, and
- not rising or falling — flat, not rolling.

That second test is what the first pass lacked.

**Controls, because a plausible number is not a correct one.** Idle measures **0.01 m/s**;
an estimator that reports speed for a standing clip is measuring noise. The left and right
feet are independent measurements, so their split bounds the error.

## Measured speeds

| state | clip | cycle | m/s | confidence |
| --- | --- | --- | --- | --- |
| sprint forward | `Male_Empty_SprintNorthPassive_Full` | 0.500s | **4.75** | **best** — L/R agree to 0.01 |
| run forward | `Male_Empty_RunNorthPassive_Full` | 0.667s | ~**4.0** | weakest — see below |
| walk forward | `Male_Empty_WalkNorthPassive` | 1.067s | **1.04** | good, 15 frames |
| crouch | `Male_Empty_CrouchWalkNorthActive_Full` | 1.067s | **1.26** | good, 15 frames |
| prone crawl | `Male_Prone_Empty_Passive_Crawl_North` | 1.000s | **0.73** | good |
| idle (control) | `Male_Empty_IdlePassive` | 2.667s | **0.01** | passes |

**Run is the weak one.** A 0.667s cycle at 30Hz is 21 frames with two flight phases, so
very few frames have a genuinely flat planted foot, and the two feet disagreed here where
they agreed elsewhere. Treat 4.0 as good to about ±0.5.

**Crouch measures faster than the standing walk**, which reads as wrong and is what the
data says: the crouch cycle covers more ground in the same 1.067s. H1Z1's crouch is a
usable travel stance, not a crawl.

## Measured stance heights

Head height on frame 0, which is how the capsule heights were chosen:

| stance | head Y | COG Y | capsule height used |
| --- | --- | --- | --- |
| standing | 1.648 m | 1.047 m | 1.80 |
| crouching | 1.102 m | 0.824 m | 1.25 |
| prone | 0.253 m | 0.238 m | 0.50 |

These three separating cleanly is also the strongest evidence that the animation decode is
correct — see `docs/formats/mrn-sampled-quantisation.md`.

**Stance transition time is measured once:**
`Male_Prone_Empty_Passive_To_StandIdle_Passive` runs **1.000s**, which is
`StanceTraverseSeconds`. Shorter changes are derived from it at a constant rate rather than
being separately invented, so standing↔crouching comes out at 0.42s and crouching↔prone at
0.58s.

## Measured structure — the rules, not the numbers

These come from what the container does and does not contain, over all **1512** clips of
`ThirdPersonMalePhysicsX64.mrn`, and they are the most reliable findings here because they
do not depend on any measurement at all.

- **Three gaits, and the default is RUN.** The shipped `InputProfile_Default.xml` binds
  `Sprint` and `ToggleWalk` as separate actions, so walking is a modifier *off* the
  default and sprinting is a third state above it. The old code had two speeds with walk
  as the default, which was the wrong shape.
- **Sprint is forward-only.** There is a `SprintNorth` clip for every weapon and stance
  combination and **no sprint clip for any other direction anywhere**. A game with
  sideways sprinting animates it.
- **Crouch and prone have one speed each.** Crouch ships `CrouchWalk`, `CrouchStrafe` and
  `CrouchBackPedal` and no crouch-run or crouch-sprint. Prone ships `Crawl` in eight
  directions and nothing else. So the gait keys do nothing outside standing.
- **Jump is standing-only.** There is no crouch-jump or prone-jump clip. Jumping from a
  lower stance is therefore spent standing up instead.
- **Stamina exists.** `Male_Empty_Additive_IdleStamina` and `Male_Empty_IdleExhausted` are
  both in the container, and a game without exhaustion does not animate being exhausted.
- **Eight directions per stance**, plus turn-in-place at 90° (1.000s) and 180° (1.333s),
  and `Passive` / `Active` variants throughout for weapon-lowered against weapon-raised.

### Key bindings, from the shipped profile

| key | action |
| --- | --- |
| Space | Jump |
| Ctrl | Crouch — a **hold** |
| C | CrouchToggle |
| Z | ProneToggle |
| Shift | Sprint |
| *(unbound)* | ToggleWalk |

Crouch really is bound twice, as a hold and a separate toggle, and both are honoured.
`ToggleWalk` really does ship with an empty `<Trigger></Trigger>` — H1Z1 gave the slow walk
no default key — so **Left Alt is this project's choice**, and the one binding that is not
the original's.

## What is NOT measured

Everything in this section is a conventional choice with a number attached. Changing any of
it costs nothing in fidelity, because there was no fidelity to begin with.

- **The direction scalars.** `StrafeScale` 0.9 and `BackScale` 0.7. The animation cannot
  supply these: `Male_Empty_WalkEastPassive` measures 1.05 m/s against the forward walk's
  1.04, so the directional clips are all authored at essentially one speed and whatever
  penalty H1Z1 applied lived in server code. **`BackScale` is the one most worth arguing
  about** — it decides whether retreating from a fight works.
- **Every stamina number.** That the system exists is measured; the drain, regen, delay,
  jump cost and recovery fraction are all invented.
- **The jump.** `JumpSpeed` 5.0 against gravity −20 gives a 0.5s airtime and a 0.63m apex.
  The airborne clip `Male_Empty_Stand_JumpRunL_ActiveMiddle` runs 0.733s and is a one-shot
  rather than a cycle (17.3° of loop closure against 0.00 for the run), but it almost
  certainly includes blend-in and blend-out, so it **bounds** the airtime from above rather
  than giving it.
- **Acceleration** 30 and **AirControl** 0.35. Note the previous default of 1000 was above
  the instant-snap threshold, i.e. no acceleration at all; that existed to be bit-identical
  to a pre-prediction version and is not how H1Z1 feels.
- **The sprint arc.** That sprint is forward-only is measured; the 45° width is chosen so
  that W+A can sprint diagonally.

## The absolute scale is unresolved

The animation says sprint is **4.75 m/s**. The only public measurement taken from the
running game — timing a traversal between map grid lines, where a `/loc` unit is a metre —
puts sustained running at **5.4 to 6.9 m/s** depending on footwear
([h1z1science](http://h1z1science.blogspot.com/2015/06/running-speed-in-h1z1.html)).

Those are not the same number, and the gap is **not resolvable from the shipped files**:
the animation system may well have been playing these cycles time-scaled, in which case the
authored speed is a reference rather than the speed a player moved at. It is also possible
the community figure is sprint-with-footwear-bonus against our unmodified sprint.

`SpeedScale` is the single knob for this. **1.0** ships the measured animation speeds, which
are at least mutually consistent because they come from one source; **about 1.3** puts sprint
on the community figure. Everything else keeps its measured ratio either way.

**How to settle it:** in a running client, `/loc` at a start point, hold one gait in a
straight line for ~20 seconds, `/loc` again, and divide. Repeat per gait. That is a direct
measurement of the thing in question and would replace this whole section.

## A capsule is never shorter than it is wide

**Going prone dropped players through the map**, and the cause is worth keeping because it
will recur for any stance shorter than the capsule is wide.

A Unity capsule's true vertical extent is `max(height, 2 · radius)`. Below twice the radius
it stops being a capsule and is a **sphere of that radius**, and the height field stops
meaning anything. Prone is deliberately in that region — 0.50 m tall — so against the
original 0.35 m radius its real extent was 0.70 m, not 0.50 m.

`VolumeForHeight` positions a stance by assuming its base sits at `centre - height/2`, so
for prone that was wrong by `radius - height/2` = **10 cm**. The prone capsule's bottom sat
10 cm *below* the standing capsule's feet, so going prone drove the volume a tenth of a
metre into the ground:

| stance | h | r | assumed base | true base |
| --- | --- | --- | --- | --- |
| standing | 1.80 | 0.30 | −0.90 | −0.90 |
| crouching | 1.25 | 0.30 | −0.90 | −0.90 |
| prone (before) | 0.50 | 0.35 | −0.65 | **−1.00** |
| prone (after) | 0.50 | 0.25 | −0.90 | −0.90 |

10 cm is deeper than `CapsuleMovementCollider`'s 8 cm back-off, so the ground contact came
back at distance zero, was discarded as a deep embed, and gravity did the rest. It is the
same compounding failure the back-off exists to cure, reached from the other side by handing
it a capsule that was **already inside the floor before the first sweep**.

The fix removes the degenerate case rather than compensating for it: `RadiusFor(height)`
caps the radius at half the height, so `2r ≤ h` always holds, the true extent *is* the
height, and the offset arithmetic is exact at every stance. Prone lands on a 0.25 m radius,
which is about right for a body lying down.

**The tests agreed with the bug, and that is the more useful lesson.** The stub world in
`MovementSelfCheck` computed its bounds as `centre ± height/2` — the same wrong model as the
code under test — so a prone player on flat ground passed happily while the real collider
sank. A hand-written world is a *second implementation of the geometry*, and a test only
checks what its stub does not also get wrong. It now uses `max(height/2, radius)`, and with
that correction it reproduces the fault exactly.

Three checks were added that do not go through the stub at all: the capsule base must be
identical in all three stances, it must be stable at **every** height in between (because a
transition interpolates through them), and the radius must never exceed half the height.

**`CapsuleRadius` is 0.30 and that number has a measurement behind it** — not about H1Z1,
but about this map. `ZoneMovementProbe` measured 1 of 1,600 standing positions falling out
of the world at 0.30; raising it to 0.35 took that to 15 sinking and 2 falling out, because a
fatter capsule catches more geometry and an embed deeper than the back-off is unrecoverable.
Raise it only alongside a probe run.

## Prone was a stance with no exit

**Going prone worked and standing back up did not** — nor did crouching, so prone was a
trap rather than a stance. On flat ground, anywhere on the map.

The cause is one line of geometry in `CapsuleMovementCollider.Fits`, and it is the same
degenerate-capsule family as the fall-through above. Growing the capsule is only allowed
when the part of the target volume the player does not already occupy is clear, and that
region was built from the two capsules' upper **sphere centres**:

```
OverlapCapsule(currentTopCentre, targetTopCentre, target.Radius)
```

For an ordinary capsule that is right, because the upper centre sits exactly one radius
below the crown and the probe's own radius puts it back. Prone is not an ordinary capsule:
at 0.50 m tall and 0.25 m of radius it **is** a sphere, so its "upper centre" is its centre,
only 0.25 m above the feet — while the probe was built at the *standing* radius of 0.30 m.

| stance pair | probe centre above feet | probe radius | probe base |
| --- | --- | --- | --- |
| crouching → standing | 1.25 m | 0.30 | +0.95 m — clear |
| prone → standing | 0.25 m | 0.30 | **−0.05 m** — through the floor |
| prone → crouching | 0.25 m | 0.30 | **−0.05 m** — through the floor |

Five centimetres below the floor is the terrain, every tick, so `Fits` answered false and
both ways out of prone were refused. Note it is not a near miss that a smaller number would
cure: the probe reaches below the feet whenever `target.Radius > current.Radius +
(current top above feet)`, which is a property of the shape, not of a tolerance.

The fix measures from the **top surfaces** rather than the sphere centres, which is exact
for a capsule and a sphere alike, and shrinks the probe radius when the slab is thinner than
the probe. That last part matters for the per-tick re-check during a transition: those
increments are about 2 cm, and a full-radius probe there would reach a third of a metre past
the target and refuse to finish a stand-up it had already granted.

### The stub agreed with the code, again

`MovementSelfCheck` asserted *"standing up from prone works in the open"* and **passed**,
throughout. Its `StubWorld.Fits` never built a probe volume at all — it compared the
target's top against a ceiling and returned true when there was no ceiling — so it had
nothing to get wrong and no way to see a probe reaching into its own floor.

This is the second time that exact sentence has been written in this document. The first was
the stub computing capsule bounds as `centre ± height/2` while the real collider used
`max(height/2, radius)`. Documenting the lesson did not prevent the repeat, so the structure
changed instead:

- The region is now computed **once**, by `MovementVolume.GrowthRegion`, and the collider
  and the stub both call it. There is no second implementation left to disagree.
- `StubWorld` has a floor test, so it *can* see the fault.
- Three checks assert the geometry **directly**, with no world in the way: the probe never
  reaches below the feet, never above the target's crown, and specifically clears the floor
  for prone→crouching and prone→standing. They are run over every ordered pair of heights
  0.05 m apart, not just the three named stances, because a transition re-checks against
  interpolated heights and that is where the degenerate radii are.

The general rule, now enforced rather than recorded: **a stub is a second implementation of
whatever it reimplements.** Share the function or expect them to drift.

## The jump was cut short on the way down

`ProbeGround` reached `GroundProbeDistance` — 0.35 m — on every tick, airborne or not.

That distance exists for one job: keeping a **walking** player attached to a downhill slope,
where each tick's horizontal step leaves the capsule slightly off the surface. A probe that
only reached the skin width would report not-grounded, cut the jump and start a fall, which
reads as bouncing down every hill.

Applied to a descending jump it did something else. As soon as the floor came within 0.35 m
the capsule was **teleported down onto it** and re-grounded — and 0.35 m is more than half
the 0.63 m apex this jump reaches, so the last third of every jump did not happen. It landed
early, instantly, and from a standing start rather than at the end of an arc.

So the reach is now conditional on `state.Grounded`, read after the jump has already cleared
it: a grounded player keeps the full stick distance, an airborne one grounds on contact.
Contact is all it needs, because `SweepAndSlide` has already done the work — a falling
capsule is stopped a skin width short of whatever it lands on with the into-surface velocity
projected out, so by the time `ProbeGround` runs a landed player is sitting exactly
`SkinWidth` above the floor.

**Every existing jump check passed while this was wrong**, which is the part worth keeping.
*"A jump lands and re-grounds"* — it did, sooner. *"Landing returns to the spawn height"* —
it did, having been snapped there. Both assert the **endpoints**, and the endpoints were
right; it was the path between them that was missing. The new checks assert the shape of the
arc instead: airtime against `2·JumpSpeed/|Gravity|`, apex against
`JumpSpeed²/(2·|Gravity|)`, and that the player is never declared grounded more than a few
skin widths off the floor. Plus the converse, since shortening a ground probe is exactly how
slope-stick gets broken: a grounded player must still stick over a drop smaller than
`StepHeight`.

## Holding Space was not a jump

`input.Jump` was `_jumpLatched || spaceKey.isPressed`, so a held key set it on every tick.

The latch half is right and stays — input is sampled once per tick at 60 Hz while presses
happen at frame rate, so a tap shorter than 16.7 ms would otherwise never be observed at
all. The level half had a second effect that was not a feel decision. Jump also **means "get
up"**: `ResolveStance` promotes any non-standing request to Standing while `Jump` is set,
which is correct for a press and is what makes Space work as a get-up key. Held, it promoted
on every tick, so **a player holding Space could not crouch or go prone at all** — the toggle
set Crouching, the promotion overrode it back to Standing, and the stance never changed. It
also bounced the player continuously off any surface they landed on.

Jump is now edge-only. It costs a press, and the press is never missed however short it is,
which is what the latch was for. To restore hold-to-repeat, OR `isPressed` back in *and give
`ResolveStance` a separate edge to read* — do not simply re-add it.

## Verifying it

`Noth1z1 → Movement → Run Self Check` runs 64 assertions against the movement function and
writes `reports/movement-checks.json`. Batch:

```
-executeMethod Noth1z1.EditorTools.MovementSelfCheck.RunBatch
```

Two of the assertions are worth more than the rest:

- **Feet stay put.** Crouching must not move the capsule's base. If it does, the player
  either sinks into the floor or is lifted off it and dropped, at every crouch on every
  surface.
- **Replay is exact.** The same inputs from the same state must produce bit-identical
  results, including through stance changes and jumps. That is the property reconciliation
  rests on, and the one that cannot be found by playing the game — a violation shows up
  only as rubber-banding under latency.

The movement function is **pure managed code**, deliberately: `Quaternion.Euler` was the
only native call in it and has been replaced with explicit yaw trigonometry, so the whole
of `PlayerMovement` can be compiled and executed outside Unity. That is how these
assertions were verified while the Editor was held open on the project, and it means they
can run in CI without a Unity licence.

### Tests proper, and why they are not here yet

These assertions should be NUnit tests. They are not, because NUnit tests must live in an
assembly with its own `.asmdef`, and an asmdef assembly **cannot reference
`Assembly-CSharp`** — Unity's predefined assemblies are invisible to it. So a test assembly
cannot see `PlayerMovement` while the movement code lives in `Assembly-CSharp`.

The fix is to give the movement code its own asmdef (`Noth1z1.Movement`, `autoReferenced:
true`, referencing `FishNet.Runtime`), after which `Assembly-CSharp` still sees it and a
test assembly can too. That is a change to the whole project's assembly structure, which
the project records as deliberately absent, so it is a judgement call rather than something to
slip in alongside a movement change. **Recommended.**

## Reproducing the measurement

The animation container is not in the repo. To redo any of this:

```
# 1. Extract the container (37.9 MB) from the 2017 archive.
node extract-file.js "$FORGELIGHT_GAME/Resources/Assets/Assets_038.pack" \
     ThirdPersonMalePhysicsX64.mrn --out <scratch>

# 2. List the clips, with durations.
node mrn-anim.js <scratch>/ThirdPersonMalePhysicsX64.mrn --clips

# 3. Export one as JSON. --validate prints the anthropometry check.
node mrn-export-clip.js <scratch>/ThirdPersonMalePhysicsX64.mrn --clip 237 \
     --out <scratch>/clips --validate
```

Clip indices used above: idle 51, run 237, walk 243, sprint 235, walk-south 228,
run-south 222, walk-east 233, run-strafe-east 231, crouch-walk 648, crouch-strafe 653,
crouch-backpedal 644, prone-crawl 802.

**This requires the MRN rotation fix** in `docs/formats/mrn-sampled-quantisation.md`.
Without it every clip decodes to a collapsed skeleton and no measurement is possible.

## Related

- `docs/formats/mrn-sampled-quantisation.md` — the decode bug that blocked all of this
- `docs/formats/skinning-bind-pose.md` — the DME skeleton and bind pose
- `Assets/Scripts/Movement/MovementTuning.cs` — every number, with its provenance
