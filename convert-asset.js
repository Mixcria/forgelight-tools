#!/usr/bin/env node
'use strict';

/*
 * convert-asset.js — batch-convert ForgeLight assets into per-asset folders.
 *
 * Given an .adr (or a .dme, resolved back to its .adr through the reverse
 * index), writes one folder containing:
 *
 *   <name>.obj            base model geometry, via dme2obj
 *   <name>.collision.obj  collision geometry, via cdt2obj
 *   <name>.cdt            the raw collision container, kept for its PhysX blob
 *   *.png                 every texture the .adr names, via dds2png
 *   asset.json            what was converted, from which pack, and what failed
 *
 * The zone references .adr names, not .dme names, and the .adr is the only
 * thing that names all three kinds of file together — so it is the natural
 * unit of work even though the task is phrased in terms of .dme.
 *
 * Failure is per-step and never fatal. An asset whose collision is missing
 * still gets its mesh and textures, and the reason is recorded in its
 * asset.json rather than only in a log that scrolls past. A batch over 789
 * assets that aborts on the first oddity is useless.
 *
 * Textures are shared heavily between assets, so each distinct .dds is decoded
 * once and the resulting PNG copied into subsequent folders. The duplication is
 * on disk only, and --shared-textures removes it for callers that would rather
 * have one texture directory and references into it.
 *
 * Read-only against the pack directory. Writes only under the output root.
 *
 * Usage:
 *   node convert-asset.js <name.adr|name.dme> [--out <dir>]
 *   node convert-asset.js --from-zone <zone.objects.json> [--out <dir>] [--limit N]
 *   node convert-asset.js --from-zone <...> --shared-textures
 *   node convert-asset.js --from-flora <zone.zone> [--out <dir>] [--no-textures]
 *
 * --from-flora takes the .zone itself rather than the objects dump, because
 * flora is not in the objects section at all — it is a catalogue of 65 types
 * naming 58 distinct models, scattered at runtime from per-eco density rules.
 * See zone-flora.js. Those models are the ones a zone's ground cover needs and
 * none of them appears in an objects list, so --from-zone cannot reach them.
 *
 * --no-textures writes geometry only. It exists for re-exports: when a fix
 * changes the mesh path and nothing else, decoding every texture again to
 * produce bytes identical to the ones already on disk is the bulk of the work
 * and none of the point.
 */

const fs = require('fs');
const path = require('path');
const { Assets, parseAdr, buildAdrIndex } = require('./resolve-asset.js');
const { convertBuffer } = require('./dme2obj.js');
const { writeSkin } = require('./skin-file.js');
const { encodeUv1 } = require('./uv1-file.js');
const { ddsToPng } = require('./dds2png.js');
const { parseCdt, toObj } = require('./cdt2obj.js');
const { resolveMaterialParams } = require('./material-params.js');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');
const DEFAULT_OUT = dataPath('assets');

/*
 * Tint semantics, resolved by hashing candidate names with the same Jenkins
 * one-at-a-time (signed Int32, unsigned on return) that resolves the texture
 * semantics, and matching against what the corpus contains.
 *
 * Each layer's four bands share an alias count exactly — Tiling 936, WS 736,
 * Overlay 168 — which is the corroboration: they are authored as a set, so a
 * spurious match would show up as an odd one out. The same function reproduces
 * all 13 known texture semantics unchanged, so it is not being bent to fit.
 *
 * Order matters downstream and is not alphabetical: Shadow, MidtoneLow,
 * MidtoneHigh, Highlight is the ramp from dark to light.
 */
const TINT_SEMANTICS = {
    3155542089: 'TilingShadow',
    3972755664: 'TilingMidtoneLow',
    1800635719: 'TilingMidtoneHigh',
    1755631368: 'TilingHighlight',

    2136487335: 'WSShadow',
    3510688240: 'WSMidtoneLow',
    856930671: 'WSMidtoneHigh',
    1843592170: 'WSHighlight',

    3698386343: 'OverlayShadow',
    737405572: 'OverlayMidtoneLow',
    2953539777: 'OverlayMidtoneHigh',
    1364799598: 'OverlayHighlight',
};

