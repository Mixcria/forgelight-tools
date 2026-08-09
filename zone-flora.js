#!/usr/bin/env node
'use strict';

/*
 * zone-flora.js — the zone's flora catalogue, and the per-eco rules that scatter it.
 *
 * Two sections, and the split between them is the whole point:
 *
 *   floras   a flat catalogue of flora TYPES — name, texture, model. No counts,
 *            no coordinates, no eco association. 65 entries in this client.
 *   ecos     per terrain surface, a list of rules that each name one catalogue
 *            entry and say how much of it to scatter and where it may land.
 *
 * There are no flora positions anywhere in a .zone. Both sections are consumed
 * exactly by the layouts below, so there is no room left for them: flora is
 * generated at runtime from density, scale, slope and altitude ranges. That is
 * the difference between this and the objects section, which does store every
 * instance's transform.
 *
 * ---------------------------------------------------------------------------
 * Layouts, measured against this client's files
 *
 * Floras section:
 *
 *   uint32  floraCount
 *   per flora: 21-byte tail, NOT 4-aligned
 *     cstring name                 "grass01"
 *     cstring texture              "Z_Flora_Radial_Grass01_C.dds"
 *     cstring model                "Z_Flora_Radial_Grass01_LOD0.dme"
 *     float32 unknown0, unknown1, unknown2
 *     uint8   flag                 0 or 1, nothing else
 *     float32 unknown3, unknown4   -- unaligned, and that is not a parse error
 *
 * Eco section, per eco, picking up where terrain-eco.js stops:
 *
 *   ... uint32 unknown1, float32 detailScale, float32[4] specMinMax
 *   cstring physicsMaterial        "grass", "asphalt", "mud", "Snow"
 *   uint32  floraRuleCount
 *   per rule:
 *     float32 density
 *     float32 minScale, maxScale
 *     float32 minSlope, maxSlope       radians
 *     float32 minAltitude, maxAltitude world units
 *     uint8   unknown
 *     cstring floraName              -- by NAME into the catalogue, not by index
 *     uint32  tintCount
 *     per tint: uint8 b, g, r, a; uint32 weightPercent
 *
 * ---------------------------------------------------------------------------
 * Why the eco tail resisted a first reading
 *
 * The obvious attempt — anchor on the flora names, since the catalogue supplies
 * them — fails on the first record. Eco 0's tail begins with the string
 * "rockbrown", which is not in the catalogue, and eco 1's begins with
 * "rockgrey", which is not either. Read as a flora name, every eco appears to
 * open with a dangling reference.
 *
 * It is not a flora name. It is the physics material — the footstep and decal
 * surface — and the uint32 behind it is the rule count. Reading it that way is
 * what makes the section close: eco 0 declares 4 rules and holds exactly
 * RockRubble1, leaves02, leaves02, mulch before eco 1's index; eco 2 declares 0
 * and holds none. Across both zones every eco lands on the next eco's index and
 * the last lands on the section end, 9095/9095 bytes for Z2's 26 ecos and
 * 1695/1695 for LoginZone's 5.
 *
 * The second trap is that the rule's numbers come BEFORE its flora name, not
 * after. Reading name-first appears to work for three or four rules and then
 * desynchronises, because the trailing rule of each eco has no numbers after it
 * — they belonged to the next rule all along.
 *
 * ---------------------------------------------------------------------------
 * Tints are BGRA
 *
 * Each rule carries up to four weighted colour variants. The byte order is
 * blue, green, red, alpha, and the evidence is the content rather than the
 * layout: z2_forest01_flower01's three tints read as BGR give #ffef28, #ffc54a
 * and #ff5e62 — yellow, orange and red flowers — and as RGB give cyan and blue.
 * z2_Lupine01 gives #626fca, a blue-purple lupine, against a salmon pink the
 * other way round. Grass ecos give #a9c86f rather than mint. Alpha is 255 in
 * every tint in both zones, so it carries no information here.
 *
 * The weights are authored percentages and do NOT reliably normalise: observed
 * sums are 99, 100 and 101. Anything consuming them should divide by the sum it
 * actually finds.
 *
 * ---------------------------------------------------------------------------
 * What is measured and what is inferred
 *
 * Measured: the field widths and order, which are pinned by both sections
 * closing byte-exact on two zones with independently declared counts.
 *
 * Inferred: the names given to the rule's seven floats. The paired structure is
 * checked rather than assumed — minScale <= maxScale, minSlope <= maxSlope and
 * minAltitude <= maxAltitude hold for all 137 rules across both zones, which is
 * what identifies them as three ranges rather than six unrelated scalars, and
 * checkRanges() re-checks it on every parse. The semantic labels come from the
 * value distributions: the slope pair is radians and tops out at exactly PI,
 * the altitude pair is a +/-9999 sentinel except where authored, and density
 * runs 15..155000 in mostly round numbers. None of that is confirmed against
 * engine code, so treat the names as the current best reading.
 *
 * Not decoded: the catalogue's own five floats and flag, and the uint8 in each
 * rule. The rule byte is 128 in 77 of Z2's 116 rules and ranges 0..180; it is
 * carried through as unknown rather than named after a guess. The catalogue's
 * unknown3/unknown4 are 1.0/0.125 for upright plants and 0/0 for flat ground
 * debris — mulch, leaves, rubble, roots, trash — which hints at wind or sway,
 * but hinting is all it does.
 *
 * Read-only against the source. Writes only to the output path.
 *
 * Usage: node zone-flora.js <file.zone> [-o <out.json>]
 */

