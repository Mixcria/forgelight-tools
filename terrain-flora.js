#!/usr/bin/env node
'use strict';

/*
 * terrain-flora.js — Unity terrain detail maps from the zone's flora rules.
 *
 * Unity's detail system wants two things per terrain: a list of detail
 * prototypes (which plant), and one density map per prototype (how many of it
 * per cell). The zone gives neither directly. It gives 65 flora definitions and
 * 116 per-eco scatter rules — density, scale range, slope range and altitude
 * range — and leaves the placement to be generated. See zone-flora.js for how
 * those are read; this turns them into maps.
 *
 * ---------------------------------------------------------------------------
 * Where each input comes from, and why not from the chunks
 *
 * Eco coverage is read back from the alphamaps this pipeline already produced
 * rather than re-derived from CNK and CTG. That is a deliberate reuse and it
 * buys a guarantee: flora density is driven by exactly the same weights the
 * splat maps paint, so grass cannot appear where its ground texture does not.
 * Re-deriving would duplicate terrain-alphamap.js's blend arithmetic and give
 * two sources that could drift apart.
 *
 * It costs one assumption, which is checked rather than trusted. Alphamaps are
 * per LAYER, and layersFromEcos collapses ecos that share a texture pair, so
 * reusing them is only sound if the collapsed ecos agree on their flora. In Z2
 * two layers collapse two ecos each and both pairs agree on every rule field;
 * checkLayerCollapse() re-runs that comparison on every invocation and refuses
 * to continue if a zone ever disagrees. One eco (23, 'es') has no shipping
 * texture and so no layer at all — it also has no flora rules, so nothing is
 * lost, and that is asserted too.
 *
 * Heights come from the .raw grid cnk-terrain-grid.js writes, which is where
 * the seam handling already lives.
 *
 * ---------------------------------------------------------------------------
 * Resolution
 *
 * 512 x 512 per 2048 m terrain — 4 m per detail cell — is the default. The
 * choice is a spatial one rather than a density one:
 *
 *   - Unity scatters a cell's instances at random positions inside it, so cell
 *     size sets how finely DENSITY may vary, not how finely plants are placed.
 *     A 4 m cell still reads as an organic edge.
 *   - Cost is linear in cells and in prototype count, and prototypes are what
 *     dominate here: ~34 per terrain. 512 keeps a terrain's whole detail
 *     database near 9 MB; 1024 would put it near 36 MB and 2048 near 143 MB.
 *
 * Sparse flora would be destroyed by rounding at any of these sizes — a rule at
 * 0.005 instances/m2 is 0.08 per 4 m cell and rounds to nothing. Rounding is
 * therefore stochastic (see quantise), which preserves the expected count
 * instead of deleting everything below half a unit. That decouples the low end
 * from the resolution entirely.
 *
 * ---------------------------------------------------------------------------
 * Density scale, and why it is not asserted
 *
 * rule.density has no established unit. Read as instances per 64 m tile the
 * numbers run to 37.8 per square metre for grassSprig, which is a plant every
 * few centimetres and is hard to credit; read per chunk it is a plausible 2.4.
 * Nothing in the file settles it, so this tool does not pretend to know. It
 * treats density as RELATIVE, applies --density-scale, and records both the
 * scale and the assumed unit in the manifest, so the absolute reading can be
 * corrected later by rerunning with one number changed.
 *
 * The default is 1.0 — the authored density, unmodified — because it turns out
 * to cost almost nothing. Cells are clamped to 255, and at 1.0 the worst
 * terrain in Z2 (2_1, the densest) clips 1318 cells out of 11.3 million, or
 * 0.012%. Scaling down to avoid that would throw away real variation to fix a
 * hundredth of a percent.
 *
 * The scale does have to be large enough to carry a gradient. At 0.05 every
 * cell in Z2 falls below one instance, stochastic rounding turns each map into
 * pure 0/1 dither, and the density variation the rules describe is lost
 * entirely even though the instance totals stay right. The clipped fraction is
 * reported on every run; so is the value range, and a map whose values are all
 * 0 and 1 is a map whose scale is too low.
 *
 * ---------------------------------------------------------------------------
 * Slope and altitude
 *
 * Applied per cell against the heightmap: slope from the central-difference
 * gradient at the cell centre, altitude from the height there. 27 of Z2's 108
 * resolved rules carry a real slope limit and 1 carries an altitude limit, so
 * most rules pass everything — but the ones that do not are exactly the rules
 * keeping grass off cliff faces, which is where its absence is most visible.
 *
 * Usage:
 *   node terrain-flora.js --alphamaps <dir> --heightmaps <dir> --out <dir>
 *                         [--res 512] [--density-scale 1.0]
 *                         [--prototype-key flora|model|rule] [--only 0_0]
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { readZoneFlora } = require('./zone-flora');
const { readEcos, layersFromEcos } = require('./terrain-eco');
const { Assets } = require('./resolve-asset');
const { encodePng } = require('./dds2png');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');
const DEFAULT_ZONE_DIR = dataPath('zone');
const TILE_SIZE_M = 64;
const TILE_M2 = TILE_SIZE_M * TILE_SIZE_M;
const HEIGHT_SCALE_M = 0.03125;          // matches cnk-region.js
const UNITY_DETAIL_RES = [64, 128, 256, 512, 1024, 2048];

/* ------------------------------------------------------------------ png ---- */