/*
 * The semantics whose textures are tangent-space normal maps. By hash, because
 * the hash is what the engine binds on; the _N suffix agrees most of the time
 * and "most of the time" is what makes a convention dangerous to rely on.
 * Names from jenkins.js's resolved table.
 */
const NORMAL_SEMANTICS = new Set([
    789998085,    // Bump
    1092061151,   // BumpMap1
    1949429259,   // BumpMap2
    4169328203,   // detailBump
    60282692,     // FoamNormal
    1230181611,   // CausticsNM
]);

/**
 * 'dxt5nm' — X in alpha, Y in green, Z reconstructed.
 * 'rgb'    — X in red, Y in green, Z in blue, alpha unused.
 * null     — not a normal map.
 *
 * A block-compressed format with a separate alpha block gets the swizzle;
 * anything else does not. DXT1 has only a 1-bit alpha and cannot carry a
 * component, so it falls to the plain reading — there are 2 such _N in the
 * corpus and both are LOD stubs.
 */
function normalEncodingFor(semanticHash, fileName, format) {
    const isNormal = NORMAL_SEMANTICS.has(semanticHash) || /_N\.dds$/i.test(fileName);
    if (!isNormal) return null;
    return format === 'DXT5' || format === 'DXT3' ? 'dxt5nm' : 'rgb';
}

/** Filenames come from game data; keep them to something a filesystem accepts. */
function safeName(name) {
    return name.replace(/[^A-Za-z0-9._-]/g, '_');
}

function baseName(name) {
    return safeName(path.basename(name, path.extname(name)));
}

/**
 * Converts one asset. Returns a record of what happened; throws only if the
 * .adr itself cannot be read, since without it there is no asset to speak of.
 */
