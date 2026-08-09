# DME vertex layout — the declaration chain

Tooling: `vertex-layout.js` / `verify-vertex-layout.js` in this repository, report at
`_reports/dme-vertex-layout.md`.

## The layout is DECLARED; the scanners are only a fallback

ForgeLight ships one `<InputLayout>` per material in `materials_3.xml`, and that file is
**in the packs** — 203 KB, indexed in `manifest.json` like any other asset. The chain is:

```
mesh field 0 (a material index)
  → the DMAT material's definitionHash
  → <MaterialDefinition>            (Jenkins of its name)
  → its <DrawStyle InputLayout=…>
  → <LayoutEntry Stream Type Usage UsageIndex>
```

Offsets are not stored; a D3D9 declaration packs elements in order within each stream, so
an element's offset is the sum of the sizes before it.

That reconstruction is falsifiable and was tested against the whole corpus: **the resulting
per-stream stride equals the stored `bytesPerVertex` on 7,082 of 7,140 meshes (99.19%)** —
1 genuine mismatch, 57 meshes on PlanetSide 2 leftovers absent from the table.

## The trap: the first draw style is not always right

Worth 189 meshes. `Structure` declares `StructureVertColor` (12+24 B) for `Normal` and
`Structure` (12+20 B) for `CastShadow`, and the shipped meshes are 12+20 — authored without
the vertex-colour lane. So the *stored stride* chooses among the styles rather than only
checking the first; taking `styles[0]` reads `Texcoord2` and `Color0` four bytes past the
end of the buffer.

## Base-colour UVs are Texcoord0 — not always half2, not always stream 1

On the 12+20 prop layouts it is `Float16_2` at stream 1 offset 8 — which is what the
earlier scoring found (0.964 median of values inside the unit square against 0.941 for
channel 1, and 0.903 median rank correlation between triangle area in 3D and in UV against
0.834), so the declaration confirms that result rather than overturning it.

But `FloraModel` is a *single interleaved 44-byte stream* with `Texcoord0` as **`Float2` at
offset 36**, and `BumpRigid` packs Tangent/Binormal/Texcoord0 into a 12-byte *second*
stream.

V is flipped on write: the DME is Direct3D top-left, OBJ and Unity are both bottom-left.

### The `findUvs` bug this replaced

Earlier notes here used to say `findUvs` "picks by channel order, not by best score" and treat the
channel-0/channel-1 problem as thereby solved. That was wrong, and wrong in the expensive
direction — it recorded a live bug as fixed.

Channel order was only the *tie-break*. A `minScore = 0.5` gate ran first and disqualified
the true `Texcoord0` whenever its unwrap tiles outside the unit square, which is the normal
case for architecture: `Common_Props_Cabinets_CabinetSet07` has Texcoord0 spanning
[-3.0, 26.6] scoring 0.032 against Texcoord1 sitting in [0.16, 0.81] scoring 1.000, so the
cabinet was textured against its lightmap channel.

Measured against the declaration over the 6,971 meshes that declare a `Texcoord0`:
**4,293 agreed, 1,630 were bound to the wrong lane, and 1,048 got no UVs at all.** That
last group is almost entirely `BumpRigid`, whose 12-byte attribute stream was skipped
outright by a `bytesPerVertex === 12` guard intended to exclude positions.

## No model layout stores a normal

Not `FloraModel`, `SuperStructure`, `Structure`, `StructureVertColor`, `BumpRigid`,
`CharacterVertColor`, `Foliage`, `TwoSided`, `Character`, `CharacterRigid` or `Vehicle`.

What they store is a tangent and a **binormal**, both unit length and exactly orthogonal
(`dot(T,B)` is 0.000 with min *and* max 0.000 on Float3 lanes), and the normal reconstructs
as:

```
N = −w · (T × B)
```

where `w` is the tangent lane's fourth component — a byte taking exactly two values
corpus-wide, 255 and 0. That holds on 99.78% of `SuperStructure` and 99.89% of
`CharacterVertColor` vertices.

`FloraModel`'s tangent is `Float3` and has no `w`; it does not need one, since its binormal
is explicit and the sign is uniformly the `w = +1` case, so **flora normals are `B × T`**.

The stored binormal runs along *decreasing* v (signed agreement with the analytic bitangent
is −0.98 to −1.00), which is consistent with the V flip above and must not be applied
twice.

Score this against **area-weighted smoothed** normals, not face normals — against face
normals the same frame reads as unreliable (median −0.93, mean −0.50), which is the number
a casual test produces.

## Color0 is a real lane, not spare bytes

`findSkin`'s comment used to describe stream 1 offset 16 as "four unused bytes, every one
of them zero". It is **`Color0`** — the declared vertex-colour element on `SuperStructure`,
`StructureVertColor`, `Vehicle` and `CharacterVertColor` — and it reads as zero on this
corpus only because these props carry no authored vertex tint, not because the lane is
spare.

On `Foliage` the same element is declared **`D3dcolor`** rather than `ubyte4n`, so its bytes
are BGRA rather than memory-order RGBA; anything that starts reading vertex colour has to
honour that.

See [skinning-bind-pose.md](skinning-bind-pose.md) for where skinning actually lives.