/**
 * Reads back a PNG this pipeline wrote.
 *
 * Deliberately not a general decoder. dds2png.js's encodePng emits 8-bit RGBA,
 * no interlace, filter 0 on every row, so the inverse is an inflate and a strip
 * — and every one of those assumptions is asserted rather than assumed, because
 * a decoder that silently mis-reads a filtered row would produce density maps
 * that look plausible and are wrong.
 */
function decodeOurPng(buf) {
    const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for (let i = 0; i < SIG.length; i++) {
        if (buf[i] !== SIG[i]) throw new Error('not a PNG');
    }

    let p = 8, width = 0, height = 0;
    const idat = [];

    while (p < buf.length) {
        const len = buf.readUInt32BE(p);
        const type = buf.toString('ascii', p + 4, p + 8);
        const body = buf.subarray(p + 8, p + 8 + len);

        if (type === 'IHDR') {
            width = body.readUInt32BE(0);
            height = body.readUInt32BE(4);
            const depth = body[8], colour = body[9], interlace = body[12];
            if (depth !== 8 || colour !== 6 || interlace !== 0) {
                throw new Error(
                    `expected 8-bit RGBA non-interlaced (depth 8, colour 6, interlace 0), ` +
                    `got depth ${depth}, colour ${colour}, interlace ${interlace}`);
            }
        } else if (type === 'IDAT') {
            idat.push(body);
        } else if (type === 'IEND') {
            break;
        }
        p += 12 + len;
    }

    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = width * 4;
    if (raw.length !== (stride + 1) * height) {
        throw new Error(`inflated ${raw.length} bytes, expected ${(stride + 1) * height}`);
    }

    const out = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++) {
        const f = raw[y * (stride + 1)];
        if (f !== 0) throw new Error(`row ${y} uses filter ${f}; this reader only handles filter 0`);
        raw.copy(out, y * stride, y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    }

    return { width, height, rgba: out };
}

function encodeGrey8AsPng(grey, width, height) {
    // encodePng wants RGBA; a grey map is written into all four lanes so the
    // file is readable as an image and by a shader sampling any channel.
    const rgba = Buffer.alloc(width * height * 4);
    for (let q = 0; q < width * height; q++) {
        const v = grey[q];
        rgba[q * 4] = v; rgba[q * 4 + 1] = v; rgba[q * 4 + 2] = v; rgba[q * 4 + 3] = 255;
    }
    return encodePng(rgba, width, height);
}

/* -------------------------------------------------------------- checks ---- */

/**
 * The reuse of the alphamaps rests on collapsed ecos agreeing about flora.
 * Verified here, per zone, rather than once by hand.
 */
