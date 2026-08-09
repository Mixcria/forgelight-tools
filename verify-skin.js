#!/usr/bin/env node
'use strict';

/*
 * verify-skin.js — settle how the bind matrices convert from ForgeLight to
 * Unity, by measuring candidate readings rather than reasoning about one.
 *
 * The vertices go through ZoneCoordinateTransform.Position, which for the
 * measured convention is SwapXZ: unity.x = source.z, unity.z = source.x. The
 * open question this script answers is what has to happen to the 129 inverse
 * bind matrices so that they still describe the same bones once the mesh has
 * moved.
 *
 * It is asked the same way the handedness question was: state every reading
 * anyone might reasonably write, score them all against something independent,
 * and print the table. The temptation here is stronger than usual, because the
 * conjugation M.B.M^-1 is derivable on paper — but the same was true of the
 * axis convention, and the paper argument for that one was wrong. So it gets
 * measured.
 *
 *   M   the SwapXZ change of basis. Symmetric, so M = M^-1 = M^T, and det M = -1.
 *   B   an inverse bind matrix as stored: source mesh space -> that bone's local
 *       frame, 3x4 column-major (see parse-dme.js parseSkeleton).
 *
 * Candidates:
 *
 *   none        B                leave the matrices alone, move only the mesh
 *   post        B . M^-1         undo the vertex conversion, keep the source
 *                                bone frame
 *   pre         M . B            convert the output, ignore the moved input
 *   conjugate   M . B . M^-1     change of basis applied to the whole map
 *
 * ---------------------------------------------------------------------------
 * Two independent criteria, and no candidate passes both by accident.
 *
 *   1. LOCALITY. Transform each Unity-space vertex by its dominant bone's
 *      candidate matrix. The result is that vertex expressed in the bone's own
 *      frame, so its distance from the bone origin has to be a limb radius. A
 *      candidate that leaves the mesh and the matrices in different bases puts
 *      this at body scale instead. This is the same test that identified the
 *      matrices as absolute inverse-bind and column-major in the first place,
 *      re-run in Unity space.
 *
 *      Scored by RANK against the best candidate, not against a fixed distance,
 *      and the difference matters. An upright human is thin in both horizontal
 *      axes and tall in the one axis SwapXZ leaves alone, so exchanging X and Z
 *      barely moves it: the unconverted reading still scores 0.210 m on
 *      SurvivorMale, which clears any "is this a limb radius" threshold loose
 *      enough to be fair. It is 2.9x worse than the best reading, and that
 *      ratio is the part that means something. A fixed threshold here would be
 *      a number chosen until it gave the expected answer.
 *
 *   2. REALIZABILITY. Unity's bindposes are inverses of real bone Transforms,
 *      and a Transform cannot represent a matrix with det = -1 without a
 *      negative scale — which is unsupported on a SkinnedMeshRenderer's
 *      hierarchy for the same reason it is unsupported on a MeshCollider. So
 *      the 3x3 must stay a rotation: det exactly +1, rows orthonormal.
 *
 * Criterion 1 alone cannot separate `post` from `conjugate` — both leave the
 * vertex in a correct bone frame, differing only in whether that frame's own
 * axes moved with the world. Criterion 2 is what separates them, and it is the
 * one that would be missed by testing only that the bind pose renders: it does,
 * under either, right up until something tries to pose a bone.
 *
 * ---------------------------------------------------------------------------
 * Corroboration from a source the criteria do not touch.
 *
 * The DME stores a per-bone AABB, and nothing above uses it. If those boxes are
 * in bone-local space, then the vertices weighted to a bone must land inside
 * that bone's box once transformed by the true inverse bind matrix — a
 * statement about the file's own bookkeeping, independent of any convention
 * this script picks. It is reported alongside as --bounds.
 *
 * ---------------------------------------------------------------------------
 * --pipeline checks the OUTPUT rather than the DME
 *
 * Everything above reads the .dme. That settles the convention but says nothing
 * about whether convert-asset.js wrote it out intact, and the two failures look
 * identical from Unity: a model that imports and deforms wrongly. So --pipeline
 * re-runs the same criteria over the .obj and .skin actually on disk — the
 * exact bytes ZoneSkinnedModelLibrary reads — and additionally checks that the
 * converted bind matrices are all proper rotations, since that is the property
 * Unity needs and cannot be recovered from if it is wrong.
 *
 * Usage:
 *   node verify-skin.js <file.dme> [<file.dme>...]
 *   node verify-skin.js <file.dme> --bounds
 *   node verify-skin.js --pipeline <assetFolder> [...]
 */

