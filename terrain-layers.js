#!/usr/bin/env node
'use strict';

/*
 * terrain-layers.js — build Unity TerrainLayer textures from a zone's ecos.
 *
 * Each ground surface ships as two DDS files and neither is an ordinary map:
 *
 *   <name>_cnx.dds    ColorNormalXMap      RGB = albedo, A = normal X
 *   <name>_sbny.dds   SpecBlendNormalYMap  RGB = spec/blend, A = normal Y
 *
 * So the tangent normal has to be recombined from the alpha channels of two
 * different files, with Z reconstructed as sqrt(1 - x^2 - y^2). Handing either
 * file to Unity as a normal map reads X from red, which carries colour here,
 * and lights every surface as though its normal pointed one fixed way — wrong
 * in a way that looks merely flat rather than broken.
 *
 * The two files of a pair are not always the same size (z2_rock_mountain01 is
 * 1024 packed and 2048 unpacked elsewhere), so the normal is built at the
 * colour map's resolution and the Y map is point-sampled into it. Nearest
 * rather than bilinear on purpose: this is a normal component, and averaging
 * two texels of a signed field across a crease is not a smoother normal, it is
 * a wrong one.
 *
 * Usage:
 *   node terrain-layers.js --zone Z2 --out <dir> [--manifest <path>]
 */

const fs = require('fs');
const path = require('path');
const { Assets } = require('./resolve-asset');
const { ddsToRgba, encodePng } = require('./dds2png');
const { readEcos, layersFromEcos, TILE_SIZE_M } = require('./terrain-eco');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');
const DEFAULT_ZONE_DIR = dataPath('zone');

/** Smallest repeat distance shipped, whatever detailScale derives. */
const MIN_REPEAT_M = 0.25;

/** Used where detailScale is zero; detailScale 1 is the shader's own default. */
const FALLBACK_REPEAT_M = 1;

function parseArgs(argv) {
    const a = { zone: 'Z2', out: null, manifest: DEFAULT_MANIFEST, zoneDir: DEFAULT_ZONE_DIR };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--zone') a.zone = argv[++i];
        else if (argv[i] === '--out') a.out = argv[++i];
        else if (argv[i] === '--manifest') a.manifest = argv[++i];
        else if (argv[i] === '--zone-dir') a.zoneDir = argv[++i];
    }
    return a;
}

/** RGB of the colour map, alpha dropped. */
function albedo(cnx) {
    const out = Buffer.alloc(cnx.width * cnx.height * 4);
    for (let i = 0; i < cnx.width * cnx.height; i++) {
        out[i * 4] = cnx.rgba[i * 4];
        out[i * 4 + 1] = cnx.rgba[i * 4 + 1];
        out[i * 4 + 2] = cnx.rgba[i * 4 + 2];
        out[i * 4 + 3] = 255;
    }
    return out;
}

/**
 * One smoothness value per surface, from the spec pair and its remap ranges.
 *
 * schema/terrain-blend.md establishes that _sbny.r and .g are a spec pair, each
 * remapped through one of specMinMax's two (min, max) ranges, and leaves open
 * which of the two is intensity and which is gloss. This picks the SECOND, and
 * the reason is that the data answers the question the disassembly did not:
 * ranking the 23 surfaces by each range puts z_puddle first either way, but the
 * second also puts z2_river second, while the first drops it to sixth. The two
 * wet surfaces coming out as the two glossiest is not something the pipeline
 * arranged, so the second range is the one behaving like gloss.
 *
 * The mean is used rather than the range's maximum because the maximum is a
 * ceiling the texture rarely reaches — z_dirt's is 0.75 against a mean of 0.11,
 * and binding the ceiling would make every surface wet.
 *
 * This is a per-layer constant standing in for a per-texel quantity. The real
 * signal varies across the texture and wants the smoothness channel of a mask
 * map; this is the part of it that fits in a single float.
 */
function smoothness(sbny, specMinMax) {
    let sum = 0, n = 0;
    for (let i = 1; i < sbny.rgba.length; i += 4) { sum += sbny.rgba[i]; n++; }

    const mean = n > 0 ? sum / n / 255 : 0;
    const lo = specMinMax[2], hi = specMinMax[3];
    return lo + mean * (hi - lo);
}

