#!/usr/bin/env node
'use strict';

/*
 * verify-tangents.js — what is actually in the Tangent and Binormal lanes?
 *
 * materials_3.xml declares them, and a declaration is a claim about intent
 * rather than about bytes. Two things make this one worth testing rather than
 * adopting:
 *
 *   - FloraModel stores both as float32[3], and a tangent is conventionally a
 *     float4 whose w carries the handedness of the bitangent. Three components
 *     means either the handedness is elsewhere, or is constant, or the second
 *     lane is a real bitangent and there is nothing to reconstruct.
 *
 *   - FloraModel declares NO Normal element at all. If the frame is
 *     (T, B, N=T x B) then flora normals are recoverable and flora lighting is
 *     possible; if the two lanes are not orthogonal, they are not a frame and
 *     the normal has to come from the geometry.
 *
 * ---------------------------------------------------------------------------
 * THE TESTS
 *
 * All four are per-triangle or per-vertex measurements against quantities the
 * lanes cannot influence — the positions and the UVs.
 *
 *   1. LENGTH. A tangent frame is normalised. Reported as a distribution, not
 *      a yes/no, because ubyte4n quantises to 1/127 and a mean of 0.995 with a
 *      tight spread is a unit vector stored in bytes, while a mean of 0.7 is
 *      something else.
 *
 *   2. THE ANALYTIC TANGENT. For a triangle with edges e1, e2 and UV deltas
 *      (du1,dv1), (du2,dv2), the direction in which u increases is
 *
 *          T = (dv2*e1 - dv1*e2) / (du1*dv2 - du2*dv1)
 *
 *      This is derived from the UV parameterisation alone. If the stored lane
 *      agrees with it, the lane is the tangent — nothing else in a mesh points
 *      that way.
 *
 *   3. THE ANALYTIC BITANGENT, the same construction for v:
 *
 *          B = (du1*e2 - du2*e1) / (du1*dv2 - du2*dv1)
 *
 *      A lane that matches THIS and not the tangent is a binormal, and the
 *      distinction matters because binding a bitangent as a tangent tilts every
 *      normal-mapped highlight by 90 degrees rather than breaking it visibly.
 *
 *   4. HANDEDNESS, and where it is stored. T x B is compared against the
 *      AREA-WEIGHTED SMOOTHED vertex normal, not against the face normal.
 *      That distinction is the whole test: against face normals the agreement
 *      looks mediocre (median 0.93, mean 0.5) and against smoothed normals it
 *      is |dot| median 1.000, because these meshes carry smoothed shading
 *      normals and a face normal is simply a different quantity. Reading the
 *      first number as "the frame is unreliable" would be wrong, and it is the
 *      number a casual test produces.
 *
 *      The sign is then cross-tabulated against the tangent lane's fourth
 *      component, which is the thing a float3 tangent does not have and a
 *      ubyte4n one does.
 *
 * Degenerate triangles are excluded rather than clamped: a zero-area UV
 * triangle makes the determinant vanish and the analytic tangent is undefined
 * there, so including it would inject noise and call it disagreement. The count
 * excluded is reported.
 *
 * Vertices where |dot(T x B, smoothed N)| < 0.9 are excluded from the
 * cross-tabulation only. A vertex whose smoothed normal genuinely disagrees
 * with its shading frame — a hard edge averaged across a crease — has no sign
 * to predict, and scoring it either way measures the smoothing rather than the
 * handedness.
 *
 * ---------------------------------------------------------------------------
 * WHAT IT FOUND
 *
 *   |T| = |B| = 1.000 exactly on Float3 lanes, 0.997..1.006 on ubyte4n, which
 *   is quantisation. dot(T, B) is 0.000 exactly on Float3 and 0.002 median on
 *   ubyte4n: an authored orthonormal pair, not two independently fitted vectors.
 *
 *   The lanes are what they are declared to be. Stored T against the analytic
 *   tangent is median 0.997 SIGNED on FloraModel and 0.98-1.00 on every other
 *   layout, while stored T against the analytic bitangent is median 0.02-0.13.
 *
 *   The binormal is NEGATED relative to the analytic bitangent: stored B
 *   against analytic B is median -0.98 to -1.00 signed, |0.98| unsigned, on
 *   every layout. So the stored lane runs along DECREASING v. This is
 *   consistent with the V flip dme2obj already applies on write and is stated
 *   here so the two conventions are not applied twice.
 *
 *   NO model layout in use carries a Normal element — not FloraModel, not
 *   SuperStructure, Structure, StructureVertColor, BumpRigid, CharacterVertColor,
 *   Foliage or TwoSided. The normal is not stored; it is reconstructed:
 *
 *       N = -w * (T x B)        equivalently  w * (B x T)
 *
 *   where w is the tangent lane's fourth component. On ubyte4n tangents that
 *   byte takes exactly two values corpus-wide, 255 and 0, decoding to +1 and
 *   -1; the binormal's fourth byte is a constant 255 and carries nothing. The
 *   relation holds on 87,193 of 87,387 qualifying vertices of SuperStructure
 *   (99.78%) and 72,835 of 72,916 of CharacterVertColor (99.89%).
 *
 *   FloraModel's tangent is Float3 and so has no w. It does not need one: its
 *   binormal is stored explicitly and dot(T x B, smoothed N) is negative
 *   throughout (median -0.998, p90 -0.426), which is the w = +1 case. Flora
 *   normals are therefore B x T with no sign to recover.
 *
 * Usage:
 *   node verify-tangents.js [--layout FloraModel] [--limit N] [--manifest <p>]
 *   node verify-tangents.js --models A.dme,B.dme
 */

