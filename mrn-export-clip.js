#!/usr/bin/env node
'use strict';

/*
 * mrn-export-clip.js — one .mrn animation clip as JSON a Unity importer can read.
 *
 * Emits per-bone local TRS tracks in Unity's coordinate convention, named with
 * the rig's own bone names and carrying the resolved parent indices, so the
 * Unity side is a loop over AnimationClip.SetCurve and nothing more. It does
 * NOT write a .anim asset: Unity's YAML is off-limits by project rule, and an
 * AnimationClip built in an editor script from this file is the shape the rest
 * of the pipeline already uses.
 *
 * Depends on mrn-anim.js for the container and the sampled channels, and on
 * mrn-rig.js for names and the hierarchy.
 *
 * ---------------------------------------------------------------------------
 * THE UNCHANGING CHANNELS, which a clip is useless without
 *
 * A clip stores only the channels that actually move. Everything else — 116 of
 * 130 positions and 97 of 130 rotations in the run exported here — sits in one
 * UnchangingDataNSA block as a single value per channel. Its layout:
 *
 *   +0x00 u32  unchangingPosNumChannels
 *   +0x04 u32  unchangingQuatNumChannels
 *   +0x08      QuantisationScaleAndOffsetVec3  pos    {offset[3], scale[3]}
 *   +0x20      QuantisationScaleAndOffsetVec3  quat
 *   +0x38 u64  pos data pointer   } struct-relative
 *   +0x40 u64  quat data pointer  }
 *   +0x48      UnchangingKeyVec3[] — u16[3] per channel
 *
 * Pointers here are relative to the struct, not to chunk+0x30 like the rest of
 * the file. The first is always 0x48, which is the struct's own length, and the
 * arithmetic closes on two clips independently: 0x48 + 129*6 rounds to the 0x350
 * of clip 0's quat pointer, and 0x48 + 116*6 to the 0x300 of clip 237's.
 *
 * There is no per-channel mean or quantisation set here, unlike the sampled
 * data — one global range covers all of them, which is why the quat offsets sit
 * at -0.986, -1.000, -0.749 with scales around 2e-5: the full tan-quarter-angle
 * interval, quantised across 16 bits.
 *
 * ---------------------------------------------------------------------------
 * CHANNELS TO BONES
 *
 * Channel k is rig bone k-1 (mrn-anim.js measures this over 1494 clips), so
 * channel 0 has no bone and is dropped. Bone parents come from mrn-rig.js's
 * nameParents, where -1 means the root or one of the two unnamed hierarchy
 * nodes; worldRoot takes -1 for the second reason.
 *
 * ---------------------------------------------------------------------------
 * COORDINATE CONVENTION
 *
 * ForgeLight to Unity is the measured axis swap from the zone importers:
 * unity.x = source.z, unity.z = source.x, y unchanged. It is a transposition,
 * so it reverses handedness, and a rotation conjugated by it comes back with
 * the angle reversed:
 *
 *   position  (x, y, z)    -> (z, y, x)
 *   rotation  (x, y, z, w) -> (-z, -y, -x, w)
 *
 * The rotation form is the same conjugation the zone importer derives by hand
 * for Euler triples — a yaw about up comes back negated, and pitch about source
 * X lands on Unity Z — checked here against that: a pure yaw q = (0, s, 0, c)
 * maps to (0, -s, 0, c), and a pure source-X rotation maps onto Unity Z.
 *
 * Two things the data says about the frame, both reported by --validate:
 *
 *   World up is Y, and survives the swap untouched. COG's offset from
 *   trajectory — the one bone whose parent is world-aligned — is
 *   (-0.003, 0.935, 0.010), a hip height for a person and almost purely Y.
 *
 *   The left/right axis is source Z, which becomes Unity X. L_hip and R_hip
 *   sit at z = +0.0854 and -0.0855, L_clavicle and R_clavicle at +/-0.0366:
 *   exact mirrors. Unity's X is right-handed-screen right, so that is the
 *   correct destination for a lateral offset.
 *
 * Note that bone-to-bone offsets are NOT along world up even for the spine.
 * They run along the PARENT'S LOCAL X — spineMiddle (0.127, 0, 0), neck
 * (0.232, 0, 0), head (0.105, 0, 0), L_knee (0.417, 0, -0.005) — because this
 * rig uses the bone's own axis as X. An earlier version of this comment claimed
 * the spine offsets were 96% along Y, which measurement put at 5.9%: the test
 * was reading a bone-local axis and calling it world up. The distinction
 * matters to anyone converting these offsets, so it is recorded rather than
 * quietly corrected.
 *
 * Usage:
 *   node mrn-export-clip.js <file.mrn> --clip <n> [--out <dir>] [--validate]
 *   node mrn-export-clip.js <file.mrn> --find run   list matching clips
 */

