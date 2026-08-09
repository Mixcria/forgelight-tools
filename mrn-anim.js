#!/usr/bin/env node
'use strict';

/*
 * mrn-anim.js — the animation half of a Morpheme .mrn: clips, channel maps,
 * and one decoded keyframe section.
 *
 * Companion to mrn-rig.js, which decodes the rig. Where that file records
 * offsets into one specific .mrn, this one walks the container, so it should
 * read any of the 35 .mrn files in the corpus. Verified against
 * ThirdPersonMalePhysicsX64.mrn only.
 *
 * ---------------------------------------------------------------------------
 * The container is a chain of self-describing chunks, NOT an indexed file
 *
 * There is no offset table in the header. Every chunk opens with:
 *
 *   +0x00 u32   0x18            header size, always 24
 *   +0x04 u32   0x0a            version, always 10
 *   +0x08 u32   type            15 = animation, 1 = rig, 10 = network, 13 = names
 *   +0x0c u32   index           0-based, increments per chunk of that type
 *   +0x10 16B   GUID            identical across all 1512 animation chunks
 *   +0x20 u64   size, u64 align NMP::Memory::Format
 *   +0x30 u64   0
 *   +0x38 u64   size, u64 align second allocation
 *   +0x48 u64   2
 *   +0x50 u64   0
 *   +0x58       payload
 *
 * The size at +0x20 is measured from +0x30, not from the chunk start, so
 * walking is `next = here + 0x30 + size`. That 48-byte bias is not a guess:
 * without it every one of the 1511 links is short by exactly 48.
 *
 * ---------------------------------------------------------------------------
 * Pointers are offsets from chunk+0x30
 *
 * The file is a "dislocated" memory image in Morpheme's sense: pointer fields
 * hold offsets rather than addresses, so nothing needs relocating to read it.
 * The base for those offsets is chunk+0x30 — the same point the size is
 * measured from. Established by following m_unchangingPosCompToAnimMap: only
 * that base puts a 129-entry channel map exactly where the 0xffffffff filler
 * after it begins.
 *
 * ---------------------------------------------------------------------------
 * ANIM CHANNEL k IS RIG BONE k-1
 *
 * The most useful thing in here. An animation has 130 channel sets and the rig
 * has 129 named bones; channel 0 is an extra unnamed channel and channels
 * 1..129 are the bone name table in order, shifted by one.
 *
 * Measured, not assumed. Over 1494 clips, count how often each channel carries
 * sampled (non-constant) rotation and sampled translation, then read the result
 * off against both candidate alignments:
 *
 *                      channel  rotates  translates   name[k-1]
 *                            3     1341        1349   COG
 *                            4     1381           0   L_hip
 *                            5     1375          39   L_knee
 *                            8       19           0   L_toe
 *                            9        0           0   L_kneeArmor
 *                           11        0           0   L_hipHolster
 *                           12     1428           0   spineLower
 *
 * Under name[k-1] every row is anatomically right: the one channel with
 * animated translation in nearly every clip is COG, the centre of gravity, and
 * the channels that never move are armour plates and holsters. Under name[k]
 * the translating channel would be L_hip and spineLower would never rotate in
 * any of 1494 clips, which is not a rig anyone could animate.
 *
 * This does NOT resolve the hierarchy ordering that mrn-rig.js documents as
 * open — see the note on HIERARCHY_LENGTH below.
 *
 * Usage:
 *   node mrn-anim.js <file.mrn>                 chunk map and clip count
 *   node mrn-anim.js <file.mrn> --clips         clip names with durations
 *   node mrn-anim.js <file.mrn> --anim <n>      channel maps for one clip
 *   node mrn-anim.js <file.mrn> --decode <n>    decode clip n's section
 */

const fs = require('fs');