const { Assets } = require('./resolve-asset.js');
const { parseDme } = require('./parse-dme.js');
const { loadLayoutTable, findElement, readElement } = require('./vertex-layout.js');
const dme2obj = require('./dme2obj.js');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.sqrt(dot(a, a));
const norm = (a) => { const l = len(a); return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : null; };

/*
 * ubyte4n holds a signed direction as 0..255 around 127.5, so the expansion is
 * 2x-1 on the normalised value. Applied here rather than in vertex-layout.js
 * because the same encoding also carries BlendIndices, where the bias would be
 * nonsense — the type says how to get the bytes out, not what they mean.
 */
function decodeDirection(raw, type) {
    const t = String(type).toLowerCase();
    if (t === 'ubyte4n' || t === 'd3dcolor') {
        return [raw[0] / 255 * 2 - 1, raw[1] / 255 * 2 - 1, raw[2] / 255 * 2 - 1, raw[3] / 255 * 2 - 1];
    }
    return raw;
}

function stats(values) {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mean = values.reduce((s, v) => s + v, 0) / values.length;
    const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
    return { n: values.length, mean, min: sorted[0], p10: q(0.1), median: q(0.5), p90: q(0.9), max: sorted[sorted.length - 1] };
}

function fmt(s, digits = 3) {
    return s ? `median ${s.median.toFixed(digits)}  mean ${s.mean.toFixed(digits)}  [${s.min.toFixed(digits)} .. ${s.max.toFixed(digits)}]  p10 ${s.p10.toFixed(digits)} p90 ${s.p90.toFixed(digits)}` : '-';
}

/**
 * Area-weighted vertex normals. The cross product is left unnormalised on
 * purpose — its magnitude is twice the triangle area, so accumulating it
 * weights each face by its own area, which is what "smoothed normal" means
 * everywhere that matters and what a renderer's own smoothing produces.
 */
function smoothedNormals(positions, indices, vertexCount) {
    const acc = new Float64Array(vertexCount * 3);

    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i], b = indices[i + 1], c = indices[i + 2];
        const p0 = [positions[a * 3], positions[a * 3 + 1], positions[a * 3 + 2]];
        const e1 = sub([positions[b * 3], positions[b * 3 + 1], positions[b * 3 + 2]], p0);
        const e2 = sub([positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2]], p0);
        const n = cross(e1, e2);
        for (const v of [a, b, c]) {
            acc[v * 3] += n[0]; acc[v * 3 + 1] += n[1]; acc[v * 3 + 2] += n[2];
        }
    }
    return acc;
}

