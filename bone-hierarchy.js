#!/usr/bin/env node
'use strict';

/*
 * bone-hierarchy.js — what the DME can and cannot tell us about bone parenting,
 * and an oracle for checking a hierarchy recovered from somewhere else.
 *
 * The DME carries 129 absolute inverse-bind matrices and no parent links (see
 * parse-dme.js parseSkeleton — every byte is accounted for and none of it is a
 * parent index). This module is the attempt to recover them anyway, from
 * bind-pose geometry plus skin weights, and an honest account of where that
 * attempt fails.
 *
 * IT DOES NOT PRODUCE A SHIPPABLE HIERARCHY. It produces a subset it can
 * defend, and the point of the subset is <see cref="check"> — the real
 * hierarchy lives in the .mrn the .adr's <AnimationNetwork> names, and when
 * that is decoded this is what says whether the decode is right.
 *
 * ---------------------------------------------------------------------------
 * The signal, and why it is skin weights rather than distance
 *
 * Nearest-neighbour parenting does not work here: the median gap between bones
 * is 0.067 m, thirteen bones have a tie for nearest, and three groups
 * ({0,1}, {73,74,75}, {76,77,78}) are EXACTLY coincident, so no amount of
 * geometric care can order them.
 *
 * Skin weights are much better. A vertex at a joint is blended between the two
 * bones that meet there, so summing min(w_i, w_j) over vertices gives an
 * adjacency score that is about the rig rather than about proximity. It
 * reproduces limb segments at their true lengths — femur 0.417 m, tibia
 * 0.462 m, upper arm 0.271 m — and recovers five three-joint finger chains per
 * hand, mirrored, which is not something a distance heuristic finds.
 *
 * Co-weighting is SYMMETRIC, so it gives adjacency and not direction. Direction
 * comes from rooting the maximum spanning tree at COG.
 *
 * ---------------------------------------------------------------------------
 * Why the result is not shippable: helper bones
 *
 * A helper bone beside a joint — a deltoid, a twist — co-weights strongly with
 * both of its neighbours and weakly with anything further along the limb. The
 * spanning tree therefore threads the chain THROUGH it, making the real limb
 * bone a child of the helper. Rotating the shoulder then fails to drive the arm.
 *
 * The right arm is the worked case. The tree gives 42 -> 61 -> 54 -> 59, whose
 * x-coordinates run 0.04, 0.28, 0.18, 0.38 — it backtracks. The evidence:
 *
 *     42-61  co-weight 28.69   distance 0.271
 *     54-61  co-weight 25.64   distance 0.139
 *     61-59  co-weight  1.98   distance 0.147   <-- far too weak for a chain link
 *     54-59  co-weight 12.24   distance 0.286
 *
 * Bone 61 is a deltoid helper: heavy against both shoulder bones, almost
 * nothing against the elbow, where a real chain link scores 25.99 (59-84).
 *
 * The important part is that BOOTSTRAP CANNOT SEE THIS. Resampling the vertices
 * 200 times returns that link at 100% stability, because the bias is systematic
 * rather than sampling noise. It was caught only because geometry happened to
 * disagree. That is why <see cref="oracle"> excludes links on grounds that have
 * nothing to do with stability, and why the excluded count is a LOWER bound on
 * the error rate — a helper bone that happens to sit monotonically along its
 * limb passes every test here silently.
 *
 * ---------------------------------------------------------------------------
 * What survives
 *
 * Legs, spine, and both hands: about 57 of 129 bones, every link 100% stable
 * under bootstrap, advancing monotonically away from the root, mirror-
 * consistent, and free of the helper signature. Corroborated across meshes —
 * SurvivorMale_FPArms skins the same rig with a different vertex distribution
 * and agrees on adjacency at 92.3% Jaccard.
 *
 * Excluded: both shoulders and elbows (mis-ordered), the head/face cluster
 * (unstable, mirror-violating, partly coincident), and the 55 bones that carry
 * no skin weight in any known mesh and so have no evidence of any kind. Pooling
 * FPArms adds exactly zero of those 55 back.
 *
 * ---------------------------------------------------------------------------
 * THE BONE NAMES ARE KNOWN, AND THEY CONFIRM ALL OF THE ABOVE
 *
 * ThirdPersonMalePhysicsX64.mrn carries a NUL-terminated table of 129 bone
 * names at 0x1dc22bf..0x1dc2890, in its own rig order, from 'worldRoot' to
 * 'camera'. The DME's per-bone hash is the Jenkins hash of that name
 * UPPERCASED — measured: hashing the names as-is matches 1 of 130, uppercased
 * matches 129 (the 130th entry is 0xCD filler). 'COG' matched before only
 * because it is already uppercase, which is exactly the kind of lone
 * coincidence that reads as a dead end.
 *
 * So every DME bone can be named, and the names settle three things this module
 * had to infer:
 *
 *   - 'L_shoulderRoll' and 'R_shoulderRoll' exist. Those are the twist bones
 *     whose co-weighting corrupts the spanning tree, named outright.
 *   - The unweighted bones are 'L_kneeArmor', 'L_hipHolster', 'hat', 'glasses',
 *     'L_weapon', 'backpackUpper', 'L_longCoat_midRear', 'camera' and the like —
 *     equipment and attachment anchors, confirming they deform nothing.
 *   - The five three-joint finger chains this module recovers are
 *     thumbA/B/C, indexA/B/C, middleA/B/C, ringA/B/C, pinkyA/B/C. Every trusted
 *     link checked against a name is anatomically correct.
 *
 * KNOWN FALSE POSITIVE. With names in hand, two trusted links are provably
 * wrong: L_shoulder -> L_shoulderRoll and R_shoulder -> R_shoulderRoll. The
 * real chain is clavicle -> shoulder -> shoulderRoll -> elbow, so the roll bone
 * is the CHILD, and the tree has the pair inverted. Both passed every check
 * here — stable, monotonic, mirror-consistent, not helper-flagged — which is
 * the concrete demonstration that the rejection count is a lower bound on the
 * error rate and not a measure of it. They are excluded by name below, and the
 * fact that they had to be is the reason this module still refuses to emit a
 * hierarchy.
 *
 * Usage:
 *   node bone-hierarchy.js <file.dme> [<file.dme>...]            full report
 *   node bone-hierarchy.js <file.dme> --oracle                   the trusted links only
 *   node bone-hierarchy.js <file.dme> --check parents.json       test a candidate
 *
 * The --check payload is a JSON array of length boneCount, parents[i] being the
 * index of bone i's parent and -1 for a root.
 */

