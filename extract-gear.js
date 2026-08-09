#!/usr/bin/env node
'use strict';

/*
 * extract-gear.js — pull the wearable item icons and derive a catalogue.
 *
 * The appearance screen needs three things per item: which body slot it goes
 * on, which category of thing it is, and a picture. All three are in the
 * icon's own filename, which the client names as:
 *
 *   Icon_Wear_SurvivorMale_<Slot>_<Category>[_<Variant>...][_<id>].dds
 *
 * for example
 *
 *   Icon_Wear_SurvivorMale_Feet_CombatBoots_657.dds
 *   Icon_Wear_SurvivorMale_Chest_TintTshirt_Plain_BattleRoyaleLogo.dds
 *   Icon_Wear_SurvivorMale_Head_Helmet_Tactical_ChipsScratches_298.dds
 *
 * So the catalogue is DERIVED FROM NAMES rather than decoded from a datasheet,
 * and that is a real limitation worth stating: the client certainly has an item
 * table somewhere with display names, rarities and set membership, and this is
 * not it. What names give reliably is the slot and the category — the two axes
 * the appearance screen navigates by — and a readable label. Rarity is NOT in
 * the name and is not invented here.
 *
 * Male icons only, and deliberately. The female set is a parallel tree with the
 * same slots; including both would double the import for a screen that shows
 * one character. Pass --female to build that side instead.
 *
 * Usage:
 *   node extract-gear.js [--female] [--out <dir>] [--limit <n per category>]
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { readPack, readEntry } = require('./pack');
const { packDir, dataPath } = require('./paths');

const PACK_DIR = packDir();
const MANIFEST = dataPath('manifest.json');
const DEFAULT_OUT = dataPath('gear');
const DDS2PNG = path.join(__dirname, 'dds2png.js');

/**
 * Slots, in the order the reference's SLOT strip shows them.
 *
 * Listed rather than discovered so the strip has a stable order — deriving it
 * from whatever the filesystem yields would reshuffle the player's icons every
 * time the corpus changed.
 */
const SLOT_ORDER = ['Head', 'Face', 'Eyes', 'Chest', 'Armor', 'Back', 'Hands', 'Legs', 'Feet'];

function parseArgs(argv) {
    const args = { out: DEFAULT_OUT, female: false, limit: 0 };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--out') args.out = argv[++i];
        else if (argv[i] === '--female') args.female = true;
        else if (argv[i] === '--limit') args.limit = Number(argv[++i]);
    }
    return args;
}

/** Splits an icon filename into slot, category and a readable label. */
function describe(name, sex) {
    const stem = name.replace(/\.(dds|DDS)$/, '');
    const prefix = `Icon_Wear_Survivor${sex}_`;
    if (!stem.startsWith(prefix)) return null;

    const parts = stem.slice(prefix.length).split('_');
    if (parts.length < 2) return null;

    const slot = parts[0];
    if (!SLOT_ORDER.includes(slot)) return null;

    const category = parts[1];

    // The tail is the variant. A purely numeric last part is an internal id
    // rather than a word, so it is dropped from the label but kept as the key
    // — two variants can otherwise collapse to the same name.
    const tail = parts.slice(2);
    const numeric = tail.length > 0 && /^\d+$/.test(tail[tail.length - 1]);
    const words = numeric ? tail.slice(0, -1) : tail;

    const label = [category, ...words]
        .join(' ')
        // "TintTshirt" -> "Tint Tshirt", "BattleRoyaleLogo" -> "Battle Royale Logo"
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .trim();

    return { stem, slot, category, label: label || category };
}

/**
 * Finds the 3D model an icon belongs to.
 *
 * The mapping is MANY-TO-ONE and cannot be computed, only searched: an icon is
 * `Icon_Wear_SurvivorMale_Feet_CombatBoots_657` and the model is
 * `SurvivorMale_Feet_CombatBoots`, but plenty of icons are texture variants of
 * one mesh and carry extra words the model does not have
 * (`..._Chest_Shirt_Henley_Plaid` all wear `SurvivorMale_Chest_Shirt_Henley`).
 * So the tail is trimmed one word at a time until a converted model matches.
 *
 * Resolves 356 of 365 icons. The nine that do not are variants whose base mesh
 * is named differently again — the TintTshirt and Leggings families — and they
 * are recorded as unresolved rather than guessed at, because attaching the
 * wrong garment is worse than attaching none.
 */