const fs = require('fs');
const path = require('path');

const SECTIONS = ['ecos', 'floras', 'invisWalls', 'objects', 'lights', 'unk1', 'unk2'];

function sectionOffsets(buffer) {
    if (buffer.toString('ascii', 0, 4) !== 'ZONE') throw new Error('not a .zone file');
    let p = 12;                                   // magic + version + unknown
    const offsets = {};
    for (const name of SECTIONS) { offsets[name] = buffer.readUInt32LE(p); p += 4; }
    return offsets;
}

/**
 * A sequential cursor over one section.
 *
 * Everything here is read in order rather than sought to, which is deliberate:
 * a wrong field width cannot be absorbed silently, it desynchronises and shows
 * up as a section that fails to close on its own declared length. That check is
 * the only ground truth available for a format with no external spec.
 */
class Cursor {
    constructor(buffer, label) {
        this.buffer = buffer;
        this.label = label;
        this.p = 0;
    }

    need(n) {
        if (this.p + n > this.buffer.length) {
            throw new Error(
                `${this.label}: ran past the section end reading ${n} bytes at ` +
                `${this.p} of ${this.buffer.length}`);
        }
    }

    u8() { this.need(1); return this.buffer[this.p++]; }
    u32() { this.need(4); const v = this.buffer.readUInt32LE(this.p); this.p += 4; return v; }

    /* Unaligned by design — the flora tail puts a uint8 between two floats. */
    f32() { this.need(4); const v = this.buffer.readFloatLE(this.p); this.p += 4; return v; }

    cstring() {
        let end = this.p;
        while (end < this.buffer.length && this.buffer[end] !== 0) end++;
        if (end >= this.buffer.length) {
            throw new Error(`${this.label}: unterminated string at ${this.p}`);
        }
        const value = this.buffer.toString('latin1', this.p, end);
        this.p = end + 1;
        return value;
    }

    get remaining() { return this.buffer.length - this.p; }
}