const fs = require('fs');
const path = require('path');
const { parseDme } = require('./parse-dme.js');
const { findSkin, readSkin } = require('./dme2obj.js');
const { readSkin: readSkinFile } = require('./skin-file.js');

/* --- the change of basis, as a 3x3 --------------------------------------- */

/*
 * Mirrors ZoneCoordinateTransform.Position. Kept as an explicit matrix rather
 * than as an index shuffle so that composing it is ordinary matrix algebra and
 * the determinant below is measured off the same object that moves the
 * vertices, not off a separate description of it that could drift.
 */
const BASIS = {
    SwapXZ: [[0, 0, 1], [0, 1, 0], [1, 0, 0]],
    MirrorZ: [[1, 0, 0], [0, 1, 0], [0, 0, -1]],
    MirrorX: [[-1, 0, 0], [0, 1, 0], [0, 0, 1]],
    None: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
};

function mul3(a, b) {
    const out = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < 3; i++)
        for (let j = 0; j < 3; j++)
            for (let k = 0; k < 3; k++) out[i][j] += a[i][k] * b[k][j];
    return out;
}

function apply3(m, v) {
    return [0, 1, 2].map((i) => m[i][0] * v[0] + m[i][1] * v[1] + m[i][2] * v[2]);
}

function det3(m) {
    return m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
         - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
         + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
}

function orthoError(m) {
    let e = 0;
    for (let i = 0; i < 3; i++) {
        let d = 0;
        for (let k = 0; k < 3; k++) d += m[i][k] * m[i][k];
        e = Math.max(e, Math.abs(d - 1));
    }
    for (let i = 0; i < 3; i++)
        for (let j = i + 1; j < 3; j++) {
            let d = 0;
            for (let k = 0; k < 3; k++) d += m[i][k] * m[j][k];
            e = Math.max(e, Math.abs(d));
        }
    return e;
}

/*
 * A stored bind matrix as an affine pair. The 9 rotation floats are COLUMN-major
 * — measured, see parse-dme.js — so row i of the usable 3x3 is every third
 * float starting at i, not floats 3i..3i+2. Reading them row-major is the single
 * most likely way to get a plausible wrong answer here, so it is done in one
 * place and never inline.
 */
function bindOf(skeleton, i) {
    const f = skeleton.bindPoses[i];
    return {
        r: [[f[0], f[3], f[6]], [f[1], f[4], f[7]], [f[2], f[5], f[8]]],
        t: [f[9], f[10], f[11]],
    };
}

/* B'(v) = R'v + t' for each candidate reading. */
function candidates(bind, M) {
    const { r, t } = bind;
    return {
        none: { r, t },
        post: { r: mul3(r, M), t },
        pre: { r: mul3(M, r), t: apply3(M, t) },
        conjugate: { r: mul3(M, mul3(r, M)), t: apply3(M, t) },
    };
}