/**
 * X from the colour map's alpha, Y from the spec map's alpha, Z reconstructed.
 * Written as plain RGB so Unity's normal-map import reads X from red.
 */
function recombineNormal(cnx, sbny) {
    const w = cnx.width, h = cnx.height;
    const out = Buffer.alloc(w * h * 4);
    let clamped = 0;

    for (let y = 0; y < h; y++) {
        const sy = sbny.height === h ? y : Math.min(sbny.height - 1, Math.floor(y * sbny.height / h));
        for (let x = 0; x < w; x++) {
            const sx = sbny.width === w ? x : Math.min(sbny.width - 1, Math.floor(x * sbny.width / w));
            const nx = (cnx.rgba[(y * w + x) * 4 + 3] / 255) * 2 - 1;
            const ny = (sbny.rgba[(sy * sbny.width + sx) * 4 + 3] / 255) * 2 - 1;

            let zz = 1 - nx * nx - ny * ny;
            if (zz < 0) { zz = 0; clamped++; }     // off the unit sphere: quantisation, not data
            const nz = Math.sqrt(zz);

            const o = (y * w + x) * 4;
            out[o] = Math.round((nx * 0.5 + 0.5) * 255);
            out[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
            out[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
            out[o + 3] = 255;
        }
    }
    return { rgba: out, width: w, height: h, clamped };
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args.out) {
        console.error('usage: node terrain-layers.js --zone Z2 --out <dir>');
        process.exit(2);
    }

    const assets = new Assets(args.manifest);
    const ecos = readEcos(path.join(args.zoneDir, args.zone + '.zone'));
    const { layers, ecoToLayer } = layersFromEcos(ecos, (n) => assets.canonical(n) !== null);

    const missing = ecos.filter((e) => ecoToLayer[e.index] < 0);
    console.log(`ecos            : ${ecos.length}`);
    console.log(`distinct layers : ${layers.length}`);
    if (missing.length) {
        console.log(`ecos with no shipping texture (no layer): ${missing.length}` +
            ` — ${missing.map((m) => `${m.index}:${m.name}->${m.colorNxMap}`).join(', ')}`);
    }
    console.log();

    fs.mkdirSync(args.out, { recursive: true });
    const records = [];
    let wrote = 0, bytes = 0, totalClamped = 0, totalTexels = 0, unscaled = 0;
    const clamped = [];      // layers whose derived repeat hit MIN_REPEAT_M

    for (const layer of layers) {
        const cnx = ddsToRgba(assets.read(assets.canonical(layer.colorNxMap)));
        const sbny = ddsToRgba(assets.read(assets.canonical(layer.specNyMap)));

        const alb = albedo(cnx);
        const nrm = recombineNormal(cnx, sbny);
        totalClamped += nrm.clamped;
        totalTexels += cnx.width * cnx.height;

        const albName = `${layer.name}_albedo.png`;
        const nrmName = `${layer.name}_normal.png`;
        const albPng = encodePng(alb, cnx.width, cnx.height);
        const nrmPng = encodePng(nrm.rgba, nrm.width, nrm.height);
        fs.writeFileSync(path.join(args.out, albName), albPng);
        fs.writeFileSync(path.join(args.out, nrmName), nrmPng);
        wrote += 2; bytes += albPng.length + nrmPng.length;

        /* Metres per repeat: 1 / detailScale. terrain-eco.js carries the
         * disassembly this rests on — the short version is that the detail
         * textures are sampled with world position in metres times detailScale,
         * and the 1/64 that used to be in this formula belongs to the blend
         * mask's UV, which is a different interpolator entirely.
         *
         * A detailScale of zero would collapse the UVs to a point. It falls
         * back to 1 m, which is detailScale 1 — the shader's own compiled
         * default — rather than to the 64 m this used before, which was the
         * old formula's base and means nothing under this one. */
        if (!(layer.detailScale > 0)) {
            console.error(`  !! ${layer.name}: detailScale is ${layer.detailScale}; ` +
                `falling back to ${FALLBACK_REPEAT_M} m`);
            unscaled++;
        }
        const derived = layer.repeatMetres > 0 ? layer.repeatMetres : FALLBACK_REPEAT_M;

        /* The correction is 64x and it overshoots. It moves the median texel
         * density from 22 per metre, which cannot read as a surface, to about
         * 1400, where 100-500 is the usual range — so the direction is settled
         * and the magnitude is not. The floor is where that shows worst:
         * z2_rock's detailScale of 100 derives a 1 cm repeat, which no one
         * authored and which would render as noise.
         *
         * Clamping is a stopgap over the unverified eco-to-uniform mapping, not
         * a finding about the data, so it is logged per layer rather than
         * applied quietly. */
        const repeat = Math.max(derived, MIN_REPEAT_M);
        if (repeat !== derived) {
            clamped.push({ name: layer.name, detailScale: layer.detailScale, derived });
            console.error(`  !! ${layer.name}: detailScale ${layer.detailScale} derives ` +
                `${derived.toFixed(4)} m; clamped to the ${MIN_REPEAT_M} m floor`);
        }
        const gloss = smoothness(sbny, layer.specMinMax);

        records.push({
            layer: layer.index,
            name: layer.name,
            ecos: layer.ecos,
            source: { colorNxMap: layer.colorNxMap, specNyMap: layer.specNyMap },
            colourSize: [cnx.width, cnx.height],
            specSize: [sbny.width, sbny.height],
            sizeMismatch: cnx.width !== sbny.width || cnx.height !== sbny.height,
            diffuseTexture: albName,
            normalMapTexture: nrmName,
            tileSize: [repeat, repeat],
            tileOffset: [0, 0],

            /* NOT recovered. There is no normal-strength field anywhere in the
             * eco record; this is the identity, chosen so the recombined normal
             * goes through unmodified. Named for what it is so nobody reads it
             * as extracted data — every other numeric field in this record came
             * out of the file, and this one did not. */
            normalScale: 1,
            normalScaleSource: 'hardcoded-default',

            detailScale: layer.detailScale,
            specMinMax: layer.specMinMax,

            /* Per-surface gloss, from the second of the spec pair's two remap
             * ranges. See the smoothness() comment for why the second and not
             * the first. */
            smoothness: gloss,
            smoothnessSource: 'specMinMax[2..3] applied to the mean of _sbny.g',

            zClampedTexels: nrm.clamped
        });

        console.log(`  ${String(layer.index).padStart(2)}  ${layer.name.padEnd(26)} ` +
            `${cnx.width}x${cnx.height}` +
            (records[records.length - 1].sizeMismatch ? `  (spec ${sbny.width}x${sbny.height})` : '') +
            `  detailScale ${String(layer.detailScale).padStart(8)}` +
            `  repeat ${repeat.toFixed(2).padStart(7)} m` +
            `  smooth ${gloss.toFixed(3)}` +
            `  z-clamped ${(100 * nrm.clamped / (cnx.width * cnx.height)).toFixed(2)}%`);
    }
    assets.close();

    fs.writeFileSync(path.join(args.out, 'terrain-layers.json'), JSON.stringify({
        generated: new Date().toISOString(),
        zone: args.zone,
        ecoCount: ecos.length,
        layerCount: layers.length,
        ecoToLayer,
        packing: {
            colorNxMap: 'RGB albedo, A = normal X',
            specNyMap: 'RGB spec/blend, A = normal Y',
            normal: 'X from _cnx alpha, Y from _sbny alpha, Z = sqrt(1 - x^2 - y^2)'
        },
        tiling: {
            formula: 'tileSize = max(1 / detailScale, ' + MIN_REPEAT_M + ')',
            minRepeatMetres: MIN_REPEAT_M,
            fallbackRepeatMetres: FALLBACK_REPEAT_M,
            clampedLayers: clamped.map((c) => ({
                name: c.name, detailScale: c.detailScale,
                derivedMetres: Number(c.derived.toFixed(4)), shippedMetres: MIN_REPEAT_M
            })),

            established: 'The terrain effects sample their albedo and spec textures with ' +
                'world position in METRES multiplied by detailScale, so one repeat spans ' +
                '1/detailScale metres. Disassembled from Terrain3LayerLod and ' +
                'Terrain5LayerLod: the vertex shader writes TEXCOORD1 = m44World x ' +
                '(grid * fPositionScale, height * 0.03125, ...), the 0.03125 being the same ' +
                'counts-to-metres constant the CNK parser uses, and the pixel shader does ' +
                'mul r2, r1.xyxy, cb1[6].xxyy before sampling t1..t6.',

            corrected: 'This was 64/detailScale, on the reasoning that the shader scales a ' +
                '1/64 base. That conflated two UV paths. uvScale = 0x3c800000 = 1/64 is real ' +
                'but reaches only TEXCOORD0, which samples t0 the detailMaskTexture and ' +
                'nothing else — cb0[0] appears in exactly two VS instructions and both write ' +
                'o2. Every layer was therefore 64x too coarse.',

            unverified: 'NOT established: that the eco tail float reaches the shader uniform ' +
                'unchanged. The disassembly settles what the shader does with the uniform, ' +
                'not what the engine puts in it, and the effects compile in 1.0 defaults so ' +
                'they carry no evidence either way. Assumed 1:1 here.',

            overshoot: 'The reason to doubt 1:1. The old formula gave a median 22 texels per ' +
                'metre, too blurry to read as a surface; this one gives about 1400, against a ' +
                'usual 100-500. The direction of the correction is settled and its magnitude ' +
                'is not, which is what MIN_REPEAT_M is papering over — z2_rock derives 0.01 m. ' +
                'Pinning the mapping means finding where the engine sets the constant, which ' +
                'is in the executable rather than in shader bytecode.',

            detailScale: 'per-eco, from the .zone eco tail; the effects declare it at ' +
                'cb1[6] (detailScale5 at cb1[7]) but compile in 1.0 defaults'
        },
        specMinMax: 'per-eco float4 (min, max, min, max), matching the effects\' ' +
            'specMinMax1..5. The second pair now drives per-layer smoothness; ' +
            'the first is still unbound, and which of the two is intensity ' +
            'versus gloss is not settled by the disassembly',
        materials: {
            smoothness: 'per layer, specMinMax[2..3] applied to the mean of _sbny.g. ' +
                'A per-layer constant standing in for a per-texel quantity — the ' +
                'full signal wants a mask map\'s smoothness channel',
            normalScale: 'HARDCODED 1, not recovered. No normal-strength field exists ' +
                'in the eco record; see normalScaleSource on each layer',
            metallic: 'not emitted. Ground is dielectric and the _sbny RGB carries no ' +
                'metallic channel',
            maskMap: 'not built. _sbny.b is a blend/height gate that maps onto a Unity ' +
                'mask map\'s height channel, and the spec pair onto smoothness, but ' +
                'ambient occlusion has no source in either texture'
        },
        ecosWithoutLayer: missing.map((m) => ({ index: m.index, name: m.name, colorNxMap: m.colorNxMap })),
        layers: records
    }, null, 2));

    console.log();
    console.log(`wrote ${wrote} PNGs (${(bytes / 1048576).toFixed(1)} MB) to ${path.resolve(args.out)}`);
    console.log(`z reconstruction clamped ${totalClamped} of ${totalTexels} texels ` +
        `(${(100 * totalClamped / totalTexels).toFixed(3)}%)`);
    console.log(`tiling: 1 / detailScale metres per repeat` +
        (unscaled ? `, ${unscaled} layer(s) fell back to ${FALLBACK_REPEAT_M} m` : '') +
        (clamped.length
            ? `, ${clamped.length} clamped up to the ${MIN_REPEAT_M} m floor: ` +
              clamped.map((c) => `${c.name} (${c.derived.toFixed(3)} m)`).join(', ')
            : `, none hit the ${MIN_REPEAT_M} m floor`));
    console.log('terrain-layers.json written alongside');
}

if (require.main === module) main();

module.exports = { recombineNormal, albedo };