function hex(r, g, b) {
    return '#' + [r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('');
}

/**
 * One weighted colour variant.
 *
 * Stored BGRA and returned as RGBA, so callers never see the file's order and
 * cannot accidentally propagate the swap.
 */
function readTint(cursor) {
    const b = cursor.u8();
    const g = cursor.u8();
    const r = cursor.u8();
    const a = cursor.u8();
    return { rgba: [r, g, b, a], hex: hex(r, g, b), weight: cursor.u32() };
}

/**
 * The flora catalogue: every flora type the zone can place, in declaration
 * order.
 *
 * The index is kept because it is stable and useful to cite, but nothing in the
 * file addresses a flora by it — the eco rules use the name.
 */
function readFloraTable(buffer) {
    const offsets = sectionOffsets(buffer);
    const cursor = new Cursor(buffer.subarray(offsets.floras, offsets.invisWalls), 'floras');

    const declared = cursor.u32();
    const floras = [];

    for (let i = 0; i < declared; i++) {
        const name = cursor.cstring();
        const texture = cursor.cstring();
        const model = cursor.cstring();

        floras.push({
            index: i,
            name,
            texture,
            model,
            unknown0: cursor.f32(),
            unknown1: cursor.f32(),
            unknown2: cursor.f32(),
            flag: cursor.u8(),
            unknown3: cursor.f32(),
            unknown4: cursor.f32()
        });
    }

    if (cursor.remaining !== 0) {
        throw new Error(
            `floras: ${declared} entries left ${cursor.remaining} bytes unread — ` +
            `the record layout does not match this file`);
    }

    return floras;
}

/** One scatter rule: which flora, how much of it, and where it may land. */
function readFloraRule(cursor) {
    const rule = {
        density: cursor.f32(),
        minScale: cursor.f32(),
        maxScale: cursor.f32(),
        minSlope: cursor.f32(),
        maxSlope: cursor.f32(),
        minAltitude: cursor.f32(),
        maxAltitude: cursor.f32(),
        unknown: cursor.u8(),
        floraName: cursor.cstring(),
        tints: []
    };

    const tintCount = cursor.u32();
    for (let t = 0; t < tintCount; t++) rule.tints.push(readTint(cursor));

    rule.minSlopeDegrees = rule.minSlope * 180 / Math.PI;
    rule.maxSlopeDegrees = rule.maxSlope * 180 / Math.PI;
    rule.tintWeightTotal = rule.tints.reduce((sum, t) => sum + t.weight, 0);

    return rule;
}

/**
 * The full eco table, including the flora tail terrain-eco.js steps over.
 *
 * This is the sequential counterpart to terrain-eco.js's string anchoring. The
 * anchored reader is fine for what it extracts, but it cannot reach the flora
 * rules: they sit behind a variable-length list whose length is only knowable
 * by having read everything before it.
 */
function readEcoTable(buffer) {
    const offsets = sectionOffsets(buffer);
    const cursor = new Cursor(buffer.subarray(offsets.ecos, offsets.floras), 'ecos');

    const declared = cursor.u32();
    const ecos = [];

    for (let i = 0; i < declared; i++) {
        const eco = {
            index: cursor.u32(),
            name: cursor.cstring(),
            colorNxMap: cursor.cstring(),
            specNyMap: cursor.cstring(),
            unknown1: cursor.u32(),
            detailScale: cursor.f32(),
            specMinMax: [cursor.f32(), cursor.f32(), cursor.f32(), cursor.f32()]
        };

        // The footstep and decal surface. Not a flora name, though it sits
        // exactly where one would look for the first.
        eco.physicsMaterial = cursor.cstring();

        const ruleCount = cursor.u32();
        eco.floraRules = [];
        for (let r = 0; r < ruleCount; r++) eco.floraRules.push(readFloraRule(cursor));

        ecos.push(eco);
    }

    if (cursor.remaining !== 0) {
        throw new Error(
            `ecos: ${declared} entries left ${cursor.remaining} bytes unread — ` +
            `the record layout does not match this file`);
    }

    return ecos;
}

/**
 * Resolves each rule's flora name against the catalogue.
 *
 * Unresolved names are NOT an error. Z2 carries eight of them across its 116
 * rules: two empty strings, two named TEST, and four Debris_* entries in
 * z_debris_brick that no catalogue entry defines. They are authoring residue,
 * and a zone that ships with them is the normal case rather than a corrupt one
 * — throwing here would make the tool useless on the only data there is.
 *
 * The rule keeps a null `flora` and the name is reported, so a caller can see
 * what it cannot place instead of silently scattering nothing.
 */
function linkFloraRules(ecos, floras) {
    const byName = new Map(floras.map((f) => [f.name.toLowerCase(), f]));

    const unresolved = [];
    let resolved = 0;

    for (const eco of ecos) {
        for (const rule of eco.floraRules) {
            const flora = byName.get(rule.floraName.toLowerCase()) || null;
            rule.flora = flora;
            if (flora) {
                resolved++;
            } else {
                unresolved.push({ eco: eco.index, ecoName: eco.name, floraName: rule.floraName });
            }
        }
    }

    const referenced = new Set();
    for (const eco of ecos) {
        for (const rule of eco.floraRules) if (rule.flora) referenced.add(rule.flora.index);
    }

    return {
        resolved,
        unresolved,
        unreferenced: floras.filter((f) => !referenced.has(f.index))
    };
}

/**
 * Re-checks the range invariants the field naming rests on.
 *
 * Returned rather than thrown: a zone that violates them is not unreadable, it
 * means the reading of those floats as ranges is wrong, and that is worth
 * seeing rather than dying on.
 */
function checkRanges(ecos) {
    const problems = [];

    for (const eco of ecos) {
        for (const rule of eco.floraRules) {
            const where = `eco ${eco.index} (${eco.name}) rule '${rule.floraName}'`;
            if (rule.minScale > rule.maxScale)
                problems.push(`${where}: minScale ${rule.minScale} > maxScale ${rule.maxScale}`);
            if (rule.minSlope > rule.maxSlope)
                problems.push(`${where}: minSlope ${rule.minSlope} > maxSlope ${rule.maxSlope}`);
            if (rule.minAltitude > rule.maxAltitude)
                problems.push(`${where}: minAltitude ${rule.minAltitude} > maxAltitude ${rule.maxAltitude}`);
        }
    }

    return problems;
}

/** Everything above, from a path. */
function readZoneFlora(zonePath) {
    const buffer = fs.readFileSync(zonePath);
    const floras = readFloraTable(buffer);
    const ecos = readEcoTable(buffer);
    const links = linkFloraRules(ecos, floras);

    return { floras, ecos, links, rangeProblems: checkRanges(ecos) };
}

function round(v) { return Number(v.toFixed(4)); }

function toJson(zone, source) {
    return {
        source,
        floraTypes: zone.floras.length,
        floras: zone.floras.map((f) => ({
            index: f.index,
            name: f.name,
            texture: f.texture,
            model: f.model,
            unknown: [round(f.unknown0), round(f.unknown1), round(f.unknown2),
                      f.flag, round(f.unknown3), round(f.unknown4)]
        })),
        ecos: zone.ecos.map((e) => ({
            index: e.index,
            name: e.name,
            physicsMaterial: e.physicsMaterial,
            colorNxMap: e.colorNxMap,
            specNyMap: e.specNyMap,
            detailScale: round(e.detailScale),
            specMinMax: e.specMinMax.map(round),
            floraRules: e.floraRules.map((r) => ({
                flora: r.floraName,
                resolved: r.flora !== null,
                model: r.flora ? r.flora.model : null,
                density: round(r.density),
                scale: [round(r.minScale), round(r.maxScale)],
                slopeDegrees: [round(r.minSlopeDegrees), round(r.maxSlopeDegrees)],
                altitude: [round(r.minAltitude), round(r.maxAltitude)],
                unknown: r.unknown,
                tints: r.tints.map((t) => ({ hex: t.hex, rgba: t.rgba, weight: t.weight })),
                tintWeightTotal: r.tintWeightTotal
            }))
        })),
        physicsMaterials: [...new Set(zone.ecos.map((e) => e.physicsMaterial))].sort(),
        unresolvedReferences: zone.links.unresolved,
        unreferencedFloras: zone.links.unreferenced.map((f) => f.name)
    };
}

function main() {
    const argv = process.argv.slice(2);
    const outIndex = argv.findIndex((a) => a === '-o' || a === '--out');
    const outPath = outIndex >= 0 ? argv[outIndex + 1] : null;
    const files = argv.filter((a, i) => !a.startsWith('-') && i !== outIndex + 1);

    if (files.length !== 1) {
        console.error('usage: node zone-flora.js <file.zone> [-o <out.json>]');
        process.exit(2);
    }

    const file = files[0];
    const zone = readZoneFlora(file);
    const name = path.basename(file, path.extname(file));
    const dest = outPath || path.join(path.dirname(file), `${name}.flora.json`);

    fs.writeFileSync(dest, JSON.stringify(toJson(zone, path.basename(file)), null, 2), 'utf8');

    const ruleCount = zone.ecos.reduce((n, e) => n + e.floraRules.length, 0);
    const tintCount = zone.ecos.reduce(
        (n, e) => n + e.floraRules.reduce((m, r) => m + r.tints.length, 0), 0);

    console.log(`=== ${path.basename(file)} ===`);
    console.log(`  flora types    : ${zone.floras.length}`);
    console.log(`  ecos           : ${zone.ecos.length}`);
    console.log(`  flora rules    : ${ruleCount} (${tintCount} tints)`);
    console.log(`  materials      : ${[...new Set(zone.ecos.map((e) => e.physicsMaterial))].sort().join(' ')}`);

    console.log(`  references     : ${zone.links.resolved}/${ruleCount} resolved` +
                (zone.links.unresolved.length
                    ? `, ${zone.links.unresolved.length} dangling: ` +
                      zone.links.unresolved.map((u) => `'${u.floraName}'@${u.ecoName}`).join(' ')
                    : ''));

    console.log(`  unreferenced   : ${zone.links.unreferenced.length} catalogue entries unused`);

    console.log(`  range check    : ${zone.rangeProblems.length === 0
        ? 'every rule\'s scale, slope and altitude pairs are ordered'
        : `${zone.rangeProblems.length} rule(s) violate the range reading`}`);
    for (const p of zone.rangeProblems.slice(0, 10)) console.log(`      ${p}`);

    console.log(`  wrote ${dest}`);

    if (zone.rangeProblems.length) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = {
    sectionOffsets,
    readFloraTable,
    readEcoTable,
    readZoneFlora,
    linkFloraRules,
    checkRanges
};
