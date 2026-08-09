#!/usr/bin/env node
'use strict';

/*
 * parse-dme.js — parse a ForgeLight DME model and report its structure.
 *
 * Layout follows psemu/forgelight-dme. Note the endianness flip: the .pack
 * container is big-endian, the DME payload inside it is LITTLE-endian.
 *
 *   DMOD:
 *     uint32  magic       'DMOD' (0x444F4D44 read LE)
 *     uint32  version     must be 4
 *     uint32  dmatLength
 *     byte[]  DMAT block  (dmatLength bytes)
 *       uint32  magic     'DMAT'
 *       uint32  version
 *       uint32  texLength
 *       char[]  textures  NUL-separated filenames
 *       uint32  materialCount
 *       ...per-material parameter blocks
 *     float32[3] aabbMin
 *     float32[3] aabbMax
 *     uint32  meshCount
 *     meshCount x mesh:
 *       uint32  drawCallOffset
 *       uint32  drawCallCount
 *       uint32  boneTransformCount
 *       uint32  unknown
 *       uint32  vertexStreamCount   @ +16
 *       uint32  indexSize           @ +20
 *       uint32  indexCount          @ +24
 *       uint32  vertexCount         @ +28
 *       vertexStreamCount x: uint32 bytesPerVertex, byte[bytesPerVertex*vertexCount]
 *       byte[indexSize * indexCount]
 *     uint32  drawCallCount, then that many 9-field records
 *     SKELETON block (see parseSkeleton) — empty on static props, populated on
 *     skinned characters. Accounts for every remaining byte.
 *
 * The material parameter blocks are NOT walked. dmatLength gives the block's
 * end outright, so jumping it keeps a surprise in some material parameter from
 * costing us the mesh data, which is the part being tested here.
 *
 * The honest check on all of the above is whether the parse lands exactly on
 * EOF. Getting a structure that "looks plausible" is easy and meaningless; a
 * byte-exact walk of the whole file is not. Any leftover is reported, never
 * rounded away.
 *
 * Usage: node parse-dme.js <file.dme> [<file.dme>...] [--quiet]
 */

const fs = require('fs');
const path = require('path');

const DMOD_MAGIC = 0x444f4d44; // 'DMOD' little-endian
const DMAT_MAGIC = 0x54414d44; // 'DMAT' little-endian
const SUPPORTED_VERSION = 4;

class Reader {
    constructor(buffer) {
        this.buf = buffer;
        this.pos = 0;
    }

    u16() {
        this.require(2);
        const v = this.buf.readUInt16LE(this.pos);
        this.pos += 2;
        return v;
    }

    u32() {
        this.require(4);
        const v = this.buf.readUInt32LE(this.pos);
        this.pos += 4;
        return v;
    }

    f32() {
        this.require(4);
        const v = this.buf.readFloatLE(this.pos);
        this.pos += 4;
        return v;
    }

    vec3() {
        return [this.f32(), this.f32(), this.f32()];
    }

    skip(n) {
        this.require(n);
        this.pos += n;
    }

    require(n) {
        if (n < 0 || this.pos + n > this.buf.length) {
            throw new Error(`read of ${n} at ${this.pos} runs past EOF (${this.buf.length})`);
        }
    }
}

/*
 * The material parameter blocks, which this parser used to step over entirely.
 *
 * They are walked now for one field: definitionHash. It names a
 * <MaterialDefinition> in materials_3.xml, and through that the InputLayout
 * that declares where a mesh's positions, UVs, tangents and bone weights sit —
 * so it is what turns every vertex-lane scanner in this repo from a guess into
 * a lookup. See vertex-layout.js.
 *
 *   uint32  nameHash
 *   uint32  dataLength      bytes from definitionHash to the end of this material
 *   uint32  definitionHash
 *   uint32  parameterCount
 *   parameterCount x:
 *     uint32  nameHash      Jenkins of the parameter name (jenkins.js resolves 33)
 *     uint32  class         D3DXPARAMETER_CLASS
 *     uint32  type          D3DXPARAMETER_TYPE
 *     uint32  dataLength
 *     byte[dataLength]
 *
 * Layout from ps2ls (Assets/Dma/Material.cs). dataLength is what makes walking
 * these safe: it gives each material's end outright, so a parameter whose shape
 * is not understood costs that parameter and not the rest of the block. Any
 * material whose parameters do not land exactly on that end is reported as
 * misaligned and skipped to, rather than being allowed to desynchronise the
 * ones after it.
 *
 * A failure here is NOT fatal. Materials are an addition to what this parser
 * already returned, and a DMAT that cannot be walked still yields its texture
 * list and its mesh data — which is everything the pipeline had before.
 */
