#!/usr/bin/env node
'use strict';

/*
 * parse-cnk.js — parse a decompressed ForgeLight terrain chunk.
 *
 * Input is the LZHAM-inflated body produced by cnk-decompress.exe, i.e. the
 * container's 16-byte header is already gone and the buffer starts at the
 * first structural field.
 *
 * Container (measured, see cnk-decompress.cpp):
 *   'CNK'+lod | uint32 version=3 | uint32 uncSize | uint32 compSize | LZHAM | uint32be uncSize
 *
 * Body, CNK0 (LOD0):
 *   uint32 tileCount
 *   tileCount x tile:
 *     int32  x, y            world tile coords; tile 0 repeats the name's X_Y
 *     int32  unknown1, unknown2
 *     uint32 ecoCount, ecoCount x { uint32 id, uint32 floraCount, flora x { uint32 layerCount, layer x {uint32,uint32} } }
 *     uint32 index           runs 0..tileCount-1
 *     uint32 maskChannelCount
 *     uint32 imageLength, byte[imageLength]
 *     uint32 layerTextureCount, byte[layerTextureCount]
 *   int32  unknown
 *   uint32 heightCount, heightCount x { int16 height, uint8 a, uint8 b }
 *   uint32 indexCount,  uint16[indexCount]
 *   uint32 vertexCount, vertexCount x { int16 x, y, heightFar, heightNear; uint32 color1, color2 }
 *   uint32 batchCount,  batchCount x { uint32 indexOffset, indexCount, vertexOffset, vertexCount }
 *   uint32 optimizedDrawCount, byte[320] each
 *   uint32 shortCount,  uint16[shortCount]
 *   uint32 vectorCount, float32[3] each
 *   uint32 occluderCount, byte[64] each
 *
 * Body, CNK1..CNK5 (LOD):
 *   uint32 textureCount, textureCount x 6 length-prefixed blobs
 *   uint32 vertsPerSide
 *   uint32 heightCount, heightCount x { int16 height, uint8 a, uint8 b }
 *   ... then indices/vertices/batches/... as above but vertices are 12 bytes
 *
 * The schema is psemu/forgelight-chunk's, which targets PlanetSide 2 and
 * refuses version > 2. H1Z1 chunks are version 3, so nothing here is taken on
 * faith: the parse is only accepted if it lands exactly on EOF. A structure
 * that "looks plausible" but leaves a remainder is a structure that is wrong
 * somewhere, and the remainder is the only thing that says so.
 */

const fs = require('fs');
const path = require('path');

class Reader {
    constructor(buffer) {
        this.buf = buffer;
        this.pos = 0;
    }
    need(n) {
        if (n < 0 || this.pos + n > this.buf.length) {
            throw new Error(`read of ${n} at ${this.pos} runs past EOF (${this.buf.length})`);
        }
    }
    u8() { this.need(1); return this.buf[this.pos++]; }
    u16() { this.need(2); const v = this.buf.readUInt16LE(this.pos); this.pos += 2; return v; }
    i16() { this.need(2); const v = this.buf.readInt16LE(this.pos); this.pos += 2; return v; }
    u32() { this.need(4); const v = this.buf.readUInt32LE(this.pos); this.pos += 4; return v; }
    i32() { this.need(4); const v = this.buf.readInt32LE(this.pos); this.pos += 4; return v; }
    f32() { this.need(4); const v = this.buf.readFloatLE(this.pos); this.pos += 4; return v; }
    skip(n) { this.need(n); this.pos += n; }
    blob() { const n = this.u32(); this.need(n); const b = this.buf.subarray(this.pos, this.pos + n); this.pos += n; return b; }
}

/* Height entries are shared by every LOD: int16 height + two bytes. The two
 * bytes are not decoded here; naming them would be inventing meaning. */
function readHeights(r) {
    const count = r.u32();
    r.need(count * 4);
    const height = new Int16Array(count);
    const a = new Uint8Array(count);
    const b = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
        height[i] = r.buf.readInt16LE(r.pos);
        a[i] = r.buf[r.pos + 2];
        b[i] = r.buf[r.pos + 3];
        r.pos += 4;
    }
    return { count, height, a, b };
}

/*
 * Everything after the height data. Two shapes differ from the PlanetSide 2
 * schema and were read off H1Z1 v3 bytes:
 *
 *   - render batches carry a leading uint32 (20 bytes, not 16). The giveaway is
 *     arithmetic, not eyeballing: with 16 batches the per-batch indexCount and
 *     vertexCount decode to exactly indexCount/16 and vertexCount/16, and the
 *     offsets step by precisely those amounts.
 *   - the body ends with a float32, 1.0 in every chunk measured so far.
 */