function convertAsset(assets, adrName, options) {
    const stem = baseName(adrName);
    const dir = path.join(options.out, stem);

    const record = {
        asset: adrName,
        folder: dir,
        model: null,
        collision: null,
        textures: [],
        failures: [],
        bytes: 0
    };

    const adr = parseAdr(assets.read(adrName).toString('utf8'));
    fs.mkdirSync(dir, { recursive: true });

    /* --- geometry ------------------------------------------------------- */

    /* Prefer the base model; fall back to the nearest LOD. Some .adr files
     * declare no base at all and carry only LODs, and dropping those would lose
     * the mesh for assets that plainly have one. */
    const candidates = [adr.base, ...adr.lods.map((l) => l.fileName)].filter(Boolean);
    let modelDone = false;

    for (const candidate of candidates) {
        const canon = assets.canonical(candidate);
        if (!canon) continue;

        try {
            const result = convertBuffer(assets.read(canon), baseName(canon), { flipX: false, keepWinding: false });
            const objPath = path.join(dir, `${stem}.obj`);
            const text = result.text + '\n';
            fs.writeFileSync(objPath, text, 'utf8');

            record.model = {
                source: canon,
                file: path.basename(objPath),
                vertices: result.totalVerts,
                triangles: result.totalTris,
                usedLod: candidate !== adr.base
            };
            record.bytes += Buffer.byteLength(text);

            /* Skinning, when the model has any. Written beside the .obj rather
             * than into it — OBJ has no vertex attribute for a bone weight, and
             * the sidecar is keyed by position in the .obj's vertex list. */
            if (result.skinned && result.skin) {
                const skinBytes = writeSkin(result.dme.skeleton, result.skin);
                const skinPath = path.join(dir, `${stem}.skin`);
                fs.writeFileSync(skinPath, skinBytes);

                record.skin = {
                    file: path.basename(skinPath),
                    bones: result.dme.skeleton.boneCount,
                    vertices: result.totalVerts,
                    meshesSkinned: result.meshesWithSkin,
                    bytes: skinBytes.length
                };
                record.bytes += skinBytes.length;
            }

            /* The overlay unwrap, when the layout declares one. Same reasoning
             * as the skin sidecar: OBJ carries exactly one vt channel, and this
             * one is keyed by position in the .obj's vertex list.
             *
             * SuperStructure samples its tiling grunge on this set, so without
             * it the overlay stays unbound and every surface renders clean. See
             * uv1-file.js and _reports/superstructure-composition.md §3. */
            if (result.uv1) {
                const uv1Bytes = encodeUv1(result.uv1, result.totalVerts);
                const uv1Path = path.join(dir, `${stem}.uv1`);
                fs.writeFileSync(uv1Path, uv1Bytes);

                record.uv1 = {
                    file: path.basename(uv1Path),
                    vertices: result.totalVerts,
                    meshesWithUv1: result.meshesWithUv1,
                    bytes: uv1Bytes.length
                };
                record.bytes += uv1Bytes.length;
            }

            /* The DMAT material parameters. These are the effect's actual
             * configuration — whether the gradient is enabled, what the overlay
             * masks remap to, how the detail bump tiles — and they live nowhere
             * else: the .adr carries textures and tints and no scalars at all.
             * Dropping them is what made the SuperStructure composition
             * unimplementable despite being fully traced. See material-params.js
             * and _reports/superstructure-inputs.md. */
            record.materials = resolveMaterialParams(result.dme);

            modelDone = true;
            break;
        } catch (err) {
            record.failures.push({ step: 'model', source: candidate, error: err.message });
        }
    }

    if (!modelDone && candidates.length === 0) {
        record.failures.push({ step: 'model', source: null, error: 'the .adr names no model' });
    } else if (!modelDone) {
        record.failures.push({ step: 'model', source: candidates[0], error: 'no candidate model could be converted' });
    }

    /* --- reduced LODs ---------------------------------------------------
     *
     * The loop above stops at the first candidate that converts. That is the
     * right way to choose WHAT the model is, and it discards everything the
     * .adr says about drawing it cheaply at range. Emitted here instead, beside
     * the base mesh.
     *
     * Not a small saving: 571 of the 822 models the Z2 import uses ship an LOD1
     * and 375 an LOD2, and without them a 3x3 block of tiles around the villas
     * asks for 218 million triangles — every prop at full detail however far
     * away it is.
     *
     * The `distance` on each <Lod> is carried through verbatim. It is a real
     * metre distance, worth stating because the values look inconsistent until
     * object size is accounted for: an abandoned sedan switches at 10 m and a
     * city building at 500 m, which convert to Unity screen-relative heights of
     * about 0.13 and 0.035 — an ordinary pair of thresholds. That conversion
     * needs the mesh bounds, so it happens on the Unity side; this only has to
     * avoid losing the number.
     *
     * A failed LOD is recorded and skipped rather than failing the asset. An LOD
     * that will not convert costs detail at range; refusing the whole model over
     * one would cost the model. */
    if (modelDone && adr.lods.length) {
        record.lods = [];

        for (let i = 0; i < adr.lods.length; i++) {
            const lod = adr.lods[i];

            /* The base is usually LOD0 and is already written; some .adr files
             * list it again under <Lod>. Skipped by RESOLVED NAME rather than by
             * index, because the list is neither always ordered nor always
             * zero-based. */
            const canon = assets.canonical(lod.fileName);
            if (!canon || (record.model && canon === record.model.source)) continue;

            try {
                const result = convertBuffer(assets.read(canon), baseName(canon), { flipX: false, keepWinding: false });

                /* ".lodN" rather than the source's own "_LODn", so the Unity
                 * importer can build the path from the stem instead of having to
                 * reproduce the corpus's inconsistent casing — LOD1, Lod1 and
                 * lod1 all occur. */
                const objPath = path.join(dir, `${stem}.lod${i + 1}.obj`);
                const text = result.text + '\n';
                fs.writeFileSync(objPath, text, 'utf8');

                record.lods.push({
                    level: i + 1,
                    source: canon,
                    file: path.basename(objPath),
                    vertices: result.totalVerts,
                    triangles: result.totalTris,
                    /* parseAdr hands back raw XML attributes, so this arrives as
                     * a string. Coerced rather than type-checked — the earlier
                     * `typeof === 'number'` test silently wrote null for every
                     * LOD in the corpus, which reads as "the .adr does not state
                     * a distance" when in fact every one of them does. */
                    distance: Number.isFinite(Number(lod.distance)) ? Number(lod.distance) : null
                });
                record.bytes += Buffer.byteLength(text);
            } catch (err) {
                record.failures.push({ step: 'lod', source: lod.fileName, error: err.message });
            }
        }
    }

    /* --- collision ------------------------------------------------------ */

    if (adr.collision) {
        const canon = assets.canonical(adr.collision);
        if (!canon) {
            record.failures.push({ step: 'collision', source: adr.collision, error: 'not in manifest' });
        } else {
            try {
                /* The raw container is kept alongside the OBJ. Its PhysX blob is
                 * still undecoded, and it is the only copy of that — so writing
                 * the geometry does not make the source bytes redundant. */
                const bytes = assets.read(canon);

                /* Keep the source extension rather than assuming .cdt. Most
                 * collision is .cdt, but 87 actors corpus-wide point at .apx —
                 * NVIDIA APEX, a different format with its own magic. Writing
                 * those out as "<name>.cdt" would misfile them under a format
                 * they are not. */
                const sourceExt = path.extname(canon).toLowerCase() || '.cdt';
                const rawDest = path.join(dir, `${stem}${sourceExt}`);
                fs.writeFileSync(rawDest, bytes);
                record.bytes += bytes.length;

                record.collision = {
                    source: canon,
                    format: sourceExt.replace('.', ''),
                    raw: path.basename(rawDest),
                    rawBytes: bytes.length,
                    magic: bytes.toString('ascii', 0, 4),
                    version: bytes.length >= 8 ? bytes.readUInt32LE(4) : null,
                    parsed: false
                };

                /* Parsing is attempted but never allowed to lose the asset. The
                 * .apx files are not CDTA and will fail here by design; they
                 * still get their raw bytes written, with the reason recorded
                 * rather than silently presented as having no collision. */
                try {
                    const cdt = parseCdt(bytes);
                    const objDest = path.join(dir, `${stem}.collision.obj`);
                    const text = toObj(cdt, stem) + '\n';
                    fs.writeFileSync(objDest, text, 'utf8');

                    record.collision.parsed = true;
                    record.collision.obj = path.basename(objDest);
                    record.collision.blocks = cdt.blocks.length;
                    record.collision.vertices = cdt.blocks.reduce((s, b) => s + b.vertexCount, 0);
                    record.collision.triangles = cdt.blocks.reduce((s, b) => s + b.triangleCount, 0);
                    record.collision.consumedExactly = cdt.landedExactly;
                    record.bytes += Buffer.byteLength(text);
                } catch (err) {
                    record.collision.parseError = err.message;
                    record.failures.push({ step: 'collision-parse', source: canon, error: err.message });
                }
            } catch (err) {
                record.failures.push({ step: 'collision', source: adr.collision, error: err.message });
            }
        }
    }

    /* --- textures ------------------------------------------------------- */

    /* Iterated as aliases rather than as distinct filenames, because semanticHash
     * is the binding key and it belongs to the alias, not to the file. Two
     * aliases may name the same texture under different semantics; collapsing to
     * filenames first would discard the one field the importer needs. */
    for (const alias of options.noTextures ? [] : adr.aliases) {
        const texture = alias.textureName;
        const canon = assets.canonical(texture);
        if (!canon) {
            record.failures.push({ step: 'texture', source: texture, error: 'not in manifest' });
            continue;
        }

        const pngName = `${baseName(canon)}.png`;
        const key = canon.toLowerCase();

        try {
            let cached = options.cache.get(key);

            if (cached === undefined) {
                const result = ddsToPng(assets.read(canon));
                cached = { name: pngName, size: result.png.length, width: result.width, height: result.height, format: result.format };

                const firstPath = options.sharedTextures
                    ? path.join(options.sharedDir, pngName)
                    : path.join(dir, pngName);

                fs.mkdirSync(path.dirname(firstPath), { recursive: true });
                fs.writeFileSync(firstPath, result.png);
                cached.path = firstPath;
                options.cache.set(key, cached);
                options.decodedBytes += result.png.length;
            } else if (!options.sharedTextures) {
                // Already decoded for another asset; copying beats re-decoding.
                const dest = path.join(dir, cached.name);
                if (!fs.existsSync(dest)) fs.copyFileSync(cached.path, dest);
            }

            /* Forward slashes even on Windows: this string is a reference for
             * whatever reads asset.json, not a path for this process to open.
             * path.join would emit backslashes, which an importer would have to
             * normalise and a JSON consumer would have to escape. */
            record.textures.push({
                source: canon,
                file: options.sharedTextures ? `../_textures/${cached.name}` : cached.name,
                width: cached.width,
                height: cached.height,
                format: cached.format,

                /*
                 * How to read this file IF it is a normal map. Derived from the
                 * DDS format, never from the filename, because the swizzle is a
                 * consequence of the format and not of the naming: DXT5 stores
                 * its alpha block independently and better than its colour
                 * blocks, so X is moved there. An uncompressed texture has no
                 * such block and no such reason.
                 *
                 * Of the 929 files named _N, 817 are DXT5 and 108 are
                 * uncompressed 32bpp — and the uncompressed ones store X in RED
                 * with alpha a constant 255. Applying the DXT5nm swizzle to one
                 * of those yields x = 2*(255/255) - 1 = +1 on EVERY texel: a
                 * normal pointing hard along +X across the whole surface. That
                 * is worse than the flat-lit failure the swizzle exists to fix,
                 * and just as silent, which is why this is recorded per texture
                 * rather than left to a rule the consumer has to remember.
                 *
                 * null means "not a normal map" — the field is only meaningful
                 * for one, and emitting an encoding for an albedo would invite
                 * something downstream to apply it.
                 */
                normalEncoding: normalEncodingFor(alias.semanticHash, canon, cached.format),

                /* Unsigned, normalised in parseAdr. null means the alias carried
                 * no semanticHash at all — 17 rows corpus-wide — which is not the
                 * same as an unresolved hash and must not be bound either way. */
                semanticHash: alias.semanticHash,
                materialIndex: alias.materialIndex
            });
            if (!options.sharedTextures) record.bytes += cached.size;
        } catch (err) {
            record.failures.push({ step: 'texture', source: canon, error: err.message });
        }
    }

    /* --- per-asset manifest --------------------------------------------- */

    /* Tint bands, named where the semantic is known. The four-band ramp needs all
     * four of a layer's bands and needs them in the right order — binding them
     * shuffled swaps shadow for highlight, which renders plausibly and wrongly. */
    record.tints = adr.tints.map((t) => ({ ...t, semantic: TINT_SEMANTICS[t.semanticHash] || null }));

    const json = JSON.stringify({
        asset: adrName,
        generated: new Date().toISOString(),
        model: record.model,
        lods: record.lods || [],
        skin: record.skin || null,
        uv1: record.uv1 || null,
        collision: record.collision,
        textures: record.textures,
        tints: record.tints,
        materials: record.materials || [],
        failures: record.failures,
        notes: {
            materials: 'materials[] is the DMAT parameter block: the effect uniforms, keyed by Jenkins over the name with the g_ prefix stripped. Unnamed parameters are kept under unresolved[] with their raw hash rather than dropped. Texture parameters are omitted — their nameHash is the semanticHash and they are already in textures[]. See material-params.js.',
            skin: 'Skinned models carry a <name>.skin sidecar: bone hashes, inverse bind matrices and per-vertex weights, keyed by position in the .obj vertex list. Bind matrices are in SOURCE space — the handedness conversion is applied on import, not here. See skin-file.js.',
            uv1: 'Models whose layout declares Texcoord1 carry a <name>.uv1 sidecar: the second texture coordinate set, keyed by position in the .obj vertex list, V flipped to match the .obj\'s vt. SuperStructure samples its tiling grunge overlay on this set, so an unbound overlay is why surfaces render clean. Declared only — never scanned, because a guessed second unwrap maps the grunge atlas onto the model\'s own unwrap. See uv1-file.js.',
            normalMaps: 'DXT5 normal maps use the DXT5nm swizzle: X in alpha, Y in green, red and blue unused. Unswizzle before use.',
            collision: 'Collision geometry is extracted to <name>.collision.obj. The raw <name>.cdt is kept too, because its cooked PhysX blob is still undecoded and exists nowhere else.',
            collisionVsVisual: 'Collision is an authored simplification, not a copy of the visual mesh. Across 676 assets the median extent ratio is 0.998, but individual assets legitimately differ — collision may omit thin detail or extend past it.',
            winding: 'OBJ winding is reversed from the DME order; see dme2obj.js.',
            lods: 'lods[] are the .adr\'s reduced meshes, written as <name>.lodN.obj beside the base. distance is the .adr\'s own switch distance in METRES; turning it into a Unity LODGroup threshold needs the mesh bounds and so happens on import. The base model is usually LOD0 and is not repeated here.'
        }
    }, null, 1);

    fs.writeFileSync(path.join(dir, 'asset.json'), json, 'utf8');
    record.bytes += Buffer.byteLength(json);

    return record;
}

