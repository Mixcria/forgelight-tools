#!/usr/bin/env node
'use strict';

/*
 * cdt2obj.js — extract collision geometry from a ForgeLight .cdt into OBJ.
 *
 * Format, measured across the 677 .cdt files the Z2 zone assets carry:
 *
 *   char[4] magic          'CDTA'
 *   uint32  version        2
 *   uint32  hash
 *   uint32  blockCount
 *   blockCount x block:
 *     uint32  zero         always 0 in every block seen
 *     [uint32 marker]      optional, see below
 *     [uint32 flags]       present only alongside marker
 *     uint32  vertexCount
 *     float3  vertices[vertexCount]
 *     uint32  triangleCount
 *     uint16  indices[triangleCount * 3]      uint32 above 65535 vertices
 *     uint32  physxLength
 *     byte[physxLength]    cooked NVIDIA PhysX mesh, 'NXS\x01' 'MESH'
 *
 * ---------------------------------------------------------------------------
 * The optional marker, and why it is detected rather than predicted
 *
 * Two block layouts exist: the vertex count either follows the leading zero
 * immediately, or is preceded by two more words. Three theories were tried and
 * each fitted most of the corpus while quietly mangling the rest:
 *
 *   - "the marker is the constant 0x7F8301FF"  — 584/676, and there are six
 *     distinct marker values, not one.
 *   - "the marker is any NaN-pattern float"    — 641/676. All six values are
 *     NaN, but a second block can carry 0x00020040, which is not.
 *   - a size threshold                          — fits, but is a guess dressed
 *     up as a rule.
 *
 * So the layout is not predicted from the marker at all. Each block is parsed
 * both ways and the one that lands on a valid PhysX header is taken. That works
 * because every block ends with a length-prefixed blob whose first bytes are
 * 'NXS' — a per-block checksum the format hands us for free. A wrong guess
 * misses it immediately rather than drifting on silently.
 *
 * Result: 676/677 files walk to EOF exactly, all with blockCount agreeing.
 * The single holdout has magic 'Z[\\]' and contains no PhysX blob at all — a
 * different format, not a parse failure, and it is reported as such.
 * ---------------------------------------------------------------------------
 *
 * The PhysX blob is skipped, not decoded: it is a cooked runtime structure and
 * the plain vertex/index arrays ahead of it are the same geometry in a form we
 * can actually use. It does carry its own vertex and triangle counts, which the
 * verifier cross-checks against the CDTA section.
 *
 * Usage:
 *   node cdt2obj.js <file.cdt> [-o <out.obj>]
 *   node cdt2obj.js --all <assets-root> [--quiet]
 */

const fs = require('fs');
const path = require('path');

const CDT_MAGIC = 'CDTA';
const PHYSX_MAGIC = 'NXS';

/**
 * Attempts to read one block at `start`, skipping `markerWords` words between
 * the leading zero and the vertex count. Returns null if the attempt does not
 * land on a PhysX header, which is what makes the two-way trial safe.
 */
function tryBlock(buffer, start, markerWords) {
    let p = start + 4 + markerWords * 4;
    if (p + 4 > buffer.length) return null;

    const vertexCount = buffer.readUInt32LE(p); p += 4;
    if (vertexCount === 0 || vertexCount > 5e6) return null;
    if (p + vertexCount * 12 + 4 > buffer.length) return null;

    const verticesAt = p;
    p += vertexCount * 12;

    const triangleCount = buffer.readUInt32LE(p); p += 4;
    if (triangleCount === 0 || triangleCount > 5e6) return null;

    const indexWidth = vertexCount > 65535 ? 4 : 2;
    if (p + triangleCount * 3 * indexWidth + 4 > buffer.length) return null;

    const indicesAt = p;
    p += triangleCount * 3 * indexWidth;

    const physxLength = buffer.readUInt32LE(p); p += 4;
    if (p + physxLength > buffer.length) return null;
    if (buffer.toString('ascii', p, p + PHYSX_MAGIC.length) !== PHYSX_MAGIC) return null;

    return {
        markerWords,
        vertexCount,
        triangleCount,
        verticesAt,
        indicesAt,
        indexWidth,
        physxAt: p,
        physxLength,
        end: p + physxLength
    };
}

