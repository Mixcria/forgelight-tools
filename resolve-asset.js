#!/usr/bin/env node
'use strict';

/*
 * resolve-asset.js — walk an asset's dependency graph using manifest.json.
 *
 * The manifest turns "which pack is this in" into a lookup, which is what makes
 * cross-referencing possible at all: a .dme names its textures, an .adr names
 * its .dme, and the referenced files are scattered across all 256 archives with
 * no relationship between a name and the pack holding it.
 *
 * Two directions, and they are not symmetric:
 *
 *   forward  .adr -> .dme/.dma/.cdt/.dds   the .adr is XML and names them all
 *   forward  .dme -> .dds                  the DMAT block lists its textures
 *   reverse  .dme -> .adr                  NOT stored anywhere; recovered by
 *                                          scanning every .adr for the name
 *
 * The reverse index is built by reading all 3k .adr entries out of the packs on
 * demand. Nothing in a .dme points back at its actor, so this is the only
 * honest way to answer it — filename convention agrees most of the time, but
 * agreeing most of the time is exactly the property that makes a convention
 * dangerous to rely on.
 *
 * Usage:
 *   node resolve-asset.js <name.dme|name.adr> [--manifest <path>]
 *   node resolve-asset.js --audit [--manifest <path>]
 */

const fs = require('fs');
const path = require('path');
const { parseDme } = require('./parse-dme');
const { formatBytes } = require('./pack');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');

class Assets {
    constructor(manifestPath) {
        this.manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        this.dir = this.manifest.source;
        this.fds = new Map();

        /*
         * Casing is inconsistent across the corpus (LOD0 vs Lod0, and an .adr
         * does not always spell a name the way the pack directory does), so
         * every lookup goes through a case-folded key. The manifest itself
         * keeps the true names.
         */
        this.byLower = new Map();
        for (const name of Object.keys(this.manifest.files)) {
            this.byLower.set(name.toLowerCase(), name);
        }
    }

    /** Canonical manifest name for a possibly differently-cased reference. */
    canonical(name) {
        return this.byLower.get(name.toLowerCase()) || null;
    }

    locate(name) {
        const canon = this.canonical(name);
        return canon ? { name: canon, ...this.manifest.files[canon] } : null;
    }

    /** Raw bytes for a name, read straight from its pack at the indexed offset. */
    read(name) {
        const loc = this.locate(name);
        if (!loc) throw new Error(`'${name}' is not in the manifest`);

        let fd = this.fds.get(loc.pack);
        if (fd === undefined) {
            fd = fs.openSync(path.join(this.dir, loc.pack), 'r');
            this.fds.set(loc.pack, fd);
        }

        const buf = Buffer.alloc(loc.size);
        const got = fs.readSync(fd, buf, 0, loc.size, loc.offset);
        if (got !== loc.size) {
            throw new Error(`'${name}': read ${got} of ${loc.size} bytes at ${loc.offset}`);
        }
        return buf;
    }

    names(ext) {
        const suffix = ext.toLowerCase();
        return Object.keys(this.manifest.files).filter((n) => n.toLowerCase().endsWith(suffix));
    }

    close() {
        for (const fd of this.fds.values()) fs.closeSync(fd);
        this.fds.clear();
    }
}

/* Entity decoding is not decoration: filenames really do contain apostrophes,
 * e.g. Common_Props_Signs_RoadSigns02_Bubba&apos;sTruckStop_OC.dds, and leaving
 * them encoded makes those textures look absent from the corpus. */
