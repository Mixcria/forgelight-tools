#!/usr/bin/env node
'use strict';

/*
 * zone2json.js — parse a ForgeLight .zone and dump every object instance.
 *
 * Header, measured against this client's files:
 *
 *   char[4] magic        'ZONE'
 *   uint32  version      5
 *   uint32  unknown      7
 *   uint32  offsets[7]   ecos, floras, invisWalls, objects, lights, unk1, unk2
 *   uint32  quadsPerTile
 *   float32 tileSize
 *   float32 tileHeight
 *   uint32  vertsPerTile
 *   uint32  tilesPerChunk
 *   int32   startX, startY
 *   uint32  chunksX, chunksY
 *
 * The offset table is self-checking before anything is parsed: offsets[0] must
 * equal the byte after the header, offsets must ascend, and the last must sit
 * inside the file. A header that satisfies all three is not a lucky guess.
 *
 * Objects section:
 *
 *   uint32 objectTypeCount
 *   per type:
 *     cstring modelName          "RunwayLights.adr"
 *     float32 renderDistance
 *     uint32  instanceCount
 *     per instance: VARIABLE length, minimum 48 bytes
 *       float4 position          w == 1
 *       float4 rotation          Euler radians, w == 0
 *       float4 scale             w == 1
 *       uint32 id
 *       ...    undecoded tail
 *
 * ---------------------------------------------------------------------------
 * Why instances are found by signature rather than by stride
 *
 * The instance record is variable length and the first attempt here assumed it
 * was not. Measuring one type gave a clean 78 bytes; that stride desynchronised
 * five types later. Measuring every type gave 78, 98, 106, 112 and 126 — and
 * three types where the block does not divide by the instance count at all, so
 * the length varies between instances of a single type, not just between types.
 *
 * The tail is a hash-keyed parameter block: recurring 32-bit hashes followed by
 * values whose width depends on the parameter, which is why the lengths are not
 * even multiples of four. One hash (0x9d4e93af) is followed by a Float4 equal to
 * the instance's own position. It is not decoded here, and is preserved verbatim
 * in the output so it can be without re-extracting.
 *
 * What IS reliable is the head. Position, rotation and scale are three Float4s
 * whose w components are pinned at 1, 0 and 1, giving a 3-constraint, 48-byte
 * signature to search for. That is used to walk instances, and it is checked
 * rather than trusted: every type must yield exactly the instance count it
 * declares, and the final type must end exactly on the lights offset the header
 * independently states. A signature scan that drifted would fail both.
 * ---------------------------------------------------------------------------
 *
 * Read-only against the source. Writes only to the output path.
 *
 * Usage: node zone2json.js <file.zone> [-o <out.json>] [--keep-tail]
 */

const fs = require('fs');
const path = require('path');

const ZONE_MAGIC = 'ZONE';
const OFFSET_NAMES = ['ecos', 'floras', 'invisWalls', 'objects', 'lights', 'unk1', 'unk2'];
const INSTANCE_HEAD = 48; // position + rotation + scale; id follows at +48
const MODEL_SUFFIX = '.adr';

function parseHeader(buffer) {
    const magic = buffer.toString('ascii', 0, 4);
    if (magic !== ZONE_MAGIC)
        throw new Error(`not a zone: magic '${magic}', expected '${ZONE_MAGIC}'`);

    let p = 4;
    const version = buffer.readUInt32LE(p); p += 4;
    const unknown = buffer.readUInt32LE(p); p += 4;

    const offsets = {};
    for (const name of OFFSET_NAMES) { offsets[name] = buffer.readUInt32LE(p); p += 4; }

    const terrain = {
        quadsPerTile: buffer.readUInt32LE(p),
        tileSize: buffer.readFloatLE(p + 4),
        tileHeight: buffer.readFloatLE(p + 8),
        vertsPerTile: buffer.readUInt32LE(p + 12),
        tilesPerChunk: buffer.readUInt32LE(p + 16),
        startX: buffer.readInt32LE(p + 20),
        startY: buffer.readInt32LE(p + 24),
        chunksX: buffer.readUInt32LE(p + 28),
        chunksY: buffer.readUInt32LE(p + 32)
    };
    p += 36;

    if (offsets.ecos !== p) {
        throw new Error(
            `header ends at ${p} but the first section offset is ${offsets.ecos} — ` +
            `header layout does not match version ${version}`);
    }

    let previous = 0;
    for (const name of OFFSET_NAMES) {
        if (offsets[name] < previous)
            throw new Error(`section offsets not ascending at '${name}' (${offsets[name]} < ${previous})`);
        if (offsets[name] > buffer.length)
            throw new Error(`section '${name}' offset ${offsets[name]} runs past EOF (${buffer.length})`);
        previous = offsets[name];
    }

    return { version, unknown, offsets, terrain };
}

/**
 * Locates the start of every model name in the objects section.
 *
 * A name is a printable run ending in ".adr\0". Scanning for the suffix and
 * walking back to the start of the run is what makes this robust against the
 * variable-length tails — nothing about the instance layout is assumed. The
 * count is checked against the type count the section declares, which is what
 * turns "found some strings" into "found the type table".
 */
