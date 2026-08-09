#!/usr/bin/env node
'use strict';

/*
 * dme2obj.js — extract geometry from a ForgeLight DME into Wavefront OBJ.
 *
 * Positions, triangles and base-colour UVs. No normals or materials. The .dds
 * names in the DMAT are printed for reference but nothing is written for them.
 *
 * WHERE THE LANES COME FROM
 *
 * From the declaration, and only from scanning when there is no declaration.
 * ForgeLight stores its vertex layouts in materials_3.xml — which is in the
 * packs — keyed by the material definition hash each DMAT material carries; see
 * vertex-layout.js, which resolves the chain and reproduces the stored
 * bytesPerVertex on 7,082 of the corpus's 7,140 meshes.
 *
 * The scanners below are kept for the 58 that it does not cover, and as a
 * cross-check on the ones it does. Their value was never the guessing; it was
 * the invariants they test, and those still run against the declared lanes:
 *
 *   positions   every mesh's chosen window must sit inside the header AABB, and
 *               the meshes together must reproduce it. A declared Position0 that
 *               fails that is a misread layout, not a new fact about the file.
 *
 *   weights     four bytes summing to exactly 255 on every vertex, and indices
 *               that COVER the draw call's palette window rather than merely
 *               falling inside it.
 *
 * Triangle winding is still measured rather than declared, because nothing
 * declares it. OBJ treats counter-clockwise as front-facing, and the signed
 * volume of a closed mesh, sum of v0 . (v1 x v2), is positive only when its
 * faces wind counter-clockwise as seen from outside. Meshes that are not closed
 * give a weak signal; the magnitude relative to the AABB volume is reported so a
 * weak reading is visible rather than silent.
 *
 * Handedness is left alone by default. DME coordinates are Y-up and are written
 * unchanged. --flip-x negates X (and re-winds to compensate) if a mirrored
 * import turns out to need it; for radially symmetric props it makes no
 * visible difference either way.
 *
 * Usage: node dme2obj.js <file.dme> [-o <out.obj>] [--flip-x] [--keep-winding]
 */

const fs = require('fs');
const path = require('path');
const { parseDme } = require('./parse-dme.js');
const { tryLoadLayoutTable, findElement, readElement } = require('./vertex-layout.js');

/*
 * A position window must land inside the header AABB. Slack absorbs float32
 * rounding. Containment alone does not identify the window -- packed normal and
 * tangent lanes sit near the origin and are trivially "inside" -- so the widest
 * spanning candidate wins, and the result is confirmed globally afterwards.
 *
 * Note the discriminator is deliberately NOT "spans most of the AABB". A
 * multi-mesh model splits its bounds across meshes: the Sunderer's roof section
 * covers 34% of the model box and is still unambiguously position data. Judging
 * meshes individually against the whole-model AABB rejects exactly the parts
 * that are correct. The union check in convert() is what makes this sound: each
 * mesh picks locally, and the meshes together have to reproduce the stated
 * bounds or the file is not written.
 */
const CONTAIN_EPSILON = 1e-3;

/** Min/max of a float32[3] window, or null if any component is non-finite. */
function windowBounds(mesh, streamIndex, offset) {
    const { bytesPerVertex, data } = mesh.streams[streamIndex];
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];

    for (let v = 0; v < mesh.vertexCount; v++) {
        for (let axis = 0; axis < 3; axis++) {
            const x = data.readFloatLE(v * bytesPerVertex + offset + axis * 4);
            if (!Number.isFinite(x)) return null;
            if (x < lo[axis]) lo[axis] = x;
            if (x > hi[axis]) hi[axis] = x;
        }
    }
    return { lo, hi };
}

/*
 * Positions, from the declared Position0 element when there is one.
 *
 * The AABB test is not skipped when the layout supplies the answer — it is
 * applied to the declared window instead. That is the whole point of keeping
 * it: a declaration that resolves to bytes outside the file's own stated bounds
 * is a wrong resolution, and finding that out here costs nothing, whereas
 * finding it out downstream costs a plausible-looking OBJ.
 */
function findPositions(mesh, aabbMin, aabbMax, layout) {
    const declared = findElement(layout, 'Position', 0);

    if (declared && String(declared.type).toLowerCase() === 'float3') {
        const stream = mesh.streams[declared.stream];
        if (stream && declared.offset + 12 <= stream.bytesPerVertex) {
            const b = windowBounds(mesh, declared.stream, declared.offset);
            if (b) {
                let contained = true;
                for (let axis = 0; axis < 3; axis++) {
                    const slack = CONTAIN_EPSILON * Math.max(1, Math.abs(aabbMax[axis] - aabbMin[axis]));
                    if (b.lo[axis] < aabbMin[axis] - slack || b.hi[axis] > aabbMax[axis] + slack) { contained = false; break; }
                }
                if (contained) {
                    return {
                        streamIndex: declared.stream, offset: declared.offset,
                        bytesPerVertex: stream.bytesPerVertex, lo: b.lo, hi: b.hi,
                        spanScore: 3, source: 'declared',
                    };
                }
            }
        }
    }

    return scanPositions(mesh, aabbMin, aabbMax);
}