const fs = require('fs');
const { parseDme } = require('./parse-dme.js');
const { findSkin, readSkin } = require('./dme2obj.js');
const { namesForSkeleton } = require('./bone-names.js');

/** ForgeLight's root-of-mass bone, recovered by hashing 'COG'. See parse-dme.js. */
const COG = 3;

/**
 * Links the inference gets wrong that no check here can catch. See the header.
 *
 * Keyed by the DME bone hash rather than by index so it survives a different
 * model of the same rig, and stated as hashes of UPPERCASED names because that
 * is what the DME stores. jenkins('L_SHOULDER') and jenkins('R_SHOULDER').
 *
 * This list existing at all is the argument against shipping the output: it was
 * only possible to write once the .mrn gave up the names, which means anything
 * still wrong for the same reason is still invisible.
 */
const KNOWN_BAD = new Set(['L_SHOULDER', 'R_SHOULDER']);

/** Bootstrap rounds. 200 is well past where the stability figures stop moving. */
const ROUNDS = 200;

const pairKey = (a, b) => (a < b ? a + '_' + b : b + '_' + a);

/* --- geometry ------------------------------------------------------------ */

/**
 * Bone origins in mesh space.
 *
 * The stored matrix maps a mesh-space vertex into the bone's frame, so the bone
 * sits where that map sends to zero: B(x) = Rx + t = 0, x = -R^T t. The 3x3 is
 * COLUMN-major — measured, see parse-dme.js — and reading it row-major yields a
 * matrix that is still orthonormal and still looks like a rotation, so it is
 * done here once and never inline.
 */