function analyseMesh(mesh, layout, positions, uvs, indices, acc) {
    const tanEl = findElement(layout, 'Tangent', 0);
    const binEl = findElement(layout, 'Binormal', 0);
    const nrmEl = findElement(layout, 'Normal', 0);
    if (!tanEl && !binEl) return;

    const readDir = (el, v) => {
        const s = mesh.streams[el.stream];
        return decodeDirection(readElement(s.data, s.bytesPerVertex, v, el), el.type);
    };

    // ---- lengths, and the raw fourth byte ------------------------------
    const rawByte = (el, v) => {
        if (String(el.type).toLowerCase() !== 'ubyte4n' && String(el.type).toLowerCase() !== 'd3dcolor') return null;
        const s = mesh.streams[el.stream];
        return s.data[v * s.bytesPerVertex + el.offset + 3];
    };

    for (let v = 0; v < mesh.vertexCount; v++) {
        if (tanEl) acc.tangentLength.push(len(readDir(tanEl, v).slice(0, 3)));
        if (binEl) acc.binormalLength.push(len(readDir(binEl, v).slice(0, 3)));
        if (nrmEl) acc.normalLength.push(len(readDir(nrmEl, v).slice(0, 3)));
        if (tanEl && tanEl.typeInfo.count === 4) acc.tangentW.push(readDir(tanEl, v)[3]);

        const tw = tanEl ? rawByte(tanEl, v) : null;
        if (tw !== null) acc.tangentWBytes.set(tw, (acc.tangentWBytes.get(tw) || 0) + 1);
        const bw = binEl ? rawByte(binEl, v) : null;
        if (bw !== null) acc.binormalWBytes.set(bw, (acc.binormalWBytes.get(bw) || 0) + 1);
    }

    // ---- N = -w * (T x B), against the SMOOTHED normal -------------------
    if (tanEl && binEl) {
        const smooth = smoothedNormals(positions, indices, mesh.vertexCount);

        for (let v = 0; v < mesh.vertexCount; v++) {
            const T = norm(readDir(tanEl, v).slice(0, 3));
            const B = norm(readDir(binEl, v).slice(0, 3));
            const S = norm([smooth[v * 3], smooth[v * 3 + 1], smooth[v * 3 + 2]]);
            if (!T || !B || !S) continue;
            const N = norm(cross(T, B));
            if (!N) continue;

            const d = dot(N, S);
            acc.crossVsSmoothNormal.push(d);
            if (Math.abs(d) < 0.9) continue;

            const w = rawByte(tanEl, v);
            if (w === null) {
                /* Float3 tangent: no w to test, so record the sign alone. */
                acc.floraSign.push(Math.sign(d));
                continue;
            }
            const wPositive = w >= 128 ? 1 : 0;
            acc.wTable[wPositive][d > 0 ? 1 : 0]++;
        }
    }

    // ---- per-triangle analytic frame -----------------------------------
    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i], b = indices[i + 1], c = indices[i + 2];
        const p0 = [positions[a * 3], positions[a * 3 + 1], positions[a * 3 + 2]];
        const p1 = [positions[b * 3], positions[b * 3 + 1], positions[b * 3 + 2]];
        const p2 = [positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2]];

        const e1 = sub(p1, p0), e2 = sub(p2, p0);
        const faceNormal = norm(cross(e1, e2));
        if (!faceNormal) { acc.degenerate++; continue; }
        if (!uvs) continue;

        const du1 = uvs[b * 2] - uvs[a * 2], dv1 = uvs[b * 2 + 1] - uvs[a * 2 + 1];
        const du2 = uvs[c * 2] - uvs[a * 2], dv2 = uvs[c * 2 + 1] - uvs[a * 2 + 1];
        const det = du1 * dv2 - du2 * dv1;
        if (Math.abs(det) < 1e-12) { acc.degenerate++; continue; }

        const r = 1 / det;
        const T = norm([
            r * (dv2 * e1[0] - dv1 * e2[0]),
            r * (dv2 * e1[1] - dv1 * e2[1]),
            r * (dv2 * e1[2] - dv1 * e2[2]),
        ]);
        const B = norm([
            r * (du1 * e2[0] - du2 * e1[0]),
            r * (du1 * e2[1] - du2 * e1[1]),
            r * (du1 * e2[2] - du2 * e1[2]),
        ]);
        if (!T || !B) { acc.degenerate++; continue; }

        for (const v of [a, b, c]) {
            const storedT = tanEl ? norm(readDir(tanEl, v).slice(0, 3)) : null;
            const storedB = binEl ? norm(readDir(binEl, v).slice(0, 3)) : null;

            /*
             * Scored as |cos| rather than cos, then reported alongside the
             * signed mean. A tangent that is right but stored with the opposite
             * sign convention would score -1 on cos and 1 on |cos|, and those
             * are different findings: the first is a convention to flip, the
             * second is a match.
             */
            if (storedT) {
                acc.tangentVsAnalyticT.push(Math.abs(dot(storedT, T)));
                acc.tangentVsAnalyticTsigned.push(dot(storedT, T));
                acc.tangentVsAnalyticB.push(Math.abs(dot(storedT, B)));
            }
            if (storedB) {
                acc.binormalVsAnalyticB.push(Math.abs(dot(storedB, B)));
                acc.binormalVsAnalyticBsigned.push(dot(storedB, B));
                acc.binormalVsAnalyticT.push(Math.abs(dot(storedB, T)));
            }
            if (storedT && storedB) {
                acc.tangentDotBinormal.push(Math.abs(dot(storedT, storedB)));

                /*
                 * Handedness, with N taken from the geometry rather than from a
                 * stored normal — flora has no Normal element, and using the
                 * face normal keeps the same test applicable to both cases.
                 */
                const h = dot(cross(faceNormal, storedT), storedB);
                acc.handedness.push(h);
                if (h >= 0) acc.handednessPositive++; else acc.handednessNegative++;

                const reconstructed = norm(cross(storedT, storedB));
                if (reconstructed) acc.crossVsFaceNormal.push(dot(reconstructed, faceNormal));
            }
            if (nrmEl && storedT) {
                const storedN = norm(readDir(nrmEl, v).slice(0, 3));
                if (storedN) acc.normalVsFace.push(dot(storedN, faceNormal));
            }
        }
    }
}

