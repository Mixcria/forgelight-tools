#!/usr/bin/env node
'use strict';

/*
 * bnk-events.js — resolve every named Wwise event to the media it actually
 * plays, and write `audio-events.json`.
 *
 * `Main.bnk` holds the entire hierarchy for the game — 885 events, 1,099
 * actions, 10,099 sounds, 1,186 random containers — while every other bank is
 * pure media. So one bank answers "what does UI_KotK_Select play", and
 * SoundbanksInfo.xml supplies the 966 event names that the bank itself only
 * knows as hashes.
 *
 * The output is the input to the Unity importer. Nothing downstream re-parses a
 * bank, and nothing downstream guesses which file a sound is: the graph says.
 *
 * A CROSS-CHECK, NOT A LEAP OF FAITH. The event names and the media names come
 * from the same authoring project, so they mostly agree by construction —
 * `UI_KotK_Select` plays `UI_KotK_Select_C07C1B25.wem`. That agreement is
 * measured and reported rather than assumed, because it is the one thing that
 * can independently corroborate the child-list scan: if the scan were picking
 * up wrong lists, the name agreement would collapse.
 *
 * Usage:
 *   node bnk-events.js [--bank Main] [--out <path>] [--print <pattern>]
 */

const fs = require('fs');
const path = require('path');

const { readBank } = require('./wwise');
const { readHierarchy, buildTree, treeMedia, flattenLayers, branchLabels, hashName } = require('./wwise-hirc');
const { dataPath } = require('./paths');

const AUDIO_DIR = dataPath('audio');
const BANK_DIR = path.join(AUDIO_DIR, 'banks');
const CATALOGUE = path.join(AUDIO_DIR, 'audio-catalogue.json');
const DEFAULT_OUT = path.join(AUDIO_DIR, 'audio-events.json');
const REPORT = path.join(AUDIO_DIR, '_reports', 'event-graph.json');

/**
 * Candidate names for the hashes the banks do not spell out.
 *
 * Buses, switch groups and switch values are stored as FNV hashes with no
 * string table, so the only way back to a name is to hash a guess and see if it
 * lands. A hit is exact — a 32-bit hash collision on a plausible English word
 * is not something to worry about at this scale — so this either recovers a
 * name or reports it as unknown, and never invents one.
 */
function candidateNames(events) {
    const names = new Set();

    const add = (s) => {
        if (s && /^[\w ]{2,48}$/.test(s)) names.add(s);
    };

    // Wwise's own defaults and the buses a game of this shape would have.
    for (const n of [
        'Master Audio Bus', 'Master Secondary Bus', 'Master', 'SFX', 'Music', 'Voice', 'VO',
        'Ambience', 'Ambient', 'Weapons', 'Weapon', 'Player', 'Footsteps', 'Foley', 'UI',
        'Vehicles', 'Vehicle', 'Zombies', 'Zombie', 'Animals', 'Explosions', 'Squibs',
        'Environment', 'Interface', 'Menu', 'Dialogue', 'Reverb', 'Cinematic', 'Stingers',
    ]) add(n);

    // Surfaces, gaits and stances, which the footstep events enumerate.
    for (const n of [
        'Concrete', 'Dirt', 'Grass', 'Gravel', 'Metal', 'Metal_Grate', 'Metal_Hollow',
        'Water', 'Wood', 'Chain_Link', 'Barbed_Wire', 'Sand', 'Snow', 'Mud', 'Carpet',
        'Walk', 'Run', 'Sprint', 'Jump', 'Land', 'Crouch', 'Prone', 'Stand',
        'Surface', 'Surface_Type', 'SurfaceType', 'Material', 'Movement', 'Gait', 'Stance',
        'Interior', 'Exterior', 'Inside', 'Outside', 'Indoor', 'Outdoor',
        'Day', 'Night', 'Dawn', 'Dusk', 'Weather', 'Rain', 'Wind',
        'First_Person', 'Third_Person', 'Near', 'Far', 'Distance',
        'Male', 'Female', 'Player_Health', 'Health', 'Stamina',
    ]) add(n);

    // Anything an event name is built out of. `Play_Walk_Concrete` names a
    // switch value in every segment, so the segments are the wordlist.
    for (const e of events) {
        add(e.name);
        const stripped = e.name.replace(/^(Play|Stop|Start|Set)_/i, '');
        add(stripped);
        for (const part of e.name.split('_')) add(part);
        // Two- and three-word runs, which is the shape of most switch values.
        const parts = e.name.split('_');
        for (let i = 0; i < parts.length; i++) {
            add(parts.slice(i, i + 2).join('_'));
            add(parts.slice(i, i + 3).join('_'));
        }
    }

    return names;
}