/*
 * A model with no actor.
 *
 * The .adr is normally the unit of work because it is the only thing that names
 * a model, its collision and its textures together. Some models have none:
 * Z_Flora_Radial_WildGrass01_LOD0.dme is named by three entries of Z2's flora
 * catalogue and referenced by no .adr in the corpus, so the actor-shaped path
 * cannot reach it and reporting it as skipped leaves one plant missing from the
 * ground.
 *
 * What comes out is honestly less: geometry, and skinning if the mesh has any.
 * No collision and no textures, because nothing names them. asset.json records
 * adr: null so a consumer can tell this apart from an actor whose textures
 * happened to fail.
 */
function convertModelOnly(assets, dmeName, options) {
    const canon = assets.canonical(dmeName);
    if (!canon) throw new Error(`'${dmeName}' is not in the manifest`);

    const stem = baseName(canon);
    const dir = path.join(options.out, stem);
    fs.mkdirSync(dir, { recursive: true });

    const record = { asset: canon, folder: dir, model: null, collision: null, textures: [], failures: [], bytes: 0 };

    const result = convertBuffer(assets.read(canon), stem, { flipX: false, keepWinding: false });
    const objPath = path.join(dir, `${stem}.obj`);
    const text = result.text + '\n';
    fs.writeFileSync(objPath, text, 'utf8');
    record.model = { source: canon, file: path.basename(objPath), vertices: result.totalVerts, triangles: result.totalTris, usedLod: false };
    record.bytes += Buffer.byteLength(text);

    if (result.skinned && result.skin) {
        const skinBytes = writeSkin(result.dme.skeleton, result.skin);
        fs.writeFileSync(path.join(dir, `${stem}.skin`), skinBytes);
        record.skin = { file: `${stem}.skin`, bones: result.dme.skeleton.boneCount, vertices: result.totalVerts, meshesSkinned: result.meshesWithSkin, bytes: skinBytes.length };
        record.bytes += skinBytes.length;
    }

    const json = JSON.stringify({
        asset: null,
        sourceModel: canon,
        generated: new Date().toISOString(),
        model: record.model,
        skin: record.skin || null,
        uv1: record.uv1 || null,
        collision: null,
        textures: [],
        tints: [],
        failures: [],
        notes: {
            noActor: 'No .adr in the corpus references this model, so it has no collision, no textures and no tint bands. The mesh is exported on its own.',
            winding: 'OBJ winding is reversed from the DME order; see dme2obj.js.'
        }
    }, null, 1);
    fs.writeFileSync(path.join(dir, 'asset.json'), json, 'utf8');
    record.bytes += Buffer.byteLength(json);

    return record;
}

