#!/usr/bin/env node
'use strict';

/*
 * backfill-material-params.js — add the DMAT parameter block to asset.json
 * files that were converted before convert-asset.js emitted one.
 *
 * WHY A SEPARATE SCRIPT
 *
 * The alternative is re-running convert-asset.js over the corpus, and that
 * re-exports every mesh, every collision hull and every texture to change one
 * key in a JSON file. This reads each existing asset.json, re-parses only the
 * .dme it already names, and rewrites the JSON in place. Nothing else on disk is
 * touched — no .obj, no .png, no .skin, no .cdt.
 *
 * That is the whole point: the blast radius is one field in one file per asset,
 * so a bad run is recoverable by re-running rather than by re-converting.
 *
 * IDEMPOTENT. Re-running finds the same values and rewrites the same bytes.
 * `--check` reports what would change and writes nothing.
 *
 * The `generated` timestamp is deliberately NOT bumped: it records when the
 * geometry and textures were converted, and this pass converts neither. Bumping
 * it would make every asset look freshly exported to anything that trusts it for
 * staleness — including ZoneModelLibrary's provenance check, which would then
 * rebuild all 834 prefabs for a metadata edit.
 *
 * Usage:
 *   node backfill-material-params.js [--assets <dir>] [--manifest <path>] [--check]
 */

const fs = require('fs');
const path = require('path');
const { Assets } = require('./resolve-asset.js');
const { parseDme } = require('./parse-dme.js');
const { resolveMaterialParams } = require('./material-params.js');
const { dataPath } = require('./paths');

const DEFAULT_ASSETS = dataPath('assets');
const DEFAULT_MANIFEST = dataPath('manifest.json');

const MATERIALS_NOTE =
    'materials[] is the DMAT parameter block: the effect uniforms, keyed by Jenkins over the name ' +
    'with the g_ prefix stripped. Unnamed parameters are kept under unresolved[] with their raw hash ' +
    'rather than dropped. Texture parameters are omitted — their nameHash is the semanticHash and ' +
    'they are already in textures[]. See material-params.js.';

function main() {
    const argv = process.argv.slice(2);
    const flag = (name, fallback) => {
        const i = argv.indexOf(name);
        return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
    };
    const assetsDir = flag('--assets', DEFAULT_ASSETS);
    const manifestPath = flag('--manifest', DEFAULT_MANIFEST);
    const checkOnly = argv.includes('--check');

    const assets = new Assets(manifestPath);

    const dirs = fs.readdirSync(assetsDir).filter((d) => {
        try { return fs.statSync(path.join(assetsDir, d)).isDirectory(); } catch { return false; }
    });

    let written = 0, unchanged = 0, noModel = 0, added = 0, failed = 0;
    const failures = [];
    const defHashes = new Map();
    let totalParams = 0, totalUnresolved = 0;

    for (const dirName of dirs) {
        const jsonPath = path.join(assetsDir, dirName, 'asset.json');
        if (!fs.existsSync(jsonPath)) continue;

        let record;
        try { record = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); }
        catch (err) { failures.push(`${dirName}: unreadable asset.json — ${err.message}`); failed++; continue; }

        /* The .dme this asset was actually built from. Re-derived from the
         * record rather than guessed from the folder name, so an asset that fell
         * back to a LOD gets the LOD's materials and not the base model's. */
        const source = record.model && record.model.source;
        if (!source) { noModel++; continue; }

        let materials;
        try {
            const canon = assets.canonical(source);
            if (!canon) throw new Error(`not in manifest: ${source}`);
            materials = resolveMaterialParams(parseDme(assets.read(canon)));
        } catch (err) {
            failures.push(`${dirName}: ${err.message}`);
            failed++;
            continue;
        }

        for (const m of materials) {
            defHashes.set(m.definitionHash, (defHashes.get(m.definitionHash) || 0) + 1);
            totalParams += Object.keys(m.params).length;
            totalUnresolved += m.unresolved.length;
        }

        const before = JSON.stringify(record.materials || null);
        const after = JSON.stringify(materials);
        if (before === after) { unchanged++; continue; }
        if (!record.materials) added++;

        if (checkOnly) { written++; continue; }

        /* Rebuilt key by key so `materials` lands next to `tints` rather than at
         * the end — the file is read by humans as often as by code, and the
         * texture/tint/material trio belongs together. */
        const out = {};
        for (const [k, v] of Object.entries(record)) {
            out[k] = v;
            if (k === 'tints') out.materials = materials;
        }
        if (!out.materials) out.materials = materials;
        if (out.notes && typeof out.notes === 'object') out.notes.materials = MATERIALS_NOTE;

        fs.writeFileSync(jsonPath, JSON.stringify(out, null, 1), 'utf8');
        written++;
    }

    const verb = checkOnly ? 'would rewrite' : 'rewrote';
    console.log(`${verb} ${written} asset.json  (${added} gained a materials block, ${unchanged} already current)`);
    console.log(`skipped ${noModel} with no model; ${failed} failed`);
    console.log(`named parameters ${totalParams}, unresolved ${totalUnresolved}` +
        (totalParams + totalUnresolved > 0
            ? `  (${(100 * totalParams / (totalParams + totalUnresolved)).toFixed(1)}% named)`
            : ''));

    const top = [...defHashes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
    console.log('\ndefinitionHash histogram (top 10):');
    for (const [h, n] of top) console.log(`  ${String(n).padStart(5)}  ${h}`);

    if (failures.length) {
        console.log(`\nfailures (${failures.length}):`);
        for (const f of failures.slice(0, 20)) console.log('  ' + f);
    }
}

if (require.main === module) main();