const fs = require('fs');
const path = require('path');
const M = require('./mrn-anim.js');
const { readRig } = require('./mrn-rig.js');
const { dataPath } = require('./paths');

const DEFAULT_OUT = dataPath('anims');

/** UnchangingDataNSA: one value per channel, one global quantisation range. */
function readUnchanging(buf, chunk) {
    const o = chunk.offset + 0x58;
    const base = chunk.offset + 0x30 + Number(buf.readBigUInt64LE(o + 0x68));

    const nPos = buf.readUInt32LE(base);
    const nQuat = buf.readUInt32LE(base + 4);
    const range = a => ({
        offset: [buf.readFloatLE(a), buf.readFloatLE(a + 4), buf.readFloatLE(a + 8)],
        scale: [buf.readFloatLE(a + 12), buf.readFloatLE(a + 16), buf.readFloatLE(a + 20)],
    });
    const posRange = range(base + 8), quatRange = range(base + 32);
    const posPtr = base + Number(buf.readBigUInt64LE(base + 56));
    const quatPtr = base + Number(buf.readBigUInt64LE(base + 64));

    const read = (at, n, r) => {
        const out = [];
        for (let i = 0; i < n; i++) {
            const a = at + i * 6;
            const raw = [buf.readUInt16LE(a), buf.readUInt16LE(a + 2), buf.readUInt16LE(a + 4)];
            out.push(raw.map((v, k) => v * r.scale[k] + r.offset[k]));
        }
        return out;
    };
    return {
        nPos, nQuat, posRange, quatRange,
        pos: read(posPtr, nPos, posRange),
        quat: read(quatPtr, nQuat, quatRange),
    };
}

const toUnityPos = p => [p[2], p[1], p[0]];
const toUnityQuat = q => [-q[2], -q[1], -q[0], q[3]];

/**
 * Assemble every channel's full track, sampled or not.
 *
 * Returns arrays indexed by channel (0..numChannelSets-1). A constant channel
 * gets a single value and `constant: true`, which is most of them and is what
 * keeps the JSON to a sane size — writing 21 identical keys for 97 bones would
 * quadruple the file for no information.
 */
function buildTracks(buf, anim, section, unchanging) {
    const dec = M.decodeSection(buf, anim, section);
    const n = anim.numChannelSets;
    const pos = new Array(n).fill(null), rot = new Array(n).fill(null);

    anim.unchangingPos.channels.forEach((ch, i) => {
        pos[ch] = { constant: true, values: [unchanging.pos[i]] };
    });
    anim.unchangingQuat.channels.forEach((ch, i) => {
        rot[ch] = { constant: true, values: [unchanging.quat[i]] };
    });
    for (const p of dec.positions) pos[p.channel] = { constant: false, values: p.track.map(k => k.value) };
    for (const q of dec.quats) rot[q.channel] = { constant: false, values: q.track.map(k => k.tqa) };

    return { pos, rot, dec };
}

