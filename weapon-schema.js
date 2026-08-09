#!/usr/bin/env node
'use strict';

/*
 * weapon-schema.js — turn H1emu's ServerWeaponDefinitions / ServerProjectileDefinitions
 * into a field reference for designing our own weapon model.
 *
 * The point is the SCHEMA, not the numbers. See the provenance warning written
 * into the output: this data is Just Survive era and has been hand-rebalanced by
 * the H1emu authors across 40 commits, so the values are not Preseason 3 ground
 * truth. What survives that caveat is the shape — which knobs ForgeLight's
 * weapon model actually exposes, and how they chain together.
 *
 * The most useful column is "live". ForgeLight is PlanetSide 2's engine, and
 * H1Z1 inherited a great many fields it never used — lock-on, heat, spool-up,
 * deployables. A field that is zero on every single definition is vestigial and
 * can be skipped outright; one that varies across definitions is a real knob.
 * Counting that is the difference between a field list and a design reference.
 *
 * Read-only against the source. Writes only to the output directory.
 *
 * Usage: node weapon-schema.js [--src <dir>] [--out <dir>]
 */

const fs = require('fs');
const path = require('path');
const { dataPath } = require('./paths');

const DEFAULT_SRC = 'C:/h1z1project/reference/h1z1-server/data/2016/dataSources';
const DEFAULT_OUT = dataPath('schema');

/* Cap on how many distinct values are tracked per field. Enough to tell a flag
 * or enum from a continuous quantity, without retaining every float. */
const DISTINCT_CAP = 24;

/* H1emu annotations found in the data, collected during the walk. */
const annotations = [];

/**
 * Entries are wrapped inconsistently: most tables are { ID, DATA: {...} } but
 * fire modes nest twice, { ID, DATA: { ID, DATA: {...} } }. Unwrapping while a
 * DATA object exists handles both without special-casing either.
 */
function unwrap(entry) {
    let node = entry;
    while (node && typeof node.DATA === 'object' && node.DATA !== null && !Array.isArray(node.DATA))
        node = node.DATA;
    return node;
}

function flatten(node, prefix, out) {
    for (const [key, value] of Object.entries(node)) {
        // Not a game field: H1emu's own annotations, left in the data by hand.
        // Collected separately as provenance evidence rather than listed as
        // schema, which is what they would look like in the field table.
        if (key === '_comment') {
            annotations.push({ path: prefix, value });
            continue;
        }

        const label = prefix ? `${prefix}.${key}` : key;

        if (Array.isArray(value)) {
            // Aggregate every element under one path; per-index stats would just
            // be noise for a schema reference.
            for (const element of value) {
                if (element && typeof element === 'object') flatten(element, `${label}[]`, out);
                else record(out, `${label}[]`, element);
            }
        } else if (value && typeof value === 'object') {
            flatten(value, label, out);
        } else {
            record(out, label, value);
        }
    }
}

function record(stats, field, value) {
    let s = stats.get(field);
    if (!s) {
        s = { field, count: 0, nonZero: 0, min: Infinity, max: -Infinity, distinct: new Set(), overflow: false, types: new Set() };
        stats.set(field, s);
    }

    s.count++;
    s.types.add(value === null ? 'null' : typeof value);

    if (typeof value === 'number') {
        if (value !== 0) s.nonZero++;
        if (value < s.min) s.min = value;
        if (value > s.max) s.max = value;
    } else if (value !== '' && value !== null && value !== false) {
        s.nonZero++;
    }

    if (s.distinct.size < DISTINCT_CAP) s.distinct.add(value);
    else if (!s.distinct.has(value)) s.overflow = true;
}

function analyse(entries) {
    const stats = new Map();
    for (const entry of entries) {
        const payload = unwrap(entry);
        if (payload && typeof payload === 'object') flatten(payload, '', stats);
    }
    return stats;
}

function fmtNum(n) {
    if (!Number.isFinite(n)) return '—';
    if (Number.isInteger(n)) return String(n);
    // These are float32 widened to float64; trim the resulting noise.
    return String(Number(n.toFixed(4)));
}