function parseMaterials(r, materialCount, end) {
    const materials = [];

    for (let i = 0; i < materialCount; i++) {
        if (r.pos + 16 > end) throw new Error(`material ${i} header runs past the DMAT block`);

        const nameHash = r.u32();
        const dataLength = r.u32();
        const materialEnd = r.pos + dataLength;
        if (materialEnd > end) {
            throw new Error(`material ${i} claims ${dataLength} bytes, ${end - r.pos} left in the block`);
        }

        const definitionHash = r.u32();
        const parameterCount = r.u32();
        const parameters = [];

        let ok = true;
        for (let k = 0; k < parameterCount; k++) {
            if (r.pos + 16 > materialEnd) { ok = false; break; }
            const pName = r.u32();
            const pClass = r.u32();
            const pType = r.u32();
            const pLength = r.u32();
            if (r.pos + pLength > materialEnd) { ok = false; break; }
            parameters.push({ nameHash: pName, class: pClass, type: pType, data: r.buf.subarray(r.pos, r.pos + pLength) });
            r.skip(pLength);
        }

        const misaligned = !ok || r.pos !== materialEnd;
        r.pos = materialEnd;
        materials.push({ nameHash, definitionHash, parameters, misaligned });
    }

    return materials;
}

function parseDmat(block) {
    const r = new Reader(block);

    const magic = r.u32();
    if (magic !== DMAT_MAGIC) {
        throw new Error(`bad DMAT magic 0x${magic.toString(16)}, expected 0x${DMAT_MAGIC.toString(16)}`);
    }

    const version = r.u32();
    const texLength = r.u32();

    r.require(texLength);
    const texBlock = block.toString('ascii', r.pos, r.pos + texLength);
    r.skip(texLength);

    const textures = texBlock.split('\0').filter((s) => s.length > 0);
    const materialCount = r.u32();

    let materials = [];
    let materialError = null;
    try {
        materials = parseMaterials(r, materialCount, block.length);
    } catch (err) {
        materialError = err.message;
        materials = [];
    }

    return { version, textures, materialCount, materials, materialError };
}

/*
 * The skeleton block, which sits after the draw-call table and runs to EOF.
 *
 * This used to be reported as "trailing bytes unaccounted" and stepped over.
 * It is not padding: it is a complete bind-pose skeleton, and it is the reason
 * a character DME is a character DME. Static props emit the same block with
 * both counts zero, which costs them 12 bytes and is why they were 12 short of
 * exact before.
 *
 *   uint32  paletteCount P
 *   P x     uint16 boneId, uint16 localIndex
 *   uint32  boneCount B
 *   B x     float32[12]  inverse bind matrix, 3x4 COLUMN-major
 *   B x     float32[6]   per-bone AABB, min then max, in that bone's local frame
 *   (B+1) x uint32       Jenkins hashes: one per bone, then one trailing
 *
 * so the whole block is exactly 12 + 4*P + 76*B bytes. That identity is checked
 * against the actual remainder below rather than trusted, because it is the one
 * cheap statement that catches a misread count before it becomes 6 KB of
 * plausible-looking garbage. Verified byte-exact on SurvivorMale (P=76, B=129),
 * SurvivorMale_FPArms (43/129), two Head meshes (7/80 and 3/80), Deer001
 * (58/59), and a static prop (0/0 -> 12 bytes).
 *
 * ---------------------------------------------------------------------------
 * The matrices are ABSOLUTE inverse-bind, and column-major. Both measured.
 *
 * Absolute rather than parent-relative, and column- rather than row-major, by
 * the same test: transform each vertex by its dominant bone's matrix and look
 * at how far the result sits from that bone's origin. Read column-major it is a
 * limb radius — median 0.075 m, p90 0.187 m on SurvivorMale, and 0.035 / 0.125 /
 * 0.171 m on FPArms, Head and Deer. Read row-major it is 1.106 m, which is body
 * scale on a mesh whose AABB diagonal is 2.296 m. A parent-relative reading
 * cannot produce either number without the hierarchy, and there is no hierarchy
 * in this file.
 *
 * Corroborated independently by the bind translations being exact mirror pairs
 * across the body's midline — bones 4 and 5 at +/-0.3311, bones 6 and 7 negated
 * outright. That is a biped, not a coincidence.
 *
 * ---------------------------------------------------------------------------
 * There is NO parent hierarchy here. Every byte is accounted for by the layout
 * above, and none of it is a parent index. That is a real limit, not an
 * oversight in this parser: parent links live in the .mrn that the .adr's
 * <AnimationNetwork> names, which is an undocumented Morpheme memory image.
 *
 * It costs less than it sounds. A bind pose needs no hierarchy — each bone's
 * world matrix is just the inverse of its bind matrix, so a flat bone list
 * renders correctly. Only posing the rig needs parents.
 */