function newAcc() {
    return {
        meshes: 0, degenerate: 0, handednessPositive: 0, handednessNegative: 0,
        tangentLength: [], binormalLength: [], normalLength: [], tangentW: [],
        tangentVsAnalyticT: [], tangentVsAnalyticTsigned: [], tangentVsAnalyticB: [],
        binormalVsAnalyticB: [], binormalVsAnalyticBsigned: [], binormalVsAnalyticT: [],
        tangentDotBinormal: [], handedness: [], crossVsFaceNormal: [], normalVsFace: [],
        crossVsSmoothNormal: [], floraSign: [],
        tangentWBytes: new Map(), binormalWBytes: new Map(),
        wTable: [[0, 0], [0, 0]],   // [w<128 | w>=128][dot<0 | dot>0]
    };
}

function report(title, acc) {
    console.log(`\n=== ${title} — ${acc.meshes} meshes, ${acc.degenerate} degenerate triangles skipped ===`);
    console.log(`  |tangent|                    ${fmt(stats(acc.tangentLength))}`);
    console.log(`  |binormal|                   ${fmt(stats(acc.binormalLength))}`);
    if (acc.normalLength.length) console.log(`  |normal|                     ${fmt(stats(acc.normalLength))}`);
    if (acc.tangentW.length) console.log(`  tangent.w                    ${fmt(stats(acc.tangentW))}`);
    console.log(`  |dot(stored T, analytic T)|  ${fmt(stats(acc.tangentVsAnalyticT))}`);
    console.log(`   dot(stored T, analytic T)   ${fmt(stats(acc.tangentVsAnalyticTsigned))}`);
    console.log(`  |dot(stored T, analytic B)|  ${fmt(stats(acc.tangentVsAnalyticB))}`);
    console.log(`  |dot(stored B, analytic B)|  ${fmt(stats(acc.binormalVsAnalyticB))}`);
    console.log(`   dot(stored B, analytic B)   ${fmt(stats(acc.binormalVsAnalyticBsigned))}`);
    console.log(`  |dot(stored B, analytic T)|  ${fmt(stats(acc.binormalVsAnalyticT))}`);
    console.log(`  |dot(stored T, stored B)|    ${fmt(stats(acc.tangentDotBinormal))}`);
    console.log(`   dot(T x B, face normal)     ${fmt(stats(acc.crossVsFaceNormal))}`);
    if (acc.normalVsFace.length) console.log(`   dot(stored N, face normal)  ${fmt(stats(acc.normalVsFace))}`);
    const h = acc.handednessPositive + acc.handednessNegative;
    console.log(`  handedness sign(dot(N x T, B)):  +1 on ${acc.handednessPositive}/${h} (${h ? ((100 * acc.handednessPositive) / h).toFixed(2) : '-'}%), ` +
                `-1 on ${acc.handednessNegative}/${h}`);
    console.log(`  handedness magnitude         ${fmt(stats(acc.handedness.map(Math.abs)))}`);

    console.log(`   dot(T x B, SMOOTHED normal) ${fmt(stats(acc.crossVsSmoothNormal))}`);
    console.log(`  |dot(T x B, SMOOTHED normal)|${fmt(stats(acc.crossVsSmoothNormal.map(Math.abs)))}`);

    const hist = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
        .map(([k, v]) => `${k}:${v}`).join('  ') + `   (${m.size} distinct)`;
    if (acc.tangentWBytes.size) {
        console.log(`  tangent  4th byte            ${hist(acc.tangentWBytes)}`);
        console.log(`  binormal 4th byte            ${hist(acc.binormalWBytes)}`);

        const t = acc.wTable;
        const total = t[0][0] + t[0][1] + t[1][0] + t[1][1];
        const agree = t[1][0] + t[0][1];
        console.log(`  N = -w * (T x B), on the ${total} vertices with |dot| >= 0.9:`);
        console.log(`                          dot>0        dot<0`);
        console.log(`      tangent.w = +1  ${String(t[1][1]).padStart(9)} ${String(t[1][0]).padStart(12)}`);
        console.log(`      tangent.w = -1  ${String(t[0][1]).padStart(9)} ${String(t[0][0]).padStart(12)}`);
        console.log(`      holds on ${agree}/${total} = ${total ? ((100 * agree) / total).toFixed(2) : '-'}%`);
    } else if (acc.floraSign.length) {
        const neg = acc.floraSign.filter((s) => s < 0).length;
        console.log(`  no w component; sign(dot(T x B, smoothed N)) is -1 on ${neg}/${acc.floraSign.length} ` +
                    `(${((100 * neg) / acc.floraSign.length).toFixed(2)}%) — i.e. N = B x T`);
    }
}