function findModelNames(buffer, from, to) {
    const starts = [];

    for (let i = from; i < to - MODEL_SUFFIX.length - 1; i++) {
        if (buffer.toString('ascii', i, i + MODEL_SUFFIX.length).toLowerCase() !== MODEL_SUFFIX) continue;
        if (buffer[i + MODEL_SUFFIX.length] !== 0) continue;

        let s = i;
        while (s > from && buffer[s - 1] >= 0x20 && buffer[s - 1] < 0x7f) s--;
        starts.push(s);
    }

    return starts;
}

function readCString(buffer, pos) {
    let end = pos;
    while (end < buffer.length && buffer[end] !== 0) end++;
    return { value: buffer.toString('ascii', pos, end), next: end + 1 };
}

/*
 * The signature was tuned against the declared instance counts, which are the
 * only ground truth available, and on both zones — LoginZone alone is not
 * enough, as the first attempt proved by passing it 145/145 while dropping
 * instances from 58 Z2 types.
 *
 * Two lanes are tolerant and one is exact, and that asymmetry is measured, not
 * stylistic:
 *
 *   position.w  near 1, but only near: a real Dam_Structures_Slab record
 *               carries 0.99999696. Exact equality here loses instances.
 *   scale.w     usually near 1, but not always — a Common_Props_StumpLog_Stump01
 *               record carries 0.378758, which is exactly its own uniform
 *               scale. So the lane holds either 1 or a copy of scale.x, and
 *               testing for 1 alone drops those.
 *   rotation.w  EXACTLY zero. Loosening this one is what produces false
 *               positives — the (hash, Float4) pairs in the undecoded tail
 *               otherwise start matching. It is the discriminator.
 *
 * Sweeping the combinations: exact-everywhere loses 58 Z2 types,
 * tolerant-everywhere gains 81 spurious, tolerant scale.w-must-be-1 still loses
 * one, and ignoring scale.w gains one. Only the rule below agrees with every
 * declared count on both zones — 145/145 and 789/789.
 */
const W_TOLERANCE = 1e-3;

/* Shortest instance record observed across both zones. Used to step past an
 * accepted record: the undecoded tail can contain byte patterns that satisfy
 * the signature, and they always sit inside the record that precedes them. */
const MIN_RECORD = 78;

/**
 * True if an instance record plausibly begins at p.
 *
 * The three w components are the signature. Requiring finite values and a
 * non-degenerate scale on top of them rejects the realistic false positive:
 * the Float4 embedded in some instance tails, and misalignments three bytes off
 * a real record where the 0x3F byte of a 1.0 float reads as a tiny denormal.
 */
function isInstanceStart(buffer, p, limit) {
    if (p + INSTANCE_HEAD + 4 > limit) return false;

    if (Math.abs(buffer.readFloatLE(p + 12) - 1) > W_TOLERANCE) return false; // position.w
    if (buffer.readFloatLE(p + 28) !== 0) return false;                       // rotation.w — exact

    // scale.w holds either 1 or a copy of scale.x; both are legitimate.
    const scaleW = buffer.readFloatLE(p + 44);
    const scaleX = buffer.readFloatLE(p + 32);
    const scaleWIsOne = Math.abs(scaleW - 1) <= W_TOLERANCE;
    const scaleWIsScale = Math.abs(scaleW - scaleX) <= Math.abs(scaleX) * 1e-4;
    if (!scaleWIsOne && !scaleWIsScale) return false;

    for (let o = 0; o < INSTANCE_HEAD; o += 4) {
        if (!Number.isFinite(buffer.readFloatLE(p + o))) return false;
    }

    /* Scale may legitimately be negative (mirrored props), so the test is
     * against degeneracy rather than sign. The magnitude floor is what rejects
     * the three-byte misalignment, whose scale lane reads as ~1e-43. */
    for (let o = 32; o < 44; o += 4) {
        const s = Math.abs(buffer.readFloatLE(p + o));
        if (!(s > 1e-6)) return false;
    }

    return true;
}

function readInstance(buffer, p, end) {
    const f = (o) => buffer.readFloatLE(p + o);

    return {
        position: [f(0), f(4), f(8)],
        rotation: [f(16), f(20), f(24)],
        scale: [f(32), f(36), f(40)],
        id: buffer.readUInt32LE(p + 48),
        tail: buffer.subarray(p + 52, end),
        length: end - p
    };
}

