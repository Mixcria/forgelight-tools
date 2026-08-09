'use strict';

/*
 * The HIRC object walk — the version-fragile half of the bank format, kept
 * separate from `wwise.js` for exactly that reason.
 *
 * The object TABLE is stable and exact: a u32 count, then per object a u8 type,
 * a u32 payload size and a u32 id. Main.bnk's 14,535 objects consume the
 * section to the byte, which is the check that it is being stepped correctly —
 * a wrong stride would desynchronise and run off the end within a few objects.
 *
 * The object PAYLOADS are not stable across Wwise versions, and only the parts
 * that can be independently validated are read here:
 *
 *   Event      u32 action count, then that many action ids.
 *              885 of 885 parse and every id resolves to an Action.
 *   Action     u16 action type, u32 target id.
 *              1,089 of 1,099 targets resolve; the 10 that do not are state and
 *              switch actions, whose "target" is a group rather than an object.
 *   Sound      AkBankSourceData at the front: u32 plugin, u8 stream type,
 *              u32 source id. 10,044 of 10,099 source ids are real media; the
 *              55 that are not are source-PLUGIN sounds (tone and silence
 *              generators), which have no media by definition.
 *
 * CHILDREN ARE FOUND BY SCANNING, NOT BY WALKING. A container's child list sits
 * behind NodeBaseParams, whose positioning, aux and state blocks are precisely
 * the part that moved between Wwise versions — so walking it means guessing,
 * and a guess that lands one byte out yields a plausible list of wrong ids.
 * Instead every offset in the payload is tested for "a count followed by that
 * many ids that all exist in this bank", which is version-independent.
 *
 * The scan is only worth trusting because it can be checked globally, and it
 * checks out: of 10,099 Sounds, 9,964 get exactly ONE parent and NONE get two.
 * A scan finding spurious lists would show up immediately as sounds owned by
 * several containers. All 99 MusicTracks resolve the same way.
 *
 * The false-positive arithmetic supports it: ids are 32-bit hashes and this
 * bank holds 14,535 of them, so a random word is an id with probability 3.4e-6.
 * Switch containers are the one type that always offers several candidates —
 * they carry a switch-to-node map as well as a child list — and the first
 * offset is the child list, which the zero double-parents result confirms.
 */

/** Object types, Wwise 113. Only the ones this file acts on are named. */
const OBJECT_TYPES = {
    1: 'State',
    2: 'Sound',
    3: 'Action',
    4: 'Event',
    5: 'RandomSequenceContainer',
    6: 'SwitchContainer',
    7: 'ActorMixer',
    8: 'Bus',
    9: 'LayerContainer',
    10: 'MusicSegment',
    11: 'MusicTrack',
    12: 'MusicSwitchContainer',
    13: 'MusicRandomSequenceContainer',
    14: 'Attenuation',
    15: 'DialogueEvent',
    16: 'FeedbackBus',
    17: 'FeedbackNode',
    18: 'FxCustom',
    19: 'FxShareSet',
    20: 'AuxBus',
    21: 'LFO',
    22: 'Envelope',
    23: 'AudioDevice',
};

/** Containers whose children are audio nodes. Music containers included. */
const CONTAINER_TYPES = new Set([5, 6, 7, 9, 10, 12, 13]);

/**
 * The high byte of `ulActionType`. Only Play and Stop drive anything here; the
 * rest are named so an event that does nothing audible is legible rather than
 * silently empty.
 */
const ACTION_KINDS = {
    0x01: 'Stop',
    0x02: 'Pause',
    0x03: 'Resume',
    0x04: 'Play',
    0x05: 'Trigger',
    0x06: 'Mute',
    0x07: 'Unmute',
    0x08: 'SetVolume',
    0x09: 'ResetVolume',
    0x0a: 'SetPitch',
    0x0c: 'SetLpf',
    0x12: 'SetState',
    0x13: 'SetGameParameter',
    0x19: 'SetSwitch',
    0x1a: 'BypassFx',
    0x1c: 'Seek',
    0x21: 'Release',
};

/** Longest child list we will believe. Real ones top out in the low hundreds. */
const MAX_CHILDREN = 1024;