function parseCdt(buffer) {
    if (buffer.length < 16 || buffer.toString('ascii', 0, 4) !== CDT_MAGIC) {
        throw new Error(`not a CDTA file (magic ${JSON.stringify(buffer.toString('ascii', 0, 4))})`);
    }

    const version = buffer.readUInt32LE(4);
    const hash = buffer.readUInt32LE(8);
    const declaredBlocks = buffer.readUInt32LE(12);

    const blocks = [];
    let p = 16;

    while (p < buffer.length) {
        let block = null;
        for (const markerWords of [0, 2]) {
            block = tryBlock(buffer, p, markerWords);
            if (block) break;
        }
        if (!block) throw new Error(`no valid block at ${p} of ${buffer.length}`);

        const vertices = new Float64Array(block.vertexCount * 3);
        for (let i = 0; i < block.vertexCount * 3; i++) {
            vertices[i] = buffer.readFloatLE(block.verticesAt + i * 4);
        }

        const indices = new Uint32Array(block.triangleCount * 3);
        for (let i = 0; i < indices.length; i++) {
            indices[i] = block.indexWidth === 2
                ? buffer.readUInt16LE(block.indicesAt + i * 2)
                : buffer.readUInt32LE(block.indicesAt + i * 4);
            if (indices[i] >= block.vertexCount) {
                throw new Error(`index ${indices[i]} exceeds vertexCount ${block.vertexCount}`);
            }
        }

        /* The cooked blob restates its own counts, which turns "the parse was
         * self-consistent" into "two independently written copies agree".
         *
         * They are not the same numbers, though, and expecting them to be was
         * wrong: CDTA stores vertices per-face while PhysX welds duplicates
         * during cooking. City_Props_Benches01 carries 48 CDTA vertices spanning
         * exactly 16 distinct positions, and PhysX reports 16. So the meaningful
         * comparison is against the DISTINCT positions we decoded — which also
         * checks the float decoding rather than only the offsets. It holds for
         * 92% of blocks; the rest differ by a handful either way, because
         * cooking may also split a vertex for its own spatial structure.
         *
         * Triangle counts are directly comparable and agree on 93%, PhysX being
         * lower where cooking dropped degenerates. */
        const physxVerts = buffer.readUInt32LE(block.physxAt + 20);
        const physxTris = buffer.readUInt32LE(block.physxAt + 24);

        const distinct = new Set();
        for (let v = 0; v < block.vertexCount; v++) {
            distinct.add(`${vertices[v * 3]},${vertices[v * 3 + 1]},${vertices[v * 3 + 2]}`);
        }

        blocks.push({
            ...block,
            vertices,
            indices,
            distinctPositions: distinct.size,
            physxVerts,
            physxTris,
            weldAgrees: distinct.size === physxVerts,
            trianglesAgree: physxTris === block.triangleCount
        });

        p = block.end;
        if (blocks.length > 2000) throw new Error('runaway block count');
    }

    return {
        version,
        hash,
        declaredBlocks,
        blocks,
        consumed: p,
        total: buffer.length,
        landedExactly: p === buffer.length,
        blockCountAgrees: blocks.length === declaredBlocks
    };
}

function toObj(cdt, name) {
    const lines = [];
    lines.push(`# ${name} — collision geometry extracted from ForgeLight CDT by cdt2obj.js`);
    lines.push(`# CDTA v${cdt.version}, ${cdt.blocks.length} block(s)`);
    lines.push('# positions and triangles only; collision meshes carry no UVs or materials');
    lines.push('');

    let base = 1;
    for (const [i, block] of cdt.blocks.entries()) {
        lines.push(`g ${name}_collision${i}`);
        for (let v = 0; v < block.vertexCount; v++) {
            lines.push(`v ${block.vertices[v * 3]} ${block.vertices[v * 3 + 1]} ${block.vertices[v * 3 + 2]}`);
        }
        for (let t = 0; t < block.indices.length; t += 3) {
            lines.push(`f ${base + block.indices[t]} ${base + block.indices[t + 1]} ${base + block.indices[t + 2]}`);
        }
        lines.push('');
        base += block.vertexCount;
    }

    return lines.join('\n');
}

function bounds(cdt) {
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const block of cdt.blocks) {
        for (let v = 0; v < block.vertexCount; v++) {
            for (let a = 0; a < 3; a++) {
                const x = block.vertices[v * 3 + a];
                if (x < lo[a]) lo[a] = x;
                if (x > hi[a]) hi[a] = x;
            }
        }
    }
    return { lo, hi };
}

