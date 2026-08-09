#!/usr/bin/env node
'use strict';

/*
 * extract-audio.js — pull the Wwise soundbanks out of the .pack archives.
 *
 * H1Z1's audio is Wwise, and every byte of it lives inside the asset packs
 * rather than beside the game's own `Resources/Audio/pc9/SoundBanks/`, which
 * ships EMPTY. The only thing in that folder is `SoundbanksInfo.xml`, and that
 * file is worth more than it looks: it carries the original authored filename
 * for all 9,203 media files ("SFX\Weapons\M9\WEAP_M9_Fire_01.wav"), which is
 * the difference between a corpus of numbered blobs and one you can search.
 *
 * Read-only against the game directory. Writes to `$FORGELIGHT_DATA\audio\`.
 *
 * Usage:
 *   node extract-audio.js                       all PC banks
 *   node extract-audio.js Weapons Player        named banks (extension optional)
 *   node extract-audio.js --platform ps4        pick a different platform
 *   node extract-audio.js --list                report what is there, extract nothing
 */

const fs = require('fs');
const path = require('path');
const { readPack, readEntry, formatBytes } = require('./pack');
const { gamePath, packDir, dataPath } = require('./paths');

const PACK_DIR = packDir();
const MANIFEST = dataPath('manifest.json');
const SOUNDBANKS_INFO = gamePath('Resources', 'Audio', 'pc9', 'SoundbanksInfo.xml');
const DEFAULT_OUT = dataPath('audio');

/** Wwise bank magic. A pack entry that is not this has been mis-resolved. */
const BKHD = 'BKHD';

function parseArgs(argv) {
    const args = { names: [], platform: 'pc', out: DEFAULT_OUT, list: false };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--out') args.out = argv[++i];
        else if (arg === '--platform') args.platform = argv[++i].toLowerCase();
        else if (arg === '--list') args.list = true;
        else args.names.push(arg.replace(/\.bnk(_\w+)?$/i, '').toLowerCase());
    }

    return args;
}

/**
 * Every bank the manifest knows about for one platform, newest-manifest order.
 *
 * The packs suffix by platform (`.bnk_pc`, `.bnk_ps4`, `.bnk_xb1`) and the three
 * sets are NOT the same size — Xbox ships only three banks. Filtering by suffix
 * rather than by name is what keeps a PS4 bank from being written over a PC one
 * that happens to share a short name.
 */
function findBanks(manifest, platform) {
    const suffix = `.bnk_${platform}`;
    const found = [];

    for (const [name, entry] of Object.entries(manifest.files)) {
        if (!name.toLowerCase().endsWith(suffix)) continue;
        found.push({
            name,
            short: name.slice(0, -suffix.length),
            pack: entry.pack,
            offset: entry.offset,
            size: entry.size,
            crc32: entry.crc32,
        });
    }

    return found.sort((a, b) => a.short.localeCompare(b.short));
}

function main() {
    const args = parseArgs(process.argv.slice(2));

    if (!fs.existsSync(MANIFEST)) {
        console.error(`manifest not found: ${MANIFEST}\nrun build-manifest.js first`);
        process.exit(2);
    }

    const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    let banks = findBanks(manifest, args.platform);

    if (banks.length === 0) {
        console.error(`no .bnk_${args.platform} entries in the manifest`);
        process.exit(1);
    }

    if (args.names.length > 0) {
        const wanted = new Set(args.names);
        banks = banks.filter((b) => wanted.has(b.short.toLowerCase()));
        if (banks.length === 0) {
            console.error(`no bank matched: ${args.names.join(', ')}`);
            process.exit(1);
        }
    }

    const total = banks.reduce((sum, b) => sum + b.size, 0);
    console.log(`platform    : ${args.platform}`);
    console.log(`banks       : ${banks.length}`);
    console.log(`total       : ${formatBytes(total)}`);
    console.log();

    for (const b of banks) {
        console.log(`  ${formatBytes(b.size).padStart(10)}  ${b.short.padEnd(20)} ${b.pack}`);
    }

    if (args.list) return;

    const bankDir = path.join(args.out, 'banks');
    fs.mkdirSync(bankDir, { recursive: true });

    // Group by pack so a 100 MB pack is read once even when it holds two banks.
    const byPack = new Map();
    for (const b of banks) {
        if (!byPack.has(b.pack)) byPack.set(b.pack, []);
        byPack.get(b.pack).push(b);
    }

    console.log();
    let written = 0;

    for (const [packName, wanted] of byPack) {
        const packPath = path.join(PACK_DIR, packName);
        const buffer = fs.readFileSync(packPath);
        const { entries } = readPack(buffer);

        for (const b of wanted) {
            const entry = entries.find((e) => e.name === b.name);
            if (!entry) throw new Error(`'${b.name}' is in the manifest but not in ${packName}`);

            const bytes = readEntry(buffer, entry);

            if (bytes.length !== entry.length) {
                throw new Error(`'${b.name}': expected ${entry.length} bytes, sliced ${bytes.length}`);
            }

            // A bank that does not start BKHD has been resolved to the wrong
            // bytes, and every downstream parse would fail somewhere less
            // obvious than here.
            const magic = bytes.toString('ascii', 0, 4);
            if (magic !== BKHD) {
                throw new Error(`'${b.name}': magic is '${magic}', expected '${BKHD}'`);
            }

            const target = path.join(bankDir, `${b.short}.bnk`);
            fs.writeFileSync(target, bytes);
            console.log(`${formatBytes(entry.length).padStart(10)}  ${b.short}.bnk`);
            written++;
        }
    }

    // The name table is the whole reason this corpus is usable, so it travels
    // with the banks rather than being read out of the game folder later.
    if (fs.existsSync(SOUNDBANKS_INFO)) {
        const target = path.join(args.out, 'SoundbanksInfo.xml');
        fs.copyFileSync(SOUNDBANKS_INFO, target);
        console.log(`${formatBytes(fs.statSync(target).size).padStart(10)}  SoundbanksInfo.xml`);
    } else {
        console.warn(`\nWARNING: ${SOUNDBANKS_INFO} is missing — media will have no names.`);
    }

    console.log(`\n${written} bank(s) -> ${path.resolve(bankDir)}`);
}

main();
