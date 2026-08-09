#!/usr/bin/env node
'use strict';

/*
 * extract-ui.js — pull the Scaleform front-end out of the packs.
 *
 * H1Z1's menus are Flash. Each screen ships as a `.gfx` — a Scaleform
 * container holding a zlib-compressed SWF body — and the SWF does NOT embed
 * its bitmaps. GFxExport strips them out and rewrites every bitmap reference
 * as an external `img<64-bit-hash>.dds`, which is then packed alongside
 * everything else. So reading the art is two hops: decompress the container,
 * read the names out of it, then go back to the packs for each name.
 *
 * Why the names are scraped rather than parsed out of the tag stream: the
 * external-image reference lives in a Scaleform-private tag (1001
 * DefineExternalImage and friends) whose payload layout is not published and
 * differs across exporter versions. The filenames are NUL-terminated ASCII in
 * a body we have already fully decompressed, and `img<digits>.dds` is a shape
 * nothing else in a SWF produces — so a scrape over the decompressed body is
 * both exact and version-independent here. It over-collects at worst, and an
 * over-collected name simply fails to resolve in the manifest and is reported.
 *
 * The DDS decode is dds2png.js, unchanged — these are ordinary DXT1/DXT5
 * surfaces, not a UI-specific format.
 *
 * Usage:
 *   node extract-ui.js --list                       names of every .gfx in the corpus
 *   node extract-ui.js <Window.gfx> [<Window.gfx>...] [--out <dir>] [--no-png]
 *   node extract-ui.js --names <name> [<name>...]   extract loose files (icons)
 *
 * Output (default $FORGELIGHT_DATA\ui):
 *   <Window>.gfx          the container, as packed
 *   <Window>.swf          the decompressed body, re-headered as an FWS
 *   <Window>.strings.txt  printable strings, incl. the image reference list
 *   png/img<hash>.png     every referenced bitmap, decoded
 *   ui-manifest.json      which window references which image, and sizes
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const { readPack, readEntry } = require('./pack');
const { packDir, dataPath } = require('./paths');

const PACK_DIR = packDir();
const MANIFEST = dataPath('manifest.json');
const DEFAULT_OUT = dataPath('ui');
const DDS2PNG = path.join(__dirname, 'dds2png.js');

/** `img` followed by the exporter's 64-bit decimal hash. Nothing else matches. */
const IMAGE_REF = /img[0-9]{1,20}\.dds/g;

// ---------------------------------------------------------------------------
// Containers

/**
 * Decompresses a `.gfx`.
 *
 * Header is 8 bytes: 3-byte signature, version, then the uncompressed length
 * as LE uint32. `CFX` is zlib-compressed, `GFX` is not.
 *
 * The inflated stream is LONGER than the header declares, and that is normal
 * here rather than a parse fault: the packer compressed a buffer padded up to
 * a 2048-byte boundary, so the tail is whatever was left in that buffer. It is
 * not zero-filled, which is why it reads as real data — over all six front-end
 * containers the overshoot runs 195 to 3751 bytes and the inflated length is
 * always an exact multiple of 2048.
 *
 * The declared length is authoritative and was checked as such: the SWF `End`
 * tag (a 0x0000 tag word) sits at exactly `declared - 8` in every file, and no
 * image reference appears past it in any of them. So the body is truncated
 * there and the padding discarded. Trusting the inflated length instead would
 * feed trailing junk to the string scrape.
 *
 * A stream that inflates to LESS than declared is a genuine failure and throws
 * — that direction means the container is truncated or the header is not the
 * shape assumed here, and anything parsed out of it would be noise.
 */
function decompressGfx(buffer, name) {
    const signature = buffer.toString('ascii', 0, 3);
    const version = buffer[3];
    const declared = buffer.readUInt32LE(4);

    let inflated;
    if (signature === 'CFX') inflated = zlib.inflateSync(buffer.subarray(8));
    else if (signature === 'GFX') inflated = buffer.subarray(8);
    else throw new Error(`${name}: not a GFX container (signature '${signature}')`);

    // The declared length counts the 8-byte header; the body excludes it.
    const expected = declared - 8;
    if (inflated.length < expected) {
        throw new Error(
            `${name}: decompressed to ${inflated.length} bytes, header declares ${expected}`
        );
    }

    const body = inflated.subarray(0, expected);

    // Cheap corroboration that `expected` is really the end of the tag stream.
    // Costs nothing and catches a header misread immediately rather than as a
    // puzzling gap in the scraped output.
    const endTag = body.length >= 2 ? body.readUInt16LE(body.length - 2) : -1;
    if (endTag !== 0) {
        console.warn(
            `  ${name}: warning — no SWF End tag at ${expected} (got 0x${(endTag >>> 0).toString(16)})`
        );
    }

    return { body, version, padding: inflated.length - expected };
}

/** Re-heads a decompressed body as a plain uncompressed SWF, for external tools. */
function toSwf(body, version) {
    const header = Buffer.alloc(8);
    header.write('FWS', 0, 'ascii');
    header[3] = version;
    header.writeUInt32LE(body.length + 8, 4);
    return Buffer.concat([header, body]);
}

function printableStrings(body, minLength = 4) {
    const text = body.toString('latin1');
    const found = text.match(new RegExp(`[\\x20-\\x7e]{${minLength},}`, 'g')) || [];
    return [...new Set(found)];
}

function imageRefs(body) {
    const text = body.toString('latin1');
    return [...new Set(text.match(IMAGE_REF) || [])].sort();
}