function readTail(r, vertexStride) {
    const indexCount = r.u32();
    r.need(indexCount * 2);
    const indices = new Uint16Array(indexCount);
    for (let i = 0; i < indexCount; i++) indices[i] = r.buf.readUInt16LE(r.pos + i * 2);
    r.skip(indexCount * 2);

    const vertexCount = r.u32();
    const vertices = [];
    for (let i = 0; i < vertexCount; i++) {
        const v = {
            x: r.i16(), y: r.i16(), heightFar: r.i16(), heightNear: r.i16()
        };
        if (vertexStride === 16) { v.color1 = r.u32(); v.color2 = r.u32(); }
        else { v.color = r.u32(); }
        vertices.push(v);
    }

    const batchCount = r.u32();
    const batches = [];
    for (let i = 0; i < batchCount; i++) {
        batches.push({
            unknown: r.u32(),
            indexOffset: r.u32(), indexCount: r.u32(),
            vertexOffset: r.u32(), vertexCount: r.u32()
        });
    }

    const optimizedDrawCount = r.u32();
    r.skip(optimizedDrawCount * 320);

    const shortCount = r.u32();
    r.skip(shortCount * 2);

    const vectorCount = r.u32();
    r.skip(vectorCount * 12);

    const occluderCount = r.u32();
    r.skip(occluderCount * 64);

    const trailingFloat = r.f32();

    return { indexCount, indices, vertexCount, vertices, batchCount, batches,
             optimizedDrawCount, shortCount, vectorCount, occluderCount, trailingFloat };
}

function parseCnk0(buffer) {
    const r = new Reader(buffer);

    const tileCount = r.u32();
    const tiles = [];
    for (let i = 0; i < tileCount; i++) {
        const t = { x: r.i32(), y: r.i32(), unknown1: r.i32(), unknown2: r.i32() };
        const ecoCount = r.u32();
        t.ecos = [];
        for (let e = 0; e < ecoCount; e++) {
            const id = r.u32();
            const floraCount = r.u32();
            const floras = [];
            for (let f = 0; f < floraCount; f++) {
                const layerCount = r.u32();
                r.skip(layerCount * 8);
                floras.push(layerCount);
            }
            t.ecos.push({ id, floras });
        }
        /*
         * v3 tail: four uint32 then layerTextureCount raw bytes. PlanetSide 2's
         * schema has a length-prefixed imageData blob in the third slot; H1Z1
         * does not — no bytes follow it. Measured over both an empty chunk and
         * a fully populated one: the distance from the end of the eco data to
         * the next tile header is exactly 16 + layerTextureCount, every tile.
         *
         * index/spanCount are a running offset and a per-tile count into some
         * chunk-wide array: tile N's index equals tile N-1's index + its count.
         */
        t.index = r.u32();
        t.spanCount = r.u32();
        /*
         * Channel count of the tile's blend mask: max(ecoCount - 1, 0), exact on
         * all 1056 tiles of the 66 CNK0 chunks in $FORGELIGHT_DATA/cnk. Observed pairs
         * are eco 0/3/4/5 -> mask 0/2/3/4; only the 32 unauthored eco=0 tiles
         * need the clamp.
         *
         * Not a coincidence: the mask channels weight ecos[1..] and ecos[0] takes
         * the remainder, so N ecos need N-1 channels. Terrain{N}LayerLod reads
         * exactly that many -- confirmed in the shader bytecode, independently of
         * this arithmetic. It also predicts the DDS format of the tile's mask in
         * <chunk>_0.ctg_pc exactly: 3 channels DXT1, 4 channels DXT5.
         * See terrain-alphamap.js and schema/terrain-blend.md.
         */
        t.maskChannelCount = r.u32();
        const layerCount = r.u32();
        t.layerTextures = r.buf.subarray(r.pos, r.pos + layerCount);
        r.skip(layerCount);
        t.layerTextureCount = layerCount;
        tiles.push(t);
    }

    const unknown = r.i32();
    const heights = readHeights(r);
    const tail = readTail(r, 16);

    return { lod: 0, tileCount, tiles, unknown, heights, ...tail,
             consumed: r.pos, total: buffer.length, trailing: buffer.length - r.pos };
}

