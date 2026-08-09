#!/usr/bin/env node
'use strict';

/*
 * build-audio-map.js — resolve `audio-map.json` against the decoded corpus and
 * write the flat import list the Unity side reads.
 *
 * The split is the same one the rest of this toolset uses: Node does the
 * resolving, Unity does the importing, and the boundary between them is a
 * generated JSON file that the Editor can read with `JsonUtility` and no extra
 * package.
 *
 * THAT CONSTRAINT SHAPES THE OUTPUT. `JsonUtility` cannot deserialise a
 * dictionary, a nested array, or a top-level array — so the layer structure,
 * which is naturally a list of lists, is flattened into one `clips` array plus
 * a `layerSizes` array that says where the boundaries are. It is less pretty
 * than the obvious shape and it needs no dependency, which for a project whose
 * manifest changes are ask-first is the right trade.
 *
 * Every id is checked. An entry naming an event that does not exist, or an
 * event that resolves to no media, is reported and left out rather than
 * written as an empty sound — a `SoundEvent` asset with no clips plays nothing
 * and looks exactly like a runtime bug.
 *
 * Usage:
 *   node build-audio-map.js [--map <path>] [--out <path>] [--strict]
 */

const fs = require('fs');
const path = require('path');
const { dataPath } = require('./paths');

const AUDIO_DIR = dataPath('audio');
const DEFAULT_MAP = path.join(__dirname, 'audio-map.json');
const CATALOGUE = path.join(AUDIO_DIR, 'audio-catalogue.json');
const EVENTS = path.join(AUDIO_DIR, 'audio-events.json');
const DEFAULT_OUT = path.join(AUDIO_DIR, 'audio-import.json');
const REPORT = path.join(AUDIO_DIR, '_reports', 'audio-map.json');
const WAV_DIR = path.join(AUDIO_DIR, 'wav');

/** Turns `MX_KotK/**\/MX_KotK_Main_Theme_*.wem` into a regular expression. */
function globToRegExp(glob) {
    const escaped = glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\//g, '\u0000')      // placeholder: any number of segments
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/\u0000/g, '(?:.*/)?');

    return new RegExp(`^${escaped}$`, 'i');
}

/**
 * The clips for one map entry, as layers.
 *
 * An `event` keeps the authored layering; `media` is a flat single layer,
 * because a hand-listed set of files carries no structure by definition.
 */
function resolveEntry(entry, eventsByName, media) {
    if (entry.event) {
        const event = eventsByName.get(entry.event);
        if (!event) return { error: `no event '${entry.event}'` };
        if (event.layers.length === 0) return { error: `event '${entry.event}' plays no media` };

        const layers = event.layers.map((layer) =>
            layer.variants.filter((v) => v.file).map((v) => v.file)
        ).filter((l) => l.length > 0);

        if (layers.length === 0) return { error: `event '${entry.event}' resolves to no files` };
        return { layers, source: `event ${entry.event}` };
    }

    if (entry.media) {
        const globs = (Array.isArray(entry.media) ? entry.media : [entry.media]).map(globToRegExp);
        const matched = media.filter((m) => globs.some((g) => g.test(m.file))).map((m) => m.file);

        if (matched.length === 0) return { error: `no media matched ${JSON.stringify(entry.media)}` };
        return { layers: [matched.sort()], source: `media ${matched.length} file(s)` };
    }

    return { error: 'entry has neither `event` nor `media`' };
}

/** `Weapons/SFX/Weapons/WPN_AK47_SHOOT_01_ABC.wem` -> the decoded `.wav` beside it. */
function toWavPath(wemPath) {
    return wemPath.replace(/\.wem$/i, '.wav');
}

