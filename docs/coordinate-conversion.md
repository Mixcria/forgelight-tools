# ForgeLight → Unity coordinate conversion

The conversion is `ZoneHandedness.SwapXZ` in `Assets/Editor/Zone/ZoneCoordinateTransform.cs`.
It is the default because it is the only reading that survives measurement. Changing it
invalidates every generated mesh, which is why the prefabs record which convention built
them (`ZoneModelSource`).

## The conversion is an axis swap, not a mirror

`unity.x = source.z`, `unity.z = source.x`.

It was settled against the terrain rather than argued about, because instance data alone
cannot settle it — a mirrored map has the same bounds, the same counts and the same
distribution of angles. Objects rest on the ground, so an instance's stored Y should match
the heightmap sampled at its horizontal position, and only the correct horizontal reading
reproduces the ground the objects were authored against. Over the 37,683 instances inside
the 8×8-chunk terrain region:

| reading | within 2 m | mean \|dy\| |
| --- | --- | --- |
| **swap X and Z** | **88.9 %** | **0.74 m** |
| identity | 14.1 % | 20.37 m |
| negate X | 2.8 % | 25.45 m |
| negate Z | 5.6 % | 49.29 m |

Four further swap/negate combinations all scored under 11 %. The median residual under the
swap is +0.22 m — objects sitting a fraction above the ground, which is what resting on it
looks like. The remaining ~11 % are genuinely off the ground: bridge decks, upper floors,
and the tall invisible collision volumes that open the zone file.

## Why: the chunk grid is transposed

The cause is the chunk grid: its first index runs along world **Z** and its second along
**X**, so terrain assembled from chunks arrives transposed relative to the naive reading of
object coordinates. `Z2_<tileX>_<tileY>` is therefore `(z, x)`, which is worth knowing
before trusting any chunk-derived coordinate.

## Two consequences that are easy to get wrong

- **Scale is conjugated, not copied.** Scale applies in the object's own frame, so it
  transforms as `M·S·M⁻¹`. A single-axis mirror leaves that alone (the negation squares
  out), but a transposition *exchanges* the entries: `diag(sx,sy,sz)` becomes
  `diag(sz,sy,sx)`. Invisible on the 91.6 % of instances that are uniformly scaled, and
  obvious on the rest — the invisible collision volumes are 456×286×15.
- **Rotation cannot go through `Quaternion.Euler` in this case.** Conjugating by the swap
  sends pitch onto Unity Z and roll onto Unity X, giving `Ry(−yaw)·Rz(−pitch)·Rx(−roll)`,
  whereas `Euler(x,y,z)` is always `Ry·Rx·Rz`. No argument order recovers it, so `SwapXZ`
  composes the quaternion by hand. Only the ~8 % of instances with a non-zero pitch or roll
  are affected, so a regression here hides well.

## The stored rotation triple is (yaw, pitch, roll)

Not an XYZ Euler, despite arriving as `{x, y, z}`. Measured the same way: taking `.x` as
yaw leaves 91.8 % of instances upright; taking `.y` or `.z` leaves about 9 %.

## Winding follows from the determinant

The conversion has determinant −1, so it reverses orientation.
`ZoneCoordinateTransform.IsOrientationReversing` takes the determinant of `Position`
itself, so vertices and winding cannot drift apart — winding is derived from the transform,
never listed per case. Getting this wrong gives inside-out geometry in the right place,
which reads as a mesh import bug rather than a coordinate one.

The invariant to test is the signed volume `Σ v0·(v1×v2)`: the map negates it and the
re-winding negates it back, so a correct import leaves it *exactly* unchanged.

## The animation path uses the same swap

The clip converter applies position `(x,y,z) → (z,y,x)` and rotation
`(x,y,z,w) → (−z,−y,−x,w)`. It is a transposition, so it reverses handedness and a
conjugated rotation comes back with the angle reversed — checked against the zone
importer's hand-derived Euler conjugation above.

`mrn-export-clip.js --validate` reports two frame facts from the data: world up is Y and
survives the swap untouched (COG sits `(-0.003, 0.935, 0.010)` from trajectory, a hip
height), and the lateral axis is source Z becoming Unity X (`L_hip`/`R_hip` at ±0.0854,
clavicles at ±0.0366, exact mirrors).

See also [skinning-bind-pose.md](skinning-bind-pose.md) for the `M·B·M⁻¹` conjugation this
same transform applies to bind matrices.