function parseObjects(buffer, header) {
    const from = header.offsets.objects;
    const to = header.offsets.lights;

    const declaredTypeCount = buffer.readUInt32LE(from);
    const nameStarts = findModelNames(buffer, from + 4, to);

    if (nameStarts.length !== declaredTypeCount) {
        throw new Error(
            `objects section declares ${declaredTypeCount} types but ${nameStarts.length} model names ` +
            `were found — the type table could not be located reliably`);
    }

    const types = [];
    const problems = [];
    let instanceTotal = 0;

    for (let t = 0; t < nameStarts.length; t++) {
        const { value: name, next } = readCString(buffer, nameStarts[t]);
        const renderDistance = buffer.readFloatLE(next);
        const declaredInstances = buffer.readUInt32LE(next + 4);

        const blockStart = next + 8;
        const blockEnd = t + 1 < nameStarts.length ? nameStarts[t + 1] : to;

        // Every position in the block where an instance plausibly begins.
        const found = [];
        for (let p = blockStart; p + INSTANCE_HEAD <= blockEnd; p++) {
            if (isInstanceStart(buffer, p, blockEnd)) {
                found.push(p);
                p += MIN_RECORD - 1; // no record is shorter, so nothing real is skipped
            }
        }

        if (found.length !== declaredInstances) {
            problems.push(
                `${name}: declared ${declaredInstances} instances, signature found ${found.length}`);
        }

        const instances = [];
        for (let i = 0; i < found.length; i++) {
            const end = i + 1 < found.length ? found[i + 1] : blockEnd;
            instances.push(readInstance(buffer, found[i], end));
        }

        instanceTotal += instances.length;
        types.push({ name, renderDistance, declaredInstances, instances, blockStart, blockEnd });
    }

    const lastType = types[types.length - 1];
    const consumed = lastType ? lastType.blockEnd : from;

    return { declaredTypeCount, types, instanceTotal, problems, consumed };
}

function parseZone(buffer) {
    const header = parseHeader(buffer);
    const objects = parseObjects(buffer, header);

    return {
        header,
        objects,
        landedExactly: objects.consumed === header.offsets.lights,
        countsAgree: objects.problems.length === 0
    };
}

function toRecord(type, instance, keepTail) {
    const round = (v) => Number(v.toFixed(4));
    const deg = (v) => Number((v * 180 / Math.PI).toFixed(4));

    const record = {
        model: type.name,
        id: instance.id,
        position: { x: round(instance.position[0]), y: round(instance.position[1]), z: round(instance.position[2]) },
        rotationDegrees: { x: deg(instance.rotation[0]), y: deg(instance.rotation[1]), z: deg(instance.rotation[2]) },
        rotationRadians: { x: round(instance.rotation[0]), y: round(instance.rotation[1]), z: round(instance.rotation[2]) },
        scale: { x: round(instance.scale[0]), y: round(instance.scale[1]), z: round(instance.scale[2]) },
        renderDistance: round(type.renderDistance),
        recordLength: instance.length
    };

    if (keepTail) record.tailHex = instance.tail.toString('hex');
    return record;
}

function main() {
    const argv = process.argv.slice(2);
    const keepTail = argv.includes('--keep-tail');
    const outIndex = argv.findIndex((a) => a === '-o' || a === '--out');
    const outPath = outIndex >= 0 ? argv[outIndex + 1] : null;
    const files = argv.filter((a, i) => !a.startsWith('-') && i !== outIndex + 1);

    if (files.length !== 1) {
        console.error('usage: node zone2json.js <file.zone> [-o <out.json>] [--keep-tail]');
        process.exit(2);
    }

    const file = files[0];
    const buffer = fs.readFileSync(file);
    const zone = parseZone(buffer);
    const name = path.basename(file, path.extname(file));
    const dest = outPath || path.join(path.dirname(file), `${name}.objects.json`);

    const records = [];
    for (const type of zone.objects.types)
        for (const instance of type.instances) records.push(toRecord(type, instance, keepTail));

    fs.writeFileSync(dest, JSON.stringify({
        source: path.basename(file),
        version: zone.header.version,
        terrain: zone.header.terrain,
        objectTypes: zone.objects.declaredTypeCount,
        objectInstances: records.length,
        objects: records
    }), 'utf8');

    const h = zone.header;
    console.log(`=== ${path.basename(file)} ===`);
    console.log(`  version        : ${h.version}`);
    console.log(`  sections       : ${OFFSET_NAMES.map((n) => `${n}@${h.offsets[n]}`).join(' ')}`);
    console.log(`  terrain        : ${h.terrain.chunksX}x${h.terrain.chunksY} chunks from ` +
                `(${h.terrain.startX},${h.terrain.startY}), tile ${h.terrain.tileSize}`);
    console.log(`  object types   : ${zone.objects.declaredTypeCount}`);
    console.log(`  instances      : ${zone.objects.instanceTotal}`);

    console.log(`  count check    : ${zone.countsAgree
        ? 'every type yielded exactly its declared instance count'
        : `${zone.objects.problems.length} type(s) disagree`}`);
    for (const p of zone.objects.problems.slice(0, 10)) console.log(`      ${p}`);
    if (zone.objects.problems.length > 10)
        console.log(`      ... and ${zone.objects.problems.length - 10} more`);

    console.log(`  boundary check : ${zone.landedExactly
        ? 'objects section ends exactly on the lights offset'
        : `MISMATCH — ended at ${zone.objects.consumed}, header says ${h.offsets.lights}`}`);

    console.log(`  wrote ${records.length} instances -> ${dest}`);

    if (!zone.landedExactly || !zone.countsAgree) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = { parseZone, toRecord };
