#!/usr/bin/env node
'use strict';

/*
 * cnk-terrain-grid.js — export a large chunk area as a grid of Unity terrain
 * tiles, each a 16-bit .raw, positioned so they meet seamlessly.
 *
 * Unity caps a single terrain's heightmap at 4097 samples, so anything larger
 * than ~4 km has to be split. Two properties make the split seamless, and both
 * come out of how the source data is laid out rather than from any fixing-up
 * afterwards:
 *
 *   - Neighbouring terrains SHARE an edge sample. A tile of resolution R covers
 *     R-1 metres, and tile n+1 starts at the column tile n ends on, so the
 *     shared column is written from the same source sample. Unity needs exactly
 *     this to stitch without a crack.
 *   - Every tile uses the SAME vertical mapping. With the absolute mapping
 *     (raw = count + 32768) every terrain gets identical Height and Y values,
 *     so heights are comparable across tiles. --normalize would give each tile
 *     its own min/max and the seams would step; it is refused for multi-tile
 *     exports for that reason.
 *
 * Chunks are streamed one at a time — decompressed, read, discarded — because
 * the authored area inflates to several GB and never needs to exist at once.
 * Only the assembled Int16 grid is held (10241^2 = ~210 MB for the full area).
 *
 * Usage:
 *   node cnk-terrain-grid.js --chunks x0,x1,y0,y1 --res 2049 --out <dir>
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { Assets } = require('./resolve-asset');
const { parseCnk } = require('./parse-cnk');
const { TILE_VERTS, TILE_STEP, TILE_SIZE_M, HEIGHT_SCALE_M } = require('./cnk-region');
const { dataPath } = require('./paths');

const DECOMPRESSOR = path.join(__dirname, 'bin', 'cnk-decompress.exe');
const DEFAULT_MANIFEST = dataPath('manifest.json');
const UNITY_RESOLUTIONS = [33, 65, 129, 257, 513, 1025, 2049, 4097];
const METRES_PER_SAMPLE = TILE_SIZE_M / TILE_STEP; // 64 / 64 = 1

function parseArgs(argv) {
    const a = { chunks: null, res: 2049, out: null, manifest: DEFAULT_MANIFEST, tmp: null,
                zone: 'Z2' };
    for (let i = 0; i < argv.length; i++) {
        const v = argv[i];
        if (v === '--chunks') a.chunks = argv[++i].split(',').map(Number);
        else if (v === '--res') a.res = Number(argv[++i]);
        else if (v === '--out') a.out = argv[++i];
        else if (v === '--manifest') a.manifest = argv[++i];
        else if (v === '--tmp') a.tmp = argv[++i];
        else if (v === '--zone') a.zone = argv[++i];
        else if (v === '--normalize') a.normalize = true;
    }
    return a;
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args.chunks || args.chunks.length !== 4 || !args.out) {
        console.error('usage: node cnk-terrain-grid.js --chunks x0,x1,y0,y1 --res 2049 --out <dir>');
        process.exit(2);
    }
    if (args.normalize) {
        console.error('refusing --normalize for a tiled export: per-tile min/max would make ' +
                      'each terrain use a different vertical scale and the seams would step.');
        process.exit(2);
    }
    if (!UNITY_RESOLUTIONS.includes(args.res)) {
        console.error(`--res must be one of ${UNITY_RESOLUTIONS.join(', ')}`);
        process.exit(2);
    }

    const [cx0, cx1, cy0, cy1] = args.chunks;
    const assets = new Assets(args.manifest);

    // Chunk names step by 4 (a chunk is 4 tiles); tiles run to chunk+3.
    const names = [];
    for (let cx = cx0; cx <= cx1; cx += 4) {
        for (let cy = cy0; cy <= cy1; cy += 4) {
            const n = `${args.zone}_${cx}_${cy}_0.cnk`;
            if (assets.canonical(n)) names.push(n);
            else console.error(`missing from manifest: ${n}`);
        }
    }

    const minTX = cx0, minTY = cy0;
    const tilesPerSide = (cx1 + 3) - cx0 + 1;
    const width = tilesPerSide * TILE_STEP + 1;
    const tilesPerSideY = (cy1 + 3) - cy0 + 1;
    const height = tilesPerSideY * TILE_STEP + 1;

    const step = args.res - 1;
    if ((width - 1) % step !== 0 || (height - 1) % step !== 0) {
        console.error(`area is ${width - 1}x${height - 1} m, which does not divide by ${step}`);
        process.exit(2);
    }
    const gridX = (width - 1) / step, gridY = (height - 1) / step;

    console.log(`chunks        : ${names.length} (${cx0}..${cx1} x ${cy0}..${cy1})`);
    console.log(`area          : ${width}x${height} samples = ${(width - 1) / 1000} x ${(height - 1) / 1000} km`);
    console.log(`terrain grid  : ${gridX} x ${gridY} = ${gridX * gridY} tiles of ${args.res}x${args.res}`);
    console.log();

    const grid = new Int16Array(width * height);
    const seen = new Uint8Array(width * height);

    const tmpDir = args.tmp || path.join(os.tmpdir(), 'cnkgrid');
    fs.mkdirSync(tmpDir, { recursive: true });
    const rawPath = path.join(tmpDir, 'cur.cnk');
    const binPath = path.join(tmpDir, 'cur.bin');

    let overlap = 0, mismatch = 0, failed = 0;
    const perTile = TILE_VERTS * TILE_VERTS;
    const started = Date.now();

    for (const [i, name] of names.entries()) {
        try {
            fs.writeFileSync(rawPath, assets.read(name));
            execFileSync(DECOMPRESSOR, [rawPath, binPath, '--quiet'], { stdio: 'pipe' });
            const c = parseCnk(fs.readFileSync(binPath), 0);
            if (c.trailing !== 0) throw new Error(`${c.trailing} trailing bytes`);

            for (let t = 0; t < c.tiles.length; t++) {
                const tile = c.tiles[t];
                const ox = (tile.x - minTX) * TILE_STEP;
                const oy = (tile.y - minTY) * TILE_STEP;
                for (let y = 0; y < TILE_VERTS; y++) {
                    const src = t * perTile + y * TILE_VERTS;
                    const dst = (oy + y) * width + ox;
                    for (let x = 0; x < TILE_VERTS; x++) {
                        const v = c.heights.height[src + x];
                        const gi = dst + x;
                        if (seen[gi]) { overlap++; if (grid[gi] !== v) mismatch++; }
                        else { grid[gi] = v; seen[gi] = 1; }
                    }
                }
            }
        } catch (err) {
            failed++;
            console.error(`FAILED ${name}: ${String(err.message).split('\n')[0]}`);
        }
        if ((i + 1) % 25 === 0 || i === names.length - 1) {
            const el = (Date.now() - started) / 1000;
            process.stderr.write(`\r${i + 1}/${names.length} chunks  ${el.toFixed(0)}s  ` +
                `seams ${overlap} / ${mismatch} bad   `);
        }
    }
    process.stderr.write('\n');
    try { fs.unlinkSync(rawPath); fs.unlinkSync(binPath); } catch (e) {}
    assets.close();

    let unfilled = 0;
    for (let i = 0; i < seen.length; i++) if (!seen[i]) unfilled++;

    console.log(`seams         : ${overlap} overlapping samples, ${mismatch} disagree`);
    console.log(`unfilled      : ${unfilled}`);
    console.log(`chunk failures: ${failed}`);
    if (mismatch !== 0 || unfilled !== 0 || failed !== 0) {
        console.error('refusing to write: the assembled grid is not sound');
        process.exit(1);
    }

    let min = Infinity, max = -Infinity;
    for (let i = 0; i < grid.length; i++) {
        if (grid[i] < min) min = grid[i];
        if (grid[i] > max) max = grid[i];
    }

    fs.mkdirSync(args.out, { recursive: true });

    const terrainHeight = 65535 * HEIGHT_SCALE_M;
    const posY = -32768 * HEIGHT_SCALE_M;
    const sizeM = step * METRES_PER_SAMPLE;
    const placements = [];

    const buf = Buffer.alloc(args.res * args.res * 2);
    for (let j = 0; j < gridY; j++) {
        for (let i = 0; i < gridX; i++) {
            const x0 = i * step, y0 = j * step;
            for (let y = 0; y < args.res; y++) {
                const srcRow = (y0 + y) * width + x0;
                for (let x = 0; x < args.res; x++) {
                    buf.writeUInt16LE(grid[srcRow + x] + 32768, (y * args.res + x) * 2);
                }
            }
            const file = `${args.zone}_terrain_${i}_${j}.raw`;
            fs.writeFileSync(path.join(args.out, file), buf);

            placements.push({
                file, gridX: i, gridY: j,
                posX: minTX * TILE_SIZE_M + x0 * METRES_PER_SAMPLE,
                posY,
                posZ: minTY * TILE_SIZE_M + y0 * METRES_PER_SAMPLE
            });
        }
    }

    console.log(`heights       : ${min} .. ${max} counts = ` +
        `${(min * HEIGHT_SCALE_M).toFixed(2)} .. ${(max * HEIGHT_SCALE_M).toFixed(2)} m`);
    console.log(`wrote         : ${gridX * gridY} files to ${path.resolve(args.out)}`);
    console.log();
    console.log('--- every terrain uses these ---');
    console.log(`  Import Raw : 16 bit, ${args.res} x ${args.res}, Byte Order = Windows`);
    console.log(`  Width      : ${sizeM}`);
    console.log(`  Length     : ${sizeM}`);
    console.log(`  Height     : ${terrainHeight}`);
    console.log();
    console.log('--- Transform Position per terrain ---');
    console.log('  file                     X         Y         Z');
    for (const p of placements) {
        console.log(`  ${p.file.padEnd(22)} ${String(p.posX).padStart(7)} ${String(p.posY).padStart(9)} ${String(p.posZ).padStart(7)}`);
    }

    fs.writeFileSync(path.join(args.out, 'placement.json'), JSON.stringify({
        resolution: args.res,
        byteOrder: 'windows-little-endian',
        depthBits: 16,
        terrainWidth: sizeM,
        terrainLength: sizeM,
        terrainHeight,
        heightScaleMetresPerCount: HEIGHT_SCALE_M,
        mapping: 'raw = int16Count + 32768',
        area: { chunkX: [cx0, cx1], chunkY: [cy0, cy1], samples: [width, height] },
        heightRangeCounts: [min, max],
        terrains: placements
    }, null, 2));
    console.log(`\nplacement.json written alongside the .raw files`);
}

if (require.main === module) main();