function scanPositions(mesh, aabbMin, aabbMax) {
    const candidates = [];

    for (const [streamIndex, stream] of mesh.streams.entries()) {
        const { bytesPerVertex, data } = stream;

        for (let offset = 0; offset + 12 <= bytesPerVertex; offset += 4) {
            const lo = [Infinity, Infinity, Infinity];
            const hi = [-Infinity, -Infinity, -Infinity];
            let finite = true;

            for (let v = 0; v < mesh.vertexCount && finite; v++) {
                for (let axis = 0; axis < 3; axis++) {
                    const x = data.readFloatLE(v * bytesPerVertex + offset + axis * 4);
                    if (!Number.isFinite(x)) { finite = false; break; }
                    if (x < lo[axis]) lo[axis] = x;
                    if (x > hi[axis]) hi[axis] = x;
                }
            }
            if (!finite) continue;

            let contained = true;
            let spanScore = 0;
            for (let axis = 0; axis < 3; axis++) {
                const slack = CONTAIN_EPSILON * Math.max(1, Math.abs(aabbMax[axis] - aabbMin[axis]));
                if (lo[axis] < aabbMin[axis] - slack || hi[axis] > aabbMax[axis] + slack) {
                    contained = false;
                    break;
                }
                const modelSpan = aabbMax[axis] - aabbMin[axis];
                spanScore += modelSpan > 0 ? (hi[axis] - lo[axis]) / modelSpan : 1;
            }
            if (!contained) continue;

            candidates.push({ streamIndex, offset, bytesPerVertex, lo, hi, spanScore, source: 'scanned' });
        }
    }

    if (candidates.length === 0) {
        throw new Error('no vertex stream window matches the header AABB — layout not recognised');
    }

    candidates.sort((a, b) => b.spanScore - a.spanScore);
    return candidates[0];
}

function readPositions(mesh, where) {
    const { data } = mesh.streams[where.streamIndex];
    const out = new Float64Array(mesh.vertexCount * 3);

    for (let v = 0; v < mesh.vertexCount; v++) {
        const base = v * where.bytesPerVertex + where.offset;
        out[v * 3 + 0] = data.readFloatLE(base);
        out[v * 3 + 1] = data.readFloatLE(base + 4);
        out[v * 3 + 2] = data.readFloatLE(base + 8);
    }
    return out;
}

function readIndices(mesh) {
    const { indexData, indexSize, indexCount } = mesh;
    const out = new Uint32Array(indexCount);

    for (let i = 0; i < indexCount; i++) {
        out[i] = indexSize === 2 ? indexData.readUInt16LE(i * 2) : indexData.readUInt32LE(i * 4);
    }

    for (let i = 0; i < indexCount; i++) {
        if (out[i] >= mesh.vertexCount) {
            throw new Error(`index ${out[i]} at ${i} exceeds vertexCount ${mesh.vertexCount}`);
        }
    }
    return out;
}

/*
 * How closed the surface is. The signed-volume test below assumes a closed
 * mesh; on an open shell it still returns a number, and that number can be
 * large enough to look convincing while meaning very little. Counting edges
 * used by exactly two triangles is what separates the two cases, so it is
 * reported alongside the volume rather than left for the caller to assume.
 */
function edgeStats(indices) {
    const counts = new Map();

    for (let i = 0; i < indices.length; i += 3) {
        for (let e = 0; e < 3; e++) {
            const a = indices[i + e];
            const b = indices[i + ((e + 1) % 3)];
            const key = a < b ? a * 0x100000000 + b : b * 0x100000000 + a;
            counts.set(key, (counts.get(key) || 0) + 1);
        }
    }

    let shared = 0;
    let boundary = 0;
    for (const c of counts.values()) {
        if (c === 2) shared++;
        else if (c === 1) boundary++;
    }
    return { total: counts.size, shared, boundary, closedFraction: counts.size ? shared / counts.size : 0 };
}

/*
 * Signed volume over the triangle fan from the origin. Sign gives the winding;
 * the ratio against the AABB volume says how much to trust it, since an open
 * shell can sum to near zero and mean nothing.
 */
function signedVolume(positions, indices) {
    let total = 0;

    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
        const ax = positions[a], ay = positions[a + 1], az = positions[a + 2];
        const bx = positions[b], by = positions[b + 1], bz = positions[b + 2];
        const cx = positions[c], cy = positions[c + 1], cz = positions[c + 2];

        total += ax * (by * cz - bz * cy)
               - ay * (bx * cz - bz * cx)
               + az * (bx * cy - by * cx);
    }
    return total / 6;
}