function resolveModel(stem, converted) {
    let parts = stem.replace(/^Icon_Wear_/i, '').split('_');
    while (parts.length >= 3) {
        const candidate = parts.join('_');
        if (converted.has(candidate)) return candidate;
        parts.pop();
    }
    return null;
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    const sex = args.female ? 'Female' : 'Male';

    const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    const names = Object.keys(manifest.files);

    const wanted = [];
    for (const name of names) {
        if (!/^Icon_Wear_Survivor(Male|Female)_.*\.dds$/i.test(name)) continue;
        const described = describe(name, sex);
        if (described) wanted.push({ name, ...described });
    }

    // Group, order, and optionally cap.
    const bySlot = new Map();
    for (const item of wanted) {
        if (!bySlot.has(item.slot)) bySlot.set(item.slot, new Map());
        const categories = bySlot.get(item.slot);
        if (!categories.has(item.category)) categories.set(item.category, []);
        categories.get(item.category).push(item);
    }

    // Which wearables convert-asset.js has actually produced geometry for.
    // Read from disk rather than assumed, so an item can never name a model
    // that is not there.
    const ASSET_DIR = dataPath('assets');
    const convertedModels = new Set(
        fs.existsSync(ASSET_DIR)
            ? fs.readdirSync(ASSET_DIR).filter((d) =>
                  /^Survivor(Male|Female)_/i.test(d) &&
                  fs.existsSync(path.join(ASSET_DIR, d, `${d}.obj`)))
            : []);

    const selected = [];
    const catalogue = { generated: new Date().toISOString(), sex, slots: [] };

    for (const slot of SLOT_ORDER) {
        const categories = bySlot.get(slot);
        if (!categories) continue;

        const slotEntry = { slot, categories: [] };

        for (const [category, items] of [...categories].sort((a, b) => a[0].localeCompare(b[0]))) {
            items.sort((a, b) => a.stem.localeCompare(b.stem));
            const capped = args.limit > 0 ? items.slice(0, args.limit) : items;

            slotEntry.categories.push({
                category,
                items: capped.map((i) => ({
                    id: i.stem,
                    label: i.label,
                    model: resolveModel(i.stem, convertedModels),
                })),
            });

            selected.push(...capped);
        }

        catalogue.slots.push(slotEntry);
    }

    // ---- extract ----
    fs.mkdirSync(args.out, { recursive: true });
    const pngDir = path.join(args.out, 'png');
    fs.mkdirSync(pngDir, { recursive: true });

    const byPack = new Map();
    for (const item of selected) {
        const entry = manifest.files[item.name];
        if (!entry) continue;
        if (!byPack.has(entry.pack)) byPack.set(entry.pack, []);
        byPack.get(entry.pack).push(item);
    }

    let extracted = 0;
    for (const [packName, items] of byPack) {
        const buffer = fs.readFileSync(path.join(PACK_DIR, packName));
        const { entries } = readPack(buffer);

        const index = new Map();
        for (const entry of entries) index.set(entry.name.toLowerCase(), entry);

        for (const item of items) {
            const entry = index.get(item.name.toLowerCase());
            if (!entry) continue;
            fs.writeFileSync(path.join(args.out, item.name), readEntry(buffer, entry));
            extracted++;
        }
    }

    // ---- decode ----
    let decoded = 0;
    const failed = [];
    for (const item of selected) {
        const src = path.join(args.out, item.name);
        if (!fs.existsSync(src)) continue;
        const dst = path.join(pngDir, `${item.stem}.png`);
        try {
            execFileSync(process.execPath, [DDS2PNG, src, '--out', dst], { stdio: 'pipe' });
            decoded++;
        } catch (e) {
            failed.push(item.stem);
        }
    }

    // Drop anything that failed to decode, so the catalogue never names a
    // picture that is not there — a catalogue entry with no icon is a hole in
    // the grid that looks like a layout bug.
    if (failed.length) {
        const dead = new Set(failed);
        for (const slot of catalogue.slots) {
            for (const category of slot.categories) {
                category.items = category.items.filter((i) => !dead.has(i.id));
            }
            slot.categories = slot.categories.filter((c) => c.items.length > 0);
        }
    }

    catalogue.itemCount = catalogue.slots.reduce(
        (n, s) => n + s.categories.reduce((m, c) => m + c.items.length, 0), 0);

    fs.writeFileSync(
        path.join(args.out, 'gear-catalogue.json'),
        JSON.stringify(catalogue, null, 1));

    console.log(`slots      : ${catalogue.slots.length}`);
    console.log(`categories : ${catalogue.slots.reduce((n, s) => n + s.categories.length, 0)}`);
    console.log(`items      : ${catalogue.itemCount}`);

    let withModel = 0;
    for (const slot of catalogue.slots)
        for (const category of slot.categories)
            for (const item of category.items) if (item.model) withModel++;
    console.log(`with model : ${withModel} / ${catalogue.itemCount}`);
    console.log(`extracted  : ${extracted}, decoded ${decoded}, failed ${failed.length}`);
    console.log(`wrote      : ${path.join(args.out, 'gear-catalogue.json')}`);
}

if (require.main === module) main();
