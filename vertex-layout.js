#!/usr/bin/env node
'use strict';

/*
 * vertex-layout.js — the DME vertex layout, read rather than guessed.
 *
 * WHAT THIS REPLACES
 *
 * Everything that reads a DME vertex stream in this repo used to find its lanes
 * by scoring: positions by containment in the header AABB, UVs by the fraction
 * of half2 values landing in the unit square, bone weights by summing to 255.
 * Those tests are good and they are kept — but they were solving a problem that
 * does not need solving, because ForgeLight ships the declaration.
 *
 * It is not in the .dme. Every byte of a .dme is accounted for by parse-dme.js
 * and none of it is a vertex declaration; the material parameter blocks carry
 * texture and tint bindings only, and a sweep of every 4-byte window of every
 * parameter of a mismatching material finds no value that names a layout. What
 * the .dme carries is a MaterialDefinitionHash per material, and the chain runs
 * outward from there:
 *
 *   mesh.materialIndex  ->  DMAT material
 *   material.definitionHash  ->  <MaterialDefinition Name="...">   (Jenkins hash of the name)
 *   definition's <DrawStyle InputLayout="...">  ->  <InputLayout Name="...">
 *   layout's <LayoutEntry Stream Type Usage UsageIndex>  ->  the lanes
 *
 * materials_3.xml is in the packs — 203 KB, indexed in manifest.json like any
 * other asset — so this needs no new data and no file outside the corpus.
 *
 * Offsets are not stored. A D3D9 vertex declaration packs elements in
 * declaration order within each stream, so an entry's offset is the sum of the
 * sizes of the entries before it on the same stream. That reconstruction is the
 * one inference here, and it is checked on every mesh: the resulting per-stream
 * stride must equal the bytesPerVertex the file stores.
 *
 * ---------------------------------------------------------------------------
 * HOW WELL IT HOLDS
 *
 * Over every .dme in the corpus — 5,629 files, 7,140 meshes:
 *
 *   7,082  declared stride reproduces the stored bytesPerVertex exactly
 *       1  genuine mismatch (City_Structures_ElevatedTrain_Station01_LOD0_LOD0Auto)
 *      57  material definition hash is not in materials_3.xml
 *
 * The 57 are PlanetSide 2 leftovers — ForceField_*, Shield_Magrider, AimDummy_*,
 * SundererHologram_* — none of which is H1Z1 zone content. They are the reason
 * the heuristic scanners stay in dme2obj.js as a fallback rather than being
 * deleted.
 *
 * A DEFINITION NAMES SEVERAL LAYOUTS, AND THE FIRST ONE IS NOT ALWAYS RIGHT.
 * This is the one place where taking the obvious reading fails, and it fails on
 * 189 meshes — 2.6% of the corpus, all of them structures and characters, which
 * is not a corner. `Structure` declares four draw styles:
 *
 *   Normal      -> StructureVertColor   (12 + 24 B)
 *   Attract     -> StructureVertColor
 *   CastShadow  -> Structure            (12 + 20 B)
 *   Pick        -> Structure
 *
 * and the shipped meshes are 12 + 20: authored without the vertex-colour lane,
 * so the geometry is in the layout the shadow and pick passes declare. Reading
 * styles[0] gives StructureVertColor, whose Texcoord2 and Color0 sit 4 bytes
 * past the end of the buffer. So the stride is used to CHOOSE among the
 * definition's styles rather than only to check the first, and the difference
 * is 189 meshes silently reading past their own data.
 *
 * Usage:
 *   node vertex-layout.js                    list every layout
 *   node vertex-layout.js <name.dme>...      resolve each mesh's layout
 */

const fs = require('fs');
const { oneAtATime } = require('./jenkins.js');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');
const MATERIALS_XML = 'materials_3.xml';

/*
 * D3DDECLTYPE sizes. Names as materials_3.xml spells them, matched
 * case-insensitively because the file is inconsistent about it — "float16_2"
 * and "Float16_2" both appear, and a case-sensitive table silently drops the
 * layouts spelled the other way.
 */
const TYPES = {
    float1:    { size: 4,  count: 1 },
    float2:    { size: 8,  count: 2 },
    float3:    { size: 12, count: 3 },
    float4:    { size: 16, count: 4 },
    float16_2: { size: 4,  count: 2 },
    float16_4: { size: 8,  count: 4 },
    ubyte4n:   { size: 4,  count: 4 },
    d3dcolor:  { size: 4,  count: 4 },
    short2:    { size: 4,  count: 2 },
    short4:    { size: 8,  count: 4 },
};

function typeInfo(name) {
    return TYPES[String(name).toLowerCase()] || null;
}