function checkLayerCollapse(layers, ecos, ecoToLayer) {
    const sig = (eco) => eco.floraRules.map((r) =>
        [r.floraName, r.density, r.minScale, r.maxScale, r.minSlope, r.maxSlope,
         r.minAltitude, r.maxAltitude,
         r.tints.map((t) => t.rgba.join(',') + '@' + t.weight).join('/')].join(':')).join('|');

    for (const layer of layers) {
        if (layer.ecos.length < 2) continue;
        const sigs = layer.ecos.map((i) => sig(ecos[i]));
        if (!sigs.every((s) => s === sigs[0])) {
            throw new Error(
                `layer ${layer.index} (${layer.name}) collapses ecos ${layer.ecos.join(',')} which ` +
                `disagree on their flora rules — the alphamaps cannot stand in for per-eco coverage ` +
                `in this zone, and flora must be derived from the chunks instead`);
        }
    }

    const dropped = ecos.filter((e) => ecoToLayer[e.index] < 0 && e.floraRules.length > 0);
    if (dropped.length) {
        throw new Error(
            `ecos ${dropped.map((e) => e.index).join(',')} carry flora rules but have no layer ` +
            `(no shipping texture), so their flora would be silently lost`);
    }
}

/* ---------------------------------------------------------- prototypes ---- */

/**
 * Collapses rules into detail prototypes.
 *
 * Unity charges per prototype — one density map and one draw batch each — so
 * the key matters, and the three offered are a real trade rather than taste:
 *
 *   flora  one per flora definition (Z2: ~34 per terrain). Rules that reference
 *          the same flora with different scale or tint are merged, and the
 *          merged prototype takes the values of whichever rule contributes the
 *          most density. 19 of 45 referenced flora have more than one
 *          signature, so this does lose variation.
 *   model  one per .dme (~32). Merges further; two flora that share a model
 *          become one prototype and their tints are lost.
 *   rule   one per distinct (flora, scale, tint) signature (~50). Faithful, and
 *          roughly 47% more prototypes than 'flora'.
 */
function buildPrototypes(zone, key) {
    const protos = new Map();

    for (const eco of zone.ecos) {
        for (const rule of eco.floraRules) {
            if (!rule.flora) continue;               // dangling reference, reported by zone-flora

            const tintSig = rule.tints.map((t) => t.rgba.join(',') + '@' + t.weight).join('/');
            const id = key === 'model' ? rule.flora.model.toLowerCase()
                : key === 'rule' ? `${rule.floraName.toLowerCase()}|${rule.minScale}|${rule.maxScale}|${tintSig}`
                : rule.floraName.toLowerCase();

            if (!protos.has(id)) {
                protos.set(id, {
                    id, index: protos.size,
                    flora: rule.flora, name: rule.flora.name, model: rule.flora.model,
                    texture: rule.flora.texture,
                    minScale: rule.minScale, maxScale: rule.maxScale,
                    tints: rule.tints, mass: 0, rules: []
                });
            }

            const proto = protos.get(id);
            proto.rules.push({ eco: eco.index, rule });

            // The merged prototype inherits from the heaviest contributor, so a
            // rare variant cannot overwrite the scale and colour of the common one.
            if (rule.density > proto.mass) {
                proto.minScale = rule.minScale;
                proto.maxScale = rule.maxScale;
                proto.tints = rule.tints;
            }
            proto.mass = Math.max(proto.mass, rule.density);
        }
    }

    return [...protos.values()];
}

/**
 * Unity's DetailPrototype carries two colours, healthy and dry, and the zone
 * carries up to four weighted tints. The two extremes by weight are used —
 * heaviest as healthy, lightest as dry — which reproduces the authored spread
 * as far as the API allows.
 *
 * Tints are RGBA here because zone-flora.js already un-swapped them; they are
 * BGRA in the file, and reading them straight through is what turns a grass
 * green into a mint and a lupine blue into salmon.
 */
function prototypeColours(proto) {
    if (!proto.tints.length) return { healthy: [255, 255, 255, 255], dry: [255, 255, 255, 255] };
    const sorted = [...proto.tints].sort((a, b) => b.weight - a.weight);
    return { healthy: sorted[0].rgba, dry: sorted[sorted.length - 1].rgba };
}

/* ------------------------------------------------------------ sampling ---- */

/** Height in metres at a heightmap sample. */
function heightAt(raw, res, x, y) {
    const cx = Math.min(res - 1, Math.max(0, x));
    const cy = Math.min(res - 1, Math.max(0, y));
    return (raw.readUInt16LE((cy * res + cx) * 2) - 32768) * HEIGHT_SCALE_M;
}

/**
 * Slope in radians from the central-difference gradient.
 *
 * Central rather than forward difference because a forward difference is biased
 * half a sample downhill, which on a 1 m grid is enough to move a cliff edge and
 * let grass onto it.
 */