/*
 * The rig's parent array is 131 entries, not the 129 that mrn-rig.js assumes.
 *
 * Worth stating because it explains the failure recorded there — "the first
 * four entries decode correctly and everything after diverges". The array
 * satisfies arr[i] < i for i = 0..130 and then breaks immediately (arr[131] =
 * 131, which is the next structure), so its length is 131 by the only test that
 * does not depend on a labelling.
 *
 * That leaves three counts to reconcile: 131 hierarchy nodes, 130 animation
 * channels, 129 names. No constant shift can align 131 with 129, which is why
 * every fixed offset tried against name-derived parent facts tops out around
 * 29/47. The two 6-child nodes that mrn-rig.js identifies as the hands sit at
 * array indices 49 and 73, against L_wrist = 47 and R_wrist = 71 in the name
 * table — a +2 shift in both hands, consistent with exactly two unnamed nodes
 * inserted ahead of them rather than with an arbitrary permutation. So the
 * remaining work is finding where those two go, not searching 129!.
 */
const HIERARCHY_LENGTH = 131;

const CHUNK = { HEADER: 0x18, PAYLOAD: 0x58, PTR_BASE: 0x30 };
const TYPE = { ANIM: 15, RIG: 1, NETWORK: 10, NAMES: 13, EOF: 14 };

/** Every chunk in the file, in order. */
function walkChunks(buf) {
    const chunks = [];
    let o = 0;
    while (o + CHUNK.PAYLOAD <= buf.length) {
        if (buf.readUInt32LE(o) !== 0x18 || buf.readUInt32LE(o + 4) !== 0x0a) break;
        const size = Number(buf.readBigUInt64LE(o + 0x20));
        const c = {
            offset: o,
            type: buf.readUInt32LE(o + 8),
            index: buf.readUInt32LE(o + 12),
            guid: buf.slice(o + 0x10, o + 0x20).toString('hex'),
            size,
        };
        chunks.push(c);
        let next = o + CHUNK.PTR_BASE + size;
        if (!(next > o)) break;

        /* Chunks are aligned, not packed. The animation run is contiguous, but
         * the tail chunks sit 28 to 240 bytes apart, so a walk that trusted
         * `here + size` stopped at the first gap and reported 8.6 MB of the file
         * as unaccounted — including the chunk holding every clip name. Scan
         * forward for the next header instead, which costs nothing and makes
         * the walk total the file exactly. */
        if (!isChunkHeader(buf, next)) {
            const limit = Math.min(buf.length - CHUNK.PAYLOAD, next + 0x10000);
            let probe = next - (next % 4);
            while (probe <= limit && !isChunkHeader(buf, probe)) probe += 4;
            if (probe > limit) break;
            next = probe;
        }
        o = next;
    }
    return chunks;
}

function isChunkHeader(buf, o) {
    if (o < 0 || o + CHUNK.PAYLOAD > buf.length) return false;
    return buf.readUInt32LE(o) === 0x18 && buf.readUInt32LE(o + 4) === 0x0a &&
           buf.readUInt32LE(o + 8) > 0 && buf.readUInt32LE(o + 8) < 0x40;
}

/** A CompToAnimChannelMap: u16 count then that many u16 anim channel indices. */
function readChannelMap(buf, chunk, ptr) {
    if (ptr === 0) return null;
    const at = chunk.offset + CHUNK.PTR_BASE + ptr;
    if (at + 2 > buf.length) return null;
    const n = buf.readUInt16LE(at);
    if (n === 0 || n > 512) return null;
    const channels = [];
    for (let i = 0; i < n; i++) channels.push(buf.readUInt16LE(at + 2 + i * 2));
    return { at, count: n, channels };
}

/**
 * The AnimSourceNSA header.
 *
 * Field offsets are taken from Morpheme 5.2's declaration order, but they are
 * not trusted on that basis — the two quantisation-set counts predict where the
 * next two pointers land (1 set x 24 bytes from the pos info reaches the quat
 * info; 15 x 24 from there reaches the following field), and that only closes
 * if every offset above it is right.
 */