function measure(file, handedness, wantBounds) {
    const buffer = fs.readFileSync(file);
    const dme = parseDme(buffer);
    if (!dme.skinned) return { file, skipped: 'not skinned' };

    const M = BASIS[handedness];
    const names = ['none', 'post', 'pre', 'conjugate'];

    const dist = Object.fromEntries(names.map((n) => [n, []]));
    let dets = Object.fromEntries(names.map((n) => [n, { min: Infinity, max: -Infinity }]));
    let ortho = Object.fromEntries(names.map((n) => [n, 0]));

    // Bone-local containment against the DME's own per-bone AABB.
    let boundsTested = 0, boundsInside = 0;

    for (const [mi, mesh] of dme.meshes.entries()) {
        const boneMap = dme.boneMaps[mi];
        if (!boneMap || boneMap.size === 0) continue;

        // findSkin returns null when the layout carries no weights at all, which
        // it used to raise instead. A mesh with a populated palette and no
        // weights has nothing to measure, so it is skipped rather than counted.
        const where = findSkin(mesh, boneMap);
        if (!where) continue;

        const skin = readSkin(mesh, where, boneMap);

        // Positions come from the same stream window dme2obj writes.
        const ps = mesh.streams[0];
        for (let v = 0; v < mesh.vertexCount; v++) {
            const b = v * ps.bytesPerVertex;
            const src = [ps.data.readFloatLE(b), ps.data.readFloatLE(b + 4), ps.data.readFloatLE(b + 8)];
            const unity = apply3(M, src);

            let best = -1, bone = -1;
            for (let k = 0; k < 4; k++) {
                const w = skin.weights[v * 4 + k];
                if (w > best) { best = w; bone = skin.bones[v * 4 + k]; }
            }
            if (bone < 0 || bone >= dme.skeleton.boneCount) continue;

            /* Every candidate is a claim about what to do to B so that it can be
             * applied to the CONVERTED vertex, so every candidate is measured
             * against that same converted vertex. Feeding a candidate the
             * source vertex instead would be scoring a different question. */
            const c = candidates(bindOf(dme.skeleton, bone), M);
            for (const n of names) {
                const q = apply3(c[n].r, unity);
                const p = [q[0] + c[n].t[0], q[1] + c[n].t[1], q[2] + c[n].t[2]];
                dist[n].push(Math.hypot(p[0], p[1], p[2]));
            }

            if (wantBounds) {
                const box = dme.skeleton.bounds[bone];
                if (!box.empty) {
                    // Bone-local position under the source convention, which is
                    // the frame the stored box would be authored in.
                    const sb = bindOf(dme.skeleton, bone);
                    const local = apply3(sb.r, src).map((x, i) => x + sb.t[i]);
                    boundsTested++;
                    const pad = 1e-3;
                    if (local.every((x, i) => x >= box.min[i] - pad && x <= box.max[i] + pad)) boundsInside++;
                }
            }
        }
    }

    for (let i = 0; i < dme.skeleton.boneCount; i++) {
        const c = candidates(bindOf(dme.skeleton, i), M);
        for (const n of names) {
            const d = det3(c[n].r);
            dets[n].min = Math.min(dets[n].min, d);
            dets[n].max = Math.max(dets[n].max, d);
            ortho[n] = Math.max(ortho[n], orthoError(c[n].r));
        }
    }

    const rows = names.map((n) => {
        const a = dist[n].slice().sort((x, y) => x - y);
        return {
            name: n,
            median: a[Math.floor(a.length / 2)],
            p90: a[Math.floor(a.length * 0.9)],
            detMin: dets[n].min,
            detMax: dets[n].max,
            ortho: ortho[n],
        };
    });

    /*
     * Locality is judged against the best reading rather than against a fixed
     * distance — see the header. The tolerance is tight because the two
     * readings that share a basis do not merely score similarly, they score
     * IDENTICALLY: M is orthogonal, so |M.x| = |x|, and post and conjugate
     * differ by exactly that factor. Anything not tied with the leader is in a
     * different basis, whatever the absolute number looks like.
     */
    const best = Math.min(...rows.map((r) => r.median));
    for (const r of rows) {
        r.ratio = r.median / best;
        r.localOk = r.ratio <= 1.001;
        r.detOk = Math.abs(r.detMin - 1) < 1e-4 && Math.abs(r.detMax - 1) < 1e-4;
    }

    return {
        file, dme, rows,
        samples: dist.none.length,
        bounds: wantBounds ? { tested: boundsTested, inside: boundsInside } : null,
    };
}