/**
 * Types that can appear in a child list — playable nodes, and nothing else.
 *
 * This is what makes the scan reliable rather than merely plausible, and it was
 * added because the looser version was demonstrably wrong. NodeBaseParams
 * carries an `OverrideBusId` immediately after a field that often reads as 1,
 * so "a count of 1 followed by one valid id" matched it — and the id was a BUS.
 * On `Play_M4_Shoot` that candidate sits at payload offset 32 and the real
 * child list at offset 55, so the first-match rule took the bus and the M4,
 * the shotgun, the M9, the .308 and the R51 all resolved to no audio at all
 * while every other gun worked.
 *
 * That is the failure mode this whole approach has to survive: a scan does not
 * fail, it finds something else. A bus is not a playable node, so saying so
 * removes the entire class of false positive rather than patching the one case.
 */
const CHILD_TYPES = new Set([
    2,   // Sound
    5,   // RandomSequenceContainer
    6,   // SwitchContainer
    7,   // ActorMixer
    9,   // LayerContainer
    10,  // MusicSegment
    11,  // MusicTrack
    12,  // MusicSwitchContainer
    13,  // MusicRandomSequenceContainer
]);

/**
 * How a container combines its children, which is what the Unity side needs.
 *
 * The distinction is load-bearing rather than descriptive: a LayerContainer's
 * children play TOGETHER and a RandomSequenceContainer's children are
 * ALTERNATIVES. `WPN_AK47_Shoot` is both at once — a layer of the near report,
 * the distant tail and the mechanical action, with five recorded takes under
 * each — so flattening it to one list of 36 clips and picking one at random
 * gives a rifle that sometimes fires only its own bolt noise.
 */
const COMBINE = {
    2: 'sound',        // leaf
    5: 'random',       // pick one child  (sequence mode exists but is rare here)
    6: 'switch',       // pick one branch by a game parameter
    7: 'group',        // actor-mixer: a routing group, not a playback rule
    9: 'layer',        // play every child together
    10: 'layer',       // music segment: its tracks are layers
    11: 'sound',       // music track: leaf, may hold several sources
    12: 'switch',      // music switch container
    13: 'sequence',    // music playlist
};

/**
 * Audiokinetic source-plugin ids seen in this corpus.
 *
 * A source plugin generates its audio rather than referencing media, so its
 * `sourceId` is not a media id and looking for one is a category error, not a
 * miss. 50 sounds here are Wwise Silence — including the one behind
 * `Play_Loading_Music`, which is therefore genuinely stubbed out in this build
 * rather than pointing at a file we failed to find. Their `inMemorySize` is 0,
 * which corroborates it.
 */
const SOURCE_PLUGINS = {
    0x00650002: 'Wwise Silence',
    0x00660002: 'Wwise Sine',
    0x00670002: 'Wwise Tone Generator',
    0x01a01052: 'CrankcaseAudio REV',
};

/** Media-carrying codec ids: the low half is the codec, not a plugin. */
function isMediaSource(pluginId) {
    return !(pluginId in SOURCE_PLUGINS);
}

/**
 * Wwise's name hash: FNV-1 32-bit over the lowercased name.
 *
 * Verified against all 966 event names in SoundbanksInfo.xml — every one
 * hashes to the id the file states. That is what makes it usable in reverse,
 * to put names back on the buses and switches the banks only identify by hash.
 */
function hashName(name) {
    let hash = 2166136261 >>> 0;
    const lower = String(name).toLowerCase();

    for (let i = 0; i < lower.length; i++) {
        hash = Math.imul(hash, 16777619) >>> 0;
        hash = (hash ^ lower.charCodeAt(i)) >>> 0;
    }

    return hash >>> 0;
}

/**
 * Walks the object table. Throws if it does not consume the section exactly —
 * a partial walk is a desynchronised one, and its later objects are noise.
 */