function readAnim(buf, chunk) {
    const o = chunk.offset + CHUNK.PAYLOAD;
    const a = {
        chunk,
        duration: buf.readFloatLE(o),
        sampleFrequency: buf.readFloatLE(o + 4),
        numChannelSets: buf.readUInt32LE(o + 8),
        numFrameSections: buf.readUInt32LE(o + 12),
        numChannelSections: buf.readUInt32LE(o + 16),
        maxNumCompChannels: buf.readUInt32LE(o + 20),
    };
    a.frameCount = Math.round(a.duration * a.sampleFrequency) + 1;

    const ptr = k => Number(buf.readBigUInt64LE(o + k));
    a.unchangingPos = readChannelMap(buf, chunk, ptr(0x18));
    a.unchangingQuat = readChannelMap(buf, chunk, ptr(0x20));

    // These two are tables of pointers, one per channel-wise section.
    a.sampledPos = [];
    a.sampledQuat = [];
    const posTable = ptr(0x28), quatTable = ptr(0x30);
    for (let s = 0; s < a.numChannelSections; s++) {
        const pp = Number(buf.readBigUInt64LE(chunk.offset + CHUNK.PTR_BASE + posTable + s * 8));
        const pq = Number(buf.readBigUInt64LE(chunk.offset + CHUNK.PTR_BASE + quatTable + s * 8));
        a.sampledPos.push(readChannelMap(buf, chunk, pp));
        a.sampledQuat.push(readChannelMap(buf, chunk, pq));
    }

    // Global quantisation range for the channel means: offset[3] then scale[3].
    a.posMeans = {
        offset: [buf.readFloatLE(o + 0x38), buf.readFloatLE(o + 0x3c), buf.readFloatLE(o + 0x40)],
        scale: [buf.readFloatLE(o + 0x44), buf.readFloatLE(o + 0x48), buf.readFloatLE(o + 0x4c)],
    };
    a.numPosQSets = buf.readUInt32LE(o + 0x50);
    a.numQuatQSets = buf.readUInt32LE(o + 0x54);
    a.posQSets = readQSets(buf, chunk, ptr(0x58), a.numPosQSets);
    a.quatQSets = readQSets(buf, chunk, ptr(0x60), a.numQuatQSets);
    return a;
}

/** QuantisationScaleAndOffsetVec3[n]: {float offset[3]; float scale[3]}. */
function readQSets(buf, chunk, ptr, n) {
    const base = chunk.offset + CHUNK.PTR_BASE + ptr;
    const out = [];
    for (let i = 0; i < n; i++) {
        const a = base + i * 24;
        out.push({
            offset: [buf.readFloatLE(a), buf.readFloatLE(a + 4), buf.readFloatLE(a + 8)],
            scale: [buf.readFloatLE(a + 12), buf.readFloatLE(a + 16), buf.readFloatLE(a + 20)],
        });
    }
    return out;
}

/**
 * Locate the SectionDataNSA header by its own contents.
 *
 * Derived rather than followed. m_sectionData is a DataRef whose internal
 * layout is not pinned down here, and the section header carries a triple that
 * is far more specific than any pointer: the frame count followed by the two
 * sampled channel counts, both of which are already known from the channel
 * maps. Scanning the chunk for that triple finds exactly one match, which is
 * both the location and a check on the channel maps at the same time.
 */
function findSection(buf, anim) {
    const { chunk } = anim;
    const nPos = anim.sampledPos[0] ? anim.sampledPos[0].count : 0;
    const nQuat = anim.sampledQuat[0] ? anim.sampledQuat[0].count : 0;
    const end = chunk.offset + CHUNK.PTR_BASE + chunk.size - 0x30;
    const found = [];
    for (let o = chunk.offset; o < end; o += 4) {
        const f = buf.readUInt32LE(o);
        if (f !== anim.frameCount && f !== anim.frameCount - 1) continue;
        if (buf.readUInt32LE(o + 4) !== nPos) continue;
        if (buf.readUInt32LE(o + 8) !== nQuat) continue;

        /* The four data pointers, and they are SECTION-relative — not chunk
         * relative like everything else in the file. The first is 0x30, which
         * is the section header's own length, so the keys begin immediately
         * after it. Reading these rather than deriving the offsets is what
         * fixed a decode that produced quantisation set indices of 213 against
         * 15 available sets: the pos quantisation block is padded to 24 bytes
         * rather than its natural 6, and no arithmetic would have guessed that. */
        const s = {
            at: o, numSectionAnimFrames: f, nPos, nQuat,
            posData: Number(buf.readBigUInt64LE(o + 0x10)),
            posQuant: Number(buf.readBigUInt64LE(o + 0x18)),
            quatData: Number(buf.readBigUInt64LE(o + 0x20)),
            quatQuant: Number(buf.readBigUInt64LE(o + 0x28)),
        };
        if (s.posData !== 0x30) continue;
        if (!(s.posQuant > s.posData && s.quatData > s.posQuant && s.quatQuant > s.quatData)) continue;
        found.push(s);
    }
    return found;
}

