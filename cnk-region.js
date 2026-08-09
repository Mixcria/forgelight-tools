'use strict';

/*
 * cnk-region.js — assemble many chunks' tile heightmaps into one grid.
 *
 * Every tile is placed by its own absolute world coordinate, so chunk borders
 * are not a special case: the right-edge tile of one chunk and the left-edge
 * tile of the next write into the same column, and the overlap check covers
 * chunk-to-chunk seams exactly as it covers tile-to-tile ones.
 *
 * Terrain constants come from the zone header (Z2.zone), not from constants
 * invented here:
 *   tileSize        64 m per tile
 *   verticesPerTile 65 (so 64 intervals; adjacent tiles share an edge)
 *   tileHeight      0.03125 m per int16 count (= 1/32)
 */

const fs = require('fs');
const path = require('path');
const { parseCnk } = require('./parse-cnk');

const TILE_VERTS = 65;
const TILE_STEP = TILE_VERTS - 1;
const TILE_SIZE_M = 64;
const HEIGHT_SCALE_M = 0.03125;

function assembleRegion(dir, onProgress) {
    const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.bin')).sort();
    if (files.length === 0) throw new Error(`no .bin files in ${dir}`);

    const tiles = [];
    let minTX = Infinity, maxTX = -Infinity, minTY = Infinity, maxTY = -Infinity;
    let notExact = 0;

    for (const [i, f] of files.entries()) {
        const c = parseCnk(fs.readFileSync(path.join(dir, f)), 0);
        if (c.trailing !== 0) { notExact++; continue; }
        const perTile = TILE_VERTS * TILE_VERTS;
        for (let t = 0; t < c.tiles.length; t++) {
            const tile = c.tiles[t];
            minTX = Math.min(minTX, tile.x); maxTX = Math.max(maxTX, tile.x);
            minTY = Math.min(minTY, tile.y); maxTY = Math.max(maxTY, tile.y);
            tiles.push({ x: tile.x, y: tile.y,
                         heights: c.heights.height.subarray(t * perTile, (t + 1) * perTile) });
        }
        if (onProgress) onProgress(i + 1, files.length);
    }

    const width = (maxTX - minTX + 1) * TILE_STEP + 1;
    const height = (maxTY - minTY + 1) * TILE_STEP + 1;
    const grid = new Int16Array(width * height);
    const seen = new Uint8Array(width * height);

    let overlap = 0, mismatch = 0;
    for (const tile of tiles) {
        const ox = (tile.x - minTX) * TILE_STEP;
        const oy = (tile.y - minTY) * TILE_STEP;
        for (let y = 0; y < TILE_VERTS; y++) {
            for (let x = 0; x < TILE_VERTS; x++) {
                const v = tile.heights[y * TILE_VERTS + x];
                const gi = (oy + y) * width + (ox + x);
                if (seen[gi]) { overlap++; if (grid[gi] !== v) mismatch++; }
                else { grid[gi] = v; seen[gi] = 1; }
            }
        }
    }

    let unfilled = 0, min = Infinity, max = -Infinity;
    for (let i = 0; i < grid.length; i++) {
        if (!seen[i]) { unfilled++; continue; }
        if (grid[i] < min) min = grid[i];
        if (grid[i] > max) max = grid[i];
    }

    return {
        grid, width, height, minTX, maxTX, minTY, maxTY,
        chunks: files.length - notExact, notExact, tiles: tiles.length,
        overlap, mismatch, unfilled, min, max,
        // World placement, in metres, of the grid's (0,0) sample.
        originX: minTX * TILE_SIZE_M,
        originY: minTY * TILE_SIZE_M,
        widthM: (width - 1) * (TILE_SIZE_M / TILE_STEP),
        lengthM: (height - 1) * (TILE_SIZE_M / TILE_STEP)
    };
}

module.exports = { assembleRegion, TILE_VERTS, TILE_STEP, TILE_SIZE_M, HEIGHT_SCALE_M };