function readObjects(buffer, hirc) {
    const end = hirc.offset + hirc.length;
    let p = hirc.offset;

    const declared = buffer.readUInt32LE(p);
    p += 4;

    const objects = [];
    const byId = new Map();

    for (let i = 0; i < declared; i++) {
        if (p + 9 > end) throw new Error(`object ${i} of ${declared}: header runs past HIRC`);

        const type = buffer[p];
        const size = buffer.readUInt32LE(p + 1);
        const id = buffer.readUInt32LE(p + 5);

        if (size < 4 || p + 5 + size > end) {
            throw new Error(`object ${i} (type ${type}, id ${id}): size ${size} runs past HIRC`);
        }

        const object = { index: i, type, typeName: OBJECT_TYPES[type] || `type${type}`, id, start: p + 9, length: size - 4 };
        objects.push(object);
        byId.set(id, object);

        p += 5 + size;
    }

    if (p !== end) {
        throw new Error(`object table ends at ${p}, HIRC ends at ${end} — the walk desynchronised`);
    }

    return { objects, byId };
}

/** Event: u32 action count, then that many action ids. */
function readEvent(buffer, object, byId) {
    const count = buffer.readUInt32LE(object.start);
    if (count > 256 || 4 + count * 4 > object.length) return null;

    const actions = [];
    for (let i = 0; i < count; i++) {
        const id = buffer.readUInt32LE(object.start + 4 + i * 4);
        if (!byId.has(id)) return null;
        actions.push(id);
    }

    return actions;
}

/** Action: u16 type, u32 target. */
function readAction(buffer, object) {
    const raw = buffer.readUInt16LE(object.start);
    return {
        raw,
        kind: ACTION_KINDS[raw >> 8] || `0x${raw.toString(16)}`,
        target: buffer.readUInt32LE(object.start + 2),
    };
}

/** Sound: AkBankSourceData at the front of the payload. */
function readSound(buffer, object) {
    return {
        pluginId: buffer.readUInt32LE(object.start),
        streamType: buffer[object.start + 4],
        sourceId: buffer.readUInt32LE(object.start + 5),
        inMemorySize: buffer.readUInt32LE(object.start + 9),
    };
}

/**
 * MusicTrack: u8 flags, u32 source count, then AkBankSourceData per source.
 *
 * Validated by the caller against the media set rather than trusted; a wrong
 * offset here would produce source ids that do not exist.
 */
function readMusicTrack(buffer, object) {
    const count = buffer.readUInt32LE(object.start + 1);
    if (count > 64 || 5 + count * 14 > object.length) return null;

    const sources = [];
    for (let i = 0; i < count; i++) {
        const p = object.start + 5 + i * 14;
        sources.push({
            pluginId: buffer.readUInt32LE(p),
            streamType: buffer[p + 4],
            sourceId: buffer.readUInt32LE(p + 5),
        });
    }

    return sources;
}

/**
 * Every offset in a container's payload that reads as "count, then that many
 * ids of PLAYABLE nodes in this bank".
 *
 * Returns them in payload order; the first is the child list, and the ones
 * after it in a switch container are its switch map, which lists the same nodes
 * one branch at a time. See the header note and `CHILD_TYPES`.
 */
function findChildLists(buffer, object, byId) {
    const end = object.start + object.length;
    const found = [];

    for (let p = object.start; p + 4 <= end; p++) {
        const count = buffer.readUInt32LE(p);
        if (count < 1 || count > MAX_CHILDREN) continue;
        if (p + 4 + count * 4 > end) continue;

        const ids = [];
        let ok = true;

        for (let i = 0; i < count && ok; i++) {
            const id = buffer.readUInt32LE(p + 4 + i * 4);
            const child = byId.get(id);

            // Not a node, not this container itself, and not a duplicate: a
            // real child list holds each node once.
            if (!child || !CHILD_TYPES.has(child.type) || id === object.id || ids.includes(id)) ok = false;
            else ids.push(id);
        }

        if (ok) found.push({ offset: p, ids });
    }

    return found;
}

/**
 * Builds the whole graph: object table, parsed nodes, and parent/child links.
 *
 * `stats` carries the numbers that say whether to believe it — they are the
 * point of the exercise, not diagnostics, so they travel with the result.
 */
