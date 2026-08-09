#!/usr/bin/env node
'use strict';

/*
 * reexport-uv-fix.js — re-export every mesh the old UV scanner got wrong, and
 * prove per batch that it is now right.
 *
 * Two failure modes, kept as separate batches because they are different bugs
 * with different evidence:
 *
 *   no-uv       The old scanner found nothing and the mesh exported with no
 *               texture coordinates at all. Almost entirely BumpRigid, whose
 *               12-byte second stream was skipped by a `bytesPerVertex === 12`
 *               guard meant to exclude a position-only stream.
 *
 *   wrong-lane  The old scanner found a lane and it was not Texcoord0 —
 *               usually Texcoord1, because a minScore gate disqualified any
 *               Texcoord0 whose unwrap tiles outside the unit square. These are
 *               the dangerous ones: they render, they look plausible, and they
 *               are textured against the wrong unwrap.
 *
 * VERIFICATION IS THE POINT. These cannot be checked by eye — a wrong lightmap
 * unwrap on a building looks like a building. So every re-exported mesh is
 * checked against assertions that fail loudly:
 *
 *   1. the UV lane used is EXACTLY the declared Texcoord0 (stream and offset)
 *   2. the OBJ carries one `vt` per `v`
 *   3. positions are unchanged — the fix touches UVs only, so a moved vertex
 *      means something else broke
 *   4. for wrong-lane meshes, the new UVs actually DIFFER from the old ones;
 *      a mesh classified as wrong that exports identically was misclassified
 *   5. for no-uv meshes, UVs now exist where none did
 *
 * Anything that fails is reported by name and counted; the exit code is
 * non-zero if any assertion fails.
 *
 * Usage:
 *   node reexport-uv-fix.js --out <dir> [--limit N] [--manifest <path>]
 */

const fs = require('fs');
const path = require('path');
const { Assets } = require('./resolve-asset.js');
const { parseDme } = require('./parse-dme.js');
const { loadLayoutTable, findElement } = require('./vertex-layout.js');
const dme2obj = require('./dme2obj.js');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');

/* The pre-fix findUvs, verbatim, so the classification is against what actually
 * shipped rather than against a reconstruction of it. */
function findUvsOld(mesh, minScore = 0.5) {
    const qualifying = [];
    for (const [streamIndex, s] of mesh.streams.entries()) {
        if (s.bytesPerVertex === 12) continue;
        for (let off = 0; off + 4 <= s.bytesPerVertex; off += 4) {
            let inside = 0, total = 0, finite = true;
            for (let v = 0; v < mesh.vertexCount; v++) {
                const b = v * s.bytesPerVertex + off;
                const u = dme2obj.half(s.data.readUInt16LE(b));
                const w = dme2obj.half(s.data.readUInt16LE(b + 2));
                if (!Number.isFinite(u) || !Number.isFinite(w)) { finite = false; break; }
                for (const t of [u, w]) { total++; if (t >= -0.05 && t <= 1.05) inside++; }
            }
            if (!finite || total === 0) continue;
            const score = inside / total;
            if (score >= minScore) qualifying.push({ streamIndex, offset: off, score });
        }
    }
    if (qualifying.length === 0) return null;
    qualifying.sort((a, b) => a.streamIndex - b.streamIndex || a.offset - b.offset);
    return qualifying[0];
}

function parseObj(text) {
    const v = [], vt = [];
    for (const line of text.split('\n')) {
        if (line.startsWith('v ')) v.push(line.slice(2).trim());
        else if (line.startsWith('vt ')) vt.push(line.slice(3).trim());
    }
    return { v, vt };
}