const tqaToQuat = M.tqaToQuat;
const qAngle = (a, b) => {
    let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
    return 2 * Math.acos(Math.min(1, Math.abs(d))) * 180 / Math.PI;
};
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function exportClip(buf, index, opts = {}) {
    const chunks = M.walkChunks(buf);
    const anims = chunks.filter(c => c.type === M.TYPE.ANIM);
    const names = M.readClipNames(buf, chunks);
    const rig = readRig(buf);

    const chunk = anims[index];
    const anim = M.readAnim(buf, chunk);
    const found = M.findSection(buf, anim);
    if (!found.length) throw new Error(`clip ${index} has no single-section keyframe data`);
    const unchanging = readUnchanging(buf, chunk);
    const { pos, rot, dec } = buildTracks(buf, anim, found[0], unchanging);

    const clipName = names[index] ? names[index].name.replace(/\.nsa$/i, '') : `clip_${index}`;

    /* Loop closure, measured here so the Unity importer can set loopTime from
     * evidence rather than from a name. Mean angle between the first and last
     * frame over every animated rotation channel: a cycle returns to its start
     * and a one-shot does not, and the split is not subtle — idle 0.01, walk
     * 0.21, run 0.00 degrees against 17.27 for a jump's airborne phase. */
    let closure = null;
    {
        const angs = [];
        for (let ch = 0; ch < rot.length; ch++) {
            const r = rot[ch];
            if (!r || r.constant || r.values.length < 2) continue;
            const q = r.values.map(tqaToQuat);
            angs.push(qAngle(q[0], q[q.length - 1]));
        }
        if (angs.length) closure = angs.reduce((s, v) => s + v, 0) / angs.length;
    }

    // Channel k is bone k-1. Channel 0 has no bone and is dropped.
    const bones = [];
    for (let i = 0; i < rig.names.length; i++) {
        const ch = i + 1;
        const p = pos[ch], r = rot[ch];
        bones.push({
            name: rig.names[i],
            parent: rig.nameParents[i],
            channel: ch,
            position: p ? {
                constant: p.constant,
                keys: p.values.map(toUnityPos),
            } : null,
            rotation: r ? {
                constant: r.constant,
                keys: r.values.map(v => toUnityQuat(tqaToQuat(v))),
            } : null,
        });
    }

    return {
        meta: {
            generator: 'mrn-export-clip.js',
            generated: new Date().toISOString(),
            source: opts.sourceName || null,
            clip: clipName,
            chunkIndex: index,
            duration: anim.duration,
            sampleFrequency: anim.sampleFrequency,
            frameCount: found[0].numSectionAnimFrames,
            handedness: 'SwapXZ',
            note: 'Local TRS per bone. position (x,y,z), rotation (x,y,z,w). ' +
                  'constant tracks carry exactly one key.',
            channelSets: anim.numChannelSets,
            sampledPos: anim.sampledPos[0].count,
            sampledQuat: anim.sampledQuat[0].count,

            /** Mean first-to-last-frame rotation, degrees. Small means cyclic. */
            loopClosureDegrees: closure,
            loops: closure !== null && closure < 1.0,
        },
        bones,
        _internal: { anim, rig, pos, rot, dec, unchanging, section: found[0] },
    };
}

