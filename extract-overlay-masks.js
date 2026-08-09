#!/usr/bin/env node
'use strict';

/*
 * extract-overlay-masks.js — pull the two overlay blend masks out of the
 * DXT5nm normal maps, where they have been sitting unread.
 *
 * WHAT THESE ARE
 *
 * A DXT5 normal map stores X in alpha and Y in green. That is a compression
 * consequence, and it leaves red and blue free — which ForgeLight did not waste.
 * The SuperStructure pixel shader reads both, and the arithmetic names them:
 *
 *   mad r2.xy, r4.xzxx, r2.xyxx, v7.xzxx
 *
 * with the vertex shader filling v7 as (g_TOverlayMin, g_TOverlayMax,
 * g_WSOverlayMin, g_WSOverlayMax). So
 *
 *   maskTiling = lerp(g_TOverlayMin,  g_TOverlayMax,  normal.RED)
 *   maskWS     = lerp(g_WSOverlayMin, g_WSOverlayMax, normal.BLUE)
 *
 * and those two masks control how much of the tiling overlay and the
 * world-space overlay composite over the base colour, plus how much of each
 * layer's specular contributes (via g_TilingSpecOpacity and g_WSSpecOpacity).
 * See _reports/superstructure-composition.md for the full trace.
 *
 * They matter most on the models that have no albedo at all: those surfaces are
 * a gradient LUT plus these two overlay layers, so discarding the masks
 * discards most of what makes them look like anything.
 *
 * WHAT THIS WRITES
 *
 *   <stem>.overlayTiling.png   red channel, as greyscale
 *   <stem>.overlayWS.png       blue channel, as greyscale
 *
 * The min/max remap is deliberately NOT applied. Those constants are per
 * material, not per texture, and baking them in would produce a file that is
 * only correct for one material — the raw mask is the reusable thing, and the
 * lerp is one instruction wherever it is finally used.
 *
 * ONLY DXT5/DXT3 SOURCES ARE ELIGIBLE. On an uncompressed 32bpp normal map red
 * is X and blue is Z, so "extracting the overlay masks" from one would extract
 * the normal itself. Those are skipped and counted, never guessed at.
 *
 * Usage:
 *   node extract-overlay-masks.js --from-zone <zone.objects.json> --out <dir>
 *   node extract-overlay-masks.js --textures A_N.dds,B_N.dds --out <dir>
 *   node extract-overlay-masks.js --all --out <dir>          every _N in the corpus
 */

const fs = require('fs');
const path = require('path');
const { Assets, parseAdr } = require('./resolve-asset.js');
const { ddsToRgba, encodePng } = require('./dds2png.js');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');

/** One channel as a greyscale RGBA PNG. */
function channelPng(rgba, width, height, channel) {
    const out = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        const v = rgba[i * 4 + channel];
        out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255;
    }
    return encodePng(out, width, height);
}

/*
 * Reported so the output is not taken on trust. A mask that is constant carries
 * nothing, and knowing which of the two is flat on a given asset is the
 * difference between "this surface has no world-space overlay" and "the
 * extraction failed".
 */
function channelStats(rgba, channel) {
    const n = rgba.length / 4;
    let sum = 0, min = 255, max = 0;
    const seen = new Uint8Array(256);
    for (let i = 0; i < n; i++) {
        const v = rgba[i * 4 + channel];
        sum += v;
        if (v < min) min = v;
        if (v > max) max = v;
        seen[v] = 1;
    }
    let distinct = 0;
    for (let v = 0; v < 256; v++) if (seen[v]) distinct++;
    return { mean: sum / n, min, max, distinct, constant: distinct <= 1 };
}

