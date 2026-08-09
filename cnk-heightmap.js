#!/usr/bin/env node
'use strict';

/*
 * cnk-heightmap.js — assemble a chunk's terrain heights into a 16-bit PNG.
 *
 * Layout, established by measurement rather than assumption:
 *
 *   The height array holds 16 tile heightmaps of 65x65 (16 * 4225 = 67600),
 *   in the same order as the chunk's tile table. Two things pin this down and
 *   neither is a guess:
 *
 *     - the chunk's own vertex array spans x,y = 0..64 and its heightFar range
 *       equals the height array's range exactly;
 *     - tiles that should touch share their edge row/column *bit for bit*
 *       (mean |difference| = 0.000), while tiles that should not differ by
 *       hundreds. Reading the array as 4 maps of 130x130 instead puts a
 *       discontinuity of ~108 down the middle of every map.
 *
 *   Adjacent tiles duplicate the shared edge, so a 4x4 tile chunk assembles to
 *   4*64+1 = 257x257 unique samples.
 *
 * Usage:
 *   node cnk-heightmap.js <chunk.bin> <out.png> [--absolute] [--stats]
 */

const fs = require('fs');
const path = require('path');
const { parseCnk } = require('./parse-cnk');
const { encodeGrey16 } = require('./png16');

const TILE_VERTS = 65;          // per side, inclusive of both edges
const TILE_STEP = TILE_VERTS - 1; // shared edge is not repeated when assembling

/**
 * Places every tile's 65x65 block into one grid using the tile's own world
 * coordinates, so the result does not depend on the file's tile ordering.
 */
function assemble(chunk) {
    const tiles = chunk.tiles;
    const perTile = TILE_VERTS * TILE_VERTS;
    if (chunk.heights.count !== tiles.length * perTile) {
        throw new Error(
            `height count ${chunk.heights.count} != ${tiles.length} tiles x ${perTile}`);
    }

    const xs = tiles.map((t) => t.x), ys = tiles.map((t) => t.y);
    const minX = Math.min(...xs), minY = Math.min(...ys);
    const tilesX = Math.max(...xs) - minX + 1;
    const tilesY = Math.max(...ys) - minY + 1;

    const width = tilesX * TILE_STEP + 1;
    const height = tilesY * TILE_STEP + 1;
    const out = new Int16Array(width * height);
    const seen = new Uint8Array(width * height);

    const h = chunk.heights.height;
    let seamChecked = 0, seamMismatch = 0;

    for (let t = 0; t < tiles.length; t++) {
        const ox = (tiles[t].x - minX) * TILE_STEP;
        const oy = (tiles[t].y - minY) * TILE_STEP;
        for (let y = 0; y < TILE_VERTS; y++) {
            for (let x = 0; x < TILE_VERTS; x++) {
                const v = h[t * perTile + y * TILE_VERTS + x];
                const gi = (oy + y) * width + (ox + x);
                // Overlapping edges must agree; if they do not, the layout is
                // wrong and the image would be quietly meaningless.
                if (seen[gi]) {
                    seamChecked++;
                    if (out[gi] !== v) seamMismatch++;
                } else {
                    out[gi] = v;
                    seen[gi] = 1;
                }
            }
        }
    }

    let unfilled = 0;
    for (let i = 0; i < seen.length; i++) if (!seen[i]) unfilled++;

    return { grid: out, width, height, tilesX, tilesY, seamChecked, seamMismatch, unfilled };
}

function main() {
    const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
    const absolute = process.argv.includes('--absolute');
    const [inPath, outPath] = args;
    if (!inPath || !outPath) {
        console.error('usage: node cnk-heightmap.js <chunk.bin> <out.png> [--absolute]');
        process.exit(2);
    }

    const chunk = parseCnk(fs.readFileSync(inPath), 0);
    if (chunk.trailing !== 0) {
        console.error(`refusing: parse left ${chunk.trailing} trailing bytes, layout is not understood`);
        process.exit(1);
    }

    const a = assemble(chunk);

    let min = Infinity, max = -Infinity;
    for (const v of a.grid) { if (v < min) min = v; if (v > max) max = v; }

    const px = new Uint16Array(a.grid.length);
    if (absolute) {
        // int16 -> uint16 by biasing; reversible, keeps true elevations.
        for (let i = 0; i < a.grid.length; i++) px[i] = a.grid[i] + 32768;
    } else {
        const range = max - min;
        for (let i = 0; i < a.grid.length; i++) {
            px[i] = range === 0 ? 0 : Math.round(((a.grid[i] - min) / range) * 65535);
        }
    }

    fs.writeFileSync(outPath, encodeGrey16(px, a.width, a.height));

    console.log(`${path.basename(inPath)}`);
    console.log(`  tiles         : ${a.tilesX}x${a.tilesY}`);
    console.log(`  image         : ${a.width}x${a.height} 16-bit greyscale`);
    console.log(`  shared edges  : ${a.seamChecked} samples overlap, ${a.seamMismatch} disagree` +
        (a.seamMismatch === 0 ? '  (exact)' : '  <-- LAYOUT WRONG'));
    console.log(`  unfilled      : ${a.unfilled}`);
    console.log(`  height range  : ${min} .. ${max} (raw int16)`);
    console.log(`  mapping       : ${absolute ? 'absolute (value + 32768)' : `normalised ${min}..${max} -> 0..65535`}`);
    console.log(`  wrote         : ${outPath}`);

    if (a.seamMismatch !== 0 || a.unfilled !== 0) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = { assemble, TILE_VERTS };
