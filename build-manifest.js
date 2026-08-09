#!/usr/bin/env node
'use strict';

/*
 * build-manifest.js — one index over every .pack in an Assets directory.
 *
 * Each pack's directory chain is walked with the shared reader in pack.js, so
 * the manifest can never disagree with the extractor about where a file lives.
 *
 * A name is not unique across packs, so the manifest cannot be a flat
 * name -> location map without deciding which location wins and throwing the
 * rest away. It records both: `files` holds the winning entry for every name
 * (first pack in numeric order), and `duplicates` holds the full list of
 * locations for the names that appear more than once, so nothing is lost.
 *
 * Usage: node build-manifest.js <assets-dir> <out.json>
 */

const fs = require('fs');
const path = require('path');
const { readPack, formatBytes } = require('./pack');

function listPacks(dir) {
    return fs
        .readdirSync(dir)
        .filter((f) => f.toLowerCase().endsWith('.pack'))
        .sort();
}

function build(dir) {
    const packs = listPacks(dir);
    if (packs.length === 0) throw new Error(`no .pack files in ${dir}`);

    /* name -> [{pack, offset, size, crc32}], insertion-ordered by pack. */
    const locations = new Map();
    const packStats = [];
    const failures = [];

    for (const pack of packs) {
        const full = path.join(dir, pack);
        let result;

        try {
            const buffer = fs.readFileSync(full);
            result = readPack(buffer);
        } catch (err) {
            /*
             * A pack that will not parse is reported, never skipped silently —
             * a manifest missing a whole archive looks exactly like a manifest
             * of an archive that happened to be empty.
             */
            failures.push({ pack, message: err.message });
            continue;
        }

        for (const e of result.entries) {
            const loc = { pack, offset: e.offset, size: e.length, crc32: e.crc32 };
            const existing = locations.get(e.name);
            if (existing) existing.push(loc);
            else locations.set(e.name, [loc]);
        }

        packStats.push({
            pack,
            files: result.entries.length,
            chunks: result.chunkCount,
            bytes: result.entries.reduce((s, e) => s + e.length, 0)
        });

        process.stderr.write(
            `\r${packStats.length}/${packs.length} packs, ${locations.size} unique names   `
        );
    }

    process.stderr.write('\n');

    const files = {};
    const duplicates = {};
    let totalEntries = 0;

    for (const [name, locs] of locations) {
        totalEntries += locs.length;
        const first = locs[0];
        files[name] = { pack: first.pack, offset: first.offset, size: first.size, crc32: first.crc32 };
        if (locs.length > 1) duplicates[name] = locs;
    }

    return { packs, packStats, files, duplicates, totalEntries, failures };
}

function main() {
    const [dir, out] = process.argv.slice(2);
    if (!dir || !out) {
        console.error('usage: node build-manifest.js <assets-dir> <out.json>');
        process.exit(2);
    }

    const started = Date.now();
    const r = build(dir);

    const manifest = {
        generated: new Date().toISOString(),
        source: path.resolve(dir),
        packCount: r.packs.length,
        entryCount: r.totalEntries,
        uniqueNames: Object.keys(r.files).length,
        duplicateNames: Object.keys(r.duplicates).length,
        packs: r.packStats,
        files: r.files,
        duplicates: r.duplicates
    };

    fs.writeFileSync(out, JSON.stringify(manifest, null, 1));

    const bytes = r.packStats.reduce((s, p) => s + p.bytes, 0);
    console.log(`packs          : ${r.packs.length} (${r.failures.length} failed)`);
    console.log(`entries        : ${r.totalEntries}`);
    console.log(`unique names   : ${manifest.uniqueNames}`);
    console.log(`duplicate names: ${manifest.duplicateNames}`);
    console.log(`payload        : ${formatBytes(bytes)}`);
    console.log(`wrote          : ${out} (${formatBytes(fs.statSync(out).size)})`);
    console.log(`elapsed        : ${((Date.now() - started) / 1000).toFixed(1)}s`);

    for (const f of r.failures) console.log(`  FAILED ${f.pack}: ${f.message}`);
    if (r.failures.length > 0) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = { build };