function readHierarchy(buffer, bank, knownMediaIds = null) {
    if (!bank.hirc) return null;

    const { objects, byId } = readObjects(buffer, bank.hirc);

    const events = new Map();
    const actions = new Map();
    const sounds = new Map();
    const tracks = new Map();
    const children = new Map();
    const parents = new Map();

    const stats = {
        objects: objects.length,
        byType: {},
        eventsParsed: 0,
        eventsFailed: 0,
        actionsResolved: 0,
        actionsUnresolved: 0,
        soundsWithMedia: 0,
        soundsWithoutMedia: 0,
        containersWithChildren: 0,
        containersEmpty: 0,
        containersAmbiguous: 0,
    };

    for (const o of objects) {
        stats.byType[o.typeName] = (stats.byType[o.typeName] || 0) + 1;
    }

    for (const o of objects) {
        if (o.type === 4) {
            const list = readEvent(buffer, o, byId);
            if (list) {
                events.set(o.id, list);
                stats.eventsParsed++;
            } else {
                stats.eventsFailed++;
            }
        } else if (o.type === 3) {
            const action = readAction(buffer, o);
            actions.set(o.id, action);
            if (action.target === 0 || byId.has(action.target)) stats.actionsResolved++;
            else stats.actionsUnresolved++;
        } else if (o.type === 2) {
            const sound = readSound(buffer, o);
            sounds.set(o.id, sound);
            if (!knownMediaIds || knownMediaIds.has(sound.sourceId)) stats.soundsWithMedia++;
            else stats.soundsWithoutMedia++;
        } else if (o.type === 11) {
            const sources = readMusicTrack(buffer, o);
            if (sources) tracks.set(o.id, sources);
        }
    }

    for (const o of objects) {
        if (!CONTAINER_TYPES.has(o.type)) continue;

        const lists = findChildLists(buffer, o, byId);
        if (lists.length === 0) {
            stats.containersEmpty++;
            continue;
        }
        if (lists.length > 1) stats.containersAmbiguous++;
        stats.containersWithChildren++;

        const ids = lists[0].ids;
        children.set(o.id, ids);
        for (const child of ids) {
            if (!parents.has(child)) parents.set(child, []);
            parents.get(child).push(o.id);
        }
    }

    // The check that makes the scan trustworthy: a sound owned by two
    // containers means a spurious list was picked up somewhere.
    let oneParent = 0;
    let noParent = 0;
    let manyParents = 0;
    for (const id of [...sounds.keys(), ...tracks.keys()]) {
        const p = parents.get(id);
        if (!p) noParent++;
        else if (p.length === 1) oneParent++;
        else manyParents++;
    }
    stats.nodesWithOneParent = oneParent;
    stats.nodesWithNoParent = noParent;
    stats.nodesWithSeveralParents = manyParents;

    return { objects, byId, events, actions, sounds, tracks, children, parents, stats };
}

/**
 * The playback tree under an object, keeping HOW each level combines.
 *
 * Cycles cannot occur in a well-formed bank but are guarded anyway — the child
 * lists are found by scanning, so a bad list must not be able to hang the tool.
 */
function buildTree(graph, rootId, seen = new Set()) {
    const object = graph.byId.get(rootId);
    if (!object) return null;
    if (seen.has(rootId)) return { id: rootId, kind: 'cycle' };
    seen.add(rootId);

    const sound = graph.sounds.get(rootId);
    if (sound) {
        const plugin = SOURCE_PLUGINS[sound.pluginId];
        return plugin
            ? { id: rootId, kind: 'plugin', plugin }
            : { id: rootId, kind: 'sound', media: sound.sourceId };
    }

    const track = graph.tracks.get(rootId);
    if (track) {
        const media = track.filter((s) => isMediaSource(s.pluginId)).map((s) => s.sourceId);
        return media.length === 1
            ? { id: rootId, kind: 'sound', media: media[0] }
            : { id: rootId, kind: 'layer', children: media.map((m) => ({ kind: 'sound', media: m })) };
    }

    const kids = graph.children.get(rootId) || [];
    const children = kids.map((k) => buildTree(graph, k, seen)).filter(Boolean);

    return {
        id: rootId,
        kind: COMBINE[object.type] || 'group',
        type: object.typeName,
        children,
    };
}

/** Every media id in a tree, in traversal order, deduplicated. */
function treeMedia(node, out = []) {
    if (!node) return out;
    if (node.kind === 'sound' && node.media != null) out.push(node.media);
    for (const child of node.children || []) treeMedia(child, out);
    return out;
}