function bonePositions(skeleton) {
    const out = [];
    for (let i = 0; i < skeleton.boneCount; i++) {
        const f = skeleton.bindPoses[i];
        const R = [[f[0], f[3], f[6]], [f[1], f[4], f[7]], [f[2], f[5], f[8]]];
        const t = [f[9], f[10], f[11]];
        out.push([0, 1, 2].map(k => -(R[0][k] * t[0] + R[1][k] * t[1] + R[2][k] * t[2])));
    }
    return out;
}

const distance = (P, a, b) => Math.hypot(P[a][0] - P[b][0], P[a][1] - P[b][1], P[a][2] - P[b][2]);

/**
 * Exact reflections in X. Bind translations are exact mirror pairs on this rig —
 * bones 4 and 5 at +/-0.3311, bones 6 and 7 negated outright — so this needs no
 * tolerance beyond float32 noise, and a bone that finds no partner is genuinely
 * unpaired rather than merely off-centre.
 */
function mirrorMap(P) {
    const N = P.length;
    const m = new Array(N).fill(-1);
    for (let i = 0; i < N; i++) {
        if (Math.abs(P[i][0]) < 1e-4) { m[i] = i; continue; }
        for (let j = 0; j < N; j++) {
            if (i === j) continue;
            if (Math.abs(P[i][0] + P[j][0]) < 1e-4 &&
                Math.abs(P[i][1] - P[j][1]) < 1e-4 &&
                Math.abs(P[i][2] - P[j][2]) < 1e-4) { m[i] = j; break; }
        }
    }
    return m;
}

/* --- the co-weight signal ------------------------------------------------ */

/**
 * Every vertex's influence list, across every mesh of every model given.
 *
 * Kept as a flat list rather than accumulated straight into a graph because the
 * bootstrap has to resample it. Vertices with a single influence carry no
 * adjacency information and are dropped.
 */
function influenceLists(files) {
    let skeleton = null;
    const lists = [];
    const perFile = [];

    for (const file of files) {
        const dme = parseDme(fs.readFileSync(file));
        if (!dme.skinned) { perFile.push({ file, skipped: 'not skinned' }); continue; }

        if (!skeleton) skeleton = dme.skeleton;
        else if (dme.skeleton.boneCount !== skeleton.boneCount ||
                 !dme.skeleton.hashes.every((h, i) => h === skeleton.hashes[i])) {
            // A different rig cannot contribute to the same graph, and silently
            // pooling one would produce adjacency between bones that never meet.
            perFile.push({ file, skipped: `different rig (${dme.skeleton.boneCount} bones)` });
            continue;
        }

        const bones = new Set();
        const start = lists.length;

        for (const [mi, mesh] of dme.meshes.entries()) {
            const boneMap = dme.boneMaps[mi];
            if (!boneMap || boneMap.size === 0) continue;

            const where = findSkin(mesh, boneMap);
            const skin = readSkin(mesh, where, boneMap);

            for (let v = 0; v < mesh.vertexCount; v++) {
                const inf = [];
                for (let k = 0; k < 4; k++) {
                    const w = skin.weights[v * 4 + k];
                    if (w > 0) { inf.push([skin.bones[v * 4 + k], w / 255]); bones.add(skin.bones[v * 4 + k]); }
                }
                if (inf.length > 1) { lists.push(inf); }
            }
        }

        /*
         * Each model contributes the same total mass, whatever its vertex
         * budget. Without this a part-body mesh swamps the region it covers:
         * SurvivorMale_FPArms is arms only and carries 4,808 blended vertices
         * against the full body's 3,171, which inflated every arm edge about
         * fourfold (bone 42-61 went 28.7 -> 124.1) and tripped the helper test
         * on the clavicle. That is an artefact of which meshes happened to be
         * passed in, not a fact about the rig, and an oracle that moves when you
         * hand it another model is not an oracle.
         *
         * Scale-invariant downstream: the spanning tree compares edges within
         * one graph and the helper test is a ratio, so normalising changes no
         * conclusion that was not already an artefact.
         */
        const n = lists.length - start;
        for (let i = start; i < lists.length; i++) lists[i].scale = n > 0 ? 1 / n : 0;

        perFile.push({ file, bones: bones.size, blended: n });
    }

    if (!skeleton) throw new Error('none of the given models is skinned');
    return { skeleton, lists, perFile };
}