function parseCnkLod(buffer) {
    const r = new Reader(buffer);

    const textureCount = r.u32();
    const textures = [];
    for (let i = 0; i < textureCount; i++) {
        textures.push({
            colorNxMap: r.blob(), specNyMap: r.blob(),
            extra: [r.blob(), r.blob(), r.blob(), r.blob()]
        });
    }

    const vertsPerSide = r.u32();
    const heights = readHeights(r);
    const tail = readTail(r, 12);

    return { textureCount, textures, vertsPerSide, heights, ...tail,
             consumed: r.pos, total: buffer.length, trailing: buffer.length - r.pos };
}

function parseCnk(buffer, lod) {
    return lod === 0 ? parseCnk0(buffer) : { lod, ...parseCnkLod(buffer) };
}

/* The height array is four square maps concatenated — one per quadrant of the
 * chunk. Deriving the side from the count keeps the layout answerable from the
 * file rather than from a constant typed in here. */
function heightLayout(count) {
    const perMap = count / 4;
    const side = Math.sqrt(perMap);
    return { maps: 4, perMap, side, square: Number.isInteger(side) };
}

function stats(arr) {
    let min = Infinity, max = -Infinity, sum = 0;
    for (const v of arr) { if (v < min) min = v; if (v > max) max = v; sum += v; }
    return { min, max, mean: sum / arr.length };
}

function report(file, c) {
    const lay = heightLayout(c.heights.count);
    console.log(`=== ${path.basename(file)} ===`);
    if (c.lod === 0) {
        console.log(`  tiles          : ${c.tileCount} (first at ${c.tiles[0].x},${c.tiles[0].y})`);
        const withEco = c.tiles.filter((t) => t.ecos.length > 0).length;
        const spanOk = c.tiles.every((t, i) =>
            i === 0 ? t.index === 0 : t.index === c.tiles[i - 1].index + c.tiles[i - 1].spanCount);
        console.log(`  tiles with eco : ${withEco}`);
        console.log(`  tile index run : ${spanOk ? 'consistent (index[n] == index[n-1] + count[n-1])' : 'INCONSISTENT'}`);
    } else {
        console.log(`  textures       : ${c.textureCount}`);
        console.log(`  vertsPerSide   : ${c.vertsPerSide}`);
    }
    const h = stats(c.heights.height);
    console.log(`  height entries : ${c.heights.count} = 4 x ${lay.perMap}` +
        (lay.square ? ` = 4 x ${lay.side}x${lay.side}` : '  (NOT square!)'));
    console.log(`  height range   : ${h.min} .. ${h.max}  mean ${h.mean.toFixed(1)}`);
    console.log(`  indices        : ${c.indexCount}`);
    console.log(`  vertices       : ${c.vertexCount}`);
    console.log(`  render batches : ${c.batchCount}`);
    console.log(`  optimizedDraw  : ${c.optimizedDrawCount} x320B`);
    console.log(`  shorts/vectors : ${c.shortCount} / ${c.vectorCount}`);
    console.log(`  tileOccluder   : ${c.occluderCount} x64B`);
    const verdict = c.trailing === 0
        ? 'EXACT — parse consumed the file to the byte'
        : `${c.trailing} trailing byte(s) unaccounted`;
    console.log(`  consumed       : ${c.consumed}/${c.total}  ${verdict}`);
}

function lodOfName(file) {
    const m = /_(\d)\.(?:cnk|bin)$/i.exec(path.basename(file));
    return m ? Number(m[1]) : 0;
}

function main() {
    const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
    const quiet = process.argv.includes('--quiet');
    if (files.length === 0) {
        console.error('usage: node parse-cnk.js <decompressed.bin> [...] [--quiet]');
        process.exit(2);
    }

    let ok = 0, exact = 0;
    for (const file of files) {
        try {
            const c = parseCnk(fs.readFileSync(file), lodOfName(file));
            ok++;
            if (c.trailing === 0) exact++;
            if (quiet) {
                console.log(`${(c.trailing === 0 ? 'exact' : '+' + c.trailing).padStart(8)}  ` +
                    `${String(c.heights.count).padStart(7)} heights  ${path.basename(file)}`);
            } else { report(file, c); console.log(); }
        } catch (err) {
            console.log(`  FAILED  ${path.basename(file)}: ${err.message}`);
        }
    }
    console.log(`${ok}/${files.length} parsed, ${exact} consumed the file exactly.`);
    if (exact !== files.length) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = { parseCnk, parseCnk0, parseCnkLod, heightLayout };
