#!/usr/bin/env node
'use strict';

/*
 * extract-wem.js — pull the media out of the extracted soundbanks and give it
 * back its authored names.
 *
 * A Wwise bank stores media as numbered blobs: DIDX says id/offset/size and
 * DATA holds the bytes. The ids are FNV hashes and carry no meaning, so a raw
 * extract is 4,608 files called `91775537.wem` and the corpus is unusable.
 *
 * `SoundbanksInfo.xml` is the key. It ships in the game folder — the ONLY
 * thing in `Resources/Audio/pc9/`, whose `SoundBanks/` directory is empty —
 * and it names every one of those ids with the path the sound designer
 * authored it under:
 *
 *   Id 6402436 -> UI\UI_KotK_Confirmation_Window.wav
 *   Id 789901  -> Squibs\SQUIB_ARROW_GLASS_05.wav
 *
 * All 4,608 ids resolve, which is checked rather than hoped for: this reports
 * the unnamed count and the layout mirrors the authored tree, so
 * `wem/Weapons/SFX/Weapons/AK47/` is a directory rather than a search.
 *
 * Also writes `audio-catalogue.json` — one record per media file with its bank,
 * id, name, codec, channels, rate and duration. That file is what the Unity
 * importer reads; nothing downstream re-parses a bank.
 *
 * Usage:
 *   node extract-wem.js                      every bank in audio/banks
 *   node extract-wem.js Weapons Player       named banks only
 *   node extract-wem.js --catalogue-only     rebuild the index, write no media
 */

const fs = require('fs');
const path = require('path');
const { readBank, readMediaFormat } = require('./wwise');
const { blockGeometry } = require('./wem2wav');
const { dataPath } = require('./paths');

const AUDIO_DIR = dataPath('audio');
const BANK_DIR = path.join(AUDIO_DIR, 'banks');
const WEM_DIR = path.join(AUDIO_DIR, 'wem');
const INFO = path.join(AUDIO_DIR, 'SoundbanksInfo.xml');
const CATALOGUE = path.join(AUDIO_DIR, 'audio-catalogue.json');

/**
 * Reads the id -> authored-name map out of SoundbanksInfo.xml.
 *
 * Regex rather than an XML parser on purpose: the file is 1.8 MB of a fixed
 * generated shape with no attributes we care about beyond these two, and this
 * keeps the toolset dependency-free like every other converter here. It counts
 * what it matched so a shape change shows up as a coverage drop rather than as
 * silently unnamed media.
 */
function readSoundbanksInfo(xmlPath) {
    const xml = fs.readFileSync(xmlPath, 'utf8');

    const files = new Map();
    const fileRe = /<File Id="(\d+)"[^>]*>\s*<ShortName>([^<]*)<\/ShortName>\s*<Path>([^<]*)<\/Path>\s*<\/File>/g;
    let m;
    while ((m = fileRe.exec(xml))) {
        const id = Number(m[1]);
        // A media file included in one bank is listed as excluded in Main, so
        // the same id appears twice with identical names. First wins.
        if (!files.has(id)) files.set(id, { shortName: m[2], path: m[3] });
    }

    const events = [];
    const eventRe = /<Event Id="(\d+)" Name="([^"]+)"\s*\/>/g;
    while ((m = eventRe.exec(xml))) events.push({ id: Number(m[1]), name: m[2] });

    const banks = [];
    const bankRe = /<SoundBank Id="(\d+)"[^>]*>\s*<ShortName>([^<]*)<\/ShortName>/g;
    while ((m = bankRe.exec(xml))) banks.push({ id: Number(m[1]), name: m[2] });

    return { files, events, banks };
}

/**
 * Turns an authored path into a safe relative path under the output tree.
 *
 * The source uses Windows separators and its own `SFX\` / `Music\` roots; both
 * are kept, because that grouping is the sound designer's own taxonomy and it
 * is more useful than anything we would invent. Only characters that cannot
 * exist in a filename are replaced.
 */