function slopeAt(raw, res, x, y, metresPerSample) {
    const dx = (heightAt(raw, res, x + 1, y) - heightAt(raw, res, x - 1, y)) / (2 * metresPerSample);
    const dy = (heightAt(raw, res, x, y + 1) - heightAt(raw, res, x, y - 1)) / (2 * metresPerSample);
    return Math.atan(Math.hypot(dx, dy));
}

/**
 * Stochastic rounding.
 *
 * A cell wanting 0.08 instances must become 1 about eight percent of the time
 * rather than 0 every time, or every sparse flora in the zone vanishes. The
 * generator is seeded per terrain and prototype so a rerun reproduces the same
 * map — an unseeded version would reshuffle every plant on every run and make
 * two exports impossible to compare.
 */
function makeRandom(seed) {
    let s = seed >>> 0;
    return () => {
        s ^= s << 13; s >>>= 0;
        s ^= s >> 17;
        s ^= s << 5; s >>>= 0;
        return s / 0x100000000;
    };
}

function quantise(value, rand) {
    if (value <= 0) return 0;
    if (value >= 255) return 255;
    const floor = Math.floor(value);
    return floor + (rand() < value - floor ? 1 : 0);
}

/* ---------------------------------------------------------------- main ---- */

function parseArgs(argv) {
    const a = {
        alphamaps: null, heightmaps: null, out: null, res: 512, densityScale: 1.0,
        prototypeKey: 'flora', only: null, limit: 0, zone: 'Z2',
        manifest: DEFAULT_MANIFEST, zoneDir: DEFAULT_ZONE_DIR
    };
    for (let i = 0; i < argv.length; i++) {
        const v = argv[i];
        if (v === '--alphamaps') a.alphamaps = argv[++i];
        else if (v === '--heightmaps') a.heightmaps = argv[++i];
        else if (v === '--out') a.out = argv[++i];
        else if (v === '--res') a.res = Number(argv[++i]);
        else if (v === '--density-scale') a.densityScale = Number(argv[++i]);
        else if (v === '--prototype-key') a.prototypeKey = argv[++i];
        else if (v === '--only') a.only = argv[++i];
        else if (v === '--limit') a.limit = Number(argv[++i]);
        else if (v === '--zone') a.zone = argv[++i];
        else if (v === '--manifest') a.manifest = argv[++i];
        else if (v === '--zone-dir') a.zoneDir = argv[++i];
    }
    return a;
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args.alphamaps || !args.heightmaps || !args.out) {
        console.error('usage: node terrain-flora.js --alphamaps <dir> --heightmaps <dir> --out <dir> ' +
                      '[--res 512] [--density-scale 1.0] [--prototype-key flora|model|rule] [--only 0_0]');
        process.exit(2);
    }
    if (!UNITY_DETAIL_RES.includes(args.res)) {
        console.error(`--res must be one of ${UNITY_DETAIL_RES.join(', ')}`);
        process.exit(2);
    }
    if (!['flora', 'model', 'rule'].includes(args.prototypeKey)) {
        console.error('--prototype-key must be flora, model or rule');
        process.exit(2);
    }

    const alphaManifest = JSON.parse(
        fs.readFileSync(path.join(args.alphamaps, 'alphamaps.json'), 'utf8'));
    const placement = JSON.parse(
        fs.readFileSync(path.join(args.heightmaps, 'placement.json'), 'utf8'));

    const zonePath = path.join(args.zoneDir, args.zone + '.zone');
    const zone = readZoneFlora(zonePath);
    const assets = new Assets(args.manifest);
    const ecos = readEcos(zonePath);
    const { layers, ecoToLayer } = layersFromEcos(ecos, (n) => assets.canonical(n) !== null);

    /*
     * readEcos and readZoneFlora parse the file separately, so their rule
     * objects are distinct even though the bytes are identical. Everything
     * flora-related below therefore goes through zone.ecos and uses readEcos
     * only for the layer collapse, which is keyed by eco INDEX. Mixing the two
     * silently produces a zone with no flora at all, which is how this was
     * found; the alignment the indices rest on is asserted rather than assumed.
     */
    if (zone.ecos.length !== ecos.length) {
        throw new Error(`eco count disagrees between readers: ${zone.ecos.length} vs ${ecos.length}`);
    }

    checkLayerCollapse(layers, zone.ecos, ecoToLayer);

    const protos = buildPrototypes(zone, args.prototypeKey);
    const protoOfRule = new Map();
    for (const p of protos) for (const r of p.rules) protoOfRule.set(r.rule, p);

    // layer index -> the eco indices it stands for (they agree on flora, checked above)
    const layerToEcos = new Map(layers.map((l) => [l.index, l.ecos]));

    const res = args.res;
    const terrainSizeM = alphaManifest.terrainSizeM;
    const metresPerCell = terrainSizeM / res;
    const cellM2 = metresPerCell * metresPerCell;
    const hRes = placement.resolution;
    const metresPerSample = terrainSizeM / (hRes - 1);
    const alphaRes = alphaManifest.alphamapResolution;
    const alphaPerCell = alphaRes / res;

    if (!Number.isInteger(alphaPerCell) || alphaPerCell < 1) {
        console.error(`alphamap ${alphaRes} does not divide into ${res} detail cells`);
        process.exit(2);
    }

    console.log(`zone            : ${args.zone}`);
    console.log(`terrains        : ${alphaManifest.terrains.length} of ${terrainSizeM} m`);
    console.log(`detail map      : ${res} x ${res}  (${metresPerCell} m/cell, ${cellM2} m2)`);
    console.log(`alphamap source : ${alphaRes} (${alphaPerCell}x${alphaPerCell} box per cell)`);
    console.log(`heightmap       : ${hRes} (${metresPerSample} m/sample)`);
    console.log(`prototype key   : ${args.prototypeKey}  ->  ${protos.length} distinct across the zone`);
    console.log(`density scale   : ${args.densityScale} (rule.density read as instances per ${TILE_M2} m2 tile)`);
    console.log();

    fs.mkdirSync(args.out, { recursive: true });

    const terrainsOut = [];
    let totalMaps = 0, totalBytes = 0, clippedCells = 0, totalCells = 0, totalInstances = 0;
    let maxValue = 0;

    /* Histogram of the pre-clamp value of every populated cell, so headroom can
     * be read off the distribution rather than guessed from the peak. The peak
     * alone is misleading: one saturated cell and a map that is nowhere near
     * saturation look identical through it. Bucketed at 1 up to 255 and then
     * everything above, which is all the resolution the question needs. */
    const histogram = new Float64Array(257);
    const started = Date.now();

    for (const terrain of alphaManifest.terrains) {
        if (args.limit > 0 && terrainsOut.length >= args.limit) break;
        const tag = `${terrain.gridX}_${terrain.gridY}`;
        if (args.only && args.only !== tag) continue;

        // --- eco coverage, unpacked from the control textures -----------------
        const coverage = new Map();                  // eco index -> Float32Array(res*res)
        for (const control of terrain.controlTextures) {
            const png = decodeOurPng(fs.readFileSync(path.join(args.alphamaps, control.file)));
            if (png.width !== alphaRes || png.height !== alphaRes) {
                throw new Error(`${control.file} is ${png.width}x${png.height}, expected ${alphaRes}`);
            }

            for (let k = 0; k < control.layers.length; k++) {
                const layerIndex = control.layers[k];
                const ecoList = layerToEcos.get(layerIndex) || [];
                if (!ecoList.length) continue;

                // Box-average the 1 m alphamap down to the detail cell.
                const cell = new Float32Array(res * res);
                for (let cy = 0; cy < res; cy++) {
                    for (let cx = 0; cx < res; cx++) {
                        let acc = 0;
                        for (let sy = 0; sy < alphaPerCell; sy++) {
                            const row = (cy * alphaPerCell + sy) * alphaRes + cx * alphaPerCell;
                            for (let sx = 0; sx < alphaPerCell; sx++) {
                                acc += png.rgba[(row + sx) * 4 + k];
                            }
                        }
                        cell[cy * res + cx] = acc / (alphaPerCell * alphaPerCell * 255);
                    }
                }

                /*
                 * A layer standing for several ecos gives each of them the same
                 * coverage rather than a share of it. They are the same surface
                 * authored twice — splitting the weight would halve the flora.
                 */
                for (const ecoIndex of ecoList) {
                    if (!coverage.has(ecoIndex)) coverage.set(ecoIndex, new Float32Array(res * res));
                    const dst = coverage.get(ecoIndex);
                    for (let q = 0; q < cell.length; q++) dst[q] += cell[q];
                }
            }
        }

        // --- terrain shape ----------------------------------------------------
        const rawPlace = placement.terrains.find((t) => t.gridX === terrain.gridX && t.gridY === terrain.gridY);
        if (!rawPlace) throw new Error(`no heightmap for terrain ${tag}`);
        const raw = fs.readFileSync(path.join(args.heightmaps, rawPlace.file));
        if (raw.length !== hRes * hRes * 2) {
            throw new Error(`${rawPlace.file} is ${raw.length} bytes, expected ${hRes * hRes * 2}`);
        }

        const height = new Float32Array(res * res);
        const slope = new Float32Array(res * res);
        for (let cy = 0; cy < res; cy++) {
            for (let cx = 0; cx < res; cx++) {
                // Cell centre in heightmap samples.
                const sx = Math.round((cx + 0.5) * metresPerCell / metresPerSample);
                const sy = Math.round((cy + 0.5) * metresPerCell / metresPerSample);
                height[cy * res + cx] = heightAt(raw, hRes, sx, sy);
                slope[cy * res + cx] = slopeAt(raw, hRes, sx, sy, metresPerSample);
            }
        }

        // --- accumulate density per prototype ---------------------------------
        const density = new Map();                   // proto index -> Float32Array
        for (const [ecoIndex, cover] of coverage) {
            for (const rule of zone.ecos[ecoIndex].floraRules) {
                const proto = protoOfRule.get(rule);
                if (!proto) continue;                // dangling flora name

                if (!density.has(proto.index)) density.set(proto.index, new Float32Array(res * res));
                const dst = density.get(proto.index);

                // instances per cell at full coverage
                const perCell = (rule.density / TILE_M2) * cellM2 * args.densityScale;

                for (let q = 0; q < cover.length; q++) {
                    const w = cover[q];
                    if (w <= 0) continue;
                    if (slope[q] < rule.minSlope || slope[q] > rule.maxSlope) continue;
                    if (height[q] < rule.minAltitude || height[q] > rule.maxAltitude) continue;
                    dst[q] += w * perCell;
                }
            }
        }

        // --- write one map per prototype that actually has coverage ----------
        const used = [];
        for (const [protoIndex, values] of [...density.entries()].sort((a, b) => a[0] - b[0])) {
            const proto = protos[protoIndex];
            const rand = makeRandom((terrain.gridX * 73856093) ^ (terrain.gridY * 19349663) ^ (protoIndex * 83492791));

            const grey = Buffer.alloc(res * res);
            let sum = 0, nonZero = 0, clipped = 0, peak = 0;
            for (let q = 0; q < values.length; q++) {
                if (values[q] >= 255) clipped++;
                if (values[q] > 0) histogram[Math.min(256, Math.floor(values[q]))]++;
                const v = quantise(values[q], rand);
                grey[q] = v;
                sum += v;
                if (v > 0) nonZero++;
                if (v > peak) peak = v;
            }
            if (peak > maxValue) maxValue = peak;
            totalCells += values.length;
            clippedCells += clipped;

            if (nonZero === 0) continue;             // rule never passes here; no map, no prototype

            const file = `${args.zone}_terrain_${tag}_detail${used.length}.png`;
            const png = encodeGrey8AsPng(grey, res, res);
            fs.writeFileSync(path.join(args.out, file), png);
            totalBytes += png.length;
            totalMaps++;
            totalInstances += sum;

            const colours = prototypeColours(proto);
            used.push({
                detailIndex: used.length,
                prototype: proto.id,
                name: proto.name,
                model: proto.model,
                texture: proto.texture,
                file,
                minWidth: proto.minScale, maxWidth: proto.maxScale,
                minHeight: proto.minScale, maxHeight: proto.maxScale,
                healthyColor: colours.healthy,
                dryColor: colours.dry,
                instances: sum,
                coveredCells: nonZero
            });
        }

        terrainsOut.push({
            file: terrain.file,
            gridX: terrain.gridX, gridY: terrain.gridY,
            posX: terrain.posX, posZ: terrain.posZ,
            detailResolution: res,
            detailResolutionPerPatch: 32,
            detailPrototypes: used
        });

        const el = (Date.now() - started) / 1000;
        process.stderr.write(`\r terrain ${tag}  ${terrainsOut.length}  ${used.length} prototypes  ${el.toFixed(0)}s   `);
    }
    process.stderr.write('\n');
    assets.close();

    fs.writeFileSync(path.join(args.out, 'flora.json'), JSON.stringify({
        generated: new Date().toISOString(),
        zone: args.zone,
        area: alphaManifest.area,
        terrainSizeM,
        detailResolution: res,
        detailResolutionPerPatch: 32,
        metresPerCell,
        prototypeKey: args.prototypeKey,
        densityScale: args.densityScale,
        densityUnit: `rule.density read as instances per ${TILE_M2} m2 tile, then scaled by densityScale; ` +
                     `the file's own unit is not established — see terrain-flora.js`,
        tintOrder: 'tints are BGRA in the .zone and are reported here as RGBA',
        scatter: 'cell values are instance counts; stochastic rounding preserves sub-unit densities',
        sourceAlphamaps: path.resolve(args.alphamaps),
        sourceHeightmaps: path.resolve(args.heightmaps),
        prototypeCount: protos.length,
        prototypes: protos.map((p) => ({
            id: p.id, name: p.name, model: p.model, texture: p.texture,
            minScale: p.minScale, maxScale: p.maxScale,
            healthyColor: prototypeColours(p).healthy,
            dryColor: prototypeColours(p).dry,
            ruleCount: p.rules.length
        })),
        terrains: terrainsOut
    }, null, 2));

    console.log();
    console.log(`terrains written : ${terrainsOut.length}`);
    console.log(`detail maps      : ${totalMaps}  (${(totalBytes / 1e6).toFixed(1)} MB on disk)`);
    console.log(`mean prototypes  : ${(terrainsOut.reduce((a, t) => a + t.detailPrototypes.length, 0) / terrainsOut.length).toFixed(1)} per terrain`);
    console.log(`instances        : ${(totalInstances / 1e6).toFixed(2)} million`);
    console.log(`clipped cells    : ${clippedCells} of ${totalCells} ` +
                `(${(100 * clippedCells / Math.max(1, totalCells)).toFixed(4)}%)` +
                (clippedCells / Math.max(1, totalCells) > 0.001 ? '  <-- density scale is too high' : ''));
    console.log(`peak cell value  : ${maxValue} of 255` +
                (maxValue <= 1 ? '  <-- density scale is too low: every map is 0/1 dither' : ''));

    /*
     * Headroom, off the distribution of populated cells rather than off the
     * peak. What matters for raising the scale is where the bulk of the cells
     * sit: a run whose 99.9th percentile is 40 can take another 6x before that
     * bulk reaches 255, however close the single hottest cell already is.
     */
    let populated = 0;
    for (let v = 1; v < histogram.length; v++) populated += histogram[v];

    if (populated > 0) {
        const at = (p) => {
            const target = populated * p;
            let seen = 0;
            for (let v = 1; v < histogram.length; v++) {
                seen += histogram[v];
                if (seen >= target) return v;
            }
            return 256;
        };

        const p50 = at(0.5), p99 = at(0.99), p999 = at(0.999);
        console.log(`cell values      : median ${p50}, p99 ${p99}, p99.9 ${p999} (populated cells only)`);
        console.log(`headroom         : x${(255 / Math.max(1, p999)).toFixed(1)} before the 99.9th percentile ` +
                    `saturates, x${(255 / Math.max(1, p99)).toFixed(1)} before the 99th does`);
    }
    console.log(`wrote to         : ${path.resolve(args.out)}`);
    console.log('flora.json written alongside');

    /*
     * A zone whose ecos carry 116 flora rules cannot legitimately produce no
     * maps. Silence here means the rules never reached a prototype, which is a
     * wiring fault rather than an empty map, so it fails rather than shipping
     * an empty manifest that looks like a successful run.
     */
    if (totalMaps === 0) {
        console.error('no detail maps were produced — flora rules are not reaching the prototypes');
        process.exitCode = 1;
    }
}

if (require.main === module) main();

module.exports = { buildPrototypes, prototypeColours, decodeOurPng, checkLayerCollapse, quantise, makeRandom };