function main() {
    const argv = process.argv.slice(2);
    const arg = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };

    const out = arg('--out', null);
    if (!out) {
        console.error('usage: node extract-overlay-masks.js (--all | --from-zone <f> | --textures a,b) --out <dir>');
        process.exit(2);
    }

    const assets = new Assets(arg('--manifest', DEFAULT_MANIFEST));
    fs.mkdirSync(out, { recursive: true });

    let targets;
    if (arg('--textures', null)) {
        targets = arg('--textures', '').split(',').filter(Boolean);
    } else if (arg('--from-zone', null)) {
        /* Only the normal maps the region's actors actually reference. */
        const zone = JSON.parse(fs.readFileSync(arg('--from-zone'), 'utf8'));
        const wanted = new Set();
        for (const adrName of new Set(zone.objects.map((o) => o.model))) {
            let adr;
            try { adr = parseAdr(assets.read(adrName).toString('utf8')); } catch { continue; }
            for (const alias of adr.aliases) {
                if (/_N\.dds$/i.test(alias.textureName)) {
                    const canon = assets.canonical(alias.textureName);
                    if (canon) wanted.add(canon);
                }
            }
        }
        targets = [...wanted].sort();
    } else {
        targets = assets.names('.dds').filter((n) => /_N\.dds$/i.test(n)).sort();
    }

    console.log(`${targets.length} normal map(s) -> ${out}`);

    const records = [];
    let written = 0, skippedFormat = 0, failed = 0;
    let tilingFlat = 0, wsFlat = 0;

    for (const name of targets) {
        let img;
        try { img = ddsToRgba(assets.read(name)); }
        catch (err) { failed++; records.push({ texture: name, error: err.message }); continue; }

        if (img.format !== 'DXT5' && img.format !== 'DXT3') {
            /* Red is X here, not a mask. Skipping is the only honest option. */
            skippedFormat++;
            records.push({ texture: name, format: img.format, skipped: 'not a DXT5nm layout — red is the normal X, not an overlay mask' });
            continue;
        }

        const stem = path.basename(name, path.extname(name));
        const tiling = channelStats(img.rgba, 0);
        const ws = channelStats(img.rgba, 2);

        fs.writeFileSync(path.join(out, `${stem}.overlayTiling.png`), channelPng(img.rgba, img.width, img.height, 0));
        fs.writeFileSync(path.join(out, `${stem}.overlayWS.png`), channelPng(img.rgba, img.width, img.height, 2));
        written++;
        if (tiling.constant) tilingFlat++;
        if (ws.constant) wsFlat++;

        records.push({
            texture: name, format: img.format, width: img.width, height: img.height,
            tiling: { file: `${stem}.overlayTiling.png`, source: 'red', ...tiling },
            ws: { file: `${stem}.overlayWS.png`, source: 'blue', ...ws },
        });
    }

    const manifest = {
        generated: new Date().toISOString(),
        source: 'red and blue channels of DXT5nm normal maps',
        meaning: {
            tiling: 'maskTiling = lerp(g_TOverlayMin, g_TOverlayMax, value). Gates how much of the tiling overlay composites over the base colour, and scales that layer\'s specular via g_TilingSpecOpacity.',
            ws: 'maskWS = lerp(g_WSOverlayMin, g_WSOverlayMax, value). Same for the world-space overlay, via g_WSSpecOpacity.',
            remap: 'The lerp is NOT applied here. Those constants are per material, not per texture; the raw mask is what is reusable.',
            reference: '_reports/superstructure-composition.md',
        },
        counts: { targets: targets.length, written, skippedFormat, failed, tilingConstant: tilingFlat, wsConstant: wsFlat },
        textures: records,
    };
    fs.writeFileSync(path.join(out, '_overlay-masks.json'), JSON.stringify(manifest, null, 1), 'utf8');

    console.log(`  written        : ${written}`);
    console.log(`  skipped (format): ${skippedFormat}  (uncompressed/DXT1 — red is X there, not a mask)`);
    console.log(`  failed         : ${failed}`);
    console.log(`  tiling mask constant: ${tilingFlat}/${written}`);
    console.log(`  ws mask constant    : ${wsFlat}/${written}`);
    console.log(`  manifest -> ${path.join(out, '_overlay-masks.json')}`);

    assets.close();
}

if (require.main === module) main();
