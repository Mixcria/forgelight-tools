#!/usr/bin/env node
'use strict';

/*
 * terrain-alphamap.js — Unity splat control maps from ForgeLight blend masks.
 *
 * The blend model, established by reading the compiled terrain effects and
 * confirmed against the data rather than assumed:
 *
 *   - One 128x128 mask per TILE, held in <chunk>_0.ctg_pc as a length-prefixed
 *     DDS, one entry per tile in the CNK0 tile order.
 *   - DXT1 when the tile needs 3 channels, DXT5 when it needs 4. The choice is
 *     predicted exactly by the CNK0 field maskChannelCount, which is
 *     ecoCount - 1. (That field was called unknown3 until the shaders named it;
 *     see schema/terrain-blend.md for the blend arithmetic it belongs to.)
 *   - The channels weight the tile's OWN eco array, in R,G,B,A order:
 *     channel k carries the weight of ecos[k+1]. ecos[0] is the base and takes
 *     the remainder, 1 - sum(channels).
 *
 * That last point is the one that matters and the one that is easy to get
 * wrong. The tile also carries a layerTextures byte array which looks like the
 * layer list and is not: scoring resolved eco->weight vectors across shared
 * tile boundaries puts the eco-array reading at 0.171 mean L1 against a
 * same-tile floor of 0.108 and a chance level of 1.08, while every reading
 * based on layerTextures sits at chance. The same test ranks R,G,B,A first of
 * all 24 channel orders on both axes.
 *
 * Masks do not duplicate their shared edge — 128 texels across a 64 m tile,
 * so 0.5 m per texel and no overlap. Unlike the heightmap, there is no shared
 * row to reconcile.
 *
 * Usage:
 *   node terrain-alphamap.js --chunks x0,x1,y0,y1 --res 2048 --out <dir>
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Assets } = require('./resolve-asset');
const { parseCnk } = require('./parse-cnk');
const { ddsToRgba, encodePng } = require('./dds2png');
const ctg = require('./ctg');
const { readEcos, layersFromEcos } = require('./terrain-eco');
const { dataPath } = require('./paths');

const DECOMPRESSOR = path.join(__dirname, 'bin', 'cnk-decompress.exe');
const DEFAULT_MANIFEST = dataPath('manifest.json');
const DEFAULT_ZONE_DIR = dataPath('zone');
const TILE_SIZE_M = 64;
const MASK_SIDE = 128;
const UNITY_RESOLUTIONS = [16, 32, 64, 128, 256, 512, 1024, 2048];

function parseArgs(argv) {
    const a = { chunks: null, res: 2048, out: null, zone: 'Z2',
                manifest: DEFAULT_MANIFEST, zoneDir: DEFAULT_ZONE_DIR, terrainSizeM: 2048, tmp: null };
    for (let i = 0; i < argv.length; i++) {
        const v = argv[i];
        if (v === '--chunks') a.chunks = argv[++i].split(',').map(Number);
        else if (v === '--res') a.res = Number(argv[++i]);
        else if (v === '--out') a.out = argv[++i];
        else if (v === '--zone') a.zone = argv[++i];
        else if (v === '--manifest') a.manifest = argv[++i];
        else if (v === '--zone-dir') a.zoneDir = argv[++i];
        else if (v === '--terrain-size') a.terrainSizeM = Number(argv[++i]);
        else if (v === '--tmp') a.tmp = argv[++i];
    }
    return a;
}

function inflateCnk(buffer, dir) {
    const inPath = path.join(dir, 'cnk.in'), outPath = path.join(dir, 'cnk.out');
    fs.writeFileSync(inPath, buffer);
    execFileSync(DECOMPRESSOR, [inPath, outPath, '--quiet'], { stdio: 'pipe' });
    return fs.readFileSync(outPath);
}

/**
 * Weight of every eco at every texel of one tile's mask, as a Map of
 * eco index -> Float32Array(128*128).
 *
 * A tile with no mask — a single-layer tile, whose material is Terrain1LayerLod
 * and binds none — is all base. So is a chunk with no .ctg at all, which is how
 * the unauthored flat chunks ship.
 */
