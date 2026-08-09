#!/usr/bin/env node
'use strict';

/*
 * cnk-mosaic.js — stitch many chunks' heightmaps into one 16-bit greyscale PNG.
 *
 * The assembly (and its seam checking) lives in cnk-region.js so this and
 * cnk-raw.js cannot drift on how tiles are placed.
 *
 * Usage: node cnk-mosaic.js <dir-of-.bin> <out.png> [--absolute]
 */

const fs = require('fs');
const { assembleRegion, HEIGHT_SCALE_M } = require('./cnk-region');
const { encodeGrey16 } = require('./png16');

function main() {
    const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
    const absolute = process.argv.includes('--absolute');
    const [dir, outPath] = args;
    if (!dir || !outPath) {
        console.error('usage: node cnk-mosaic.js <dir-of-.bin> <out.png> [--absolute]');
        process.exit(2);
    }

    const r = assembleRegion(dir, (i, n) => {
        if (i % 20 === 0 || i === n) process.stderr.write(`\rparsed ${i}/${n} chunks  `);
    });
    process.stderr.write('\n');
    if (r.notExact) console.log(`WARNING: ${r.notExact} chunk(s) did not parse exactly and were skipped`);

    const px = new Uint16Array(r.grid.length);
    const range = r.max - r.min;
    for (let i = 0; i < r.grid.length; i++) {
        px[i] = absolute ? r.grid[i] + 32768
                         : (range === 0 ? 0 : Math.round(((r.grid[i] - r.min) / range) * 65535));
    }

    fs.writeFileSync(outPath, encodeGrey16(px, r.width, r.height));

    console.log(`chunks        : ${r.chunks}`);
    console.log(`tiles         : ${r.tiles}`);
    console.log(`tile extent   : x ${r.minTX}..${r.maxTX}, y ${r.minTY}..${r.maxTY}`);
    console.log(`image         : ${r.width}x${r.height} 16-bit greyscale`);
    console.log(`shared edges  : ${r.overlap} samples overlap, ${r.mismatch} disagree` +
        (r.mismatch === 0 ? '  (exact, incl. chunk-to-chunk seams)' : '  <-- LAYOUT WRONG'));
    console.log(`unfilled      : ${r.unfilled}`);
    console.log(`height range  : ${r.min} .. ${r.max} counts = ` +
        `${(r.min * HEIGHT_SCALE_M).toFixed(2)} .. ${(r.max * HEIGHT_SCALE_M).toFixed(2)} m`);
    console.log(`wrote         : ${outPath}`);
    if (r.mismatch !== 0) process.exitCode = 1;
}

if (require.main === module) main();