/* IEEE 754 half -> double, shared with dme2obj's own reader. */
function half(u) {
    const s = (u & 0x8000) >> 15;
    const e = (u & 0x7c00) >> 10;
    const f = u & 0x03ff;
    if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
    if (e === 0x1f) return f ? NaN : (s ? -Infinity : Infinity);
    return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

/*
 * Reads one element's components for one vertex, normalised the way the
 * declared type says.
 *
 * ubyte4n is 0..255 mapped to 0..1 by the hardware, which for a tangent frame
 * means the signed value is 2x-1. That expansion is NOT done here: the type
 * says how to get the numbers out, not what they mean, and a BlendIndices lane
 * is also ubyte4n and must come back as 0..255. Callers that want a direction
 * apply the bias themselves.
 *
 * D3dcolor differs from ubyte4n only in byte order — it is BGRA in memory —
 * and that reordering IS applied, because it is part of the type. The one place
 * it matters and could mislead is BlendIndices0, which several character
 * layouts declare as D3dcolor; see readBlendIndices in dme2obj.js.
 */
function readElement(data, stride, vertex, el) {
    const base = vertex * stride + el.offset;
    const t = el.typeInfo;
    const out = new Array(t.count);

    switch (String(el.type).toLowerCase()) {
        case 'float1': case 'float2': case 'float3': case 'float4':
            for (let k = 0; k < t.count; k++) out[k] = data.readFloatLE(base + k * 4);
            return out;
        case 'float16_2': case 'float16_4':
            for (let k = 0; k < t.count; k++) out[k] = half(data.readUInt16LE(base + k * 2));
            return out;
        case 'ubyte4n':
            for (let k = 0; k < 4; k++) out[k] = data[base + k];
            return out;
        case 'd3dcolor':
            out[0] = data[base + 2]; out[1] = data[base + 1];
            out[2] = data[base + 0]; out[3] = data[base + 3];
            return out;
        case 'short2':
            out[0] = data.readInt16LE(base); out[1] = data.readInt16LE(base + 2);
            return out;
        case 'short4':
            for (let k = 0; k < 4; k++) out[k] = data.readInt16LE(base + k * 2);
            return out;
        default:
            throw new Error(`no reader for layout type ${el.type}`);
    }
}

/*
 * materials_3.xml is machine-written with one element per line, so the same
 * attribute scrape resolve-asset.js uses on .adr files is enough here. A real
 * XML parse would need a dependency the repo does not have, for a file whose
 * shape is this regular.
 */
function parseMaterialsXml(xml) {
    const layouts = new Map();
    const definitions = new Map();

    const attr = (text, key) => {
        const hit = new RegExp(`${key}="([^"]*)"`).exec(text);
        return hit ? hit[1] : null;
    };

    /*
     * The trailing [^>]* is not slack. The 15 *Instanced layouts carry
     * InstancingStream and GenericInstancing attributes after Name, and a
     * pattern that expects Name to be last drops every one of them —
     * silently, since a missing layout is indistinguishable from an
     * unrecognised material until something asks for it.
     */
    const layoutRe = /<Object\s+Class="InputLayout"\s+Name="([^"]+)"[^>]*>([\s\S]*?)<\/Object>/g;
    let m;
    while ((m = layoutRe.exec(xml)) !== null) {
        const entries = [];
        const entryRe = /<Object\s+Class="LayoutEntry"([^>]*)\/>/g;
        let e;
        while ((e = entryRe.exec(m[2])) !== null) {
            entries.push({
                stream: Number(attr(e[1], 'Stream')),
                type: attr(e[1], 'Type'),
                usage: attr(e[1], 'Usage'),
                usageIndex: Number(attr(e[1], 'UsageIndex')),
            });
        }
        if (!layouts.has(m[1])) layouts.set(m[1], entries);
    }

    /*
     * A MaterialDefinition is either self-closing or wraps arrays of properties
     * and draw styles. The lookahead ends the body at the next definition or the
     * end of the array rather than at the first </Object>, which would stop
     * inside the first nested Array.
     */
    const defRe = /<Object\s+Class="MaterialDefinition"\s+Name="([^"]+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/Object>\s*(?=<!--|<Object\s+Class="MaterialDefinition"|<\/Array>))/g;
    while ((m = defRe.exec(xml)) !== null) {
        const styles = [];
        const styleRe = /<Object\s+Class="DrawStyle"([^>]*)\/>/g;
        let s;
        while ((s = styleRe.exec(m[3] || '')) !== null) {
            styles.push({
                name: attr(s[1], 'Name'),
                effect: attr(s[1], 'Effect'),
                inputLayout: attr(s[1], 'InputLayout'),
            });
        }
        const hash = oneAtATime(m[1]) >>> 0;
        if (!definitions.has(hash)) definitions.set(hash, { name: m[1], hash, styles });
    }

    return { layouts, definitions };
}

/** Declaration order within a stream gives the offsets; the sums give the strides. */
function resolveEntries(entries) {
    const strideByStream = new Map();
    const elements = [];

    for (const entry of entries) {
        const t = typeInfo(entry.type);
        if (!t) throw new Error(`unknown layout type ${entry.type}`);
        const offset = strideByStream.get(entry.stream) || 0;
        elements.push({ ...entry, typeInfo: t, offset, size: t.size });
        strideByStream.set(entry.stream, offset + t.size);
    }

    const streams = [...strideByStream.keys()].sort((a, b) => a - b);
    return { elements, strides: streams.map((s) => strideByStream.get(s)) };
}