function parseSkeleton(r, meshes) {
    const start = r.pos;

    const paletteCount = r.u32();
    const palette = [];
    for (let i = 0; i < paletteCount; i++) {
        palette.push({ boneId: r.u16(), localIndex: r.u16() });
    }

    const boneCount = r.u32();

    const bindPoses = [];
    for (let i = 0; i < boneCount; i++) {
        const m = new Array(12);
        for (let k = 0; k < 12; k++) m[k] = r.f32();
        bindPoses.push(m);
    }

    /*
     * Per-bone bounds. 55 of SurvivorMale's 129 arrive as min=+FLT_MAX,
     * max=-FLT_MAX — the conventional "nothing has been merged into this box
     * yet" sentinel, and exactly the bones no vertex is weighted to. Left as
     * read and flagged, because an empty box and a zero-size box at the origin
     * are different claims and only one of them is true here.
     */
    const bounds = [];
    for (let i = 0; i < boneCount; i++) {
        const b = { min: [r.f32(), r.f32(), r.f32()], max: [r.f32(), r.f32(), r.f32()] };
        b.empty = b.min[0] > b.max[0];
        bounds.push(b);
    }

    /*
     * Bone name hashes — same Jenkins one-at-a-time that resolves the texture
     * semantics (jenkins.js). There are boneCount + 1 of them, and the extra one
     * is at the END rather than the start. That alignment is measured, not
     * assumed, and it matters because it shifts every name by one:
     *
     * 'COG' — ForgeLight's root-of-mass bone — hashes to 0x21d7d0a9, which sits
     * at flat index 3. Read as hashes[i] = bone i that names bone 3, whose
     * bounds are a populated 0.45 x 0.26 x 0.36 box: a pelvis, skinned. Read
     * with a leading extra it would name bone 2, whose bounds are the empty
     * sentinel — a centre-of-gravity bone that no vertex is weighted to, on a
     * full-body mesh. The first reading is the only one that describes a rig.
     *
     * The trailing hash is deliberately NOT named. It is carried as
     * trailingHash because what it identifies is unknown; guessing "skeleton
     * name" would be a plausible label with nothing behind it.
     */
    const hashes = [];
    for (let i = 0; i < boneCount; i++) hashes.push(r.u32());
    const trailingHash = boneCount > 0 || r.pos + 4 <= r.buf.length ? r.u32() : null;

    const consumed = r.pos - start;
    const predicted = 12 + 4 * paletteCount + 76 * boneCount;
    if (consumed !== predicted) {
        throw new Error(
            `skeleton block consumed ${consumed} bytes, layout predicts ${predicted} ` +
            `(paletteCount=${paletteCount}, boneCount=${boneCount})`
        );
    }

    return { paletteCount, palette, boneCount, bindPoses, bounds, hashes, trailingHash, bytes: consumed };
}