/** Adjacency scores. `pick` selects indices, so the bootstrap can resample. */
function coweight(lists, pick) {
    const co = new Map();
    const idx = pick || null;
    const n = idx ? idx.length : lists.length;

    for (let s = 0; s < n; s++) {
        const inf = lists[idx ? idx[s] : s];
        const scale = inf.scale ?? 1;
        for (let a = 0; a < inf.length; a++)
            for (let b = a + 1; b < inf.length; b++) {
                const k = pairKey(inf[a][0], inf[b][0]);
                co.set(k, (co.get(k) || 0) + Math.min(inf[a][1], inf[b][1]) * scale);
            }
    }
    return co;
}

/** Maximum spanning tree, rooted. Prim by descending edge weight. */
function spanningTree(co, root) {
    const edges = [...co.entries()]
        .map(([k, w]) => { const [a, b] = k.split('_').map(Number); return { a, b, w }; })
        .sort((x, y) => y.w - x.w);

    const parent = new Map();
    const inTree = new Set([root]);

    for (;;) {
        let best = null;
        for (const e of edges) {
            const ai = inTree.has(e.a), bi = inTree.has(e.b);
            if (ai === bi) continue;               // both in, or both out
            if (!best || e.w > best.w) best = e;
        }
        if (!best) break;

        const child = inTree.has(best.a) ? best.b : best.a;
        parent.set(child, inTree.has(best.a) ? best.a : best.b);
        inTree.add(child);
    }
    return parent;
}

/* --- the analysis -------------------------------------------------------- */

function analyse(files) {
    const { skeleton, lists, perFile } = influenceLists(files);
    const N = skeleton.boneCount;
    const P = bonePositions(skeleton);
    const mirror = mirrorMap(P);

    const co = coweight(lists);
    const tree = spanningTree(co, COG);
    const score = (a, b) => co.get(pairKey(a, b)) || 0;

    /* Bootstrap. Measures whether resampling the same vertices changes the
     * answer — NOT whether the answer is right. See the header: the helper-bone
     * failure is systematic and comes back at 100% every round. */
    const votes = new Map();
    for (let r = 0; r < ROUNDS; r++) {
        const pick = new Array(lists.length);
        for (let i = 0; i < pick.length; i++) pick[i] = (Math.random() * lists.length) | 0;
        for (const [c, p] of spanningTree(coweight(lists, pick), COG)) {
            if (!votes.has(c)) votes.set(c, new Map());
            const v = votes.get(c);
            v.set(p, (v.get(p) || 0) + 1);
        }
    }

    const weighted = new Set([COG]);
    for (const [k] of co) k.split('_').forEach(x => weighted.add(+x));

    const links = [];
    for (const [child, parent] of tree) {
        const v = votes.get(child) || new Map();
        const total = [...v.values()].reduce((a, b) => a + b, 0) || 1;

        /* Advancing away from the root. The only check here that does not read
         * the weights, and so the only one that can catch a systematically
         * mis-ordered chain. */
        const monotonic = parent === COG || distance(P, COG, child) > distance(P, COG, parent);

        const mc = mirror[child], mp = mirror[parent];
        const mirrored = mc >= 0 && mp >= 0 ? (tree.get(mc) === mp) : null;

        /* Helper signature: the bone's two strongest partners are themselves
         * strongly linked, i.e. it hangs beside a joint rather than sitting in
         * the chain. Both partners must be real links or this fires on any leaf
         * whose second-best partner is noise — the fingertips did exactly that. */
        const partners = [...weighted]
            .filter(x => x !== child && score(child, x) > 0)
            .sort((x, y) => score(child, y) - score(child, x));
        let helper = false;
        if (partners.length >= 2) {
            const w0 = score(child, partners[0]), w1 = score(child, partners[1]);
            // Relative, not absolute: the scores are normalised per model, so a
            // fixed cutoff would mean different things for different inputs. The
            // second partner has to be a real link rather than noise, or this
            // fires on every leaf — the fingertips did exactly that.
            if (w1 >= 0.05 * w0) {
                const between = score(partners[0], partners[1]);
                helper = between > 0.5 * Math.min(w0, w1);
            }
        }

        links.push({
            child, parent,
            weight: score(child, parent),
            stability: (v.get(parent) || 0) / total,
            monotonic, mirrored, helper,
            distance: distance(P, child, parent),
        });
    }

    const unweighted = [];
    for (let i = 0; i < N; i++) if (!weighted.has(i)) unweighted.push(i);

    /* Names where the rig is known. Null entries are normal — bone-names.js
     * covers the survivor rig only, and the head and animal rigs are different
     * skeletons that merely share some bones with it. */
    const names = namesForSkeleton(skeleton);

    return { skeleton, N, P, mirror, co, tree, links, unweighted, weighted, perFile, lists, names };
}