function tileWeights(tile, mask) {
    const ids = tile.ecos.map((e) => e.id);
    const n = MASK_SIDE * MASK_SIDE;
    const out = new Map();
    const add = (id) => { if (!out.has(id)) out.set(id, new Float32Array(n)); return out.get(id); };

    if (!ids.length) return out;
    const base = add(ids[0]);

    if (!mask || ids.length === 1) {
        base.fill(1);
        return out;
    }

    const channels = Math.min(mask.nCh, ids.length - 1);
    const sum = new Float32Array(n);
    for (let k = 0; k < channels; k++) {
        const dst = add(ids[k + 1]);
        for (let q = 0; q < n; q++) {
            const w = mask.px[q * 4 + k] / 255;
            dst[q] += w;
            sum[q] += w;
        }
    }
    for (let q = 0; q < n; q++) base[q] += Math.max(0, 1 - sum[q]);
    return out;
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args.chunks || args.chunks.length !== 4 || !args.out) {
        console.error('usage: node terrain-alphamap.js --chunks x0,x1,y0,y1 --res 2048 --out <dir>');
        process.exit(2);
    }
    if (!UNITY_RESOLUTIONS.includes(args.res)) {
        console.error(`--res must be one of ${UNITY_RESOLUTIONS.join(', ')}`);
        process.exit(2);
    }

    const [cx0, cx1, cy0, cy1] = args.chunks;
    const assets = new Assets(args.manifest);
    const ecos = readEcos(path.join(args.zoneDir, args.zone + '.zone'));
    const { layers, ecoToLayer } = layersFromEcos(ecos, (n) => assets.canonical(n) !== null);

    const tilesPerTerrain = args.terrainSizeM / TILE_SIZE_M;          // 32
    const minTX = cx0, minTY = cy0;
    const tilesX = (cx1 + 3) - cx0 + 1, tilesY = (cy1 + 3) - cy0 + 1;
    if (tilesX % tilesPerTerrain || tilesY % tilesPerTerrain) {
        console.error(`area is ${tilesX}x${tilesY} tiles, which does not divide by ${tilesPerTerrain}`);
        process.exit(2);
    }
    const gridX = tilesX / tilesPerTerrain, gridY = tilesY / tilesPerTerrain;
    const perTile = args.res / tilesPerTerrain;                        // target texels per tile side
    if (!Number.isInteger(perTile) || perTile < 1) {
        console.error(`--res ${args.res} does not divide into ${tilesPerTerrain} tiles`);
        process.exit(2);
    }
    const box = MASK_SIDE / perTile;                                   // source texels averaged per target

    console.log(`zone          : ${args.zone}   ecos ${ecos.length}   layers ${layers.length}`);
    console.log(`area          : ${tilesX}x${tilesY} tiles = ${tilesX * TILE_SIZE_M / 1000} km square`);
    console.log(`terrain grid  : ${gridX} x ${gridY} = ${gridX * gridY} terrains of ${args.terrainSizeM} m`);
    console.log(`alphamap      : ${args.res} x ${args.res} per terrain ` +
        `(${(args.terrainSizeM / args.res).toFixed(2)} m/texel, ${perTile} texels per tile, ` +
        `box ${box}x${box} from the 128 source)`);
    console.log();

    const tmpDir = args.tmp || path.join(os.tmpdir(), 'ctgalpha');
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(args.out, { recursive: true });

    const terrains = [];
    let chunksRead = 0, chunksMissingCtg = 0, tilesSeen = 0, failed = 0;
    const started = Date.now();

    for (let tj = 0; tj < gridY; tj++) {
        for (let ti = 0; ti < gridX; ti++) {
            const weight = layers.map(() => new Float32Array(args.res * args.res));
            const baseTX = minTX + ti * tilesPerTerrain;
            const baseTY = minTY + tj * tilesPerTerrain;

            for (let ccx = baseTX; ccx < baseTX + tilesPerTerrain; ccx += 4) {
                for (let ccy = baseTY; ccy < baseTY + tilesPerTerrain; ccy += 4) {
                    const stem = `${args.zone}_${ccx}_${ccy}`;
                    const cnkName = assets.canonical(stem + '_0.cnk');
                    if (!cnkName) continue;

                    let chunk, masks = null;
                    try {
                        chunk = parseCnk(inflateCnk(assets.read(cnkName), tmpDir), 0);
                        if (chunk.trailing !== 0) throw new Error(`${chunk.trailing} trailing bytes`);
                    } catch (err) {
                        failed++;
                        console.error(`FAILED ${stem}: ${String(err.message).split('\n')[0]}`);
                        continue;
                    }
                    chunksRead++;

                    const ctgName = assets.canonical(stem + '_0.ctg_pc');
                    if (ctgName) {
                        try {
                            const g = ctg.read(assets.read(ctgName), tmpDir);
                            masks = g.entries.map((e) => {
                                const r = ddsToRgba(g.payload, { offset: e.offset });
                                return { px: r.rgba, nCh: ctg.channelCount(e.format) };
                            });
                        } catch (err) {
                            failed++;
                            console.error(`FAILED ${stem} ctg: ${String(err.message).split('\n')[0]}`);
                        }
                    } else {
                        chunksMissingCtg++;
                    }

                    for (let t = 0; t < chunk.tileCount; t++) {
                        const tile = chunk.tiles[t];
                        const lx = tile.x - baseTX, ly = tile.y - baseTY;
                        if (lx < 0 || ly < 0 || lx >= tilesPerTerrain || ly >= tilesPerTerrain) continue;
                        tilesSeen++;

                        const w = tileWeights(tile, masks ? masks[t] : null);
                        const ox = lx * perTile, oy = ly * perTile;

                        for (const [ecoId, src] of w) {
                            const layerIndex = ecoToLayer[ecoId];
                            if (layerIndex === undefined || layerIndex < 0) continue;   // eco with no shipping texture
                            const dst = weight[layerIndex];
                            for (let v = 0; v < perTile; v++) {
                                for (let u = 0; u < perTile; u++) {
                                    let acc = 0;
                                    for (let sy = 0; sy < box; sy++) {
                                        const row = (v * box + sy) * MASK_SIDE + u * box;
                                        for (let sx = 0; sx < box; sx++) acc += src[row + sx];
                                    }
                                    dst[(oy + v) * args.res + (ox + u)] += acc / (box * box);
                                }
                            }
                        }
                    }
                }
            }

            // Unity wants the weights at a texel to sum to 1.
            const used = [];
            for (let l = 0; l < layers.length; l++) {
                let any = false;
                const a = weight[l];
                for (let q = 0; q < a.length; q++) if (a[q] > 0.002) { any = true; break; }
                if (any) used.push(l);
            }
            for (let q = 0; q < args.res * args.res; q++) {
                let s = 0;
                for (const l of used) s += weight[l][q];
                if (s > 1e-6) for (const l of used) weight[l][q] /= s;
            }

            // Pack into RGBA control textures, four layers each, in used order.
            const controls = [];
            for (let c = 0; c * 4 < used.length; c++) {
                const rgba = Buffer.alloc(args.res * args.res * 4);
                const slice = used.slice(c * 4, c * 4 + 4);
                for (let k = 0; k < 4; k++) {
                    const l = slice[k];
                    for (let q = 0; q < args.res * args.res; q++) {
                        rgba[q * 4 + k] = l === undefined ? 0 : Math.round(Math.min(1, weight[l][q]) * 255);
                    }
                }
                const name = `${args.zone}_terrain_${ti}_${tj}_control${c}.png`;
                fs.writeFileSync(path.join(args.out, name), encodePng(rgba, args.res, args.res));
                controls.push({ file: name, layers: slice.map((l) => layers[l].index) });
            }

            terrains.push({
                file: `${args.zone}_terrain_${ti}_${tj}`,
                gridX: ti, gridY: tj,
                posX: baseTX * TILE_SIZE_M, posZ: baseTY * TILE_SIZE_M,
                alphamapResolution: args.res,
                layers: used.map((l) => ({ layer: layers[l].index, name: layers[l].name })),
                controlTextures: controls
            });

            const el = (Date.now() - started) / 1000;
            process.stderr.write(`\r terrain ${ti},${tj}  ${terrains.length}/${gridX * gridY}  ` +
                `${used.length} layers  ${controls.length} control maps  ${el.toFixed(0)}s   `);
        }
    }
    process.stderr.write('\n');
    try { fs.unlinkSync(path.join(tmpDir, 'cnk.in')); fs.unlinkSync(path.join(tmpDir, 'cnk.out')); } catch (e) {}
    assets.close();

    fs.writeFileSync(path.join(args.out, 'alphamaps.json'), JSON.stringify({
        generated: new Date().toISOString(),
        zone: args.zone,
        area: { chunkX: [cx0, cx1], chunkY: [cy0, cy1], tiles: [tilesX, tilesY] },
        terrainSizeM: args.terrainSizeM,
        alphamapResolution: args.res,
        metresPerTexel: args.terrainSizeM / args.res,
        blendModel: 'mask channels R,G,B,A weight tile.ecos[1..]; ecos[0] is the base and takes 1-sum',
        layerCount: layers.length,
        layers: layers.map((l) => ({ index: l.index, name: l.name, ecos: l.ecos })),
        chunksRead, chunksMissingCtg, tilesSeen, failed,
        terrains
    }, null, 2));

    console.log();
    console.log(`chunks read       : ${chunksRead}  (without a .ctg: ${chunksMissingCtg})`);
    console.log(`tiles written     : ${tilesSeen}`);
    console.log(`failures          : ${failed}`);
    console.log(`control textures  : ${terrains.reduce((a, t) => a + t.controlTextures.length, 0)}`);
    console.log(`wrote to          : ${path.resolve(args.out)}`);
    console.log('alphamaps.json written alongside');
    if (failed) process.exitCode = 1;
}

if (require.main === module) main();