/**
 * Flattens a tree into the layers a one-shot plays together.
 *
 * THE THREE RULES, and the reason each one matters:
 *
 *   layer     every child contributes a layer — they sound at once.
 *   random    one layer whose variants are the children — pick one per shot.
 *   switch    descend into ONE branch, then apply the rules to it.
 *
 * Collapsing a switch to the union of its branches is the tempting shortcut and
 * it is wrong in a way that is audible. `WPN_AK47_Shoot` is a switch of two
 * branches, each a LAYER of six: the near report, the distant tail, the
 * mechanical action, an interior reflection, a low thump and the shell casing,
 * with five takes under most of them. Union them and the event is 36
 * alternatives, so a shot plays one of them — often just the ejected casing.
 * Honour the structure and it is six simultaneous layers, which is the rifle.
 *
 * `Play_Run_Concrete` is the same shape one level up: four branches by
 * footwear (boots, boots again, BARE, SILENT), each an inner switch, each
 * ending in fifteen takes. Branch 0 is taken by default because Wwise has no
 * "default branch" we can read — the switch parameter lives behind
 * NodeBaseParams — and `branchLabels` reports what the alternatives were so the
 * choice is visible rather than buried.
 */
function flattenLayers(node, branchIndex = 0, out = []) {
    if (!node) return out;

    if (node.kind === 'sound' && node.media != null) {
        out.push({ choice: 'single', variants: [node.media] });
        return out;
    }

    if (node.kind === 'switch') {
        const branches = node.children || [];

        // Branch 0 by default, but fall through to the first branch that
        // actually holds media. Some switches reserve their first slot for a
        // state that plays nothing — `Play_RX_Breathing_Slow` is one, and taking
        // branch 0 literally made a six-clip event resolve to silence.
        const order = [branchIndex, ...branches.keys()];
        for (const i of order) {
            const branch = branches[i];
            if (branch && treeMedia(branch).length > 0) return flattenLayers(branch, branchIndex, out);
        }

        return out;
    }

    if (node.kind === 'random' || node.kind === 'sequence') {
        // A random container of containers is still one choice, so its variants
        // are whatever media lie under it.
        const variants = [...new Set(treeMedia(node))];
        if (variants.length) out.push({ choice: node.kind, variants });
        return out;
    }

    for (const child of node.children || []) flattenLayers(child, branchIndex, out);
    return out;
}

/**
 * Labels a switch's branches by what distinguishes their media.
 *
 * The switch parameter itself is unreadable — it is a hash behind
 * NodeBaseParams — but the recordings under each branch say plainly what the
 * branch is for: `FS_RUN_CONCRETE_*` against `FS_RUN_CONCRETE_BARE_*` against
 * `FS_RUN_CONCRETE_SILENT_*`. So the label is the set of filename tokens that
 * appear in this branch and in no other, which comes out as `BARE`, `SILENT`
 * and, for the two that differ only in take count, empty.
 */
function branchLabels(node, mediaNameOf) {
    if (!node || node.kind !== 'switch') return null;

    const tokenSets = (node.children || []).map((child) => {
        const tokens = new Set();
        for (const id of treeMedia(child)) {
            const name = mediaNameOf(id);
            if (!name) continue;
            for (const t of String(name).replace(/\.(wem|wav)$/i, '').split(/[^A-Za-z]+/)) {
                if (t.length > 1) tokens.add(t.toUpperCase());
            }
        }
        return tokens;
    });

    return tokenSets.map((tokens, i) => {
        const unique = [...tokens].filter((t) => tokenSets.every((other, j) => j === i || !other.has(t)));
        return {
            index: i,
            label: unique.sort().join('+') || `branch${i}`,
            mediaCount: treeMedia((node.children || [])[i]).length,
        };
    });
}

module.exports = {
    OBJECT_TYPES,
    CONTAINER_TYPES,
    ACTION_KINDS,
    COMBINE,
    SOURCE_PLUGINS,
    hashName,
    readObjects,
    readHierarchy,
    buildTree,
    treeMedia,
    flattenLayers,
    branchLabels,
};