/* --- the oracle ---------------------------------------------------------- */

/**
 * The links this module is willing to defend.
 *
 * A link is trusted only when every check agrees: bootstrap-stable, advancing
 * away from the root, mirror-consistent, and not helper-flagged. That is
 * deliberately stricter than "probably right" — the caller is using this to
 * judge somebody else's hierarchy, so a false entry here would condemn a
 * correct decode.
 *
 * Adding models only ever TIGHTENS the result — measured, not assumed: the full
 * body alone trusts 54 links, and pooling FPArms trusts 52, the two clavicles
 * dropping out with nothing appearing that was not there before. So passing
 * more meshes is always safe, and passing fewer can only make the oracle
 * over-confident rather than wrong in the other direction.
 *
 * Returns `links` (child -> parent, trusted) and `rejected` (child -> why).
 */
function oracle(files, opts = {}) {
    const a = files.links ? files : analyse(files);
    const minStability = opts.minStability ?? 0.95;

    const links = new Map();
    const rejected = new Map();

    /* Hashes of the names this module is known to mis-order, resolved against
     * this rig so the exclusion follows the bone rather than an index. */
    const { oneAtATime } = require('./jenkins.js');
    const badHashes = new Set([...KNOWN_BAD].map(n => oneAtATime(n) >>> 0));
    const badIndex = new Set();
    a.skeleton.hashes.forEach((h, i) => { if (badHashes.has(h >>> 0)) badIndex.add(i); });

    for (const l of a.links) {
        const why = [];
        if (l.stability < minStability) why.push(`stability ${(l.stability * 100).toFixed(0)}%`);
        if (!l.monotonic) why.push('backtracks toward root');
        if (l.mirrored === false) why.push('mirror-inconsistent');
        if (l.helper) why.push('helper-bone signature');
        if (badIndex.has(l.child)) why.push('known wrong — roll bone inverted, see header');

        if (why.length === 0) links.set(l.child, l.parent);
        else rejected.set(l.child, why.join(', '));
    }

    return { links, rejected, unweighted: a.unweighted, analysis: a };
}

/**
 * Tests a candidate hierarchy against the oracle.
 *
 * `parents` is an array of length boneCount, parents[i] being bone i's parent
 * and -1 for a root. Reports agreement on the trusted links only; the bones the
 * oracle rejected, and the ones with no skin weight, are counted as untestable
 * rather than as failures — this module has nothing to say about them, and
 * saying it anyway is how an oracle starts lying.
 *
 * Also reports ANCESTRY agreement, which is the more forgiving and often more
 * useful question: a real rig may put a twist bone between two bones this
 * module sees as adjacent, so a decode can disagree on the direct parent while
 * still ordering the chain correctly.
 */
function check(parents, orc) {
    let agree = 0;
    const disagree = [];

    for (const [child, parent] of orc.links) {
        if (parents[child] === parent) agree++;
        else disagree.push({ child, expected: parent, got: parents[child] });
    }

    /* Ancestry: is the oracle's parent still an ancestor, just not immediate? */
    const ancestorOf = (node, maybe) => {
        let cur = parents[node], guard = 0;
        while (cur !== undefined && cur >= 0 && guard++ < 1000) {
            if (cur === maybe) return true;
            cur = parents[cur];
        }
        return false;
    };

    let ancestry = 0;
    for (const [child, parent] of orc.links) if (ancestorOf(child, parent)) ancestry++;

    return {
        tested: orc.links.size,
        agree,
        disagree,
        exact: orc.links.size ? agree / orc.links.size : 0,
        ancestry,
        ancestryRate: orc.links.size ? ancestry / orc.links.size : 0,
        untestable: orc.rejected.size + orc.unweighted.length,
    };
}

