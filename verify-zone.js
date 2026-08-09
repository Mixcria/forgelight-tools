#!/usr/bin/env node
'use strict';

/*
 * verify-zone.js — independent checks on a parsed zone dump.
 *
 * The parser's own checks (declared instance counts, exact section boundary)
 * prove the walk stayed in step with the file. They say nothing about whether
 * what came out is meaningful. These two do, and they fail in different ways:
 *
 *   1. Do the model names resolve? Names are read as raw bytes, so a
 *      misaligned parse yields plausible-looking strings that resolve against
 *      nothing. Checking them against the global pack manifest tests the names
 *      against 55k real filenames that this tool had no hand in producing.
 *
 *   2. Do positions cluster? A misread offset or a wrong stride produces
 *      coordinates that are finite, in-range, and uniformly scattered. Real
 *      level data is the opposite of uniform — props sit in buildings, along
 *      roads, around towns. That is measured here with the index of
 *      dispersion (variance/mean of grid occupancy), which is 1 for a uniform
 *      random scatter by definition and rises with clustering. An ASCII map is
 *      printed alongside, because a number showing structure and a picture
 *      showing a recognisable map are different claims.
 *
 * Usage: node verify-zone.js <parsed.json> [--manifest <manifest.json>] [--map-size N]
 */

const fs = require('fs');
const path = require('path');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');

function resolveNames(objects, manifestPath) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    // Case-insensitive: the packs use inconsistent casing (LOD0 vs Lod0).
    const index = new Map();
    for (const name of Object.keys(manifest.files)) index.set(name.toLowerCase(), name);

    const counts = new Map();
    for (const o of objects) counts.set(o.model, (counts.get(o.model) || 0) + 1);

    const resolved = [];
    const missing = [];
    for (const [model, instances] of counts) {
        if (index.has(model.toLowerCase())) resolved.push({ model, instances });
        else missing.push({ model, instances });
    }

    const resolvedInstances = resolved.reduce((s, r) => s + r.instances, 0);
    const missingInstances = missing.reduce((s, r) => s + r.instances, 0);

    return {
        manifestEntries: index.size,
        uniqueModels: counts.size,
        resolved: resolved.length,
        missing: missing.sort((a, b) => b.instances - a.instances),
        resolvedInstances,
        missingInstances
    };
}

/**
 * Grid resolution for the dispersion test, chosen from the sample size.
 *
 * A fixed grid silently breaks at low density. At 256x256 the 1663-instance
 * LoginZone averages 0.03 points per cell, so nearly every occupied cell holds
 * exactly one point, variance tracks the mean, and the ratio collapses to ~1 —
 * reporting "indistinguishable from random" for data that is plainly
 * structured. The statistic is only meaningful when cells hold several points,
 * so the grid is sized to target that and the achieved mean is reported so a
 * thin sample stays visible rather than being quietly mis-scored.
 */
const TARGET_MEAN_PER_CELL = 10;

function chooseCells(count) {
    return Math.max(8, Math.min(256, Math.round(Math.sqrt(count / TARGET_MEAN_PER_CELL))));
}

/**
 * Index of dispersion over a regular grid of the XZ plane.
 *
 * Uniform random points give variance/mean of 1 regardless of density, which is
 * what makes this a usable threshold rather than a number needing calibration.
 * Empty cells are included: excluding them would discard exactly the evidence
 * of clustering.
 */
function dispersion(objects, cells) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const o of objects) {
        if (o.position.x < minX) minX = o.position.x;
        if (o.position.x > maxX) maxX = o.position.x;
        if (o.position.z < minZ) minZ = o.position.z;
        if (o.position.z > maxZ) maxZ = o.position.z;
    }

    const spanX = maxX - minX || 1;
    const spanZ = maxZ - minZ || 1;
    const grid = new Float64Array(cells * cells);

    for (const o of objects) {
        const cx = Math.min(cells - 1, Math.floor((o.position.x - minX) / spanX * cells));
        const cz = Math.min(cells - 1, Math.floor((o.position.z - minZ) / spanZ * cells));
        grid[cz * cells + cx]++;
    }

    let sum = 0;
    for (const v of grid) sum += v;
    const mean = sum / grid.length;

    let variance = 0;
    for (const v of grid) variance += (v - mean) * (v - mean);
    variance /= grid.length;

    let empty = 0;
    for (const v of grid) if (v === 0) empty++;

    return {
        bounds: { minX, maxX, minZ, maxZ },
        cells,
        mean,
        variance,
        indexOfDispersion: variance / mean,
        emptyCells: empty,
        emptyFraction: empty / grid.length,
        grid
    };
}