const align = (v, a) => Math.ceil(v / a) * a;

/**
 * Decode one section's sampled channels.
 *
 * Key layouts, from Morpheme 5.2 and confirmed against these bytes:
 *   SampledPosKey     u32, x = bits 21..31 (11), y = 10..20 (11), z = 0..9 (10)
 *   SampledQuatKeyTQA u16[3], a tan-quarter-angle rotation vector
 *
 * Dequantisation, per component i of channel c:
 *   value = key[i] * qSets[qSet[i]].scale[i] + qSets[qSet[i]].offset[i] + mean[i]
 *
 * The quantisation SET is chosen per component, not per channel, so component
 * i of a channel can be encoded against a different range than component j.
 * Reading one set per channel decodes x correctly and silently corrupts y and z.
 *
 * ---------------------------------------------------------------------------
 * POSITION AND ROTATION MEANS COME FROM DIFFERENT RANGES
 *
 * Positions dequantise their per-channel mean against the header's global range:
 *
 *   mean = qMean[i] * posMeans.scale[i] + posMeans.offset[i]
 *
 * Rotations do NOT. There is no rotation equivalent of that range anywhere in
 * the file — every header field past +0x50 is a u64 pointer, so there is nothing
 * to read. Rotation means are a byte over the FIXED interval [-1, 1]:
 *
 *   mean = qMean[i] * (2 / 255) - 1
 *
 * which is the whole tan-quarter-angle interval: |tqa| = tan(theta/4), so a
 * component reaches 1 at a 180-degree rotation and the encoding needs no more
 * range than that.
 *
 * This function used to run rotations through the position formula, and the
 * consequence was total rather than subtle: every sampled rotation picked up the
 * same large constant, so in the idle clip the spine, both legs and both arms
 * all decoded to within a couple of degrees of (0, -0.86, 0.02, 0.50) and the
 * skeleton collapsed into a horizontal sheet at hip height. It presents as a
 * broken rig or a bad hierarchy rather than as an arithmetic error, which is
 * most of why it survived: the container walk, the channel mapping, the key
 * layout and the tan-quarter-angle reconstruction are all correct, and each was
 * suspected in turn.
 *
 * Three independent checks agree on the fixed interval, and no wrong reading
 * satisfies them together:
 *
 *   ANATOMY      Ankle-to-head comes out at 1.572 m with the ankle 0.076 m off
 *                the ground and the two feet level to 0.002 m.
 *
 *   REDUNDANCY   42 bones are stored as a constant in one clip and sampled in
 *                another, through two entirely separate code paths. The median
 *                disagreement between the two falls from 125 deg to 10 deg, and
 *                that residue is genuine pose difference between clips rather
 *                than decode error.
 *
 *   STANCE       The three stances separate correctly, which is the check a
 *                wrong decode has no way to pass: head height 1.65 m standing,
 *                1.10 m in the crouch walk, and 0.25 m in the prone crawl.
 *
 * Frame-to-frame continuity, the test named above the tan-quarter-angle
 * reconstruction, also lands where it should: 3.25 deg per frame mean on the run
 * cycle at 30 Hz.
 *
 * The fit cannot resolve the constants more precisely than this. Scanning the
 * centre over 110..145 and the inverse scale over 100..160 leaves the score flat
 * from about (128, 1/128) to (129, 1/132), because the mean is a small
 * correction next to the qSet range. 2/255 about -1 is the exact reading that
 * region contains, so it is preferred over the scan's noisy optimum.
 */

/**
 * Per-channel mean for a sampled ROTATION component, over the fixed
 * tan-quarter-angle interval. See the note above for why this is not the
 * position formula.
 */