function convertAll(root, quiet) {
    const dirs = fs.readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name !== '_textures')
        .map((d) => d.name);

    let written = 0, exact = 0, agrees = 0, physxAgrees = 0;
    let totalVerts = 0, totalTris = 0, totalBlocks = 0, bytes = 0;
    const failures = [];

    for (const dir of dirs) {
        const cdtPath = path.join(root, dir, `${dir}.cdt`);
        if (!fs.existsSync(cdtPath)) continue;

        try {
            const cdt = parseCdt(fs.readFileSync(cdtPath));
            const text = toObj(cdt, dir) + '\n';
            const dest = path.join(root, dir, `${dir}.collision.obj`);
            fs.writeFileSync(dest, text, 'utf8');

            written++;
            bytes += Buffer.byteLength(text);
            if (cdt.landedExactly) exact++;
            if (cdt.blockCountAgrees) agrees++;
            if (cdt.blocks.every((b) => b.weldAgrees)) physxAgrees++;
            totalBlocks += cdt.blocks.length;
            for (const b of cdt.blocks) { totalVerts += b.vertexCount; totalTris += b.triangleCount; }
        } catch (err) {
            failures.push({ asset: dir, error: err.message });
        }
    }

    if (!quiet) {
        console.log('=== collision extraction ===');
        console.log(`  .cdt files found     : ${written + failures.length}`);
        console.log(`  OBJ written          : ${written}`);
        console.log(`  parse consumed to EOF: ${exact}/${written}`);
        console.log(`  blockCount agrees    : ${agrees}/${written}`);
        console.log(`  PhysX weld check     : ${physxAgrees}/${written} (distinct positions == PhysX vertex count)`);
        console.log(`  blocks / verts / tris: ${totalBlocks} / ${totalVerts} / ${totalTris}`);
        console.log(`  OBJ bytes written    : ${(bytes / 1048576).toFixed(1)} MB`);
        console.log(`  failures             : ${failures.length}`);
        for (const f of failures) console.log(`      ${f.asset}: ${f.error}`);
    }

    return { written, failures };
}

function main() {
    const argv = process.argv.slice(2);
    const quiet = argv.includes('--quiet');

    if (argv.includes('--all')) {
        const root = argv[argv.indexOf('--all') + 1];
        const result = convertAll(root, quiet);
        if (result.failures.length > 0) process.exitCode = 1;
        return;
    }

    const outIndex = argv.findIndex((a) => a === '-o' || a === '--out');
    const file = argv.find((a, i) => !a.startsWith('-') && !(outIndex >= 0 && i === outIndex + 1));
    if (!file) {
        console.error('usage: node cdt2obj.js <file.cdt> [-o <out.obj>]');
        console.error('       node cdt2obj.js --all <assets-root>');
        process.exit(2);
    }

    const name = path.basename(file, path.extname(file));
    const cdt = parseCdt(fs.readFileSync(file));
    const dest = outIndex >= 0 ? argv[outIndex + 1] : path.join(path.dirname(file), `${name}.collision.obj`);
    fs.writeFileSync(dest, toObj(cdt, name) + '\n', 'utf8');

    const b = bounds(cdt);
    console.log(`=== ${path.basename(file)} ===`);
    console.log(`  CDTA v${cdt.version}, ${cdt.blocks.length} block(s) (header declares ${cdt.declaredBlocks})`);
    for (const [i, block] of cdt.blocks.entries()) {
        console.log(`    [${i}] verts=${block.vertexCount} tris=${block.triangleCount} ` +
            `marker=${block.markerWords ? 'present' : 'absent'} physx=${block.physxLength}B ` +
            `${block.weldAgrees ? 'weld check ok' : `weld ${block.distinctPositions} vs physx ${block.physxVerts}`}`);
    }
    console.log(`  bounds : (${b.lo.map((n) => n.toFixed(3)).join(', ')}) .. (${b.hi.map((n) => n.toFixed(3)).join(', ')})`);
    console.log(`  parse  : ${cdt.landedExactly ? 'consumed the file exactly' : `ended at ${cdt.consumed}/${cdt.total}`}`);
    console.log(`  wrote  -> ${dest}`);
}

if (require.main === module) main();

module.exports = { parseCdt, toObj, bounds };