/* IEEE 754 half -> double. The UV sets are stored as half2. */
function half(u) {
    const s = (u & 0x8000) >> 15;
    const e = (u & 0x7c00) >> 10;
    const f = u & 0x03ff;
    if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
    if (e === 0x1f) return f ? NaN : (s ? -Infinity : Infinity);
    return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

/*
 * The base-colour texture coordinates.
 *
 * Declared as Texcoord0, and taken from the declaration when there is one. The
 * declaration agrees with what this function used to measure its way to: on the
 * 20-byte prop stream Texcoord0 is at offset 8, which is the channel the region
 * measurement chose (0.964 median of values inside the unit square against
 * 0.941 for channel 1, and 0.903 median rank correlation between triangle area
 * in 3D and in UV against 0.834). Offset 12 is Texcoord1, and the four bytes at
 * 16 that findSkin's notes call "unused" are Color0.
 *
 * ---------------------------------------------------------------------------
 * WHY THE SCANNER BELOW IS NOT WHAT IT WAS
 *
 * It could not see flora at all, and the way it failed is worth keeping written
 * down because the same shape of bug is available to every scanner in this file.
 *
 * FloraModel is a single interleaved 44-byte stream: Position Float3 at 0,
 * Tangent Float3 at 12, Binormal Float3 at 24, Texcoord0 FLOAT2 at 36. Three
 * separate assumptions each broke on it:
 *
 *   - "stream of 12 bytes is the positions" was how positions were excluded.
 *     Flora's positions are in a 44-byte stream, so the position lane was
 *     scanned as a UV candidate.
 *   - "UVs are half2" is true of every 20-byte prop and false here. Read as
 *     halves, a float32 position lane yields whatever the two halves of its
 *     mantissa and exponent happen to encode.
 *   - a single non-finite value aborted the whole candidate, which is a
 *     reasonable test for packed data and no test at all for float32 read as
 *     pairs of halves: SmallGrass01's position lane produced finite values
 *     throughout and QUALIFIED, with a range of [-1.662, 21616].
 *
 * So the fallback now (a) tries both half2 and float2, (b) refuses any lane
 * that overlaps the bytes findPositions claimed, and (c) requires the values to
 * be plausible as texture coordinates rather than merely finite. A UV set that
 * tiles is normal and 21616 is not, so the range test is loose — but it is the
 * test that separates a texture coordinate from a coordinate in metres, and
 * nothing the old scanner did could tell those apart.
 *
 * Returns null when nothing qualifies, which is the honest answer for a mesh
 * whose layout is not understood -- a wrong UV set is worse than none, because
 * it textures the model with confident nonsense.
 */

/* Texture coordinates tile, so they are not bounded by the unit square. They are
 * bounded by being coordinates: this is wide enough for any real unwrap in the
 * corpus and far too narrow for a position lane in metres or a misread float. */
const UV_PLAUSIBLE_RANGE = 64;

function findUvs(mesh, layout = null, positionWhere = null, minScore = 0.5) {
    const declared = findElement(layout, 'Texcoord', 0);

    if (declared) {
        const stream = mesh.streams[declared.stream];
        if (stream && declared.offset + declared.size <= stream.bytesPerVertex) {
            return {
                streamIndex: declared.stream, offset: declared.offset,
                encoding: String(declared.type).toLowerCase(), element: declared,
                source: 'declared',
            };
        }
    }

    return scanUvs(mesh, positionWhere, minScore);
}

/*
 * The SECOND texture coordinate set, for the overlay layers.
 *
 * Declared only — there is deliberately no scanner fallback here. The old UV
 * scanner's worst failure was picking Texcoord1 in place of Texcoord0 on 849
 * meshes; guessing a second set has the same shape, and a wrong overlay unwrap
 * maps a grunge atlas onto the model's own unwrap and paints the fences in blue
 * and white camouflage. Absent is safe — the shader's grey default lands on the
 * ramp's mid-grey pivot and the whole overlay becomes an exact no-op. Wrong is
 * not. See uv1-file.js.
 */
function findUv1(mesh, layout = null) {
    const declared = findElement(layout, 'Texcoord', 1);
    if (!declared) return null;

    const stream = mesh.streams[declared.stream];
    if (!stream || declared.offset + declared.size > stream.bytesPerVertex) return null;

    return {
        streamIndex: declared.stream, offset: declared.offset,
        encoding: String(declared.type).toLowerCase(), element: declared,
        source: 'declared',
    };
}

/** Byte range [offset, offset+size) of the position lane, per stream. */
function overlapsPositions(positionWhere, streamIndex, offset, size) {
    if (!positionWhere || positionWhere.streamIndex !== streamIndex) return false;
    return offset < positionWhere.offset + 12 && positionWhere.offset < offset + size;
}

function scanUvs(mesh, positionWhere, minScore) {
    const qualifying = [];

    /*
     * half2 first, then float2, and never both from one stream position. The
     * two encodings must not compete on score: preferring half2 keeps every
     * model that already had UVs on exactly the channel it already had, so
     * adding the float2 case cannot perturb the 12+20 corpus the offset-8
     * measurement was made against.
     */
    for (const encoding of ['half2', 'float2']) {
        const width = encoding === 'half2' ? 4 : 8;

        for (const [streamIndex, s] of mesh.streams.entries()) {
            for (let off = 0; off + width <= s.bytesPerVertex; off += 4) {
                if (overlapsPositions(positionWhere, streamIndex, off, width)) continue;

                let inside = 0, total = 0, ok = true;
                let lo = Infinity, hi = -Infinity;

                for (let v = 0; v < mesh.vertexCount && ok; v++) {
                    const b = v * s.bytesPerVertex + off;
                    const u = encoding === 'half2' ? half(s.data.readUInt16LE(b)) : s.data.readFloatLE(b);
                    const w = encoding === 'half2' ? half(s.data.readUInt16LE(b + 2)) : s.data.readFloatLE(b + 4);

                    for (const t of [u, w]) {
                        if (!Number.isFinite(t) || Math.abs(t) > UV_PLAUSIBLE_RANGE) { ok = false; break; }
                        if (t < lo) lo = t;
                        if (t > hi) hi = t;
                        total++;
                        if (t >= -0.05 && t <= 1.05) inside++;
                    }
                }

                if (!ok || total === 0) continue;
                /* A constant lane is finite, in range, and not a UV set. */
                if (hi - lo < 1e-6) continue;

                const score = inside / total;
                if (score >= minScore) qualifying.push({ streamIndex, offset: off, score, encoding, lo, hi, source: 'scanned' });
            }
        }
        if (qualifying.length > 0) break;
    }

    if (qualifying.length === 0) return null;

    /*
     * The score qualifies a candidate; channel ORDER picks between them. Taking
     * the highest score instead looks reasonable and is not: both surviving
     * candidates are genuine UV sets, and which one happens to sit more neatly
     * inside the unit square varies per model. Scoring the fence and the hydrant
     * that way selects channel 1 while the barrel selects channel 0, so the
     * corpus ends up textured against a mixture of two different unwraps -- right
     * on some props, wrong on others, with nothing in the output saying so.
     *
     * The first channel is the base-colour set. That is the convention, the
     * aggregate over the region's 80 models agrees with it on both independent
     * measures, and materials_3.xml now says so outright.
     */
    qualifying.sort((a, b) =>
        a.streamIndex - b.streamIndex || a.offset - b.offset);

    return qualifying[0];
}

function readUvs(mesh, where) {
    const s = mesh.streams[where.streamIndex];
    const out = new Float64Array(mesh.vertexCount * 2);

    for (let v = 0; v < mesh.vertexCount; v++) {
        const b = v * s.bytesPerVertex + where.offset;

        if (where.element) {
            const uv = readElement(s.data, s.bytesPerVertex, v, where.element);
            out[v * 2] = uv[0];
            out[v * 2 + 1] = uv[1];
        } else if (where.encoding === 'float2') {
            out[v * 2] = s.data.readFloatLE(b);
            out[v * 2 + 1] = s.data.readFloatLE(b + 4);
        } else {
            out[v * 2] = half(s.data.readUInt16LE(b));
            out[v * 2 + 1] = half(s.data.readUInt16LE(b + 2));
        }
    }
    return out;
}

/*
 * Locates the bone weight and bone index lanes in a skinned mesh's streams.
 *
 * Found by measurement, like the positions and the UVs above, and for the same
 * reason: the vertex layout lives in the material parameter blocks that
 * parse-dme.js steps over, so the alternative is a hardcoded offset that is
 * right for the models it was written against and silently wrong elsewhere.
 *
 * Two independent invariants pin the lanes down, and neither is a soft score:
 *
 *   weights  four consecutive bytes that sum to exactly 255 on EVERY vertex.
 *            Not "most" and not "near" — 255 exactly, 5,946 of 5,946 vertices
 *            on SurvivorMale. Weights are uint8 normalised to 255 rather than
 *            to 1.0, which is why a float reading of this lane finds nothing.
 *
 *   indices  four bytes whose values, on the lanes carrying non-zero weight,
 *            COVER the mesh's palette window exactly — every localIndex the
 *            draw call declares is used, and nothing outside it appears.
 *
 * Coverage rather than mere containment is what makes the index test bite, and
 * the difference is not academic. A lane of all zeroes is "contained" in any
 * window that includes localIndex 0, and stream 1 offset 16 on this corpus is
 * exactly that — four unused bytes, every one of them zero. Under a containment
 * test it qualifies alongside the real lane and the layout looks ambiguous;
 * under coverage it resolves to the single value {0} against a window of 20 or
 * 56 and is rejected outright.
 *
 * The window is also a scattered set on real meshes — mesh 1 of SurvivorMale
 * uses {0..11} u {20..63} — so reproducing it by accident is not a realistic
 * worry. A draw call does not declare a palette entry that nothing references,
 * which is what entitles the test to demand equality rather than inclusion.
 *
 * The index lane is searched over every aligned offset rather than assumed to
 * sit right after the weights. It does sit there on this corpus, but that is an
 * observation about these files, not something the format guarantees, and the
 * search costs nothing.
 *
 * Ambiguity is an error, not a coin toss. If two candidate pairs both satisfy
 * the invariants the layout is not understood, and picking one would produce a
 * character that is skinned to confident nonsense — the animation equivalent of
 * binding the wrong UV set.
 */
function findSkin(mesh, boneMap, layout = null) {
    if (!boneMap || boneMap.size === 0) return null;

    /*
     * The declared lanes, checked against the same two invariants rather than
     * trusted. BlendIndices0 is declared D3dcolor on several character layouts,
     * which is a byte-order claim (BGRA) and not a semantic one — the lane is
     * four bone indices in memory order, and reading it as a colour would
     * transpose two of every four. So the raw offsets are taken and the
     * verification below decides, which is exactly what it is for.
     */
    const dw = findElement(layout, 'BlendWeight', 0);
    const di = findElement(layout, 'BlendIndices', 0);
    if (dw && di) {
        const candidate = {
            weight: { streamIndex: dw.stream, offset: dw.offset },
            index: { streamIndex: di.stream, offset: di.offset },
            source: 'declared',
        };
        if (verifySkinLanes(mesh, candidate, boneMap)) return candidate;
    }

    const lanes = [];
    for (const [streamIndex, s] of mesh.streams.entries()) {
        for (let off = 0; off + 4 <= s.bytesPerVertex; off += 4) lanes.push({ streamIndex, offset: off });
    }

    const weightLanes = lanes.filter((l) => {
        const s = mesh.streams[l.streamIndex];
        for (let v = 0; v < mesh.vertexCount; v++) {
            const b = v * s.bytesPerVertex + l.offset;
            if (s.data[b] + s.data[b + 1] + s.data[b + 2] + s.data[b + 3] !== 255) return false;
        }
        return true;
    });

    const pairs = [];
    for (const w of weightLanes) {
        const ws = mesh.streams[w.streamIndex];

        for (const ix of lanes) {
            if (ix.streamIndex === w.streamIndex && ix.offset === w.offset) continue;

            const is = mesh.streams[ix.streamIndex];
            const seen = new Set();
            let ok = true;

            for (let v = 0; v < mesh.vertexCount && ok; v++) {
                const wb = v * ws.bytesPerVertex + w.offset;
                const ib = v * is.bytesPerVertex + ix.offset;

                for (let k = 0; k < 4; k++) {
                    // A zero-weight lane's index is filler and is not required
                    // to resolve; on this corpus it holds 63 throughout.
                    if (ws.data[wb + k] === 0) continue;

                    const id = is.data[ib + k];
                    if (!boneMap.has(id)) { ok = false; break; }
                    seen.add(id);
                }
            }

            if (ok && seen.size === boneMap.size) pairs.push({ weight: w, index: ix });
        }
    }

    /*
     * No weight lane is not a failure, and treating it as one costs geometry
     * that is perfectly recoverable. A model can carry the skinned flag and
     * still have nothing to skin: every z2 radial flora declares a one-bone
     * skeleton with an empty palette, which is a wind pivot rather than a rig.
     * Returning null says "this mesh carries no skinning" and lets the caller
     * write it unskinned.
     *
     * Ambiguity stays an error, and the distinction is the point. Two candidate
     * pairs mean the layout is not understood; no candidate means there is no
     * layout to understand. Collapsing the two would let a real character with a
     * misread vertex format quietly export as an unskinned prop.
     */
    if (pairs.length === 0) return null;

    if (pairs.length > 1) {
        const where = pairs.map((p) => `w@${p.weight.streamIndex}:${p.weight.offset}/i@${p.index.streamIndex}:${p.index.offset}`);
        throw new Error(`bone weight/index lanes are ambiguous — ${pairs.length} candidates (${where.join(', ')})`);
    }

    return { ...pairs[0], source: 'scanned' };
}

/**
 * The two invariants findSkin searches by, applied to one candidate pair.
 *
 * Weights must sum to exactly 255 on every vertex, and the indices carrying
 * weight must COVER the draw call's palette window — every localIndex the call
 * declares is used, and nothing outside it appears. Coverage rather than
 * containment is what makes the second test bite; see the note above findSkin.
 */
function verifySkinLanes(mesh, pair, boneMap) {
    const ws = mesh.streams[pair.weight.streamIndex];
    const is = mesh.streams[pair.index.streamIndex];
    if (!ws || !is) return false;
    if (pair.weight.offset + 4 > ws.bytesPerVertex || pair.index.offset + 4 > is.bytesPerVertex) return false;

    const seen = new Set();
    for (let v = 0; v < mesh.vertexCount; v++) {
        const wb = v * ws.bytesPerVertex + pair.weight.offset;
        const ib = v * is.bytesPerVertex + pair.index.offset;

        if (ws.data[wb] + ws.data[wb + 1] + ws.data[wb + 2] + ws.data[wb + 3] !== 255) return false;

        for (let k = 0; k < 4; k++) {
            if (ws.data[wb + k] === 0) continue;
            const id = is.data[ib + k];
            if (!boneMap.has(id)) return false;
            seen.add(id);
        }
    }
    return seen.size === boneMap.size;
}

/**
 * Per-vertex skinning, with palette indices already resolved to skeleton bone
 * ids. Resolving here rather than in the consumer is deliberate: the palette
 * indirection is format knowledge, and leaking it downstream would mean every
 * reader had to know about draw-call bone windows to make sense of an index.
 */
function readSkin(mesh, where, boneMap) {
    const ws = mesh.streams[where.weight.streamIndex];
    const is = mesh.streams[where.index.streamIndex];

    const bones = new Uint16Array(mesh.vertexCount * 4);
    const weights = new Uint8Array(mesh.vertexCount * 4);

    for (let v = 0; v < mesh.vertexCount; v++) {
        const wb = v * ws.bytesPerVertex + where.weight.offset;
        const ib = v * is.bytesPerVertex + where.index.offset;

        for (let k = 0; k < 4; k++) {
            const w = ws.data[wb + k];
            weights[v * 4 + k] = w;
            // A zero-weight lane's index is filler (63 throughout this corpus)
            // and must not be resolved — it is not in the palette window.
            bones[v * 4 + k] = w > 0 ? boneMap.get(is.data[ib + k]) : 0;
        }
    }

    return { bones, weights };
}

function convert(file, options) {
    return convertBuffer(fs.readFileSync(file), path.basename(file, path.extname(file)), options);
}

/*
 * Buffer form, so callers reading straight out of a .pack do not have to stage
 * a temporary file just to hand over bytes they already hold. convert() is the
 * thin file wrapper over this.
 */
function convertBuffer(buffer, name, options) {
    const dme = parseDme(buffer);
    const lines = [];
    const meshInfo = [];

    /*
     * Non-throwing on purpose. materials_3.xml turns every lane below from a
     * guess into a lookup, but it lives in the packs, and a caller converting a
     * loose .dme with no manifest to hand must still get the geometry the
     * scanners always produced. Missing layouts degrade the result; they do not
     * fail the conversion.
     */
    const table = options.noLayouts ? null : tryLoadLayoutTable(options.layoutOptions || {});
    const layoutFor = (mesh) => {
        if (!table) return null;
        const mat = dme.dmat.materials[mesh.materialIndex] || dme.dmat.materials[0];
        if (!mat) return null;
        return table.forMaterial(mat.definitionHash, mesh.streams.map((s) => s.bytesPerVertex));
    };

    lines.push(`# ${name} — geometry extracted from ForgeLight DME by dme2obj.js`);
    lines.push(`# source: ${name}.dme`);
    lines.push('# positions, triangles and base-colour UVs; no normals or materials');
    lines.push(`# DME AABB: (${dme.aabbMin.map((n) => n.toFixed(4)).join(', ')})` +
               ` .. (${dme.aabbMax.map((n) => n.toFixed(4)).join(', ')})`);
    for (const t of dme.dmat.textures) lines.push(`# texture (not applied): ${t}`);
    lines.push('');

    let vertexBase = 1; // OBJ vertex indices are 1-based and run across the file
    let totalVerts = 0;
    let totalTris = 0;
    let meshesWithUvs = 0;

    /*
     * Skinning accumulates in the same order the OBJ writes vertices — meshes in
     * order, vertices in order within each — so entry i here describes OBJ
     * vertex i+1. That correspondence is the whole interface: the .obj cannot
     * carry weights, so the sidecar is keyed by position in it, and any
     * reordering on either side silently skins the model to the wrong bones.
     */
    const skinBones = dme.skinned ? [] : null;
    const skinWeights = dme.skinned ? [] : null;
    const uv1Values = options.noUv1 ? null : [];
    let meshesWithUv1 = 0;
    let meshesWithSkin = 0;

    const unionLo = [Infinity, Infinity, Infinity];
    const unionHi = [-Infinity, -Infinity, -Infinity];

    for (const [i, mesh] of dme.meshes.entries()) {
        if (mesh.vertexCount === 0 || mesh.indexCount === 0) {
            meshInfo.push({ index: i, skipped: 'empty' });
            continue;
        }

        const layout = layoutFor(mesh);
        const where = findPositions(mesh, dme.aabbMin, dme.aabbMax, layout);
        const positions = readPositions(mesh, where);
        const indices = readIndices(mesh);

        for (let axis = 0; axis < 3; axis++) {
            if (where.lo[axis] < unionLo[axis]) unionLo[axis] = where.lo[axis];
            if (where.hi[axis] > unionHi[axis]) unionHi[axis] = where.hi[axis];
        }

        const edges = edgeStats(indices);
        const volume = signedVolume(positions, indices);
        const aabbVolume = Math.abs(
            (dme.aabbMax[0] - dme.aabbMin[0]) *
            (dme.aabbMax[1] - dme.aabbMin[1]) *
            (dme.aabbMax[2] - dme.aabbMin[2])
        );
        const confidence = aabbVolume > 0 ? Math.abs(volume) / aabbVolume : 0;

        /*
         * Positive volume means the DME order is already OBJ's counter-clockwise
         * front face. Negating X mirrors the mesh, which reverses winding, so the
         * index order has to be swapped back to keep faces pointing outward.
         */
        let reverse = options.keepWinding ? false : volume < 0;
        if (options.flipX) reverse = !reverse;

        const uvWhere = options.noUvs ? null : findUvs(mesh, layout, where);
        const uvs = uvWhere ? readUvs(mesh, uvWhere) : null;
        if (uvs) meshesWithUvs++;

        /*
         * The overlay unwrap. Collected per mesh and concatenated in the same
         * vertex order the OBJ writes, because the sidecar is indexed by the
         * OBJ's vertex numbering and nothing else ties the two together.
         *
         * A mesh in a multi-mesh model that declares no Texcoord1 still has to
         * contribute its vertices, or every mesh after it is shifted and the
         * overlay slides across the model. Those vertices get (0,0), which
         * samples one corner of the grunge atlas rather than smearing it.
         */
        const uv1Where = options.noUv1 ? null : findUv1(mesh, layout);
        const uv1 = uv1Where ? readUvs(mesh, uv1Where) : null;
        if (uv1) meshesWithUv1++;

        if (uv1Values) {
            for (let v = 0; v < mesh.vertexCount; v++) {
                uv1Values.push(uv1 ? uv1[v * 2] : 0);
                uv1Values.push(uv1
                    ? (options.rawV ? uv1[v * 2 + 1] : 1 - uv1[v * 2 + 1])
                    : 0);
            }
        }

        /*
         * The skinned flag is a claim about the file, not about this mesh.
         * findSkin returns null when the vertex layout carries no weights at
         * all, and that is decided by the layout rather than by the flag —
         * which is what lets the flora through: 26 of the 58 flora models
         * declare themselves skinned over an empty bone palette and used to
         * abort the conversion outright.
         */
        let skinWhere = null;
        if (dme.skinned && !options.noSkin) skinWhere = findSkin(mesh, dme.boneMaps[i], layout);

        if (skinWhere) {
            const skin = readSkin(mesh, skinWhere, dme.boneMaps[i]);
            for (let k = 0; k < mesh.vertexCount * 4; k++) {
                skinBones.push(skin.bones[k]);
                skinWeights.push(skin.weights[k]);
            }
            meshesWithSkin++;
        } else if (skinBones) {
            // A skinned model with an unskinned mesh would desynchronise the
            // sidecar from the OBJ, so the gap is filled rather than skipped.
            for (let k = 0; k < mesh.vertexCount * 4; k++) { skinBones.push(0); skinWeights.push(k % 4 === 0 ? 255 : 0); }
        }

        lines.push(`g ${name}_mesh${i}`);
        for (let v = 0; v < mesh.vertexCount; v++) {
            const x = options.flipX ? -positions[v * 3] : positions[v * 3];
            lines.push(`v ${x} ${positions[v * 3 + 1]} ${positions[v * 3 + 2]}`);
        }

        /*
         * V is flipped on the way out. The DME stores Direct3D-style coordinates
         * with V increasing downward from a top-left origin; OBJ is the OpenGL
         * convention, bottom-left with V increasing upward, and so is Unity's
         * Mesh.uv. Writing the raw value puts every texture on upside down, which
         * on a tiling or largely symmetric material is subtle enough to survive a
         * casual look. --raw-v leaves it alone so the two can be compared.
         */
        if (uvs) {
            for (let v = 0; v < mesh.vertexCount; v++) {
                const u = uvs[v * 2];
                const w = options.rawV ? uvs[v * 2 + 1] : 1 - uvs[v * 2 + 1];
                lines.push(`vt ${u} ${w}`);
            }
        }

        for (let t = 0; t < indices.length; t += 3) {
            const a = vertexBase + indices[t];
            const b = vertexBase + indices[t + 1];
            const c = vertexBase + indices[t + 2];

            // vt runs parallel to v within a mesh, so the two indices coincide.
            const f = uvs ? (n) => `${n}/${n}` : (n) => `${n}`;
            lines.push(reverse ? `f ${f(c)} ${f(b)} ${f(a)}` : `f ${f(a)} ${f(b)} ${f(c)}`);
        }
        lines.push('');

        vertexBase += mesh.vertexCount;
        totalVerts += mesh.vertexCount;
        totalTris += indices.length / 3;
        meshInfo.push({ index: i, where, volume, confidence, reverse, edges, mesh, uvWhere, skinWhere, layout });
    }

    /*
     * The identification is only as good as this. Every mesh chose its widest
     * in-bounds window on its own; if those choices really are the positions,
     * together they must reconstruct the AABB the file declares in its header.
     * Anything else means at least one mesh locked onto the wrong bytes, and a
     * plausible-looking OBJ is the worst possible outcome there, so it is an
     * error rather than a warning.
     */
    const drift = [];
    for (let axis = 0; axis < 3; axis++) {
        const tolerance = Math.max(1e-3, 0.01 * Math.abs(dme.aabbMax[axis] - dme.aabbMin[axis]));
        if (Math.abs(unionLo[axis] - dme.aabbMin[axis]) > tolerance ||
            Math.abs(unionHi[axis] - dme.aabbMax[axis]) > tolerance) {
            drift.push('XYZ'[axis]);
        }
    }
    if (totalVerts > 0 && drift.length > 0) {
        throw new Error(
            `combined mesh bounds do not match the header AABB on ${drift.join('/')} — ` +
            `got (${unionLo.map((n) => n.toFixed(4)).join(', ')}) .. (${unionHi.map((n) => n.toFixed(4)).join(', ')}), ` +
            `expected (${dme.aabbMin.map((n) => n.toFixed(4)).join(', ')}) .. (${dme.aabbMax.map((n) => n.toFixed(4)).join(', ')})`
        );
    }

    /*
     * The sidecar has one entry per OBJ vertex or it is useless. Checked rather
     * than assumed, because a mismatch here is exactly the kind of fault that
     * produces a model which loads, renders, and is skinned to the wrong bones.
     */
    if (skinBones && skinBones.length !== totalVerts * 4) {
        throw new Error(`skin data covers ${skinBones.length / 4} vertices, OBJ writes ${totalVerts}`);
    }

    /*
     * A sidecar built entirely of filler is worse than no sidecar: every vertex
     * reads as rigidly bound to bone 0, which is indistinguishable from real
     * skinning to anything downstream. It is only offered when at least one mesh
     * yielded actual weights — so a flagged-but-weightless model reports
     * skinned: true with skin: null, and the caller can tell the difference.
     */
    const skin = skinBones && meshesWithSkin > 0
        ? { bones: skinBones, weights: skinWeights }
        : null;

    /*
     * Same rule as the skin sidecar: a file built entirely of filler is worse
     * than no file. All-zero uv1 is indistinguishable downstream from a real
     * unwrap that happens to sit at the origin, and it would bind the overlay
     * to one texel of the grunge atlas across the whole model. Only offered
     * when at least one mesh declared a real Texcoord1.
     */
    if (uv1Values && uv1Values.length !== totalVerts * 2) {
        throw new Error(
            `uv1 covers ${uv1Values.length / 2} vertices, OBJ writes ${totalVerts}`);
    }
    const uv1 = uv1Values && meshesWithUv1 > 0 ? uv1Values : null;

    return { dme, name, text: lines.join('\n'), meshInfo, totalVerts, totalTris,
             unionLo, unionHi, meshesWithUvs, meshesWithUv1, uv1,
             layoutNames: [...new Set(meshInfo.map((m) => m.layout && m.layout.name).filter(Boolean))],
             skinned: dme.skinned, meshesWithSkin, skin };
}

function main() {
    const argv = process.argv.slice(2);
    const options = {
        flipX: argv.includes('--flip-x'),
        keepWinding: argv.includes('--keep-winding'),
        noUvs: argv.includes('--no-uvs'),
        noUv1: argv.includes('--no-uv1'),
        rawV: argv.includes('--raw-v')
    };

    const outIndex = argv.findIndex((a) => a === '-o' || a === '--out');
    const outPath = outIndex >= 0 ? argv[outIndex + 1] : null;

    const files = argv.filter((a, i) => !a.startsWith('-') && i !== outIndex + 1);
    if (files.length !== 1) {
        console.error('usage: node dme2obj.js <file.dme> [-o <out.obj>] [--flip-x] [--keep-winding]');
        process.exit(2);
    }

    const file = files[0];
    const result = convert(file, options);
    const dest = outPath || path.join(path.dirname(file), `${result.name}.obj`);

    fs.writeFileSync(dest, result.text + '\n', 'utf8');

    console.log(`=== ${path.basename(file)} ===`);
    for (const info of result.meshInfo) {
        if (info.skipped) {
            console.log(`  mesh ${info.index}: skipped (${info.skipped})`);
            continue;
        }
        const w = info.where;
        console.log(
            `  mesh ${info.index}: layout ${info.layout ? `${info.layout.name} (${info.layout.definition.name}/${info.layout.drawStyle})` : 'NOT DECLARED — scanned'}`
        );
        console.log(
            `    positions     stream ${w.streamIndex} offset ${w.offset} ` +
            `of ${w.bytesPerVertex}B/vertex  [${w.source}]`
        );
        console.log(
            `    uvs           ` + (info.uvWhere
                ? `stream ${info.uvWhere.streamIndex} offset ${info.uvWhere.offset} as ${info.uvWhere.encoding}  [${info.uvWhere.source}]`
                : 'none')
        );
        console.log(
            `    bounds        (${w.lo.map((n) => n.toFixed(4)).join(', ')})` +
            ` .. (${w.hi.map((n) => n.toFixed(4)).join(', ')})`
        );
        const e = info.edges;
        console.log(
            `    surface       ${(e.closedFraction * 100).toFixed(1)}% closed ` +
            `(${e.shared}/${e.total} edges shared, ${e.boundary} boundary)`
        );
        console.log(
            `    signed volume ${info.volume.toFixed(2)} ` +
            `(${(info.confidence * 100).toFixed(1)}% of AABB box)`
        );

        /*
         * Both weak signals are called out because they fail differently: a
         * near-zero volume means the test found nothing, an open surface means
         * the test was not entitled to an answer in the first place.
         */
        const weakVolume = info.confidence < 0.02;
        const openSurface = e.closedFraction < 0.9;
        console.log(
            `    winding       ${info.reverse ? 'reversed' : 'as-is'}` +
            (weakVolume ? '  — UNRELIABLE: signed volume near zero'
                : openSurface ? '  — LOW CONFIDENCE: surface is open, volume test assumes closed'
                : '  — confident')
        );
    }
    console.log(
        `  bounds check  combined meshes reproduce the header AABB ` +
        `(${result.unionLo.map((n) => n.toFixed(4)).join(', ')}) .. ` +
        `(${result.unionHi.map((n) => n.toFixed(4)).join(', ')})`
    );
    if (options.flipX) console.log('  X negated (--flip-x)');
    if (result.dme.trailing !== 0) {
        console.log(`  note: ${result.dme.trailing} trailing byte(s) after the draw-call table, not needed for geometry`);
    }
    console.log(`  wrote ${result.totalVerts} verts / ${result.totalTris} tris -> ${dest}`);
}

if (require.main === module) main();

module.exports = { convert, convertBuffer, findPositions, findUvs, findSkin, readSkin, readUvs, half };