function main() {
    const argv = process.argv.slice(2);
    const arg = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
    const out = arg('--out', null);
    const limit = Number(arg('--limit', 'Infinity'));
    if (!out) { console.error('usage: node reexport-uv-fix.js --out <dir> [--limit N]'); process.exit(2); }

    const assets = new Assets(arg('--manifest', DEFAULT_MANIFEST));
    const table = loadLayoutTable({ assets });

    const batches = {
        'no-uv': { dir: path.join(out, 'no-uv'), meshes: 0, files: new Set(), layouts: new Map() },
        'wrong-lane': { dir: path.join(out, 'wrong-lane'), meshes: 0, files: new Set(), layouts: new Map() },
    };
    for (const b of Object.values(batches)) fs.mkdirSync(b.dir, { recursive: true });

    const fail = { lane: [], vtCount: [], positions: [], unchanged: [], stillNone: [], convert: [] };
    const scannerAmbiguous = [];
    const perFile = [];
    let scanned = 0;

    const names = assets.names('.dme');
    for (const name of names) {
        if (scanned >= limit) break;
        let dme;
        try { dme = parseDme(assets.read(name)); } catch { continue; }

        /* Classify each mesh, then decide which batch the FILE belongs to. A
         * file with both kinds goes to wrong-lane, the more serious of the two. */
        const classes = [];
        for (const [i, mesh] of dme.meshes.entries()) {
            if (!mesh.vertexCount || !mesh.indexCount) { classes.push(null); continue; }
            const mat = dme.dmat.materials[mesh.materialIndex] || dme.dmat.materials[0];
            if (!mat) { classes.push(null); continue; }
            const layout = table.forMaterial(mat.definitionHash, mesh.streams.map((s) => s.bytesPerVertex));
            const el = layout ? findElement(layout, 'Texcoord', 0) : null;
            if (!el) { classes.push(null); continue; }

            const old = findUvsOld(mesh);
            if (!old) classes.push({ kind: 'no-uv', layout, el, old });
            else if (old.streamIndex !== el.stream || old.offset !== el.offset) classes.push({ kind: 'wrong-lane', layout, el, old });
            else classes.push({ kind: 'ok', layout, el, old });
        }

        const affected = classes.filter((c) => c && c.kind !== 'ok');
        if (affected.length === 0) continue;
        const kind = affected.some((c) => c.kind === 'wrong-lane') ? 'wrong-lane' : 'no-uv';
        const batch = batches[kind];
        scanned++;

        const stem = path.basename(name, path.extname(name));
        let result;
        try {
            result = dme2obj.convertBuffer(assets.read(name), stem, { flipX: false, keepWinding: false });
        } catch (err) { fail.convert.push(`${name}: ${err.message}`); continue; }

        /*
         * The layout-free control, for the positions check. Its failure is NOT
         * a failure of the fix and must not be counted as one — it means the
         * SCANNER cannot resolve this file, which is the argument for the
         * declaration rather than a defect in it. Counted separately, because
         * conflating the two would report the fix as broken on exactly the
         * files where it helps most.
         */
        let oldResult = null;
        try {
            oldResult = dme2obj.convertBuffer(assets.read(name), stem, { flipX: false, keepWinding: false, noLayouts: true });
        } catch (err) {
            scannerAmbiguous.push(`${name}: ${err.message}`);
        }

        fs.writeFileSync(path.join(batch.dir, `${stem}.obj`), result.text + '\n', 'utf8');
        batch.files.add(name);
        batch.meshes += affected.length;
        for (const c of affected) batch.layouts.set(c.layout.name, (batch.layouts.get(c.layout.name) || 0) + 1);

        // ---- verification -------------------------------------------------
        const obj = parseObj(result.text);

        // 1. lane identity, per affected mesh
        for (const [i, c] of classes.entries()) {
            if (!c || c.kind === 'ok') continue;
            const mesh = dme.meshes[i];
            const used = dme2obj.findUvs(mesh, c.layout, dme2obj.findPositions(mesh, dme.aabbMin, dme.aabbMax, c.layout));
            if (!used || used.streamIndex !== c.el.stream || used.offset !== c.el.offset) {
                fail.lane.push(`${name} mesh${i}: used ${used ? `${used.streamIndex}:${used.offset}` : 'none'}, declared ${c.el.stream}:${c.el.offset}`);
            }
            if (c.kind === 'no-uv' && !used) fail.stillNone.push(`${name} mesh${i}`);
        }

        // 2. one vt per v
        if (obj.vt.length !== obj.v.length) {
            fail.vtCount.push(`${name}: ${obj.v.length} v, ${obj.vt.length} vt`);
        }

        // 3. positions unchanged against the no-layout path, where there is one
        if (oldResult) {
            const oldObj = parseObj(oldResult.text);
            if (oldObj.v.length !== obj.v.length || oldObj.v.some((s, k) => s !== obj.v[k])) {
                fail.positions.push(`${name}: ${oldObj.v.length} -> ${obj.v.length} vertices, or values moved`);
            }
        }

        /*
         * 4. The UVs a wrong-lane mesh gets now must actually differ from what
         * the OLD scanner would have written. Compared against findUvsOld
         * directly rather than against the layout-free conversion, because the
         * fallback scanner has itself changed — comparing against it would test
         * the wrong thing and could pass while nothing improved.
         */
        let changed = false;
        for (const [i, c] of classes.entries()) {
            if (!c || c.kind !== 'wrong-lane') continue;
            const mesh = dme.meshes[i];
            const oldUv = dme2obj.readUvs(mesh, { ...c.old, encoding: 'half2' });
            const newUv = dme2obj.readUvs(mesh, { streamIndex: c.el.stream, offset: c.el.offset, element: c.el });
            for (let k = 0; k < oldUv.length; k++) {
                if (Math.abs(oldUv[k] - newUv[k]) > 1e-9) { changed = true; break; }
            }
            if (changed) break;
        }
        if (kind === 'wrong-lane' && !changed) fail.unchanged.push(name);

        perFile.push({ file: name, kind, meshes: affected.length, v: obj.v.length, vt: obj.vt.length, uvsChanged: changed });
    }

    // ---- report -----------------------------------------------------------
    console.log(`\nscanned ${names.length} DMEs, ${scanned} needed re-export\n`);
    for (const [kind, b] of Object.entries(batches)) {
        console.log(`=== batch "${kind}" ===`);
        console.log(`  files re-exported : ${b.files.size}`);
        console.log(`  affected meshes   : ${b.meshes}`);
        console.log(`  layouts           : ${[...b.layouts.entries()].sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(', ')}`);
        console.log(`  written to        : ${b.dir}`);
    }

    const checks = [
        ['UV lane == declared Texcoord0', fail.lane],
        ['one vt per v', fail.vtCount],
        ['positions unchanged', fail.positions],
        ['wrong-lane UVs actually changed', fail.unchanged],
        ['no-uv meshes now have UVs', fail.stillNone],
        ['conversion succeeded', fail.convert],
    ];
    console.log(`\n=== verification ===`);
    let failed = 0;
    for (const [label, list] of checks) {
        console.log(`  ${list.length === 0 ? 'PASS' : 'FAIL'}  ${label}${list.length ? `  (${list.length})` : ''}`);
        failed += list.length;
        for (const s of list.slice(0, 8)) console.log(`          ${s}`);
    }

    fs.writeFileSync(path.join(out, '_reexport-report.json'),
        JSON.stringify({
            generated: new Date().toISOString(),
            batches: Object.fromEntries(Object.entries(batches).map(([k, b]) =>
                [k, { files: b.files.size, meshes: b.meshes, layouts: Object.fromEntries(b.layouts) }])),
            verification: Object.fromEntries(checks.map(([l, v]) => [l, { failures: v.length, examples: v.slice(0, 20) }])),
            files: perFile,
        }, null, 1), 'utf8');

    /*
     * Not a failure. These are files the layout-free control could not convert
     * because the SCANNER finds the bone lanes ambiguous — the declaration
     * resolves every one of them. Reported because it is evidence, not noise.
     */
    console.log(`\n  scanner-only failures (declaration resolves these): ${scannerAmbiguous.length}`);
    for (const s of scannerAmbiguous.slice(0, 5)) console.log(`      ${s}`);

    console.log(`\n  report -> ${path.join(out, '_reexport-report.json')}`);
    if (failed > 0) process.exitCode = 1;
    assets.close();
}

if (require.main === module) main();