function drawMap(stats, width) {
    const { grid, cells } = stats;
    const scale = cells / width;

    // Log ramp: linear scaling makes dense towns saturate and roads vanish.
    const ramp = ' .:-=+*#%@';
    let peak = 0;
    for (const v of grid) if (v > peak) peak = v;

    const rows = [];
    for (let y = 0; y < width; y++) {
        let row = '';
        for (let x = 0; x < width; x++) {
            let total = 0;
            for (let sy = Math.floor(y * scale); sy < Math.floor((y + 1) * scale); sy++)
                for (let sx = Math.floor(x * scale); sx < Math.floor((x + 1) * scale); sx++)
                    total += grid[sy * cells + sx];

            const level = total === 0 ? 0
                : Math.min(ramp.length - 1, 1 + Math.floor(Math.log(total) / Math.log(peak + 1) * (ramp.length - 2)));
            row += ramp[level];
        }
        rows.push(row);
    }
    return rows;
}

function main() {
    const argv = process.argv.slice(2);
    const manIndex = argv.indexOf('--manifest');
    const manifestPath = manIndex >= 0 ? argv[manIndex + 1] : DEFAULT_MANIFEST;
    const sizeIndex = argv.indexOf('--map-size');
    const mapSize = sizeIndex >= 0 ? Number(argv[sizeIndex + 1]) : 64;

    /* The index guards matter: a missing flag gives an index of -1, and an
     * unguarded -1 + 1 excludes argument 0 — which is the input file. */
    const files = argv.filter((a, i) =>
        !a.startsWith('-') &&
        !(manIndex >= 0 && i === manIndex + 1) &&
        !(sizeIndex >= 0 && i === sizeIndex + 1));
    if (files.length !== 1) {
        console.error('usage: node verify-zone.js <parsed.json> [--manifest <manifest.json>] [--map-size N]');
        process.exit(2);
    }

    const parsed = JSON.parse(fs.readFileSync(files[0], 'utf8'));
    const objects = parsed.objects;

    console.log(`=== ${path.basename(files[0])} ===`);
    console.log(`  instances      : ${objects.length}`);
    console.log('');

    // --- Check 1: names resolve through the manifest -----------------------
    const names = resolveNames(objects, manifestPath);
    console.log('  MODEL NAME RESOLUTION');
    console.log(`    manifest holds  : ${names.manifestEntries} files`);
    console.log(`    unique models   : ${names.uniqueModels}`);
    console.log(`    resolved        : ${names.resolved}/${names.uniqueModels} ` +
                `(${(names.resolved / names.uniqueModels * 100).toFixed(2)}%)`);
    console.log(`    instances       : ${names.resolvedInstances}/${objects.length} ` +
                `(${(names.resolvedInstances / objects.length * 100).toFixed(4)}%)`);
    if (names.missing.length > 0) {
        console.log(`    unresolved      :`);
        for (const m of names.missing.slice(0, 12))
            console.log(`        ${m.model}  (${m.instances} instances)`);
        if (names.missing.length > 12) console.log(`        ... and ${names.missing.length - 12} more`);
    }
    console.log('');

    // --- Check 2: positions cluster ---------------------------------------
    const stats = dispersion(objects, chooseCells(objects.length));
    console.log('  SPATIAL DISTRIBUTION');
    console.log(`    extent X        : ${stats.bounds.minX.toFixed(1)} .. ${stats.bounds.maxX.toFixed(1)}`);
    console.log(`    extent Z        : ${stats.bounds.minZ.toFixed(1)} .. ${stats.bounds.maxZ.toFixed(1)}`);
    console.log(`    grid            : ${stats.cells}x${stats.cells}, mean ${stats.mean.toFixed(2)} per cell`);
    console.log(`    empty cells     : ${stats.emptyCells} (${(stats.emptyFraction * 100).toFixed(1)}%)`);
    console.log(`    dispersion      : ${stats.indexOfDispersion.toFixed(1)}  ` +
                `(1.0 = uniform random; higher = clustered)`);

    /* Below a few points per cell the statistic degenerates toward 1 whatever
     * the data does, so say so rather than return a verdict it cannot support. */
    const verdict = stats.mean < 2
        ? `sample too thin at ${stats.mean.toFixed(2)} points per cell — dispersion not meaningful here`
        : stats.indexOfDispersion > 10
            ? 'strongly clustered — consistent with authored level data'
            : stats.indexOfDispersion > 2
                ? 'clustered'
                : 'NOT clustered — indistinguishable from random scatter, parse is suspect';
    console.log(`    verdict         : ${verdict}`);
    console.log('');

    console.log(`  TOP-DOWN DENSITY (X right, Z down, log scale)`);
    for (const row of drawMap(stats, mapSize)) console.log('    |' + row + '|');
}

if (require.main === module) main();