function directorySize(dir) {
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) total += directorySize(full);
        else total += fs.statSync(full).size;
    }
    return total;
}

function formatBytes(n) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = n, u = 0;
    while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
    return `${v.toFixed(v < 10 && u > 0 ? 2 : 0)} ${units[u]}`;
}

function main() {
    const argv = process.argv.slice(2);
    const flag = (name, fallback) => {
        const i = argv.indexOf(name);
        return i >= 0 ? argv[i + 1] : fallback;
    };

    const manifestPath = flag('--manifest', DEFAULT_MANIFEST);
    const out = flag('--out', DEFAULT_OUT);
    const zonePath = flag('--from-zone', null);
    const floraPath = flag('--from-flora', null);
    const limit = Number(flag('--limit', '0')) || 0;
    const sharedTextures = argv.includes('--shared-textures');
    const noTextures = argv.includes('--no-textures');

    const single = argv.find((a, i) =>
        !a.startsWith('--') &&
        argv[i - 1] !== '--manifest' && argv[i - 1] !== '--out' &&
        argv[i - 1] !== '--from-zone' && argv[i - 1] !== '--from-flora' &&
        argv[i - 1] !== '--limit');

    if (!zonePath && !floraPath && !single) {
        console.error('usage: node convert-asset.js <name.adr|name.dme> [--out <dir>]');
        console.error('       node convert-asset.js --from-zone <zone.objects.json> [--out <dir>] [--limit N] [--shared-textures]');
        console.error('       node convert-asset.js --from-flora <zone.zone> [--out <dir>] [--no-textures]');
        process.exit(2);
    }

    const assets = new Assets(manifestPath);
    fs.mkdirSync(out, { recursive: true });

    const options = {
        out,
        sharedTextures,
        noTextures,
        sharedDir: path.join(out, '_textures'),
        cache: new Map(),
        decodedBytes: 0
    };

    /* Build the work list. A .dme has to be resolved back to its .adr, which
     * costs a full reverse index over every .adr in the corpus — so it is built
     * only when something actually needs it. */
    let targets = [];
    let looseModels = [];
    if (floraPath) {
        /*
         * The flora catalogue names .dme files, and convertAsset works from
         * .adr — so this is the one path that always pays for the reverse
         * index. It resolves 58 models in Z2 and the index is built once for
         * all of them, which is the difference between one scan of the corpus
         * and 58.
         *
         * A model whose .dme no .adr references is reported rather than
         * dropped. It means the flora entry points at a mesh with no actor, and
         * silently converting 57 of 58 is exactly the kind of shortfall that
         * shows up later as one plant missing from the ground.
         */
        const { readZoneFlora } = require('./zone-flora.js');
        const flora = readZoneFlora(floraPath);
        const models = [...new Set(flora.floras.map((f) => f.model).filter(Boolean))].sort();

        process.stderr.write(`flora catalogue: ${flora.floras.length} entries, ${models.length} distinct models\n`);
        process.stderr.write('resolving .dme -> .adr (building reverse index)...\n');
        const index = buildAdrIndex(assets);

        const unresolved = [];
        const seen = new Set();
        for (const model of models) {
            const canon = assets.canonical(model);
            const found = canon ? index.get(canon.toLowerCase()) : null;
            if (!found || found.length === 0) { unresolved.push(model); continue; }
            if (!seen.has(found[0])) { seen.add(found[0]); targets.push(found[0]); }
        }
        targets.sort();

        looseModels = unresolved;
        if (unresolved.length) {
            console.log(`${unresolved.length} flora model(s) have no .adr; converting geometry only:`);
            for (const m of unresolved) console.log(`  ${m}`);
        }
    } else if (zonePath) {
        const zone = JSON.parse(fs.readFileSync(zonePath, 'utf8'));
        targets = [...new Set(zone.objects.map((o) => o.model))].sort();
    } else if (single.toLowerCase().endsWith('.adr')) {
        targets = [single];
    } else {
        process.stderr.write('resolving .dme -> .adr (building reverse index)...\n');
        const index = buildAdrIndex(assets);
        const canon = assets.canonical(single);
        const found = canon ? index.get(canon.toLowerCase()) : null;
        if (!found || found.length === 0) {
            console.error(`no .adr references '${single}', so its textures and collision cannot be found`);
            process.exit(1);
        }
        targets = [found[0]];
    }

    if (limit > 0) targets = targets.slice(0, limit);

    console.log(`converting ${targets.length} asset(s) -> ${out}`);
    if (sharedTextures) console.log('textures deduplicated into _textures/');

    const started = Date.now();
    const records = [];
    const hardFailures = [];

    for (const [i, target] of targets.entries()) {
        try {
            records.push(convertAsset(assets, target, options));
        } catch (err) {
            hardFailures.push({ asset: target, error: err.message });
        }

        if ((i + 1) % 25 === 0 || i + 1 === targets.length) {
            const secs = (Date.now() - started) / 1000;
            process.stderr.write(`\r  ${i + 1}/${targets.length} assets, ` +
                `${options.cache.size} distinct textures, ${secs.toFixed(0)}s`);
        }
    }
    process.stderr.write('\n');

    for (const model of looseModels) {
        try {
            records.push(convertModelOnly(assets, model, options));
        } catch (err) {
            hardFailures.push({ asset: model, error: err.message });
        }
    }

    assets.close();

    /* --- report --------------------------------------------------------- */

    const withModel = records.filter((r) => r.model).length;
    const withCollision = records.filter((r) => r.collision).length;
    const textureRefs = records.reduce((s, r) => s + r.textures.length, 0);

    const byStep = new Map();
    for (const r of records) {
        for (const f of r.failures) {
            if (!byStep.has(f.step)) byStep.set(f.step, []);
            byStep.get(f.step).push({ asset: r.asset, ...f });
        }
    }

    const onDisk = directorySize(out);

    console.log('');
    console.log('=== conversion summary ===');
    console.log(`  assets attempted    : ${targets.length}`);
    console.log(`  assets written      : ${records.length}`);
    console.log(`  unreadable .adr     : ${hardFailures.length}`);
    console.log(`  with a mesh         : ${withModel}/${records.length}`);
    console.log(`  with collision      : ${withCollision}/${records.length}`);
    console.log(`  texture references  : ${textureRefs}`);
    console.log(`  distinct textures   : ${options.cache.size} (decoded once, ${formatBytes(options.decodedBytes)} of PNG)`);
    console.log(`  elapsed             : ${((Date.now() - started) / 1000).toFixed(0)}s`);
    console.log('');
    console.log(`  TOTAL ON DISK       : ${formatBytes(onDisk)} (${onDisk} bytes)`);

    console.log('');
    console.log('=== failures ===');
    if (byStep.size === 0 && hardFailures.length === 0) {
        console.log('  none');
    } else {
        for (const h of hardFailures) console.log(`  UNREADABLE  ${h.asset}: ${h.error}`);

        for (const [step, list] of byStep) {
            console.log(`  ${step}: ${list.length}`);

            // Group by message: 400 instances of one cause is one problem.
            const byMessage = new Map();
            for (const f of list) {
                const key = f.error;
                if (!byMessage.has(key)) byMessage.set(key, []);
                byMessage.get(key).push(f);
            }
            for (const [message, group] of [...byMessage].sort((a, b) => b[1].length - a[1].length)) {
                console.log(`      ${group.length.toString().padStart(4)} x  ${message}`);
                for (const f of group.slice(0, 3)) console.log(`             e.g. ${f.asset} -> ${f.source}`);
            }
        }
    }

    const summaryPath = path.join(out, '_conversion-report.json');
    fs.writeFileSync(summaryPath, JSON.stringify({
        generated: new Date().toISOString(),
        attempted: targets.length,
        written: records.length,
        totalBytes: onDisk,
        distinctTextures: options.cache.size,
        hardFailures,
        assets: records.map((r) => ({
            asset: r.asset,
            model: r.model ? r.model.source : null,
            collision: r.collision ? r.collision.source : null,
            textures: r.textures.length,
            failures: r.failures
        }))
    }, null, 1), 'utf8');
    console.log(`\n  report -> ${summaryPath}`);
}

if (require.main === module) main();

module.exports = { convertAsset };