/* --- reporting ----------------------------------------------------------- */

function report(a) {
    /* Names make every line of this readable — "L_knee -> L_hip" is checkable
     * at a glance where "21 -> 6" is not, and the whole point of the rejected
     * list is that a human can see why. */
    const nm = (i) => a.names[i] ? `${a.names[i]}(${i})` : `bone${i}`;

    for (const f of a.perFile) {
        const name = f.file.split(/[\\/]/).pop();
        console.log(f.skipped ? `  ${name}: skipped — ${f.skipped}`
                              : `  ${name}: ${f.bones} bones weighted, ${f.blended} blended vertices`);
    }

    const orc = oracle(a);
    console.log(`\nskeleton: ${a.N} bones, ${a.weighted.size} carry weight, ${a.unweighted.length} carry none`);
    console.log(`inferred links: ${a.links.length}`);
    console.log(`  trusted  : ${orc.links.size}`);
    console.log(`  rejected : ${orc.rejected.size}`);

    console.log('\nrejected links and why:');
    for (const [child, why] of [...orc.rejected].sort((x, y) => x[0] - y[0]))
        console.log(`   ${nm(child).padEnd(26)} -> ${nm(a.tree.get(child)).padEnd(26)} ${why}`);

    console.log(`\nbones with no skin weight in any model given (${a.unweighted.length}):`);
    console.log('   ' + a.unweighted.map(nm).join(', '));
    console.log('   these sit in rings around limbs at fixed heights — physics/attachment');
    console.log('   anchors, consistent with the .adr naming ThirdPersonMalePhysics.mrn.');
    console.log('   No skinning evidence exists for them, here or in any other mesh tried.');

    console.log('\nTRUSTED SUBTREE (the oracle):');
    const kids = new Map();
    for (const [c, p] of orc.links) { if (!kids.has(p)) kids.set(p, []); kids.get(p).push(c); }
    const walk = (b, d) => {
        console.log('   ' + '  '.repeat(d) + nm(b) + `  (${a.P[b].map(x => x.toFixed(2)).join(', ')})`);
        for (const c of (kids.get(b) || []).sort((x, y) => x - y)) walk(c, d + 1);
    };
    walk(COG, 0);

    console.log('\nThis is NOT a complete hierarchy and must not be shipped as one.');
    console.log('The rejected links include both shoulders and both elbows; the real');
    console.log('hierarchy is in the .mrn. Use check() to test a decode against the above.');
}

function main() {
    const argv = process.argv.slice(2);
    const wantOracle = argv.includes('--oracle');
    const ci = argv.indexOf('--check');
    const files = argv.filter((x, i) => !x.startsWith('--') && !(ci >= 0 && i === ci + 1));

    if (files.length === 0) {
        console.error('usage: node bone-hierarchy.js <file.dme> [...] [--oracle] [--check parents.json]');
        process.exit(2);
    }

    const a = analyse(files);

    if (ci >= 0) {
        const parents = JSON.parse(fs.readFileSync(argv[ci + 1], 'utf8'));
        const r = check(parents, oracle(a));
        console.log(`checked ${r.tested} trusted links`);
        console.log(`  exact parent match : ${r.agree}/${r.tested}  (${(r.exact * 100).toFixed(1)}%)`);
        console.log(`  still an ancestor  : ${r.ancestry}/${r.tested}  (${(r.ancestryRate * 100).toFixed(1)}%)`);
        console.log(`  untestable bones   : ${r.untestable}`);
        for (const d of r.disagree.slice(0, 25))
            console.log(`    bone ${String(d.child).padStart(3)}: oracle says parent ${d.expected}, candidate says ${d.got}`);
        if (r.exact < 1) process.exitCode = 1;
        return;
    }

    if (wantOracle) {
        const orc = oracle(a);
        for (const [c, p] of [...orc.links].sort((x, y) => x[0] - y[0])) console.log(`${c} ${p}`);
        return;
    }

    report(a);
}

if (require.main === module) main();

module.exports = { analyse, oracle, check, bonePositions, mirrorMap, coweight, spanningTree, COG };