function safeRelativePath(authored, id) {
    if (!authored) return `_unnamed/${id}.wem`;

    const cleaned = authored
        .replace(/\\/g, '/')
        .replace(/[<>:"|?*\x00-\x1f]/g, '_')
        .replace(/\/+/g, '/')
        .replace(/^\/+/, '');

    // The authored path already ends `.wem`; guard the case where it does not.
    return cleaned.toLowerCase().endsWith('.wem') ? cleaned : `${cleaned}.wem`;
}

function main() {
    const argv = process.argv.slice(2);
    const args = { names: [], catalogueOnly: false };

    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--catalogue-only') args.catalogueOnly = true;
        else args.names.push(a.replace(/\.bnk$/i, '').toLowerCase());
    }

    if (!fs.existsSync(BANK_DIR)) {
        console.error(`no banks at ${BANK_DIR} — run extract-audio.js first`);
        process.exit(2);
    }
    if (!fs.existsSync(INFO)) {
        console.error(`no ${INFO} — run extract-audio.js first`);
        process.exit(2);
    }

    const info = readSoundbanksInfo(INFO);
    console.log(`name table  : ${info.files.size} media, ${info.events.length} events, ${info.banks.length} banks`);

    let bankFiles = fs.readdirSync(BANK_DIR).filter((f) => f.toLowerCase().endsWith('.bnk')).sort();
    if (args.names.length) {
        const wanted = new Set(args.names);
        bankFiles = bankFiles.filter((f) => wanted.has(path.basename(f, '.bnk').toLowerCase()));
    }

    const catalogue = [];
    const codecCounts = {};
    let written = 0;
    let unnamed = 0;
    let bytes = 0;
    let seconds = 0;

    for (const bankFile of bankFiles) {
        const bankName = path.basename(bankFile, '.bnk');
        const buffer = fs.readFileSync(path.join(BANK_DIR, bankFile));
        const bank = readBank(buffer);

        if (bank.media.length === 0) {
            console.log(`  ${bankName.padEnd(20)} no media`);
            continue;
        }

        for (const media of bank.media) {
            const blob = buffer.subarray(media.dataOffset, media.dataOffset + media.size);
            const fmt = readMediaFormat(blob);
            codecCounts[fmt.codec] = (codecCounts[fmt.codec] || 0) + 1;

            const named = info.files.get(media.id);
            if (!named) unnamed++;

            const rel = path.posix.join(bankName, safeRelativePath(named && named.path, media.id));

            // Duration is only meaningful for the formats we can decode; the
            // REV engine models and the stray float blob have no frame count.
            //
            // The frame count comes from `wem2wav.js`'s own geometry rather
            // than being recomputed here. Doing it twice is how the catalogue
            // came to disagree with the decoded files by 1/65 — the block
            // header sample — which is small enough to look like rounding and
            // is not.
            let frames = null;
            let duration = null;
            if (fmt.kind === 'ima') {
                const geom = blockGeometry(fmt);
                frames = Math.floor(fmt.data.length / fmt.blockAlign) * geom.samplesPerBlock;
                duration = frames / fmt.sampleRate;
            } else if (fmt.kind === 'pcm') {
                frames = Math.floor(fmt.data.length / (2 * fmt.channels));
                duration = frames / fmt.sampleRate;
            }
            if (duration) seconds += duration;

            catalogue.push({
                id: media.id,
                bank: bankName,
                file: rel,
                name: named ? named.shortName : null,
                source: named ? named.path : null,
                kind: fmt.kind,
                codec: fmt.codec,
                channels: fmt.channels || null,
                sampleRate: fmt.sampleRate || null,
                size: media.size,
                frames,
                duration: duration === null ? null : Number(duration.toFixed(4)),
            });

            if (!args.catalogueOnly) {
                const target = path.join(WEM_DIR, rel);
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.writeFileSync(target, blob);
                written++;
                bytes += blob.length;
            }
        }

        console.log(`  ${bankName.padEnd(20)} ${String(bank.media.length).padStart(5)} media`);
    }

    catalogue.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

    fs.mkdirSync(path.dirname(CATALOGUE), { recursive: true });
    fs.writeFileSync(
        CATALOGUE,
        JSON.stringify(
            {
                generated: new Date().toISOString(),
                banks: bankFiles.map((f) => path.basename(f, '.bnk')),
                mediaCount: catalogue.length,
                unnamed,
                codecs: codecCounts,
                totalSeconds: Number(seconds.toFixed(1)),
                events: info.events.sort((a, b) => a.name.localeCompare(b.name)),
                media: catalogue,
            },
            null,
            1
        )
    );

    console.log();
    console.log(`media       : ${catalogue.length}`);
    console.log(`unnamed     : ${unnamed}`);
    console.log(`codecs      : ${JSON.stringify(codecCounts)}`);
    console.log(`duration    : ${(seconds / 60).toFixed(1)} min`);
    if (!args.catalogueOnly) console.log(`written     : ${written} files, ${(bytes / 1048576).toFixed(1)} MB -> ${WEM_DIR}`);
    console.log(`catalogue   -> ${CATALOGUE}`);

    if (unnamed > 0) {
        console.warn(`\nWARNING: ${unnamed} media have no entry in SoundbanksInfo.xml and landed in _unnamed/.`);
    }
}

main();
