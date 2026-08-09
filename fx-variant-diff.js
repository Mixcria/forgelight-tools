#!/usr/bin/env node
'use strict';

/*
 * fx-variant-diff.js — which cbuffer variables are live in which blob of an
 * effect, and therefore at which stage a parameter actually acts?
 *
 * A DXBC header marks a variable [unused] when no instruction in that shader
 * references it. That turns "does g_GradientSelection do anything, and where"
 * from a question about names into a table, which is the whole point: an
 * effect ships one blob per shader per variant, and reading a single blob
 * cannot tell a parameter that is genuinely dead from one that is live in a
 * stage or variant you did not look at.
 *
 * The worked example. SuperStructure ships 28 blobs, and in the pixel shader
 * that does the colour composition the seven gradient parameters are all
 * [unused] — which reads as "the gradient is unconditional" and is wrong. Over
 * all 28: they are USED in 8 of the 10 vertex shaders and in NONE of the 14
 * pixel shaders, so they are a vertex-stage quantity; and g_GradientSelection
 * is live in only 4 of those 8, which is the variant axis. g_GradientEnabled
 * is USED in 0 of 26 — resolved before compilation, not a runtime uniform at
 * all.
 *
 * Instruction counts are printed alongside because they identify variant pairs
 * cheaply: SuperStructure's eight pulsing pixel shaders are each exactly 12
 * instructions longer than a non-pulsing twin, which is what establishes the
 * pulse as a draw-style variant rather than part of the base composition.
 *
 * Usage:
 *   node fx-disasm.js <Effect> -o <dir>          # produce the .asm files first
 *   node fx-variant-diff.js <dir> [param...]     # defaults to the gradient set
 */

const fs = require('fs');
const path = require('path');

const dir = process.argv[2] && !process.argv[2].startsWith('g_')
    ? process.argv[2]
    : '.';
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.asm')).sort();

const WANT = process.argv.slice(3).length
    ? process.argv.slice(3)
    : ['g_GradientEnabled', 'g_GradientCount', 'g_GradientSelection', 'g_GradientCell',
       'g_GradientRandomDirX', 'g_GradientRandomDirY', 'g_GradientRandomDirZ'];

const rows = [];
for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const stage = /_vs_/.test(f) ? 'vs' : 'ps';

    // "//   <type> <name>;   // Offset:  N Size:  M [unused]"
    const live = new Map();
    const re = /^\/\/\s+\S+\s+(\w+)(\[\d+\])?;\s+\/\/ Offset:\s+(\d+) Size:\s+(\d+)(\s+\[unused\])?/gm;
    let m;
    while ((m = re.exec(text)) !== null) {
        live.set(m[1], { offset: Number(m[3]), used: !m[5] });
    }

    // which textures does this blob declare?
    const tex = [...text.matchAll(/^\/\/ (g_\w+)\s+texture/gm)].map((x) => x[1]);
    rows.push({ file: f, stage, live, tex, instr: (/Approximately (\d+) instruction/.exec(text) || [])[1] });
}

console.log(`${rows.length} blobs\n`);
const head = 'blob'.padEnd(42) + 'st  instr  ' + WANT.map((w) => w.replace('g_Gradient', 'G.').replace('g_', '').slice(0, 9).padEnd(10)).join('');
console.log(head);
console.log('-'.repeat(head.length));

for (const r of rows) {
    const cells = WANT.map((w) => {
        const e = r.live.get(w);
        return (e === undefined ? '-' : e.used ? 'USED' : 'unused').padEnd(10);
    });
    console.log(r.file.replace('SuperStructure_', '').replace('.asm', '').padEnd(42) +
                r.stage.padEnd(4) + String(r.instr || '?').padStart(5) + '  ' + cells.join(''));
}

console.log('\n=== summary: blobs where each is USED ===');
for (const w of WANT) {
    const used = rows.filter((r) => r.live.get(w) && r.live.get(w).used);
    const present = rows.filter((r) => r.live.has(w));
    console.log(`  ${w.padEnd(24)} USED in ${used.length}/${present.length} blobs that declare it` +
                (used.length ? `  [${used.map((r) => r.file.replace('SuperStructure_', '').replace(/_off\d+\.asm/, '')).join(', ')}]` : ''));
}
