#!/usr/bin/env node
'use strict';

/*
 * extract-terrain-textures.js — pull the tiling ground material out of the pack.
 *
 * A deliberate converter run, in the same spirit as convert-asset.js: it reads
 * the pack and writes under $FORGELIGHT_DATA, and nothing on the Unity side ever writes
 * back the other way.
 *
 * Output lands in terrain-textures/ rather than in assets/_textures/, because
 * everything in there is a per-model texture reached through some .adr's
 * asset.json. The ground has no .adr — the terrain is not an asset in that sense
 * — so filing it there would put it somewhere no importer would think to look.
 *
 * ---------------------------------------------------------------------------
 * One layer, and why that is not the whole story
 *
 * H1Z1's terrain is splatted. Every CNK0 tile carries a 4-5 byte layerTextures
 * array — tile 0 of Z2_0_8_0 reads 05 06 00 01 — so the ground is authored from
 * several materials blended per tile. Two things are missing before that can be
 * reproduced:
 *
 *   the mapping from those indices to texture names is not decoded anywhere;
 *   the blend weights are not either. parse-cnk.js's LOD schema, which is where
 *   a weight or baked map would live, does not currently parse an H1Z1 chunk at
 *   all — it reads a blob length of 134,217,732 out of a 159,033-byte buffer.
 *
 * terrain_dirt is the one ground material identifiable by name in the manifest,
 * so it is what this extracts. The result is a uniform ground rather than the
 * authored one: correct texture, no variation, no roads. That is a deliberate
 * intermediate, not a claim to have reproduced the terrain.
 *
 * Usage:
 *   node extract-terrain-textures.js [--out <dir>]
 */

const fs = require('fs');
const path = require('path');
const { Assets } = require('./resolve-asset.js');
const { ddsToPng } = require('./dds2png.js');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');
const DEFAULT_OUT = dataPath('terrain-textures');

/* Colour, normal and specular — the shape a Unity TerrainLayer wants. The
 * normal is DXT5 and carries the DXT5nm swizzle, exactly as the prop normals
 * do; it is written out still swizzled, because dds2png decodes faithfully and
 * undoing it is the importer's job. See the note in the manifest this writes. */
const WANTED = ['terrain_dirt_C.dds', 'terrain_dirt_N.dds', 'terrain_dirt_S.dds'];

function main() {
    const argv = process.argv.slice(2);
    const flag = (name, fallback) => {
        const i = argv.indexOf(name);
        return i >= 0 ? argv[i + 1] : fallback;
    };

    const out = flag('--out', DEFAULT_OUT);
    const manifestPath = flag('--manifest', DEFAULT_MANIFEST);

    fs.mkdirSync(out, { recursive: true });
    const assets = new Assets(manifestPath);

    const written = [];
    const missing = [];

    console.log(`extracting ${WANTED.length} texture(s) -> ${out}\n`);

    for (const name of WANTED) {
        const canon = assets.canonical(name);
        if (!canon) {
            missing.push(name);
            console.log(`  MISSING from manifest: ${name}`);
            continue;
        }

        let result;
        try {
            result = ddsToPng(assets.read(canon));
        } catch (err) {
            missing.push(name);
            console.log(`  FAILED ${name}: ${err.message}`);
            continue;
        }

        const dest = path.join(out, path.basename(canon).replace(/\.dds$/i, '.png'));
        fs.writeFileSync(dest, result.png);

        written.push({
            file: path.basename(dest),
            source: canon,
            width: result.width,
            height: result.height,
            format: result.format,
            bytes: result.png.length,
        });

        console.log(`  ${path.basename(dest).padEnd(24)} ${result.width}x${result.height}  ` +
                    `${String(result.format).padEnd(6)}  ${result.png.length.toLocaleString()} bytes`);
    }

    assets.close();

    /* A manifest beside the files, so the Unity importer is told which texture
     * is which and which one still carries the swizzle, rather than inferring
     * either from a filename suffix. */
    const manifest = {
        generated: new Date().toISOString(),
        purpose: 'Tiling ground material for the Z2 terrain.',
        completeness:
            'One layer only. CNK0 tiles reference 4-5 layers each by index, but ' +
            'neither the index-to-name mapping nor the blend weights are decoded, ' +
            'so this cannot reproduce the authored ground — only cover it evenly.',
        normalMap: {
            file: 'terrain_dirt_N.png',
            encoding: 'DXT5nm',
            note: 'X in alpha, Y in green, red and blue unused. Written still ' +
                  'swizzled; the importer must undo it or lighting will be wrong.',
        },
        specular: {
            file: 'terrain_dirt_S.png',
            note: 'Extracted but not bound by the Unity importer. A TerrainLayer ' +
                  'mask map packs metallic/AO/height/smoothness, which is not what ' +
                  'a ForgeLight _S map holds; binding it there would be wrong.',
        },
        textures: written,
        missing,
    };

    const manifestOut = path.join(out, 'terrain-textures.json');
    fs.writeFileSync(manifestOut, JSON.stringify(manifest, null, 1));

    console.log(`\n  manifest -> ${manifestOut}`);
    console.log(`  wrote ${written.length} file(s), ${missing.length} missing`);

    if (missing.length > 0) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = { WANTED };