function parseDme(buffer) {
    const r = new Reader(buffer);

    const magic = r.u32();
    if (magic !== DMOD_MAGIC) {
        throw new Error(`not a DME: magic 0x${magic.toString(16)}, expected 0x${DMOD_MAGIC.toString(16)}`);
    }

    const version = r.u32();
    if (version !== SUPPORTED_VERSION) {
        throw new Error(`DME version ${version}, this parser only knows version ${SUPPORTED_VERSION}`);
    }

    const dmatLength = r.u32();
    r.require(dmatLength);
    const dmat = parseDmat(buffer.subarray(r.pos, r.pos + dmatLength));
    r.skip(dmatLength);

    const aabbMin = r.vec3();
    const aabbMax = r.vec3();

    const meshCount = r.u32();
    const meshes = [];

    for (let i = 0; i < meshCount; i++) {
        /*
         * Field 0 is the mesh's index into the DMAT material list, which is
         * what ps2ls calls it and what the data bears out: resolving each
         * mesh's vertex layout through dmat.materials[field0] reproduces the
         * stored bytesPerVertex on 7,082 of the corpus's 7,140 meshes, and on
         * multi-material models the meshes take distinct values that track the
         * material list rather than the draw-call table. The name
         * drawCallOffset it was given here is kept as an alias only because
         * nothing has been shown to read it that way.
         */
        const materialIndex = r.u32();
        const drawCallOffset = materialIndex;
        const drawCallCount = r.u32();
        const boneTransformCount = r.u32();
        const unknown = r.u32();
        const vertexStreamCount = r.u32();
        const indexSize = r.u32();
        const indexCount = r.u32();
        const vertexCount = r.u32();

        /*
         * Stream and index payloads are kept as zero-copy subarrays of the
         * source buffer so consumers (dme2obj.js) can decode them without
         * re-walking the header. Nothing is copied; this stays a structural pass.
         */
        const streams = [];
        for (let s = 0; s < vertexStreamCount; s++) {
            const bytesPerVertex = r.u32();
            const streamBytes = bytesPerVertex * vertexCount;
            const data = buffer.subarray(r.pos, r.pos + streamBytes);
            r.skip(streamBytes);
            streams.push({ bytesPerVertex, bytes: streamBytes, data });
        }

        const indexBytes = indexSize * indexCount;
        const indexData = buffer.subarray(r.pos, r.pos + indexBytes);
        r.skip(indexBytes);

        meshes.push({
            materialIndex,
            drawCallOffset,
            drawCallCount,
            boneTransformCount,
            unknown,
            vertexStreamCount,
            indexSize,
            indexCount,
            vertexCount,
            triangles: indexCount / 3,
            streams,
            indexBytes,
            indexData
        });
    }

    /*
     * One draw-call table for the whole file, after every mesh — not per-mesh.
     * Identified by decoding the leftover bytes: fields 6 and 8 of each record
     * reproduce the vertexCount and indexCount of the corresponding mesh
     * exactly, which is what distinguishes a real field mapping from a
     * plausible one.
     */
    const drawCallCount = r.u32();
    const drawCalls = [];

    for (let i = 0; i < drawCallCount; i++) {
        drawCalls.push({
            unknown0: r.u32(),
            boneStart: r.u32(),
            boneCount: r.u32(),
            delta: r.u32(),
            unknown1: r.u32(),
            vertexOffset: r.u32(),
            vertexCount: r.u32(),
            indexOffset: r.u32(),
            indexCount: r.u32()
        });
    }

    const skeleton = parseSkeleton(r, meshes);

    /*
     * Per-vertex bone indices are LOCAL to a mesh, not skeleton indices, and the
     * draw call is what maps between them. Its [boneStart, boneStart+boneCount)
     * window into the palette holds exactly the records that mesh uses, and the
     * record whose localIndex matches the vertex's index carries the skeleton
     * boneId.
     *
     * This is not a guess about what the fields mean. On SurvivorMale the set of
     * indices that actually carry weight in mesh 0 is {0..19} and its window's
     * localIndex set is the same 20 values; mesh 1 uses 56 values spread over
     * {0..11} u {20..63} and its window holds exactly those 56. An off-by-one or
     * a wrong window would not reproduce a scattered set like that.
     *
     * Built per mesh and returned as a Map so callers resolve in O(1) rather
     * than scanning the window per vertex.
     */
    const boneMaps = meshes.map((_, i) => {
        const dc = drawCalls[i];
        const map = new Map();
        if (!dc) return map;

        for (let k = dc.boneStart; k < dc.boneStart + dc.boneCount && k < skeleton.palette.length; k++) {
            map.set(skeleton.palette[k].localIndex, skeleton.palette[k].boneId);
        }
        return map;
    });

    return {
        version,
        dmat,
        aabbMin,
        aabbMax,
        meshes,
        drawCalls,
        skeleton,
        boneMaps,
        skinned: skeleton.boneCount > 0,
        consumed: r.pos,
        total: buffer.length,
        trailing: buffer.length - r.pos
    };
}