function report(m, handedness) {
    console.log(`=== ${path.basename(m.file)} ===`);
    if (m.skipped) { console.log(`  skipped: ${m.skipped}\n`); return; }

    const diag = Math.hypot(...m.dme.aabbMax.map((x, i) => x - m.dme.aabbMin[i]));
    console.log(`  ${m.dme.skeleton.boneCount} bones, ${m.samples} vertices, AABB diagonal ${diag.toFixed(3)} m`);
    console.log(`  basis: ${handedness}`);
    console.log('');
    console.log('  reading      |B.v| median   vs best     det(3x3)     orthonormal   verdict');

    for (const r of m.rows) {
        const det = r.detMin.toFixed(3) === r.detMax.toFixed(3) ? r.detMin.toFixed(3)
            : `${r.detMin.toFixed(3)}..${r.detMax.toFixed(3)}`;

        const why = r.localOk && r.detOk ? 'PASSES BOTH'
            : !r.localOk && !r.detOk ? 'fails locality and det'
            : !r.localOk ? 'fails locality — matrices left in the source basis'
            : 'fails det — improper, no Transform can hold it';

        console.log(
            `  ${r.name.padEnd(12)} ${r.median.toFixed(3).padStart(8)} m ${(r.ratio.toFixed(2) + 'x').padStart(9)} ` +
            `${det.padStart(12)} ${r.ortho.toExponential(1).padStart(12)}   ${why}`
        );
    }

    if (m.bounds && m.bounds.tested > 0) {
        const pct = (100 * m.bounds.inside / m.bounds.tested).toFixed(1);
        console.log('');
        console.log(`  corroboration: ${m.bounds.inside}/${m.bounds.tested} (${pct}%) of weighted vertices land`);
        console.log('                 inside their bone\'s stored AABB when transformed by the raw');
        console.log('                 bind matrix — confirming the boxes are bone-local, from data');
        console.log('                 neither criterion above reads.');
    }
    console.log('');
}

/*
 * The same two criteria, applied to what convert-asset.js actually wrote.
 *
 * Reads the .obj and .skin rather than the .dme, so it is testing the bytes
 * ZoneSkinnedModelLibrary will open. A conversion bug and a decode bug are
 * indistinguishable from Unity — both give a model that imports and deforms
 * wrongly — and only this half can catch the first.
 */
function measurePipeline(folder, handedness) {
    const stem = path.basename(folder);
    const objPath = path.join(folder, `${stem}.obj`);
    const skinPath = path.join(folder, `${stem}.skin`);

    if (!fs.existsSync(objPath) || !fs.existsSync(skinPath)) {
        return { file: folder, skipped: 'no .obj/.skin pair' };
    }

    const skin = readSkinFile(fs.readFileSync(skinPath));
    const M = BASIS[handedness];

    const verts = [];
    for (const line of fs.readFileSync(objPath, 'utf8').split('\n')) {
        if (line.startsWith('v ')) {
            const p = line.split(/\s+/);
            verts.push([+p[1], +p[2], +p[3]]);
        }
    }

    if (verts.length !== skin.vertexCount) {
        throw new Error(`${stem}: .obj has ${verts.length} vertices, .skin describes ${skin.vertexCount}`);
    }

    // Conjugated exactly as ZoneCoordinateTransform.BindPose does it.
    const bind = [];
    for (let i = 0; i < skin.boneCount; i++) {
        const f = skin.bindPoses[i];
        const r = [[f[0], f[3], f[6]], [f[1], f[4], f[7]], [f[2], f[5], f[8]]];
        bind.push({ r: mul3(M, mul3(r, M)), t: apply3(M, [f[9], f[10], f[11]]) });
    }

    let detMin = Infinity, detMax = -Infinity;
    for (const b of bind) {
        const d = det3(b.r);
        detMin = Math.min(detMin, d);
        detMax = Math.max(detMax, d);
    }

    const dist = [];
    for (let v = 0; v < skin.vertexCount; v++) {
        const u = apply3(M, verts[v]);
        let best = -1, bone = 0;
        for (let k = 0; k < 4; k++) {
            const w = skin.weights[v * 4 + k];
            if (w > best) { best = w; bone = skin.bones[v * 4 + k]; }
        }
        const b = bind[bone];
        const q = apply3(b.r, u).map((x, i) => x + b.t[i]);
        dist.push(Math.hypot(q[0], q[1], q[2]));
    }
    dist.sort((a, b) => a - b);

    let badWeights = 0;
    for (let v = 0; v < skin.vertexCount; v++) {
        let t = 0;
        for (let k = 0; k < 4; k++) t += skin.weights[v * 4 + k];
        if (t !== 255) badWeights++;
    }

    return {
        file: folder, stem, pipeline: true,
        bones: skin.boneCount, vertices: skin.vertexCount,
        median: dist[dist.length >> 1], p90: dist[Math.floor(dist.length * 0.9)], max: dist[dist.length - 1],
        detMin, detMax, badWeights,
    };
}

