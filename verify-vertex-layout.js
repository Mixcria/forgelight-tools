#!/usr/bin/env node
'use strict';

/*
 * verify-vertex-layout.js — is materials_3.xml telling the truth about the
 * DME vertex streams?
 *
 * The claim under test is that every lane dme2obj.js reads can be looked up
 * instead of scanned for. That claim is worth as little as any other plausible
 * story about a binary format unless it is checked against the whole corpus, so
 * this checks it three ways, none of which the layout table can influence:
 *
 *   1. STRIDE. Offsets are not stored — they are reconstructed by summing type
 *      sizes in declaration order within each stream. The reconstruction is
 *      falsifiable: the resulting per-stream stride must equal the
 *      bytesPerVertex the file itself stores. Six numbers reproduced by
 *      accident is not a thing that happens 7,000 times.
 *
 *   2. AGREEMENT WITH THE SCANNERS. dme2obj.js found its positions, UVs and
 *      bone lanes by measurement long before this table was read, and those
 *      measurements do not consult it. Where both produce an answer they must
 *      produce the same answer, and where they differ the difference is printed
 *      rather than counted, because a systematic disagreement is a finding and
 *      a single one is a bug.
 *
 *   3. THE INVARIANTS. A declared Position0 must land inside the header AABB; a
 *      declared BlendWeight0 must sum to 255 on every vertex and its
 *      BlendIndices0 must cover the draw call's palette window. These are the
 *      tests the scanners searched by, applied to the declared lanes.
 *
 * Usage:
 *   node verify-vertex-layout.js [--limit N] [--manifest <path>] [--verbose]
 */

const { Assets } = require('./resolve-asset.js');
const { parseDme } = require('./parse-dme.js');
const { loadLayoutTable, findElement } = require('./vertex-layout.js');
const dme2obj = require('./dme2obj.js');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');

function laneKey(where) {
    return where ? `${where.streamIndex}:${where.offset}` : 'none';
}

