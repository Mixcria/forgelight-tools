#!/usr/bin/env node
'use strict';

/*
 * verify-collision.js — check extracted collision geometry against the visual mesh.
 *
 * The .cdt parser's own checks (walk lands on EOF, blockCount agrees, indices in
 * range, PhysX weld cross-check) prove the walk stayed in step with the file.
 * They cannot show the numbers mean anything: a wrong float offset yields
 * coordinates that are finite, in range, and consistent with themselves.
 *
 * The visual mesh is the independent source. It came out of a different file
 * (.dme), through a different parser, and collision geometry for a prop is
 * expected to occupy roughly the same box as the thing you can see. So the test
 * is whether the two boxes agree.
 *
 * "Roughly" is doing real work and the thresholds are deliberately loose:
 * collision meshes are authored simplifications. A fence's collision may be a
 * slab, a tree's may cover the trunk only, and a mesh with thin decorative
 * geometry will have collision noticeably smaller than its visual bounds. What
 * would indicate a parse fault is the opposite — collision much LARGER than the
 * visual mesh, or centred somewhere else entirely, since nothing about authoring
 * produces that.
 *
 * Usage: node verify-collision.js <assets-root>
 */

const fs = require('fs');
const path = require('path');
const { dataPath } = require('./paths');

function objBounds(file) {
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    let count = 0;

    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (line.charCodeAt(0) !== 118 || line.charCodeAt(1) !== 32) continue; // 'v '
        const p = line.slice(2).trim().split(/\s+/);
        for (let a = 0; a < 3; a++) {
            const v = Number(p[a]);
            if (!Number.isFinite(v)) return null;
            if (v < lo[a]) lo[a] = v;
            if (v > hi[a]) hi[a] = v;
        }
        count++;
    }
    return count > 0 ? { lo, hi, count } : null;
}

function main() {
    const root = process.argv[2] || dataPath('assets');
    const dirs = fs.readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name !== '_textures').map((d) => d.name);

    let pairs = 0;
    let contained = 0, oversize = 0, offCentre = 0;
    const ratios = [];
    const worst = [];

    for (const dir of dirs) {
        const visual = path.join(root, dir, `${dir}.obj`);
        const collision = path.join(root, dir, `${dir}.collision.obj`);
        if (!fs.existsSync(visual) || !fs.existsSync(collision)) continue;

        const v = objBounds(visual);
        const c = objBounds(collision);
        if (!v || !c) continue;
        pairs++;

        const vSpan = [0, 1, 2].map((i) => v.hi[i] - v.lo[i]);
        const cSpan = [0, 1, 2].map((i) => Math.max(0, c.hi[i] - c.lo[i]));
        const scale = Math.max(...vSpan, 1e-4);

        /* A ratio needs a denominator. Flat props — window glass, signs — have a
         * visual span of exactly zero on one axis while their collision has a
         * real millimetre thickness, so that axis produces ratios in the
         * hundreds and flags perfectly good geometry. Ratios are therefore taken
         * only on axes with a meaningful extent, and the degenerate ones are
         * checked in absolute terms instead: a thin shell around a plane is
         * expected, a thick slab is not.
         *
         * Normalising drift by the object's largest span rather than per-axis is
         * the same correction: per-axis divides by that same zero. */
        const meaningful = [0, 1, 2].filter((i) => vSpan[i] > 0.01 * scale && vSpan[i] > 1e-3);
        const degenerate = [0, 1, 2].filter((i) => !meaningful.includes(i));

        const ratio = meaningful.map((i) => cSpan[i] / vSpan[i]);
        const maxRatio = ratio.length ? Math.max(...ratio) : 1;
        if (ratio.length) ratios.push(ratio.reduce((s, r) => s + r, 0) / ratio.length);

        // On a flat axis, collision thicker than 25cm would be genuinely odd.
        const thickDegenerate = degenerate.some((i) => cSpan[i] > 0.25);

        /* Containment with 5% slack, plus an absolute floor so a flat axis gets
         * a real tolerance rather than zero. */
        const slack = [0, 1, 2].map((i) => Math.max(vSpan[i] * 0.05, 0.05));
        const inside = [0, 1, 2].every((i) =>
            c.lo[i] >= v.lo[i] - slack[i] && c.hi[i] <= v.hi[i] + slack[i]);

        if (inside) contained++;
        if (maxRatio > 1.25 || thickDegenerate) oversize++;

        const drift = Math.max(...[0, 1, 2].map((i) =>
            Math.abs(((c.lo[i] + c.hi[i]) / 2) - ((v.lo[i] + v.hi[i]) / 2)) / scale));
        if (drift > 0.25) offCentre++;

        if (worst.length < 2000) worst.push({ dir, maxRatio, drift, inside });
    }

    ratios.sort((a, b) => a - b);
    const pct = (n) => `${(n / pairs * 100).toFixed(1)}%`;
    const at = (q) => ratios[Math.min(ratios.length - 1, Math.floor(ratios.length * q))];

    console.log('=== collision vs visual mesh ===');
    console.log(`  asset pairs compared     : ${pairs}`);
    console.log('');
    console.log(`  collision inside visual  : ${contained} (${pct(contained)})   <- must be high`);
    console.log(`  collision >125% of visual: ${oversize} (${pct(oversize)})   <- must be low`);
    console.log(`  centre drift >25%        : ${offCentre} (${pct(offCentre)})   <- must be low`);
    console.log('');
    console.log('  size ratio (collision extent / visual extent), mean of 3 axes:');
    console.log(`    10th pct ${at(0.10).toFixed(3)}   median ${at(0.50).toFixed(3)}   90th pct ${at(0.90).toFixed(3)}`);
    console.log('');

    const flagged = worst.filter((w) => w.maxRatio > 1.25 || w.drift > 0.25)
        .sort((a, b) => b.maxRatio - a.maxRatio).slice(0, 10);
    if (flagged.length === 0) {
        console.log('  nothing flagged');
    } else {
        console.log('  flagged (largest ratio first):');
        for (const f of flagged) {
            console.log(`    ${f.dir.slice(0, 46).padEnd(48)} ratio ${f.maxRatio.toFixed(2)}  drift ${f.drift.toFixed(2)}`);
        }
    }
}

if (require.main === module) main();