/** Reverse a set of hashes through a candidate wordlist. */
function recoverNames(hashes, candidates) {
    const byHash = new Map();
    for (const name of candidates) byHash.set(hashName(name), name);

    const recovered = new Map();
    for (const h of hashes) {
        const name = byHash.get(h);
        if (name) recovered.set(h, name);
    }

    return recovered;
}

/**
 * Does an event's name look like the media it resolves to?
 *
 * Compared on lowercased alphanumerics with the trailing Wwise content hash
 * removed, so `UI_KotK_Select` vs `UI_KotK_Select_C07C1B25.wem` counts as a
 * match and `Play_M4_Reload_Start` vs `WEAP_M4_Reload_Start_02.wav` counts as a
 * partial. Partial is the honest answer for most of the corpus: the events are
 * named for the game action and the media for the recording.
 */
function nameAgreement(eventName, mediaNames) {
    if (mediaNames.length === 0) return 'none';

    const norm = (s) =>
        s
            .replace(/\.(wav|wem)$/i, '')
            .replace(/_[0-9A-F]{8}$/i, '')
            .replace(/^.*[\\/]/, '')
            .toLowerCase();

    const event = norm(eventName).replace(/^(play|stop|start|set)_/, '');
    const eventParts = event.split(/[_\W]+/).filter((s) => s.length > 2);
    if (eventParts.length === 0) return 'weak';

    let best = 0;
    for (const m of mediaNames) {
        const media = norm(m);
        let hits = 0;
        for (const part of eventParts) if (media.includes(part)) hits++;
        best = Math.max(best, hits / eventParts.length);
    }

    if (best >= 0.99) return 'exact';
    if (best >= 0.5) return 'partial';
    return 'weak';
}