// ---------------------------------------------------------------------------
function validate(out) {
    const { rig, pos, rot } = out._internal;
    const idx = new Map(rig.names.map((n, i) => [n, i]));
    const chOf = n => idx.get(n) + 1;
    const localPos = n => pos[chOf(n)] ? pos[chOf(n)].values[0] : null;

    console.log('\n=== validation ===');

    /* 1. World up, from COG — the only bone whose parent (trajectory) is
     * world-aligned, so the only one whose local offset is a world direction.
     * Testing the spine instead measures the bone-axis convention, not up. */
    const cogP = localPos('COG');
    if (cogP) {
        const share = 100 * Math.abs(cogP[1]) / (Math.abs(cogP[0]) + Math.abs(cogP[1]) + Math.abs(cogP[2]));
        console.log(`world up: COG offset from trajectory is (${cogP.map(v => v.toFixed(4)).join(', ')}) ` +
            `— ${share.toFixed(1)}% along source Y`);
    }

    // Bone-axis convention, for the record: child offsets run along parent X.
    const axisShare = ns => {
        let ax = 0, tot = 0;
        for (const n of ns) { const p = localPos(n); if (!p) continue; ax += Math.abs(p[0]); tot += Math.abs(p[0]) + Math.abs(p[1]) + Math.abs(p[2]); }
        return 100 * ax / tot;
    };
    console.log(`bone axis: spine and limb offsets are ${axisShare(['spineMiddle', 'spineUpper', 'neck', 'head', 'L_knee', 'L_ankle', 'L_elbow']).toFixed(1)}% along the parent's local X`);

    /* 2. Left/right mirror symmetry. Limb lengths must match exactly, and the
     * lateral axis is only identifiable on bones that HAVE a lateral offset —
     * on a bone sitting on the midline every axis "mirrors" trivially, which is
     * why only offsets above a millimetre are reported as evidence. */
    console.log('\nleft/right symmetry (source space, local offsets in metres):');
    let worstLen = 0, lateral = { 0: 0, 1: 0, 2: 0 }, fullNegations = 0;
    for (const [l, r] of [['L_hip', 'R_hip'], ['L_knee', 'R_knee'], ['L_ankle', 'R_ankle'],
                          ['L_ball', 'R_ball'], ['L_clavicle', 'R_clavicle'],
                          ['L_shoulder', 'R_shoulder'], ['L_elbow', 'R_elbow'], ['L_wrist', 'R_wrist']]) {
        const a = localPos(l), b = localPos(r);
        if (!a || !b) continue;
        const la = Math.hypot(...a), lb = Math.hypot(...b);
        const d = Math.abs(la - lb);
        worstLen = Math.max(worstLen, d);
        /* Two different mirrorings live here and must not be added together.
         * A bone INSIDE a limb comes back as the full negation of its opposite,
         * because the rig mirrors the right side's whole bone frame. A bone
         * BRANCHING off the midline keeps its down-the-bone components and
         * negates only the lateral one, and those are the pairs that identify
         * which axis is lateral. */
        const sig = [0, 1, 2].map(k => {
            if (Math.abs(a[k]) < 1e-3) return '.';
            return Math.abs(a[k] + b[k]) < 0.1 * Math.abs(a[k]) ? 'n' : '=';
        }).join('');
        const fullNeg = !sig.includes('=');
        if (!fullNeg) for (let k = 0; k < 3; k++) if (sig[k] === 'n') lateral[k]++;
        if (fullNeg) fullNegations++;
        console.log(`  ${l.padEnd(12)} |${la.toFixed(4)}|  ${r.padEnd(12)} |${lb.toFixed(4)}|  ` +
            `diff ${(1000 * d).toFixed(2)} mm  ${sig}  ${fullNeg ? 'right frame negated' : 'lateral: ' +
                [0, 1, 2].filter(k => sig[k] === 'n').map(k => 'XYZ'[k]).join('')}`);
    }
    console.log(`  worst limb-length mismatch between sides: ${(1000 * worstLen).toFixed(2)} mm`);
    console.log(`  ${fullNegations} pairs are a full negation — the right limb's bone frame is mirrored`);
    const best = Object.entries(lateral).sort((x, y) => y[1] - x[1])[0];
    if (best && best[1] > 0)
        console.log(`  lateral axis, from the ${best[1]} off-midline pairs: source ${'XYZ'[best[0]]} -> Unity ${'ZYX'[best[0]]}`);

    // 3. Anthropometry: does the skeleton measure like a person?
    const chain = (...ns) => ns.reduce((s, n) => s + (localPos(n) ? Math.hypot(...localPos(n)) : 0), 0);
    const thigh = Math.hypot(...(localPos('L_knee') || [0, 0, 0]));
    const shin = Math.hypot(...(localPos('L_ankle') || [0, 0, 0]));
    const spine = chain('spineLower', 'spineMiddle', 'spineUpper', 'neck', 'head');
    const arm = chain('L_shoulder', 'L_elbow', 'L_wrist');
    const cog = localPos('COG');
    console.log('\nanthropometry:');
    console.log(`  thigh ${thigh.toFixed(3)} m   shin ${shin.toFixed(3)} m   leg ${(thigh + shin).toFixed(3)} m`);
    console.log(`  COG height above trajectory ${cog ? cog[1].toFixed(3) : '?'} m`);
    console.log(`  spine COG->head ${spine.toFixed(3)} m   arm clavicle->wrist ${arm.toFixed(3)} m`);
    console.log(`  implied standing height ~${(thigh + shin + spine + (cog ? cog[1] - thigh - shin : 0)).toFixed(2)} m`);

    // 4. Loop closure: a locomotion cycle must return to its start.
    let firstLast = [], mid = [];
    for (let ch = 0; ch < rot.length; ch++) {
        const r = rot[ch];
        if (!r || r.constant || r.values.length < 3) continue;
        const q = r.values.map(tqaToQuat);
        firstLast.push(qAngle(q[0], q[q.length - 1]));
        mid.push(qAngle(q[0], q[Math.floor(q.length / 2)]));
    }
    const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
    console.log('\nloop closure over the animated rotation channels:');
    console.log(`  first vs last frame : mean ${mean(firstLast).toFixed(2)}deg   max ${Math.max(...firstLast).toFixed(2)}deg`);
    console.log(`  first vs mid frame  : mean ${mean(mid).toFixed(2)}deg   max ${Math.max(...mid).toFixed(2)}deg`);
    console.log(`  ratio mid/last ${(mean(mid) / mean(firstLast)).toFixed(1)}x  ` +
        `(a cycle should close on itself and diverge in the middle)`);

    // 5. Rotation magnitudes should be modest for constant channels, larger for animated.
    const constAng = [], animAng = [];
    for (let ch = 0; ch < rot.length; ch++) {
        const r = rot[ch]; if (!r) continue;
        const a = 2 * Math.acos(Math.min(1, Math.abs(tqaToQuat(r.values[0])[3]))) * 180 / Math.PI;
        (r.constant ? constAng : animAng).push(a);
    }
    console.log(`\nrotation magnitude, frame 0: constant channels mean ${mean(constAng).toFixed(1)}deg, ` +
        `animated mean ${mean(animAng).toFixed(1)}deg`);
}