const quatMean = qMeanByte => qMeanByte * (2 / 255) - 1;
function decodeSection(buf, anim, section, opts = {}) {
    const alignment = opts.alignment || 4;
    const frames = section.numSectionAnimFrames;
    const nPos = section.nPos, nQuat = section.nQuat;

    /* Strides are keySize * channels aligned to 4. Alignment 4 rather than 16 is
     * measured twice over: the distance between the quat key array and the quat
     * quantisation block is exactly 356 * 61, where 356 = align(6*59, 4); and
     * decoding at alignment 16 gives a median frame-to-frame rotation of 20.5
     * degrees against 0.55 at alignment 4. */
    const posStride = align(4 * nPos, alignment);
    const quatStride = align(6 * nQuat, alignment);

    const posKeys = section.at + section.posData;
    const posQuant = section.at + section.posQuant;
    const quatKeys = section.at + section.quatData;
    const quatQuant = section.at + section.quatQuant;
    const end = quatQuant + 6 * nQuat;

    const layout = { posKeys, posQuant, quatKeys, quatQuant, end, posStride, quatStride,
                     bytes: end - section.at,
                     quatStrideImplied: (section.quatQuant - section.quatData) / frames };

    const readMeanAndSet = a => ({
        qMean: [buf[a], buf[a + 1], buf[a + 2]],
        qSet: [buf[a + 3], buf[a + 4], buf[a + 5]],
    });

    /* meanOf is supplied by the caller rather than chosen here, because
     * positions and rotations genuinely use different ranges and a single shared
     * helper is what produced the collapsed-skeleton bug. Making it a required
     * argument means a future third kind of channel cannot silently inherit the
     * position range by omission. */
    const dequant = (raw, ms, qsets, meanOf) => {
        const out = [0, 0, 0];
        const mean = [0, 0, 0];
        for (let i = 0; i < 3; i++) {
            mean[i] = meanOf(ms.qMean[i], i);
            const set = qsets[ms.qSet[i]] || qsets[0];
            out[i] = raw[i] * set.scale[i] + set.offset[i] + mean[i];
        }
        return { value: out, mean };
    };

    const posMeanOf = (b, i) => b * anim.posMeans.scale[i] + anim.posMeans.offset[i];
    const quatMeanOf = b => quatMean(b);

    const positions = [];
    for (let c = 0; c < nPos; c++) {
        const ms = readMeanAndSet(posQuant + c * 6);
        const track = [];
        for (let f = 0; f < frames; f++) {
            const k = buf.readUInt32LE(posKeys + f * posStride + c * 4);
            const raw = [(k >>> 21) & 0x7ff, (k >>> 10) & 0x7ff, k & 0x3ff];
            track.push({ raw, ...dequant(raw, ms, anim.posQSets, posMeanOf) });
        }
        positions.push({ channel: anim.sampledPos[0].channels[c], ms, track });
    }

    const quats = [];
    for (let c = 0; c < nQuat; c++) {
        const ms = readMeanAndSet(quatQuant + c * 6);
        const track = [];
        for (let f = 0; f < frames; f++) {
            const a = quatKeys + f * quatStride + c * 6;
            const raw = [buf.readUInt16LE(a), buf.readUInt16LE(a + 2), buf.readUInt16LE(a + 4)];
            const { value: tqa } = dequant(raw, ms, anim.quatQSets, quatMeanOf);
            track.push({ raw, tqa, quat: tqaToQuat(tqa) });
        }
        quats.push({ channel: anim.sampledQuat[0].channels[c], ms, track });
    }

    return { layout, positions, quats };
}

/**
 * Tan quarter angle rotation vector -> quaternion.
 *
 * v = tan(theta/4) * axis, which only covers the positive hemisphere (w >= 0),
 * so w is not stored and does not need to be. The reconstruction is algebraic:
 *
 *   q = [ 2v , 1 - |v|^2 ] / (1 + |v|^2)
 *
 * and is unit by construction — |xyz|^2 + w^2 works out to 1 identically — so a
 * unit-length check validates this function and says nothing about whether the
 * bytes were read correctly. Frame-to-frame continuity is the test that does.
 */
function tqaToQuat(v) {
    const d = v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
    const s = 1 / (1 + d);
    return [2 * v[0] * s, 2 * v[1] * s, 2 * v[2] * s, (1 - d) * s];
}