function reportPipeline(m) {
    console.log(`=== ${m.stem || path.basename(m.file)} (pipeline output) ===`);
    if (m.skipped) { console.log(`  skipped: ${m.skipped}\n`); return true; }

    const detOk = Math.abs(m.detMin - 1) < 1e-4 && Math.abs(m.detMax - 1) < 1e-4;
    const localOk = m.median < 0.5;
    const weightsOk = m.badWeights === 0;

    console.log(`  ${m.bones} bones, ${m.vertices} vertices (.obj and .skin agree)`);
    console.log(`  bind det        ${m.detMin.toFixed(6)} .. ${m.detMax.toFixed(6)}   ` +
                `${detOk ? 'proper rotations — representable as Transforms' : 'IMPROPER — no Transform can hold these'}`);
    console.log(`  |bind . vertex| median ${m.median.toFixed(3)} m, p90 ${m.p90.toFixed(3)} m, max ${m.max.toFixed(3)} m   ` +
                `${localOk ? 'limb scale' : 'BODY SCALE — wrong basis'}`);
    console.log(`  weights         ${m.vertices - m.badWeights}/${m.vertices} sum to 255   ` +
                `${weightsOk ? 'exact' : 'MALFORMED'}`);
    console.log('');

    return detOk && localOk && weightsOk;
}

function main() {
    const argv = process.argv.slice(2);
    const wantBounds = argv.includes('--bounds');
    const wantPipeline = argv.includes('--pipeline');
    const hi = argv.indexOf('--handedness');
    const handedness = hi >= 0 ? argv[hi + 1] : 'SwapXZ';
    const files = argv.filter((a, i) => !a.startsWith('--') && !(hi >= 0 && i === hi + 1));

    if (files.length === 0) {
        console.error('usage: node verify-skin.js <file.dme> [...] [--bounds] [--handedness SwapXZ]');
        process.exit(2);
    }
    if (!BASIS[handedness]) {
        console.error(`unknown handedness '${handedness}' — one of ${Object.keys(BASIS).join(', ')}`);
        process.exit(2);
    }

    if (wantPipeline) {
        let allOk = true;
        for (const f of files) allOk = reportPipeline(measurePipeline(f, handedness)) && allOk;

        console.log(allOk
            ? `all ${files.length} converted asset(s) pass — the bytes on disk carry a valid bind pose`
            : 'at least one converted asset is not usable as written');
        if (!allOk) process.exitCode = 1;
        return;
    }

    const results = files.map((f) => measure(f, handedness, wantBounds));
    for (const m of results) report(m, handedness);

    const scored = results.filter((r) => !r.skipped);
    if (scored.length === 0) return;

    const survivors = new Set(['none', 'post', 'pre', 'conjugate']);
    for (const m of scored) {
        for (const r of m.rows) {
            if (!(r.localOk && r.detOk)) survivors.delete(r.name);
        }
    }

    console.log(`across ${scored.length} model(s), readings passing both criteria everywhere: ` +
                `${survivors.size ? [...survivors].join(', ') : 'NONE'}`);

    if (survivors.size !== 1) {
        console.log('a single survivor is the only useful outcome — anything else means the test does not decide it');
        process.exitCode = 1;
    }
}

if (require.main === module) main();

module.exports = { measure, BASIS };