// ---------------------------------------------------------------------------
// Packs

/** Groups wanted names by pack so each pack is read from disk exactly once. */
function extractNames(manifest, names, write) {
    const byPack = new Map();
    const missing = [];

    for (const name of names) {
        const entry = manifest.files[name];
        if (!entry) {
            missing.push(name);
            continue;
        }
        if (!byPack.has(entry.pack)) byPack.set(entry.pack, []);
        byPack.get(entry.pack).push(name);
    }

    let written = 0;
    for (const [packName, wanted] of byPack) {
        const buffer = fs.readFileSync(path.join(PACK_DIR, packName));
        const { entries } = readPack(buffer);

        const index = new Map();
        for (const entry of entries) index.set(entry.name.toLowerCase(), entry);

        for (const name of wanted) {
            const entry = index.get(name.toLowerCase());
            if (!entry) {
                // The manifest said this pack holds it. If the pack disagrees,
                // the manifest is stale — say so rather than skipping quietly.
                missing.push(`${name} (manifest says ${packName}, not present)`);
                continue;
            }
            write(name, readEntry(buffer, entry));
            written++;
        }
    }

    return { written, missing };
}

// ---------------------------------------------------------------------------

function listGfx(manifest) {
    return Object.keys(manifest.files)
        .filter((n) => n.toLowerCase().endsWith('.gfx'))
        .sort();
}

function parseArgs(argv) {
    const args = { windows: [], loose: [], out: DEFAULT_OUT, png: true, list: false };
    let mode = 'windows';

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--out') args.out = argv[++i];
        else if (arg === '--no-png') args.png = false;
        else if (arg === '--list') args.list = true;
        else if (arg === '--names') mode = 'loose';
        else if (mode === 'loose') args.loose.push(arg);
        else args.windows.push(arg.toLowerCase().endsWith('.gfx') ? arg : `${arg}.gfx`);
    }

    return args;
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));

    if (args.list) {
        for (const name of listGfx(manifest)) console.log(name);
        return;
    }

    if (args.windows.length === 0 && args.loose.length === 0) {
        console.error('usage: node extract-ui.js <Window.gfx>... [--names <file>...] [--out <dir>] [--no-png]');
        console.error('       node extract-ui.js --list');
        process.exit(2);
    }

    const outDir = args.out;
    const pngDir = path.join(outDir, 'png');
    fs.mkdirSync(pngDir, { recursive: true });

    const report = { generated: new Date().toISOString(), windows: {}, images: {}, missing: [] };

    // Pass 1 — containers.
    const containers = new Map();
    if (args.windows.length) {
        const result = extractNames(manifest, args.windows, (name, data) => {
            fs.writeFileSync(path.join(outDir, name), data);
            containers.set(name, data);
        });
        report.missing.push(...result.missing);
    }

    // Pass 2 — decompress, scrape, record.
    const wantedImages = new Set();
    for (const [name, data] of containers) {
        const stem = path.basename(name, '.gfx');
        const { body, version, padding } = decompressGfx(data, name);

        fs.writeFileSync(path.join(outDir, `${stem}.swf`), toSwf(body, version));
        fs.writeFileSync(
            path.join(outDir, `${stem}.strings.txt`),
            printableStrings(body).join('\n') + '\n'
        );

        const refs = imageRefs(body);
        report.windows[stem] = {
            bytes: data.length,
            uncompressed: body.length,
            padding,
            images: refs,
        };
        for (const ref of refs) wantedImages.add(ref);

        console.log(`${stem}: ${data.length} -> ${body.length} bytes (+${padding} pad), ${refs.length} images`);
    }

    // Pass 3 — the bitmaps, plus any loose names asked for by hand.
    const loose = args.loose.filter((n) => !wantedImages.has(n));
    const all = [...wantedImages, ...loose];

    if (all.length) {
        const result = extractNames(manifest, all, (name, data) => {
            fs.writeFileSync(path.join(outDir, name), data);
        });
        report.missing.push(...result.missing);
        console.log(`images: ${result.written} extracted, ${result.missing.length} missing`);
    }

    // Pass 4 — decode. Shelled out one file at a time because dds2png throws on
    // an unsupported format, and one odd surface must not take the batch down.
    if (args.png) {
        let decoded = 0;
        const failed = [];
        for (const name of all) {
            const src = path.join(outDir, name);
            if (!fs.existsSync(src)) continue;
            const dst = path.join(pngDir, `${path.basename(name, path.extname(name))}.png`);
            try {
                execFileSync(process.execPath, [DDS2PNG, src, '--out', dst], { stdio: 'pipe' });
                const png = fs.readFileSync(dst);
                report.images[name] = {
                    width: png.readUInt32BE(16),
                    height: png.readUInt32BE(20),
                };
                decoded++;
            } catch (err) {
                failed.push(name);
            }
        }
        console.log(`png: ${decoded} decoded, ${failed.length} failed`);
        if (failed.length) report.missing.push(...failed.map((n) => `${n} (decode failed)`));
    }

    fs.writeFileSync(
        path.join(outDir, 'ui-manifest.json'),
        JSON.stringify(report, null, 1)
    );

    if (report.missing.length) {
        console.log(`\n${report.missing.length} unresolved:`);
        for (const m of report.missing) console.log(`  ${m}`);
    }
}

if (require.main === module) main();

module.exports = { decompressGfx, imageRefs, printableStrings };