const quatAngleBetween = (a, b) => {
    let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
    dot = Math.min(1, Math.abs(dot));
    return 2 * Math.acos(dot) * 180 / Math.PI;
};

/** Clip names live in the type-13 chunk: a u32 offset table butted onto a blob. */
function readClipNames(buf, chunks) {
    const c = chunks.find(x => x.type === TYPE.NAMES);
    if (!c) return [];
    const lo = c.offset, hi = c.offset + CHUNK.PTR_BASE + c.size;
    const names = [];
    for (let o = lo; o < hi; o++) {
        if (buf[o] !== 0) continue;
        let e = o + 1;
        while (e < hi && buf[e] >= 32 && buf[e] < 127) e++;
        if (e - o > 5 && buf[e] === 0) {
            const s = buf.toString('latin1', o + 1, e);
            if (/\.nsa$/i.test(s)) names.push({ offset: o + 1, name: s });
        }
    }
    return names;
}

// ---------------------------------------------------------------------------
function main() {
    const [file, ...rest] = process.argv.slice(2);
    if (!file) {
        console.error('usage: node mrn-anim.js <file.mrn> [--clips] [--anim <n>] [--decode <n>]');
        process.exit(2);
    }
    const buf = fs.readFileSync(file);
    const chunks = walkChunks(buf);
    const anims = chunks.filter(c => c.type === TYPE.ANIM);

    const flag = name => rest.indexOf(name) >= 0;
    const arg = name => { const i = rest.indexOf(name); return i >= 0 ? Number(rest[i + 1]) : null; };

    const covered = chunks.length ? chunks[chunks.length - 1].offset +
        CHUNK.PTR_BASE + chunks[chunks.length - 1].size : 0;
    console.log(`${file}: ${buf.length} bytes, ${chunks.length} chunks, ${anims.length} animations`);
    console.log(`chunks cover 0x0..0x${covered.toString(16)} of 0x${buf.length.toString(16)}` +
        ` (${buf.length - covered} bytes unaccounted)`);
    const byType = new Map();
    for (const c of chunks) byType.set(c.type, (byType.get(c.type) || 0) + 1);
    console.log('types: ' + [...byType.entries()].sort((a, b) => a[0] - b[0])
        .map(([t, n]) => `${t}x${n}`).join('  '));

    const names = readClipNames(buf, chunks);
    console.log(`clip names found: ${names.length}`);

    if (flag('--clips')) {
        for (let i = 0; i < anims.length; i++) {
            const a = readAnim(buf, anims[i]);
            console.log(`  ${String(i).padStart(4)}  ${a.duration.toFixed(3)}s  ${a.frameCount} frames  ` +
                `${names[i] ? names[i].name : '?'}`);
        }
        return;
    }

    const n = arg('--anim');
    if (n !== null) { dumpAnim(buf, readAnim(buf, anims[n]), names[n]); return; }

    const d = arg('--decode');
    if (d !== null) { decodeAndReport(buf, readAnim(buf, anims[d]), names[d]); return; }

    dumpAnim(buf, readAnim(buf, anims[0]), names[0]);
}

function dumpAnim(buf, a, name) {
    console.log(`\n--- animation ${a.chunk.index} at 0x${a.chunk.offset.toString(16)} ---`);
    if (name) console.log(`  ${name.name}`);
    console.log(`  ${a.duration.toFixed(4)}s @ ${a.sampleFrequency}Hz = ${a.frameCount} frames`);
    console.log(`  channelSets ${a.numChannelSets}  frameSections ${a.numFrameSections}  ` +
        `channelSections ${a.numChannelSections}  maxComp ${a.maxNumCompChannels}`);
    console.log(`  quantisation sets: ${a.numPosQSets} pos, ${a.numQuatQSets} quat`);
    const p = (m, k) => console.log(`  ${k.padEnd(16)} ${m ? String(m.count).padStart(3) + ' channels' : 'none'}`);
    p(a.unchangingPos, 'unchangingPos'); p(a.unchangingQuat, 'unchangingQuat');
    p(a.sampledPos[0], 'sampledPos[0]'); p(a.sampledQuat[0], 'sampledQuat[0]');
    const posTot = (a.unchangingPos?.count || 0) + (a.sampledPos[0]?.count || 0);
    const quatTot = (a.unchangingQuat?.count || 0) + (a.sampledQuat[0]?.count || 0);
    console.log(`  partition check: pos ${posTot}, quat ${quatTot}, channelSets ${a.numChannelSets}`);
}