function fmtVec(v) {
    return `(${v.map((n) => n.toFixed(2)).join(', ')})`;
}

function report(file, dme) {
    console.log(`=== ${path.basename(file)} ===`);
    console.log(`  version        : ${dme.version}`);
    console.log(`  aabb min/max   : ${fmtVec(dme.aabbMin)} .. ${fmtVec(dme.aabbMax)}`);
    console.log(`  materials      : ${dme.dmat.materialCount} (DMAT v${dme.dmat.version})`);
    console.log(`  textures       : ${dme.dmat.textures.length}`);
    for (const t of dme.dmat.textures) console.log(`      ${t}`);

    console.log(`  meshes         : ${dme.meshes.length}`);
    for (const [i, m] of dme.meshes.entries()) {
        const streams = m.streams.map((s) => `${s.bytesPerVertex}B`).join('+');
        console.log(
            `      [${i}] verts=${m.vertexCount} tris=${m.triangles} ` +
            `idx=${m.indexCount}x${m.indexSize}B streams=${m.vertexStreamCount}(${streams}) ` +
            `bones=${m.boneTransformCount} draws=${m.drawCallCount}`
        );
    }

    console.log(`  draw calls     : ${dme.drawCalls.length}`);
    for (const [i, d] of dme.drawCalls.entries()) {
        console.log(
            `      [${i}] verts=${d.vertexCount}@${d.vertexOffset} ` +
            `idx=${d.indexCount}@${d.indexOffset} bones=${d.boneCount}@${d.boneStart}`
        );
    }

    const sk = dme.skeleton;
    if (sk.boneCount > 0) {
        const populated = sk.bounds.filter((b) => !b.empty).length;
        console.log(`  skeleton       : ${sk.boneCount} bones, ${sk.paletteCount} palette entries, ${sk.bytes} B`);
        console.log(`      bounds     : ${populated}/${sk.boneCount} populated (rest are empty sentinels)`);
        for (const [i, map] of dme.boneMaps.entries()) {
            if (map.size === 0) continue;
            const ids = [...map.values()].sort((a, b) => a - b);
            console.log(`      mesh ${i}     : ${map.size} bones -> skeleton ids ${ids[0]}..${ids[ids.length - 1]}`);
        }
    } else {
        console.log('  skeleton       : none (static mesh)');
    }

    const verdict = dme.trailing === 0
        ? 'EXACT — parse consumed the file to the byte'
        : `${dme.trailing} trailing byte(s) unaccounted`;
    console.log(`  consumed       : ${dme.consumed}/${dme.total}  ${verdict}`);
}

function main() {
    const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
    const quiet = process.argv.includes('--quiet');

    if (files.length === 0) {
        console.error('usage: node parse-dme.js <file.dme> [<file.dme>...] [--quiet]');
        process.exit(2);
    }

    let ok = 0;
    let exact = 0;
    const failures = [];

    for (const file of files) {
        try {
            const dme = parseDme(fs.readFileSync(file));
            ok++;
            if (dme.trailing === 0) exact++;
            if (!quiet) {
                report(file, dme);
                console.log();
            } else {
                const flag = dme.trailing === 0 ? 'exact' : `+${dme.trailing}`;
                const verts = dme.meshes.reduce((s, m) => s + m.vertexCount, 0);
                console.log(
                    `${flag.padStart(7)}  ${String(dme.meshes.length).padStart(2)} mesh  ` +
                    `${String(verts).padStart(7)} verts  ${path.basename(file)}`
                );
            }
        } catch (err) {
            failures.push({ file: path.basename(file), message: err.message });
            console.log(`  FAILED  ${path.basename(file)}: ${err.message}`);
        }
    }

    console.log(`\n${ok}/${files.length} parsed, ${exact} consumed the file exactly.`);
    if (failures.length > 0) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = { parseDme };