function main() {
    const argv = process.argv.slice(2);
    const file = argv[0];
    const arg = n => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
    const flag = n => argv.indexOf(n) >= 0;
    if (!file) {
        console.error('usage: node mrn-export-clip.js <file.mrn> --clip <n> [--out <dir>] [--validate]');
        process.exit(2);
    }
    const buf = fs.readFileSync(file);

    if (arg('--find')) {
        const pat = new RegExp(arg('--find'), 'i');
        const chunks = M.walkChunks(buf);
        const anims = chunks.filter(c => c.type === M.TYPE.ANIM);
        const names = M.readClipNames(buf, chunks);
        for (let i = 0; i < anims.length; i++) {
            const n = names[i] ? names[i].name : '';
            if (!pat.test(n)) continue;
            const a = M.readAnim(buf, anims[i]);
            console.log(`  ${String(i).padStart(4)}  ${a.duration.toFixed(2)}s ${String(a.frameCount).padStart(3)}f  ${n}`);
        }
        return;
    }

    const index = Number(arg('--clip') ?? 0);
    const out = exportClip(buf, index, { sourceName: path.basename(file) });
    console.log(`clip ${index}: ${out.meta.clip}`);
    console.log(`  ${out.meta.duration.toFixed(3)}s @ ${out.meta.sampleFrequency}Hz, ` +
        `${out.meta.frameCount} frames, ${out.bones.length} bones`);
    console.log(`  animated: ${out.meta.sampledPos} position, ${out.meta.sampledQuat} rotation channels`);

    if (flag('--validate')) validate(out);

    const dir = arg('--out') || DEFAULT_OUT;
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, out.meta.clip + '.json');
    const { _internal, ...clean } = out;
    fs.writeFileSync(dest, JSON.stringify(clean, null, 1));
    console.log(`\nwrote ${dest} (${(fs.statSync(dest).size / 1024).toFixed(0)} KB)`);
}

if (require.main === module) main();
module.exports = { exportClip, readUnchanging, toUnityPos, toUnityQuat };