function decodeAndReport(buf, a, name) {
    dumpAnim(buf, a, name);
    const found = findSection(buf, a);
    console.log(`\n  section header candidates: ${found.length}` +
        found.map(f => ` 0x${f.at.toString(16)}`).join(''));
    if (!found.length) { console.log('  no section header found'); return; }
    const sec = found[0];
    console.log(`  section at 0x${sec.at.toString(16)}: ${sec.numSectionAnimFrames} frames, ` +
        `${sec.nPos} pos channels, ${sec.nQuat} quat channels`);

    for (const alignment of [4, 16]) {
        const dec = decodeSection(buf, a, sec, { alignment });
        const deltas = [];
        for (const q of dec.quats)
            for (let f = 1; f < q.track.length; f++)
                deltas.push(quatAngleBetween(q.track[f - 1].quat, q.track[f].quat));
        deltas.sort((x, y) => x - y);
        const med = deltas[Math.floor(deltas.length / 2)];
        const p99 = deltas[Math.floor(deltas.length * 0.99)];
        console.log(`\n  alignment ${alignment}: section spans ${dec.layout.bytes} bytes ` +
            `(posStride ${dec.layout.posStride}, quatStride ${dec.layout.quatStride})`);
        console.log(`    frame-to-frame rotation delta: median ${med.toFixed(2)}deg  ` +
            `p99 ${p99.toFixed(2)}deg  max ${deltas[deltas.length - 1].toFixed(2)}deg`);
    }

    const dec = decodeSection(buf, a, sec, { alignment: 4 });

    // Bit-width evidence: 11/11/10 caps x,y at 2047 and z at 1023.
    let mx = [0, 0, 0];
    for (const p of dec.positions) for (const k of p.track)
        for (let i = 0; i < 3; i++) mx[i] = Math.max(mx[i], k.raw[i]);
    console.log(`\n  --- 11/11/10 position packing ---`);
    console.log(`    observed max raw component: x ${mx[0]}, y ${mx[1]}, z ${mx[2]}`);
    console.log(`    11-bit ceiling 2047, 10-bit ceiling 1023`);

    for (const p of dec.positions) {
        console.log(`\n    pos channel ${p.channel} (rig bone ${p.channel - 1}), ` +
            `qMean ${p.ms.qMean.join(',')} qSet ${p.ms.qSet.join(',')}`);
        for (const f of [0, 1, 2, Math.floor(p.track.length / 2), p.track.length - 1]) {
            const k = p.track[f];
            console.log(`      frame ${String(f).padStart(3)}  raw ${k.raw.map(v => String(v).padStart(4)).join(' ')}  ` +
                `-> ${k.value.map(v => v.toFixed(4).padStart(9)).join(' ')} m`);
        }
    }

    const q = dec.quats[0];
    console.log(`\n  --- one TQA key, end to end: quat channel ${q.channel} (rig bone ${q.channel - 1}) ---`);
    console.log(`    qMean ${q.ms.qMean.join(',')}  qSet ${q.ms.qSet.join(',')}`);
    for (const f of [0, 1, 2]) {
        const k = q.track[f];
        const norm = Math.hypot(...k.quat);
        console.log(`    frame ${f}  u16 ${k.raw.join(',')}  tqa ${k.tqa.map(v => v.toFixed(6)).join(', ')}`);
        console.log(`             quat [${k.quat.map(v => v.toFixed(6)).join(', ')}]  |q| ${norm.toFixed(9)}` +
            `  angle ${(2 * Math.acos(Math.min(1, Math.abs(k.quat[3]))) * 180 / Math.PI).toFixed(3)}deg`);
    }
}

if (require.main === module) main();

module.exports = { walkChunks, readAnim, readChannelMap, findSection, decodeSection,
                  tqaToQuat, quatMean, readClipNames, HIERARCHY_LENGTH, TYPE };
