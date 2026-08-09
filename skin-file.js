#!/usr/bin/env node
'use strict';

/*
 * skin-file.js — the .skin sidecar: what a .obj cannot carry.
 *
 * Wavefront OBJ has no way to express a bone weight, and the geometry pipeline
 * is built on OBJ for reasons that still hold (see ZoneModelLibrary's note on
 * why Unity's importer is not used). So the skinning travels beside the mesh in
 * its own file rather than in place of it.
 *
 * ---------------------------------------------------------------------------
 * Why not glTF
 *
 * glTF carries skinning natively and Unity can be made to read it, and that is
 * the obvious answer until you look at what it would cost here. It needs an
 * importer package — a manifest change, which is ask-first — and, more to the
 * point, it would put a second axis convention between the DME and the mesh.
 * The entire reason ZoneModelLibrary parses OBJ text by hand is that the
 * coordinate convention IS the problem in this pipeline and no importer's
 * undocumented opinion about handedness belongs in the middle of it. Adding one
 * for the skinned case would reintroduce exactly what the unskinned case went
 * out of its way to avoid.
 *
 * ---------------------------------------------------------------------------
 * Layout, little-endian throughout
 *
 *   char[4]  'H1SK'
 *   uint32   version           1
 *   uint32   boneCount     B
 *   uint32   vertexCount   V   must equal the sibling .obj's vertex count
 *   B x uint32                 bone name hash (Jenkins one-at-a-time)
 *   B x float32[12]            inverse bind matrix, 3x4 COLUMN-major
 *   V x uint16[4]              bone indices, already resolved to skeleton ids
 *   V x uint8[4]               bone weights, normalised to 255
 *
 * so a file is 16 + 52*B + 12*V bytes, checked on read.
 *
 * ---------------------------------------------------------------------------
 * Two decisions worth not re-litigating
 *
 * The bind matrices are written in SOURCE space, exactly as the DME stores
 * them, and are NOT converted here. The vertices in the .obj are not converted
 * either — ZoneCoordinateTransform does that on the Unity side, in one place,
 * so that changing the handedness setting re-imports rather than re-converts.
 * Baking the conversion into the sidecar would split that decision across two
 * repositories and silently invalidate every .skin already on disk the moment
 * the setting moved. See verify-skin.js for how the conversion was measured.
 *
 * The bone indices are resolved to skeleton ids by the writer, not left as the
 * DME's per-mesh palette indices. The palette indirection is format knowledge
 * and it dies here; a reader that had to know about draw-call bone windows to
 * interpret an index would be a reader that can get it wrong.
 */

const MAGIC = 0x4b533148; // 'H1SK' little-endian
const VERSION = 1;

function byteLength(boneCount, vertexCount) {
    return 16 + 52 * boneCount + 12 * vertexCount;
}

/**
 * Serialises a skeleton plus per-vertex skinning into a Buffer.
 *
 * `skin.bones` and `skin.weights` are flat, four entries per vertex, in the
 * same order the .obj writes its vertices — that positional correspondence is
 * the entire interface between the two files.
 */
function writeSkin(skeleton, skin) {
    const B = skeleton.boneCount;
    const V = skin.bones.length / 4;

    if (!Number.isInteger(V)) {
        throw new Error(`skin arrays hold ${skin.bones.length} entries, not a multiple of 4`);
    }
    if (skin.weights.length !== skin.bones.length) {
        throw new Error(`bones (${skin.bones.length}) and weights (${skin.weights.length}) disagree`);
    }

    const buf = Buffer.alloc(byteLength(B, V));
    let p = 0;

    buf.writeUInt32LE(MAGIC, p); p += 4;
    buf.writeUInt32LE(VERSION, p); p += 4;
    buf.writeUInt32LE(B, p); p += 4;
    buf.writeUInt32LE(V, p); p += 4;

    for (let i = 0; i < B; i++) { buf.writeUInt32LE(skeleton.hashes[i] >>> 0, p); p += 4; }

    for (let i = 0; i < B; i++) {
        const m = skeleton.bindPoses[i];
        for (let k = 0; k < 12; k++) { buf.writeFloatLE(m[k], p); p += 4; }
    }

    for (let i = 0; i < V * 4; i++) { buf.writeUInt16LE(skin.bones[i], p); p += 2; }
    for (let i = 0; i < V * 4; i++) { buf.writeUInt8(skin.weights[i], p); p += 1; }

    if (p !== buf.length) throw new Error(`wrote ${p} bytes into a ${buf.length}-byte buffer`);
    return buf;
}

/**
 * Reads back what writeSkin produced. Exists so the writer can be checked
 * against something other than itself — a round-trip that only ever runs
 * through the same code proves nothing about the bytes on disk.
 */
function readSkin(buf) {
    if (buf.length < 16) throw new Error('too short to hold a header');
    if (buf.readUInt32LE(0) !== MAGIC) throw new Error('bad magic — not a .skin');

    const version = buf.readUInt32LE(4);
    if (version !== VERSION) throw new Error(`.skin version ${version}, this reader knows ${VERSION}`);

    const B = buf.readUInt32LE(8);
    const V = buf.readUInt32LE(12);

    const expected = byteLength(B, V);
    if (buf.length !== expected) {
        throw new Error(`.skin is ${buf.length} bytes, header (B=${B}, V=${V}) predicts ${expected}`);
    }

    let p = 16;
    const hashes = [];
    for (let i = 0; i < B; i++) { hashes.push(buf.readUInt32LE(p)); p += 4; }

    const bindPoses = [];
    for (let i = 0; i < B; i++) {
        const m = new Array(12);
        for (let k = 0; k < 12; k++) { m[k] = buf.readFloatLE(p); p += 4; }
        bindPoses.push(m);
    }

    const bones = new Uint16Array(V * 4);
    for (let i = 0; i < V * 4; i++) { bones[i] = buf.readUInt16LE(p); p += 2; }

    const weights = new Uint8Array(V * 4);
    for (let i = 0; i < V * 4; i++) { weights[i] = buf.readUInt8(p); p += 1; }

    return { version, boneCount: B, vertexCount: V, hashes, bindPoses, bones, weights };
}

module.exports = { writeSkin, readSkin, byteLength, MAGIC, VERSION };