function main() {
    const argv = process.argv.slice(2);
    const arg = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
    const wantLayout = arg('--layout', null);
    const limit = Number(arg('--limit', '400'));
    const models = arg('--models', null);

    const assets = new Assets(arg('--manifest', DEFAULT_MANIFEST));
    const table = loadLayoutTable({ assets });

    const names = models ? models.split(',') : assets.names('.dme');
    const byLayout = new Map();
    let scanned = 0;

    for (const name of names) {
        let dme;
        try { dme = parseDme(assets.read(name)); } catch { continue; }

        for (const [i, mesh] of dme.meshes.entries()) {
            if (mesh.vertexCount === 0 || mesh.indexCount === 0) continue;
            const mat = dme.dmat.materials[mesh.materialIndex] || dme.dmat.materials[0];
            if (!mat) continue;
            const layout = table.forMaterial(mat.definitionHash, mesh.streams.map((s) => s.bytesPerVertex));
            if (!layout) continue;
            if (wantLayout && layout.name !== wantLayout) continue;

            const acc = byLayout.get(layout.name) || newAcc();
            byLayout.set(layout.name, acc);
            if (acc.meshes >= limit) continue;

            let positions, uvs, indices;
            try {
                const where = dme2obj.findPositions(mesh, dme.aabbMin, dme.aabbMax, layout);
                positions = new Float64Array(mesh.vertexCount * 3);
                const s = mesh.streams[where.streamIndex];
                for (let v = 0; v < mesh.vertexCount; v++) {
                    const b = v * where.bytesPerVertex + where.offset;
                    positions[v * 3] = s.data.readFloatLE(b);
                    positions[v * 3 + 1] = s.data.readFloatLE(b + 4);
                    positions[v * 3 + 2] = s.data.readFloatLE(b + 8);
                }
                const uvWhere = dme2obj.findUvs(mesh, layout, where);
                uvs = uvWhere ? dme2obj.readUvs(mesh, uvWhere) : null;

                indices = new Uint32Array(mesh.indexCount);
                for (let k = 0; k < mesh.indexCount; k++) {
                    indices[k] = mesh.indexSize === 2 ? mesh.indexData.readUInt16LE(k * 2) : mesh.indexData.readUInt32LE(k * 4);
                    if (indices[k] >= mesh.vertexCount) throw new Error('bad index');
                }
            } catch { continue; }

            acc.meshes++;
            scanned++;
            analyseMesh(mesh, layout, positions, uvs, indices, acc);
        }
    }

    console.log(`scanned ${scanned} meshes across ${byLayout.size} layout(s)`);
    for (const [name, acc] of [...byLayout.entries()].sort((a, b) => b[1].meshes - a[1].meshes)) {
        const l = table.layout(name);
        const t = findElement(l, 'Tangent', 0), b = findElement(l, 'Binormal', 0);
        report(`${name}  (Tangent ${t ? `${t.type}@s${t.stream}:${t.offset}` : 'absent'}, Binormal ${b ? `${b.type}@s${b.stream}:${b.offset}` : 'absent'})`, acc);
    }

    assets.close();
}

if (require.main === module) main();