/**
 * How much of a knob this field actually is:
 *   dead     — zero/empty on every definition; vestigial, skip it
 *   constant — always the same non-zero value; a constant, not a parameter
 *   live     — varies across definitions; a real design knob
 */
function classify(s) {
    if (s.nonZero === 0) return 'dead';
    if (!s.overflow && s.distinct.size <= 1) return 'constant';
    return 'live';
}

function renderTable(title, stats, entryCount, notes) {
    const rows = [...stats.values()].sort((a, b) => a.field.localeCompare(b.field));
    const live = rows.filter((r) => classify(r) === 'live').length;
    const dead = rows.filter((r) => classify(r) === 'dead').length;

    const lines = [];
    lines.push(`## ${title}`);
    lines.push('');
    lines.push(`${entryCount} definitions · ${rows.length} fields · **${live} live**, ${rows.length - live - dead} constant, ${dead} dead`);
    lines.push('');
    if (notes) {
        lines.push(notes);
        lines.push('');
    }
    lines.push('| Field | Kind | Type | Min | Max | Non-zero | Distinct |');
    lines.push('|---|---|---|---|---|---|---|');

    for (const s of rows) {
        const kind = classify(s);
        const type = [...s.types].join('/');
        const numeric = s.types.has('number');
        const distinct = s.overflow ? `${DISTINCT_CAP}+` : String(s.distinct.size);
        const mark = kind === 'live' ? '**live**' : kind === 'dead' ? '_dead_' : 'const';

        lines.push(
            `| \`${s.field}\` | ${mark} | ${type} | ${numeric ? fmtNum(s.min) : '—'} | ` +
            `${numeric ? fmtNum(s.max) : '—'} | ${s.nonZero}/${s.count} | ${distinct} |`
        );
    }
    lines.push('');
    return lines.join('\n');
}

/**
 * Per-stance cone of fire, pivoted so the eight player states sit side by side.
 * This is the only place in the whole dataset where a value is conditioned on
 * what the player is doing, which makes it the one table that touches movement.
 * The states are numbered and never named in the data — see the caveat emitted
 * alongside it.
 */
function renderPlayerStates(groups) {
    const byState = new Map();

    for (const group of groups) {
        for (const property of group.PLAYER_STATE_PROPERTIES || []) {
            const id = property.GROUP_ID;
            if (!byState.has(id)) byState.set(id, []);
            byState.get(id).push(property.DATA);
        }
    }

    const fields = ['MIN_CONE_OF_FIRE', 'MAX_CONE_OF_FIRE', 'COF_RECOVERY_RATE', 'COF_GROW_RATE', 'COF_TURN_PENALTY', 'SHOTS_BEFORE_COF_PENALTY'];
    const states = [...byState.keys()].sort((a, b) => a - b);

    const lines = [];
    lines.push('## Player state groups — the stance table');
    lines.push('');
    lines.push(`${groups.length} groups × ${states.length} states. Median across all groups per state:`);
    lines.push('');
    lines.push(`| Field | ${states.map((s) => `State ${s}`).join(' | ')} |`);
    lines.push(`|---|${states.map(() => '---').join('|')}|`);

    for (const field of fields) {
        const cells = states.map((id) => {
            const values = byState.get(id).map((d) => d[field]).filter((v) => typeof v === 'number').sort((a, b) => a - b);
            if (values.length === 0) return '—';
            return fmtNum(values[Math.floor(values.length / 2)]);
        });
        lines.push(`| \`${field}\` | ${cells.join(' | ')} |`);
    }
    lines.push('');
    return lines.join('\n');
}