function main() {
    const argv = process.argv.slice(2);
    const args = { bank: 'Main', out: DEFAULT_OUT, print: null };

    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--bank') args.bank = argv[++i];
        else if (a === '--out') args.out = argv[++i];
        else if (a === '--print') args.print = new RegExp(argv[++i], 'i');
    }

    if (!fs.existsSync(CATALOGUE)) {
        console.error(`no ${CATALOGUE} — run extract-wem.js first`);
        process.exit(2);
    }

    const catalogue = JSON.parse(fs.readFileSync(CATALOGUE, 'utf8'));
    const mediaById = new Map(catalogue.media.map((m) => [m.id, m]));
    const eventNames = new Map(catalogue.events.map((e) => [e.id, e.name]));

    const bankPath = path.join(BANK_DIR, `${args.bank}.bnk`);
    const buffer = fs.readFileSync(bankPath);
    const bank = readBank(buffer);
    const graph = readHierarchy(buffer, bank, new Set(mediaById.keys()));

    if (!graph) {
        console.error(`${args.bank}.bnk has no HIRC — the hierarchy lives in Main.bnk`);
        process.exit(1);
    }

    const s = graph.stats;
    console.log(`bank            : ${args.bank}`);
    console.log(`objects         : ${s.objects}`);
    console.log(`events          : ${s.eventsParsed} parsed, ${s.eventsFailed} failed`);
    console.log(`actions         : ${s.actionsResolved} resolve, ${s.actionsUnresolved} do not (state/switch groups)`);
    console.log(`sounds          : ${s.soundsWithMedia} have media, ${s.soundsWithoutMedia} are source plugins`);
    console.log(`containers      : ${s.containersWithChildren} with children, ${s.containersEmpty} empty, ${s.containersAmbiguous} ambiguous`);
    console.log(`parent check    : ${s.nodesWithOneParent} one parent, ${s.nodesWithNoParent} none, ${s.nodesWithSeveralParents} several`);

    if (s.nodesWithSeveralParents > 0) {
        console.warn('\nWARNING: a node with several parents means the child scan picked up a spurious list.');
    }

    // --- resolve every event -------------------------------------------------
    const resolved = [];
    const agreement = { exact: 0, partial: 0, weak: 0, none: 0 };
    let withMedia = 0;
    let stopOnly = 0;
    let silenceOnly = 0;

    /** A media id, described for the importer. Unknown ids are reported, not dropped. */
    const describe = (id) => {
        const m = mediaById.get(id);
        return m
            ? { id: m.id, file: m.file, name: m.name, duration: m.duration, channels: m.channels, sampleRate: m.sampleRate }
            : { id, file: null, name: null, unresolved: true };
    };

    for (const [eventId, actionIds] of graph.events) {
        const name = eventNames.get(eventId) || null;

        const actions = [];
        const layers = [];
        const mediaIds = [];
        let plugins = 0;

        for (const actionId of actionIds) {
            const action = graph.actions.get(actionId);
            if (!action) continue;

            const targetObject = graph.byId.get(action.target);
            const entry = {
                kind: action.kind,
                target: action.target,
                targetType: targetObject ? targetObject.typeName : null,
            };

            if (action.kind === 'Play' && targetObject) {
                const tree = buildTree(graph, action.target);
                const ids = treeMedia(tree);

                entry.combine = tree ? tree.kind : null;
                entry.mediaCount = ids.length;

                const branches = branchLabels(tree, (id) => {
                    const m = mediaById.get(id);
                    return m ? m.file : null;
                });
                if (branches) entry.branches = branches;

                mediaIds.push(...ids);
                for (const layer of flattenLayers(tree)) {
                    layers.push({
                        choice: layer.choice || 'single',
                        variants: layer.variants.map(describe),
                    });
                }

                // A Play action reaching only source plugins is a deliberate
                // silence, not a resolution failure. `Play_Loading_Music` is one.
                if (ids.length === 0) plugins++;
            }

            actions.push(entry);
        }

        const media = [...new Set(mediaIds)].map(describe);
        if (media.length) withMedia++;
        else if (actions.every((a) => a.kind !== 'Play')) stopOnly++;
        else if (plugins > 0) silenceOnly++;

        const agree = name ? nameAgreement(name, media.map((m) => m.name || m.file || '')) : 'none';
        agreement[agree]++;

        resolved.push({
            id: eventId,
            name,
            actions,
            plays: actions.filter((a) => a.kind === 'Play').length,
            stops: actions.filter((a) => a.kind === 'Stop').length,
            // One entry per simultaneous layer, each holding the takes that layer
            // chooses between. See `flattenLayers` for why this is not one list.
            layers,
            mediaCount: media.length,
            totalSeconds: Number(media.reduce((t, m) => t + (m.duration || 0), 0).toFixed(3)),
            nameAgreement: agree,
            media,
        });
    }

    resolved.sort((a, b) => String(a.name).localeCompare(String(b.name)));

    console.log();
    console.log(`resolved        : ${withMedia} / ${resolved.length} events reach at least one media file`);
    console.log(`                  ${stopOnly} stop only, ${silenceOnly} play a source plugin (Wwise Silence)`);
    console.log(`name agreement  : ${agreement.exact} exact, ${agreement.partial} partial, ${agreement.weak} weak, ${agreement.none} none`);

    // --- recover the names the bank only hashes -------------------------------
    const busIds = graph.objects.filter((o) => o.type === 8 || o.type === 20).map((o) => o.id);
    const candidates = candidateNames(catalogue.events);
    const busNames = recoverNames(busIds, candidates);

    console.log(`buses           : ${busNames.size} / ${busIds.length} names recovered from ${candidates.size} candidates`);
    for (const [id, name] of busNames) console.log(`  ${String(id).padStart(11)}  ${name}`);

    if (args.print) {
        console.log();
        for (const e of resolved.filter((x) => x.name && args.print.test(x.name))) {
            console.log(`${e.name}  (${e.layers.length} layer(s), ${e.mediaCount} media, ${e.totalSeconds}s, ${e.nameAgreement})`);
            for (const a of e.actions) {
                if (a.branches) console.log(`  branches: ${a.branches.map((b) => `${b.index}=${b.label}(${b.mediaCount})`).join('  ')}`);
            }
            for (const layer of e.layers) {
                console.log(`  layer [${layer.choice}] ${layer.variants.length} variant(s)`);
                for (const m of layer.variants.slice(0, 6)) console.log(`      ${m.duration ?? '?'}s  ${m.file || `(unresolved ${m.id})`}`);
                if (layer.variants.length > 6) console.log(`      ... and ${layer.variants.length - 6} more`);
            }
        }
    }

    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(
        args.out,
        JSON.stringify(
            {
                generated: new Date().toISOString(),
                bank: args.bank,
                eventCount: resolved.length,
                eventsWithMedia: withMedia,
                nameAgreement: agreement,
                buses: [...busNames].map(([id, name]) => ({ id, name })),
                events: resolved,
            },
            null,
            1
        )
    );

    fs.mkdirSync(path.dirname(REPORT), { recursive: true });
    fs.writeFileSync(REPORT, JSON.stringify({ generated: new Date().toISOString(), bank: args.bank, stats: s, agreement, eventsWithMedia: withMedia }, null, 2));

    console.log(`\nevents  -> ${args.out}`);
    console.log(`report  -> ${REPORT}`);
}

main();