function main() {
    const argv = process.argv.slice(2);
    const args = { map: DEFAULT_MAP, out: DEFAULT_OUT, strict: false };

    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--map') args.map = argv[++i];
        else if (a === '--out') args.out = argv[++i];
        else if (a === '--strict') args.strict = true;
    }

    for (const required of [args.map, CATALOGUE, EVENTS]) {
        if (!fs.existsSync(required)) {
            console.error(`missing ${required}`);
            console.error('run: extract-audio.js -> extract-wem.js -> bnk-events.js');
            process.exit(2);
        }
    }

    const map = JSON.parse(fs.readFileSync(args.map, 'utf8'));
    const catalogue = JSON.parse(fs.readFileSync(CATALOGUE, 'utf8'));
    const events = JSON.parse(fs.readFileSync(EVENTS, 'utf8'));

    const eventsByName = new Map(events.events.filter((e) => e.name).map((e) => [e.name, e]));

    const sounds = [];
    const problems = [];
    const usedClips = new Set();
    const byCategory = {};

    for (const entry of map.sounds) {
        if (!entry.id) continue;

        const category = map.categories[entry.category];
        if (!category) {
            problems.push({ id: entry.id, problem: `unknown category '${entry.category}'` });
            continue;
        }

        const resolved = resolveEntry(entry, eventsByName, catalogue.media);
        if (resolved.error) {
            problems.push({ id: entry.id, problem: resolved.error });
            continue;
        }

        const clips = [];
        const layerSizes = [];
        let missing = 0;

        for (const layer of resolved.layers) {
            let kept = 0;
            for (const wem of layer) {
                const wav = toWavPath(wem);

                // The decode ran over the whole corpus, so an absent .wav means
                // this media was one of the five plugin blobs that has no PCM
                // at all — worth reporting, not worth failing the entry for.
                if (!fs.existsSync(path.join(WAV_DIR, wav))) {
                    missing++;
                    continue;
                }

                clips.push(wav);
                usedClips.add(wav);
                kept++;
            }
            if (kept > 0) layerSizes.push(kept);
        }

        if (clips.length === 0) {
            problems.push({ id: entry.id, problem: `${resolved.source} — no decoded .wav on disk` });
            continue;
        }
        if (missing > 0) problems.push({ id: entry.id, problem: `${missing} clip(s) had no decoded .wav`, warning: true });

        const distance = entry.distance || [1, 60];
        const pitch = entry.pitch || [1, 1];

        sounds.push({
            id: entry.id,
            category: entry.category,
            folder: category.folder,
            bus: entry.bus || 'sfx',
            spatial: entry.spatial === undefined ? 1 : entry.spatial,
            volume: entry.volume === undefined ? 1 : entry.volume,
            pitchMin: pitch[0],
            pitchMax: pitch[1],
            minDistance: distance[0],
            maxDistance: distance[1],
            loop: !!entry.loop,
            cooldown: entry.cooldown || 0,
            compression: category.compression,
            quality: category.quality,
            loadType: category.loadType,
            forceMono: !!category.forceMono,
            // Layer boundaries into `clips`. See the JsonUtility note above.
            layerSizes,
            clips,
        });

        byCategory[entry.category] = (byCategory[entry.category] || 0) + 1;
    }

    // --- size, because this decides whether the Unity project stays workable --
    let bytes = 0;
    for (const clip of usedClips) {
        try {
            bytes += fs.statSync(path.join(WAV_DIR, clip)).size;
        } catch { /* counted as missing above */ }
    }

    const errors = problems.filter((p) => !p.warning);

    console.log(`map            : ${path.resolve(args.map)}`);
    console.log(`entries        : ${map.sounds.length}`);
    console.log(`resolved       : ${sounds.length}`);
    console.log(`problems       : ${errors.length} error(s), ${problems.length - errors.length} warning(s)`);
    console.log(`distinct clips : ${usedClips.size}`);
    console.log(`import size    : ${(bytes / 1048576).toFixed(1)} MB of 16-bit WAV`);
    console.log();
    console.log('by category:');
    for (const [cat, n] of Object.entries(byCategory).sort((a, b) => b[1] - a[1])) {
        console.log(`  ${cat.padEnd(10)} ${String(n).padStart(4)} sound(s)`);
    }

    if (problems.length) {
        console.log();
        for (const p of problems) console.log(`  ${p.warning ? 'WARN ' : 'ERROR'} ${p.id}: ${p.problem}`);
    }

    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(
        args.out,
        JSON.stringify(
            {
                generated: new Date().toISOString(),
                wavRoot: WAV_DIR,
                buses: map.buses,
                soundCount: sounds.length,
                clipCount: usedClips.size,
                sounds,
            },
            null,
            1
        )
    );

    fs.mkdirSync(path.dirname(REPORT), { recursive: true });
    fs.writeFileSync(
        REPORT,
        JSON.stringify(
            {
                generated: new Date().toISOString(),
                entries: map.sounds.length,
                resolved: sounds.length,
                errors: errors.length,
                warnings: problems.length - errors.length,
                distinctClips: usedClips.size,
                importBytes: bytes,
                byCategory,
                problems,
            },
            null,
            2
        )
    );

    console.log(`\nimport list -> ${path.resolve(args.out)}`);
    console.log(`report      -> ${REPORT}`);

    if (args.strict && errors.length) process.exit(1);
}

main();