function main() {
    const argv = process.argv.slice(2);
    const srcIndex = argv.indexOf('--src');
    const outIndex = argv.indexOf('--out');
    const src = srcIndex >= 0 ? argv[srcIndex + 1] : DEFAULT_SRC;
    const out = outIndex >= 0 ? argv[outIndex + 1] : DEFAULT_OUT;

    const weapons = JSON.parse(fs.readFileSync(path.join(src, 'ServerWeaponDefinitions.json'), 'utf8'));
    const projectiles = JSON.parse(fs.readFileSync(path.join(src, 'ServerProjectileDefinitions.json'), 'utf8'));

    const tables = [
        ['Weapon definitions', Object.values(weapons.WEAPON_DEFINITIONS),
            'Per-weapon handling: equip/unequip, ADS transitions, sprint recovery, ammo slots. `MOVEMENT_SPEED_MODIFIER` here is a **multiplier on the player\'s base speed, not the speed itself** — the base is not in this dataset.'],
        ['Fire mode definitions', Object.values(weapons.FIRE_MODE_DEFINITIONS),
            'The core table. Fire rate (`REFIRE_TIME_MS`), recoil, cone of fire, reload timings, pellet counts. One weapon has several fire modes (hip vs ADS, single vs burst).'],
        ['Fire group definitions', Object.values(weapons.FIRE_GROUP_DEFINITIONS),
            'Groups fire modes and holds chamber/transition timing. Thin layer between weapon and fire mode.'],
        ['Projectile definitions', Object.values(projectiles.PROJECTILE_DEFINITIONS),
            'Ballistics: `SPEED`, `DRAG`, `GRAVITY`, `LIFESPAN`. **`DAMAGE` is not usable** — see the provenance note.'],
        ['Fire mode → projectile mapping', Object.values(weapons.FIRE_MODE_PROJECTILE_MAPPING_DATA),
            'Join table completing the chain to a projectile.'],
        ['Aim assist definitions', Object.values(weapons.AIM_ASSIST_DEFINITIONS),
            'Console/controller aim assist. Almost certainly irrelevant for a PC recreation, listed for completeness.']
    ];

    const doc = [];
    doc.push('# ForgeLight weapon model — field reference');
    doc.push('');
    doc.push('Generated by `h1z1-tools/weapon-schema.js`. Source: H1emu `data/2016/dataSources`.');
    doc.push('');
    doc.push('## Read this first — what these numbers are and are not');
    doc.push('');
    doc.push('**The schema is trustworthy. The values are not.** Three independent reasons:');
    doc.push('');
    doc.push('1. **Wrong game.** H1emu emulates *Just Survive*; the Preseason 3 target is *King of the Kill*, post-split.');
    doc.push('2. **Wrong protocol.** H1emu speaks 860 + 1080; the 29 Mar 2017 client speaks 1087.');
    doc.push('3. **Hand-rebalanced.** `ServerWeaponDefinitions.json` carries 40 commits with messages like *"Remove sniper sway and lower swap delays"* and *"add cof to firing when unscoped"*. These are a live server\'s balance decisions, not an extract.');
    doc.push('');
    doc.push('So: use this to decide **which parameters our weapon model needs**, and as an order-of-magnitude sanity check. Do not copy values across as Preseason 3 truth. Fire rate is the one axis that frame analysis measures precisely, so validate there first.');
    doc.push('');
    doc.push('Two fields are actively misleading and worth naming up front:');
    doc.push('');
    doc.push('- **`DAMAGE`** on projectiles is a placeholder — 68 of 131 projectiles share the value `10`. Real per-weapon damage resolves through the effect chain, not here.');
    doc.push('- **`MOVEMENT_SPEED_MODIFIER`** is per-weapon and multiplicative. The player\'s base walk/sprint/crouch speeds appear nowhere in this dataset.');
    doc.push('');
    doc.push('## The ID chain');
    doc.push('');
    doc.push('```');
    doc.push('WEAPON_DEFINITION');
    doc.push('  ├─ AMMO_SLOTS[].AMMO_ID, CLIP_SIZE');
    doc.push('  └─ FIRE_GROUPS[].FIRE_GROUP_ID');
    doc.push('       └─ FIRE_GROUP_DEFINITION');
    doc.push('            └─ FIRE_MODES[].FIRE_MODE_ID');
    doc.push('                 └─ FIRE_MODE_DEFINITION   ← fire rate, recoil, cone of fire, reload');
    doc.push('                      ├─ PLAYER_STATE_GROUP_ID → PLAYER_STATE_GROUP  ← per-stance CoF');
    doc.push('                      └─ FIRE_MODE_PROJECTILE_MAPPING_DATA');
    doc.push('                           └─ PROJECTILE_DEFINITION_ID → PROJECTILE  ← speed, drag, gravity');
    doc.push('```');
    doc.push('');
    doc.push('**Kind** column: `live` varies across definitions and is a real knob; `const` is always the same non-zero value; `dead` is zero or empty on every definition — ForgeLight fields H1Z1 inherited from PlanetSide 2 and never used. Skipping the dead ones is most of the value here.');
    doc.push('');

    const summary = [];

    // Analysed once and reused: the walk also accumulates annotations, so a
    // second pass would report each of them twice.
    const analysed = tables.map(([title, entries, notes]) => ({ title, entries, notes, stats: analyse(entries) }));

    for (const { title, entries, notes, stats } of analysed) {
        doc.push(renderTable(title, stats, entries.length, notes));
        const rows = [...stats.values()];
        summary.push({
            table: title,
            definitions: entries.length,
            fields: rows.length,
            live: rows.filter((r) => classify(r) === 'live').length,
            dead: rows.filter((r) => classify(r) === 'dead').length
        });
    }

    /* Direct evidence for the provenance warning at the top, rather than just an
     * assertion about the commit log. Emitted only if the annotations are still
     * present, so this section disappears if a future H1emu release cleans them
     * out — better than a stale claim. */
    if (annotations.length > 0) {
        doc.push('## Evidence of modification, left in the data itself');
        doc.push('');
        doc.push(`The walk found ${annotations.length} \`_comment\` annotation(s) — H1emu's own notes, not game fields:`);
        doc.push('');
        doc.push('```json');
        for (const a of annotations) doc.push(JSON.stringify(a.value));
        doc.push('```');
        doc.push('');
        doc.push('The authors replaced a weapon\'s fire groups and preserved the originals in a comment. This is the provenance warning above, visible in the data rather than inferred from the commit log: what ships here is not what shipped in the game.');
        doc.push('');
    }

    doc.push(renderPlayerStates(Object.values(weapons.PLAYER_STATE_GROUP_DEFINITIONS)));
    doc.push('The eight states are **numbered and never named** in the data, and H1emu\'s source does not name them either. The values imply the ordering — states with a larger `MIN_CONE_OF_FIRE` are less accurate, which is what you would expect as you go from still to moving — but any mapping onto stand/crouch/prone/sprint is inference, not something this dataset states. Verify against footage before relying on it.');
    doc.push('');
    doc.push('This is the only table in the dataset where a value is conditioned on player movement state, which makes it the sole point of contact between the weapon model and movement work.');
    doc.push('');

    fs.mkdirSync(out, { recursive: true });
    const mdPath = path.join(out, 'weapon-schema.md');
    fs.writeFileSync(mdPath, doc.join('\n'), 'utf8');

    // Machine-readable companion, for generating C# structs later.
    const jsonPath = path.join(out, 'weapon-schema.json');
    const machine = {};
    for (const { title, stats } of analysed) {
        machine[title] = [...stats.values()].map((s) => ({
            field: s.field,
            kind: classify(s),
            types: [...s.types],
            min: Number.isFinite(s.min) ? s.min : null,
            max: Number.isFinite(s.max) ? s.max : null,
            nonZero: s.nonZero,
            count: s.count,
            distinct: s.overflow ? null : [...s.distinct]
        }));
    }
    fs.writeFileSync(jsonPath, JSON.stringify(machine, null, 2), 'utf8');

    console.log('table                              defs  fields  live  dead');
    for (const s of summary) {
        console.log(
            `${s.table.padEnd(34)} ${String(s.definitions).padStart(4)} ${String(s.fields).padStart(7)} ` +
            `${String(s.live).padStart(5)} ${String(s.dead).padStart(5)}`
        );
    }
    console.log(`\nwrote ${mdPath}`);
    console.log(`wrote ${jsonPath}`);
}

if (require.main === module) main();