function decodeEntities(value) {
    return value
        .replace(/&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

/* Attribute scrape rather than a real XML parse: these files are machine-written
 * with one element per line, and the only thing wanted is the filename edges. */
function attrsOf(tag, xml, ...wanted) {
    const out = [];
    const re = new RegExp(`<${tag}\\b([^>]*)/?>`, 'g');
    let m;
    while ((m = re.exec(xml)) !== null) {
        const rec = {};
        for (const key of wanted) {
            const hit = new RegExp(`${key}="([^"]*)"`).exec(m[1]);
            rec[key] = hit ? decodeEntities(hit[1]) : '';
        }
        out.push(rec);
    }
    return out;
}

function parseAdr(xml) {
    const base = attrsOf('Base', xml, 'fileName', 'paletteName')[0] || { fileName: '', paletteName: '' };
    const lods = attrsOf('Lod', xml, 'fileName', 'paletteName', 'distance').filter((l) => l.fileName);
    const collision = attrsOf('CollisionData', xml, 'fileName')[0] || { fileName: '' };

    /* TextureAliases repeats the same set once per modelType (the LOD slot), so
     * the distinct filenames are what matters here, not the row count.
     *
     * The .dds filter is load-bearing. The Alias mechanism is reused to carry
     * scalar material parameters, so textureName legitimately holds values like
     * "0", "1.0" and "3.37588644028", plus the occasional .swf for UI actors.
     * Treating those as textures produced 24 phantom "not in manifest" failures
     * in the first batch run. Across all 3153 .adr files there are 72 non-.dds
     * values and not one of them resolves to a file, so the extension is the
     * discriminator — defaultTextureAlias is not, disagreeing on 8133 rows.
     */
    const rows = attrsOf('Alias', xml, 'textureName', 'semanticHash', 'materialIndex')
        .filter((a) => a.textureName && /\.dds$/i.test(a.textureName));

    /*
     * semanticHash is what says whether a texture is albedo, a normal, or a
     * channel mask that must not be bound at all. Slot order does not: across the
     * corpus slot 0 is the true base colour in only 315 of 3,153 files, so a
     * positional reading is wrong nine times in ten. See schema/adr-binding.md.
     *
     * Written SIGNED in the .adr — real rows carry values like -1856785929 —
     * because the hash is Jenkins one-at-a-time computed in signed Int32. The
     * schema stores every hash unsigned, so it is normalised here rather than at
     * each call site; -1856785929 and 2438181367 are the same DetailBump, and a
     * consumer comparing the raw value against the table would match neither.
     *
     * An absent attribute becomes null, not 0. 17 aliases corpus-wide carry no
     * semanticHash, and 0 is a value the scan deliberately excludes because it
     * collides with structural padding — conflating the two would invent a
     * semantic for a row that has none.
     */
    const seen = new Set();
    const aliases = [];

    for (const row of rows) {
        const hash = row.semanticHash === '' ? null : (Number(row.semanticHash) >>> 0);
        const materialIndex = row.materialIndex === '' ? null : Number(row.materialIndex);

        /* TextureAliases repeats the same set once per modelType (the LOD slot),
         * so the same textureName/hash pair recurs; the pair is the identity, not
         * the row. Deduping on the name alone would drop a texture that appears
         * under two different semantics, which is legal and does happen. */
        const key = `${row.textureName.toLowerCase()}|${hash}`;
        if (seen.has(key)) continue;

        seen.add(key);
        aliases.push({ textureName: row.textureName, semanticHash: hash, materialIndex });
    }

    const textures = [...new Set(rows.map((a) => a.textureName))];

    /*
     * <TintAliases> is a separate block from <TextureAliases> and carries RGBA
     * constants rather than filenames — the per-material colour bands the tint
     * ramp interpolates between. Keyed by semanticHash exactly as textures are,
     * and read only from inside the block so a texture Alias can never be
     * mistaken for a tint one; both elements are called <Alias>.
     */
    const tintBlock = /<TintAliases>([\s\S]*?)<\/TintAliases>/.exec(xml);
    const tints = [];

    if (tintBlock) {
        const seenTint = new Set();

        for (const row of attrsOf('Alias', tintBlock[1],
                                  'semanticHash', 'red', 'green', 'blue', 'alpha', 'materialIndex')) {
            if (row.semanticHash === '') continue;

            const hash = Number(row.semanticHash) >>> 0;
            const materialIndex = row.materialIndex === '' ? null : Number(row.materialIndex);

            const key = `${hash}|${materialIndex}`;
            if (seenTint.has(key)) continue;
            seenTint.add(key);

            /* Alpha is genuinely absent on some rows rather than zero — the
             * survey found values like rgba(0.5, 0.42, 0.35, ) — so a missing
             * one becomes 1 rather than collapsing the colour to transparent. */
            tints.push({
                semanticHash: hash,
                materialIndex,
                r: Number(row.red) || 0,
                g: Number(row.green) || 0,
                b: Number(row.blue) || 0,
                a: row.alpha === '' ? 1 : (Number(row.alpha) || 0)
            });
        }
    }

    return {
        base: base.fileName,
        basePalette: base.paletteName,
        lods,
        collision: collision.fileName,
        textures,
        aliases,
        tints,
        aliasRows: rows.length
    };
}

/** dme name (lowercased) -> [adr names]. Requires reading every .adr. */
function buildAdrIndex(assets, onProgress) {
    const index = new Map();
    const adrs = assets.names('.adr').sort();

    for (const [i, adr] of adrs.entries()) {
        let parsed;
        try {
            parsed = parseAdr(assets.read(adr).toString('utf8'));
        } catch (err) {
            continue;
        }

        const models = [parsed.base, ...parsed.lods.map((l) => l.fileName)].filter(Boolean);
        for (const dme of models) {
            const key = dme.toLowerCase();
            if (!index.has(key)) index.set(key, []);
            if (!index.get(key).includes(adr)) index.get(key).push(adr);
        }

        if (onProgress && i % 200 === 0) onProgress(i + 1, adrs.length);
    }

    if (onProgress) onProgress(adrs.length, adrs.length);
    return index;
}

function mark(assets, name) {
    const loc = assets.locate(name);
    if (!loc) return `${name}  -- NOT IN MANIFEST`;
    const casing = loc.name === name ? '' : `  (indexed as ${loc.name})`;
    return `${name}  [${loc.pack} @${loc.offset} ${formatBytes(loc.size)}]${casing}`;
}

function resolveDme(assets, dmeName, adrIndex) {
    const loc = assets.locate(dmeName);
    if (!loc) throw new Error(`'${dmeName}' is not in the manifest`);

    const dme = parseDme(assets.read(dmeName));
    const adrs = adrIndex.get(loc.name.toLowerCase()) || [];

    return { loc, dme, adrs };
}

function reportWaterTower(assets, dmeName, adrIndex) {
    console.log(`=== resolving ${dmeName} ===\n`);

    const { loc, dme, adrs } = resolveDme(assets, dmeName, adrIndex);

    console.log('1. the .dme itself');
    console.log(`   ${mark(assets, loc.name)}`);
    console.log(`   parsed: ${dme.meshes.length} mesh, ` +
        `${dme.meshes.reduce((s, m) => s + m.vertexCount, 0)} verts, ` +
        `${dme.trailing === 0 ? 'consumed exactly' : dme.trailing + ' trailing bytes'}`);

    console.log('\n2. .dme -> .dds  (textures named in its own DMAT block)');
    for (const t of dme.dmat.textures) console.log(`   ${mark(assets, t)}`);

    console.log('\n3. .dme -> .adr  (reverse index over every .adr in the corpus)');
    if (adrs.length === 0) {
        console.log('   no .adr references this .dme');
    } else {
        for (const a of adrs) console.log(`   ${mark(assets, a)}`);
    }

    for (const adrName of adrs) {
        const adr = parseAdr(assets.read(adrName).toString('utf8'));
        console.log(`\n4. ${adrName} -> everything it names`);
        console.log(`   base   ${mark(assets, adr.base)}`);
        console.log(`   palette ${mark(assets, adr.basePalette)}`);
        for (const l of adr.lods) {
            console.log(`   lod@${String(l.distance).padStart(4)} ${mark(assets, l.fileName)}`);
        }
        if (adr.collision) console.log(`   collide ${mark(assets, adr.collision)}`);

        console.log(`\n5. ${adrName} -> .dds  (${adr.textures.length} distinct of ${adr.aliasRows} alias rows)`);
        for (const t of adr.textures) console.log(`   ${mark(assets, t)}`);

        const dmatSet = new Set(dme.dmat.textures.map((s) => s.toLowerCase()));
        const adrSet = new Set(adr.textures.map((s) => s.toLowerCase()));
        const onlyDmat = [...dmatSet].filter((t) => !adrSet.has(t));
        const onlyAdr = [...adrSet].filter((t) => !dmatSet.has(t));

        console.log('\n6. DMAT vs .adr texture sets');
        console.log(`   in both        : ${[...dmatSet].filter((t) => adrSet.has(t)).length}`);
        console.log(`   only in DMAT   : ${onlyDmat.length}${onlyDmat.length ? ' -> ' + onlyDmat.join(', ') : ''}`);
        console.log(`   only in .adr   : ${onlyAdr.length}${onlyAdr.length ? ' -> ' + onlyAdr.join(', ') : ''}`);
    }
}

/* Whether the chain holds for one asset says little; this runs it over the
 * whole corpus so the answer is a rate, not an anecdote. */
function audit(assets, adrIndex) {
    const dmes = assets.names('.dme');
    let withAdr = 0;
    let texRefs = 0;
    let texMissing = 0;
    let dmeFailed = 0;
    const missingNames = new Set();

    for (const dme of dmes) {
        if (adrIndex.has(dme.toLowerCase())) withAdr++;

        let parsed;
        try {
            parsed = parseDme(assets.read(dme));
        } catch (err) {
            dmeFailed++;
            continue;
        }

        for (const t of parsed.dmat.textures) {
            texRefs++;
            if (!assets.canonical(t)) {
                texMissing++;
                missingNames.add(t);
            }
        }
    }

    const adrs = assets.names('.adr');
    let adrModelRefs = 0;
    let adrModelMissing = 0;
    let adrTexRefs = 0;
    let adrTexMissing = 0;

    for (const adr of adrs) {
        const p = parseAdr(assets.read(adr).toString('utf8'));
        for (const m of [p.base, ...p.lods.map((l) => l.fileName)].filter(Boolean)) {
            adrModelRefs++;
            if (!assets.canonical(m)) adrModelMissing++;
        }
        for (const t of p.textures) {
            adrTexRefs++;
            if (!assets.canonical(t)) adrTexMissing++;
        }
    }

    const pct = (a, b) => (b === 0 ? '-' : `${((a / b) * 100).toFixed(1)}%`);

    console.log('=== corpus audit ===');
    console.log(`.dme files              : ${dmes.length}`);
    console.log(`  parse failures        : ${dmeFailed}`);
    console.log(`  reachable from an .adr: ${withAdr} (${pct(withAdr, dmes.length)})`);
    console.log(`DMAT texture references : ${texRefs}`);
    console.log(`  resolved in manifest  : ${texRefs - texMissing} (${pct(texRefs - texMissing, texRefs)})`);
    console.log(`  unresolved (distinct) : ${missingNames.size}`);
    for (const n of [...missingNames].slice(0, 10)) console.log(`      ${n}`);
    console.log(`.adr files              : ${adrs.length}`);
    console.log(`  model refs resolved   : ${adrModelRefs - adrModelMissing}/${adrModelRefs} (${pct(adrModelRefs - adrModelMissing, adrModelRefs)})`);
    console.log(`  texture refs resolved : ${adrTexRefs - adrTexMissing}/${adrTexRefs} (${pct(adrTexRefs - adrTexMissing, adrTexRefs)})`);
}

function main() {
    const argv = process.argv.slice(2);
    const mi = argv.indexOf('--manifest');
    const manifestPath = mi >= 0 ? argv[mi + 1] : DEFAULT_MANIFEST;
    const doAudit = argv.includes('--audit');
    const target = argv.find((a) => !a.startsWith('--') && a !== manifestPath);

    if (!target && !doAudit) {
        console.error('usage: node resolve-asset.js <name.dme|name.adr> [--manifest <path>]');
        console.error('       node resolve-asset.js --audit');
        process.exit(2);
    }

    const assets = new Assets(manifestPath);

    process.stderr.write('building .adr reverse index...');
    const adrIndex = buildAdrIndex(assets, (i, n) => {
        process.stderr.write(`\rbuilding .adr reverse index... ${i}/${n}`);
    });
    process.stderr.write(`\rbuilt .adr reverse index: ${adrIndex.size} .dme names referenced\n\n`);

    if (doAudit) audit(assets, adrIndex);
    else reportWaterTower(assets, target, adrIndex);

    assets.close();
}

if (require.main === module) main();

module.exports = { Assets, parseAdr, buildAdrIndex };