function main() {
    const argv = process.argv.slice(2);
    const arg = (flag, fallback) => {
        const i = argv.indexOf(flag);
        return i >= 0 ? argv[i + 1] : fallback;
    };
    const limit = Number(arg('--limit', Infinity));
    const verbose = argv.includes('--verbose');

    const assets = new Assets(arg('--manifest', DEFAULT_MANIFEST));
    const table = loadLayoutTable({ assets });

    console.log(`materials_3.xml: ${table.layouts.size} input layouts, ${table.definitions.size} material definitions`);
    if (table.broken.size) {
        for (const [n, why] of table.broken) console.log(`  UNRESOLVED LAYOUT ${n}: ${why}`);
    }

    const names = assets.names('.dme').slice(0, limit === Infinity ? undefined : limit);

    const stat = {
        files: 0, unreadable: 0, unparsable: 0, meshes: 0,
        strideMatch: 0, strideMismatch: 0, noDefinition: 0,
        posDeclared: 0, posOutsideAabb: 0, posAgree: 0, posDiffer: 0,
        uvDeclared: 0, uvScanFound: 0, uvAgree: 0, uvDiffer: 0, uvOnlyDeclared: 0, uvOnlyScanned: 0,
        skinDeclared: 0, skinDeclaredFailed: 0, skinAgree: 0, skinDiffer: 0,
    };
    const notes = [];
    const unknownDefs = new Map();
    const layoutUse = new Map();

    for (const name of names) {
        let dme;
        try { dme = parseDme(assets.read(name)); }
        catch (err) { stat.unparsable++; if (notes.length < 60) notes.push(`PARSE ${name}: ${err.message}`); continue; }
        stat.files++;

        for (const [i, mesh] of dme.meshes.entries()) {
            if (mesh.vertexCount === 0 || mesh.indexCount === 0) continue;
            stat.meshes++;

            const strides = mesh.streams.map((s) => s.bytesPerVertex);
            const mat = dme.dmat.materials[mesh.materialIndex] || dme.dmat.materials[0];
            const defHash = mat ? mat.definitionHash : null;
            const def = defHash === null ? null : table.definition(defHash);
            const layout = defHash === null ? null : table.forMaterial(defHash, strides);

            if (!def) {
                stat.noDefinition++;
                unknownDefs.set(defHash, (unknownDefs.get(defHash) || 0) + 1);
                continue;
            }
            if (!layout) {
                stat.strideMismatch++;
                const declared = table.declaredFor(defHash).map((l) => `${l.name}[${l.strides}]`).join(' ');
                if (notes.length < 60) notes.push(`STRIDE ${name} mesh${i}: stored [${strides}], ${def.name} declares ${declared}`);
                continue;
            }
            stat.strideMatch++;
            layoutUse.set(layout.name, (layoutUse.get(layout.name) || 0) + 1);

            // --- positions -------------------------------------------------
            const declaredPos = dme2obj.findPositions(mesh, dme.aabbMin, dme.aabbMax, layout);
            const scannedPos = dme2obj.findPositions(mesh, dme.aabbMin, dme.aabbMax, null);
            if (declaredPos.source === 'declared') {
                stat.posDeclared++;
                if (laneKey(declaredPos) === laneKey(scannedPos)) stat.posAgree++;
                else {
                    stat.posDiffer++;
                    if (notes.length < 60) notes.push(`POS ${name} mesh${i}: declared ${laneKey(declaredPos)}, scanned ${laneKey(scannedPos)}`);
                }
            } else {
                /* The declaration named a Position0 that failed the AABB test,
                 * or named none at all. Both are worth seeing. */
                stat.posOutsideAabb++;
                if (notes.length < 60) {
                    const el = findElement(layout, 'Position', 0);
                    notes.push(`POS ${name} mesh${i}: ${layout.name} Position0 ${el ? `${el.stream}:${el.offset} ${el.type}` : 'absent'} rejected by AABB test`);
                }
            }

            // --- uvs -------------------------------------------------------
            const declaredUv = dme2obj.findUvs(mesh, layout, declaredPos);
            const scannedUv = dme2obj.findUvs(mesh, null, declaredPos);
            if (declaredUv && declaredUv.source === 'declared') stat.uvDeclared++;
            if (scannedUv) stat.uvScanFound++;
            if (declaredUv && scannedUv) {
                if (laneKey(declaredUv) === laneKey(scannedUv)) stat.uvAgree++;
                else {
                    stat.uvDiffer++;
                    if (notes.length < 60) notes.push(`UV ${name} mesh${i}: declared ${laneKey(declaredUv)} ${declaredUv.encoding}, scanned ${laneKey(scannedUv)} ${scannedUv.encoding}`);
                }
            } else if (declaredUv) stat.uvOnlyDeclared++;
            else if (scannedUv) stat.uvOnlyScanned++;

            // --- skin ------------------------------------------------------
            if (dme.skinned && dme.boneMaps[i] && dme.boneMaps[i].size > 0) {
                const hasDeclared = findElement(layout, 'BlendWeight', 0) && findElement(layout, 'BlendIndices', 0);
                let declaredSkin = null, scannedSkin = null;
                try { declaredSkin = dme2obj.findSkin(mesh, dme.boneMaps[i], layout); } catch { /* ambiguous */ }
                try { scannedSkin = dme2obj.findSkin(mesh, dme.boneMaps[i], null); } catch { /* ambiguous */ }

                if (hasDeclared) {
                    if (declaredSkin && declaredSkin.source === 'declared') stat.skinDeclared++;
                    else {
                        stat.skinDeclaredFailed++;
                        if (notes.length < 60) notes.push(`SKIN ${name} mesh${i}: ${layout.name} declares blend lanes that fail the 255/coverage test`);
                    }
                }
                if (declaredSkin && scannedSkin) {
                    const same = laneKey(declaredSkin.weight) === laneKey(scannedSkin.weight) &&
                                 laneKey(declaredSkin.index) === laneKey(scannedSkin.index);
                    if (same) stat.skinAgree++;
                    else {
                        stat.skinDiffer++;
                        if (notes.length < 60) notes.push(`SKIN ${name} mesh${i}: declared w${laneKey(declaredSkin.weight)}/i${laneKey(declaredSkin.index)}, scanned w${laneKey(scannedSkin.weight)}/i${laneKey(scannedSkin.index)}`);
                    }
                }
            }
        }
    }

    const pct = (n, d) => (d > 0 ? `${((100 * n) / d).toFixed(2)}%` : '-');

    console.log(`\nfiles                 ${stat.files} parsed, ${stat.unparsable} failed`);
    console.log(`meshes                ${stat.meshes}`);
    console.log(`\n1. STRIDE`);
    console.log(`   declared == stored   ${stat.strideMatch}  (${pct(stat.strideMatch, stat.meshes)})`);
    console.log(`   mismatch             ${stat.strideMismatch}`);
    console.log(`   definition unknown   ${stat.noDefinition}`);
    console.log(`\n2. AGREEMENT WITH THE SCANNERS  (of ${stat.strideMatch} meshes with a resolved layout)`);
    console.log(`   positions  agree ${stat.posAgree}  differ ${stat.posDiffer}  declared-lane rejected by AABB ${stat.posOutsideAabb}`);
    console.log(`   uvs        agree ${stat.uvAgree}  differ ${stat.uvDiffer}  declared-only ${stat.uvOnlyDeclared}  scanned-only ${stat.uvOnlyScanned}`);
    console.log(`   skin       agree ${stat.skinAgree}  differ ${stat.skinDiffer}  declared lanes verified ${stat.skinDeclared}  declared lanes failed ${stat.skinDeclaredFailed}`);

    console.log(`\nlayouts in use:`);
    [...layoutUse.entries()].sort((a, b) => b[1] - a[1])
        .forEach(([k, v]) => console.log(`   ${String(v).padStart(6)}  ${k}`));

    if (unknownDefs.size) {
        console.log(`\nmaterial definitions absent from materials_3.xml:`);
        [...unknownDefs.entries()].sort((a, b) => b[1] - a[1])
            .forEach(([k, v]) => console.log(`   ${String(v).padStart(6)} meshes  definition hash ${k}`));
    }

    if (notes.length) {
        console.log(`\nfirst ${notes.length} individual findings:`);
        notes.forEach((n) => console.log(`   ${n}`));
    }

    assets.close();
}

if (require.main === module) main();
