#!/usr/bin/env node
'use strict';

/*
 * cnk-raw.js — export a chunk region as a 16-bit .raw heightmap for Unity's
 * Terrain "Import Raw", and print the exact terrain settings to pair with it.
 *
 * Byte order is little-endian, which is what Unity's importer calls "Windows".
 *
 * Two mappings from the source int16 counts to the uint16 the file stores:
 *
 *   absolute (default)  raw = count + 32768
 *       Lossless: every distinct source count maps to a distinct uint16, so the
 *       terrain keeps its native 1/32 m resolution exactly. The scale is also
 *       region-independent, so separately exported regions line up in world
 *       space instead of each getting its own vertical stretch.
 *
 *   normalised (--normalize)
 *       min..max of this region spread over 0..65535. Finer quantisation than
 *       the source actually has, which buys nothing, but it keeps the terrain
 *       Height value small if that suits the scene.
 *
 * Usage:
 *   node cnk-raw.js <dir-of-.bin> <out.raw> [--normalize] [--flip-y]
 */

const fs = require('fs');
const path = require('path');
const { assembleRegion, TILE_SIZE_M, HEIGHT_SCALE_M } = require('./cnk-region');

/* Unity terrain heightmaps must be 2^n + 1, and the engine caps them at 4097. */
const UNITY_RESOLUTIONS = [33, 65, 129, 257, 513, 1025, 2049, 4097];

function main() {
    const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
    const normalize = process.argv.includes('--normalize');
    const flipY = process.argv.includes('--flip-y');
    const [dir, outPath] = args;
    if (!dir || !outPath) {
        console.error('usage: node cnk-raw.js <dir-of-.bin> <out.raw> [--normalize] [--flip-y]');
        process.exit(2);
    }

    const r = assembleRegion(dir, (i, n) => {
        if (i % 20 === 0 || i === n) process.stderr.write(`\rparsed ${i}/${n} chunks  `);
    });
    process.stderr.write('\n');

    if (r.mismatch !== 0) {
        console.error(`refusing: ${r.mismatch} seam samples disagree — layout is not understood`);
        process.exit(1);
    }
    if (r.unfilled !== 0) {
        console.error(`refusing: ${r.unfilled} samples were never written — region has holes`);
        process.exit(1);
    }

    const { width, height, min, max } = r;
    const buf = Buffer.alloc(width * height * 2);

    for (let y = 0; y < height; y++) {
        const srcRow = flipY ? (height - 1 - y) : y;
        for (let x = 0; x < width; x++) {
            const v = r.grid[srcRow * width + x];
            const u = normalize
                ? (max === min ? 0 : Math.round(((v - min) / (max - min)) * 65535))
                : v + 32768;
            buf.writeUInt16LE(u, (y * width + x) * 2);
        }
    }
    fs.writeFileSync(outPath, buf);

    // Unity maps raw 0..65535 linearly onto 0..terrainHeight, so terrainHeight is
    // whatever world height the full uint16 range must represent.
    const terrainHeight = normalize
        ? (max - min) * HEIGHT_SCALE_M
        : 65535 * HEIGHT_SCALE_M;
    // Y offset that puts the data back at its true world elevation.
    const posY = normalize ? min * HEIGHT_SCALE_M : -32768 * HEIGHT_SCALE_M;

    const resOk = UNITY_RESOLUTIONS.includes(width) && width === height;

    console.log(`region        : ${r.chunks} chunks, ${r.tiles} tiles`);
    console.log(`tile extent   : x ${r.minTX}..${r.maxTX}, y ${r.minTY}..${r.maxTY}`);
    console.log(`seams         : ${r.overlap} overlapping samples, ${r.mismatch} disagree (exact)`);
    console.log(`raw heights   : ${min} .. ${max} counts = ${(min * HEIGHT_SCALE_M).toFixed(3)} .. ${(max * HEIGHT_SCALE_M).toFixed(3)} m`);
    console.log(`wrote         : ${outPath}  (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);
    console.log();
    console.log('--- Unity: Terrain > Import Raw ---');
    console.log(`  Depth       : 16 bit`);
    console.log(`  Resolution  : ${width} x ${height}${resOk ? '' : '   <-- NOT a valid Unity heightmap resolution'}`);
    console.log(`  Byte Order  : Windows   (little-endian)`);
    console.log(`  Flip Vertically: ${flipY ? 'already flipped in this file — leave unchecked' : 'try if the map comes in mirrored north/south'}`);
    console.log();
    console.log('--- Unity: Terrain Settings > Mesh Resolution ---');
    console.log(`  Terrain Width  : ${r.widthM}`);
    console.log(`  Terrain Length : ${r.lengthM}`);
    console.log(`  Terrain Height : ${terrainHeight}`);
    console.log();
    console.log('--- Unity: Terrain GameObject Transform > Position ---');
    console.log(`  X : ${r.originX}`);
    console.log(`  Y : ${posY}`);
    console.log(`  Z : ${r.originY}`);
    console.log(`      (places the region at its true H1Z1 world coordinates;`);
    console.log(`       use 0,0,0 if you only want the terrain on its own)`);
    console.log();
    console.log(`mapping       : ${normalize
        ? `normalised ${min}..${max} counts -> 0..65535`
        : 'absolute, raw = count + 32768 (lossless, 1 count = 1/32 m)'}`);
}

if (require.main === module) main();