class LayoutTable {
    constructor(xml) {
        const parsed = parseMaterialsXml(xml);
        this.definitions = parsed.definitions;
        this.layouts = new Map();
        this.broken = new Map();

        for (const [name, entries] of parsed.layouts) {
            try {
                this.layouts.set(name, { name, ...resolveEntries(entries) });
            } catch (err) {
                this.broken.set(name, err.message);
            }
        }
    }

    layout(name) {
        return this.layouts.get(name) || null;
    }

    definition(hash) {
        return this.definitions.get(hash >>> 0) || null;
    }

    /**
     * The layout a mesh's bytes are actually in.
     *
     * `strides` is what the file stores, and it is an input rather than a
     * check-afterwards because it is what picks between a definition's draw
     * styles. Returns null when the definition is unknown or no style fits,
     * which is the caller's cue to fall back to scanning.
     */
    forMaterial(definitionHash, strides) {
        const def = this.definition(definitionHash);
        if (!def) return null;

        const fits = (l) => l.strides.length === strides.length &&
                            l.strides.every((v, i) => v === strides[i]);

        for (const style of def.styles) {
            const l = this.layout(style.inputLayout);
            if (l && fits(l)) return { ...l, definition: def, drawStyle: style.name };
        }
        return null;
    }

    /** Every distinct layout any of the definition's draw styles names. */
    declaredFor(definitionHash) {
        const def = this.definition(definitionHash);
        if (!def) return [];
        const seen = new Set();
        const out = [];
        for (const style of def.styles) {
            if (seen.has(style.inputLayout)) continue;
            seen.add(style.inputLayout);
            const l = this.layout(style.inputLayout);
            if (l) out.push({ ...l, drawStyle: style.name });
        }
        return out;
    }
}

/*
 * One parse per process. The table is 203 KB of XML that resolves to ~73
 * layouts and ~206 definitions and never changes within a run, and
 * convert-asset.js calls this once per mesh of 789 assets.
 */
let cached = null;

function loadLayoutTable(options = {}) {
    if (cached && !options.force) return cached;

    let xml = null;
    if (options.xml) {
        xml = options.xml;
    } else if (options.xmlPath) {
        xml = fs.readFileSync(options.xmlPath, 'utf8');
    } else {
        /*
         * Read straight out of the packs. Required lazily so that a caller who
         * never asks for a layout — or who has no manifest — does not pay for
         * resolve-asset.js opening pack files.
         */
        const { Assets } = require('./resolve-asset.js');
        const assets = options.assets || new Assets(options.manifest || DEFAULT_MANIFEST);
        try {
            xml = assets.read(MATERIALS_XML).toString('utf8');
        } finally {
            if (!options.assets) assets.close();
        }
    }

    cached = new LayoutTable(xml);
    return cached;
}

/** Non-throwing form: layouts are an improvement, not a prerequisite. */
function tryLoadLayoutTable(options = {}) {
    try {
        return loadLayoutTable(options);
    } catch (err) {
        return null;
    }
}

function findElement(layout, usage, usageIndex = 0) {
    if (!layout) return null;
    return layout.elements.find((e) => e.usage === usage && e.usageIndex === usageIndex) || null;
}

function main() {
    const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
    const table = loadLayoutTable();

    if (files.length === 0) {
        console.log(`${table.layouts.size} input layouts, ${table.definitions.size} material definitions\n`);
        for (const l of [...table.layouts.values()].sort((a, b) => a.name.localeCompare(b.name))) {
            console.log(`${l.name}  [${l.strides.map((s, i) => `s${i}:${s}B`).join(' ')}]`);
            for (const e of l.elements) {
                console.log(`    s${e.stream} @${String(e.offset).padStart(2)}  ${e.type.padEnd(10)} ${e.usage}${e.usageIndex}`);
            }
        }
        if (table.broken.size) {
            console.log('\nlayouts that failed to resolve:');
            for (const [n, why] of table.broken) console.log(`  ${n}: ${why}`);
        }
        return;
    }

    const { parseDme } = require('./parse-dme.js');
    for (const file of files) {
        const dme = parseDme(fs.readFileSync(file));
        console.log(`=== ${file} ===`);
        for (const [i, mesh] of dme.meshes.entries()) {
            const strides = mesh.streams.map((s) => s.bytesPerVertex);
            const mat = dme.dmat.materials[mesh.materialIndex] || dme.dmat.materials[0];
            const layout = mat ? table.forMaterial(mat.definitionHash, strides) : null;
            console.log(`  mesh ${i}: material ${mesh.materialIndex}, strides [${strides}]` +
                        (layout ? ` -> ${layout.name} (${layout.definition.name}/${layout.drawStyle})`
                                : `  NO LAYOUT (definition ${mat ? mat.definitionHash : '?'})`));
            if (layout) {
                for (const e of layout.elements) {
                    console.log(`      s${e.stream} @${String(e.offset).padStart(2)}  ${e.type.padEnd(10)} ${e.usage}${e.usageIndex}`);
                }
            }
        }
    }
}

if (require.main === module) main();

module.exports = {
    loadLayoutTable, tryLoadLayoutTable, LayoutTable,
    findElement, readElement, resolveEntries, typeInfo, half,
    MATERIALS_XML,
};
