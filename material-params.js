#!/usr/bin/env node
'use strict';

/*
 * material-params.js — the DMAT material parameter block, decoded by name.
 *
 * WHY THIS EXISTS
 *
 * A ForgeLight effect is not configured by its .adr. The .adr carries texture
 * aliases and float4 tint aliases and nothing else — no scalars at all. Every
 * uniform that gates the shading (whether the gradient is on, what the overlay
 * masks remap to, how fast the detail bump tiles) lives in the DMAT material
 * block inside the .dme, which parse-dme.js already walks and which nothing
 * downstream was reading.
 *
 * That gap is what made the SuperStructure work unimplementable: the arithmetic
 * was fully traced from the disassembly and the inputs were sitting in a block
 * the exporter dropped. See _reports/superstructure-inputs.md.
 *
 * THE NAME HASH
 *
 * Parameters are keyed by Jenkins one-at-a-time (jenkins.js — the SIGNED
 * variant) over the uniform's name **with the `g_` prefix stripped**. The
 * shader's `g_TOverlayMin` is the material's `TOverlayMin`.
 *
 * Note this is NOT the uppercased convention the DME's *bone* hashes use. Both
 * live in the same file format and they are different; applying the bone rule
 * here resolves nothing.
 *
 * EVIDENCE
 *
 * The candidate names are read out of the effects' own disassembly headers
 * rather than guessed, so this is a match against a closed list, not a search.
 * Against City_Props_FireHydrant_LOD0.dme (definitionHash 545056294, 68
 * parameters) the table resolves 65. The three it misses are one float4
 * [0.4, 0, 0, 1] and two zero bools whose names are not declared in the blobs
 * scanned.
 *
 * One rename is load-bearing and would otherwise read as an unresolved
 * parameter rather than as a different spelling:
 *
 *     the shader's  g_DetailFreq  is the material's  DetailFrequency
 *
 * `EmissiveMin`/`EmissiveMax`/`ObjectID` are likewise the material's spelling of
 * `g_emissiveMin`/`g_emissiveMax`/`g_objectID`, which differ in case as well as
 * prefix — so the table lists the material spellings explicitly instead of
 * deriving them all mechanically from the shader names.
 *
 * SCOPE, HONESTLY
 *
 * The name list is drawn from the SuperStructure family's headers plus the
 * shared Common_fxh cbuffers. Other effects will use uniforms not listed here,
 * and those parameters come back under `unresolved` with their raw hash and
 * decoded value rather than being dropped — an unnamed number that is present is
 * recoverable later; one that was silently discarded is not.
 */

const { oneAtATime } = require('./jenkins');

/*
 * Material-side parameter names.
 *
 * Read from the disassembly headers of SuperStructure's 28 blobs (the effect's
 * own declarations), with the `g_` prefix stripped to match the DMAT spelling.
 * Anything whose material spelling differs from the shader's by more than the
 * prefix is written out in full below rather than derived.
 */
const PARAM_NAMES = [
    // --- gradient / palette selection -----------------------------------
    'GradientEnabled', 'GradientCount', 'GradientSelection', 'GradientCell',
    'GradientRandomDirX', 'GradientRandomDirY', 'GradientRandomDirZ',
    'RandomEnables', 'SharedSeed', 'MutuallyExclusive',

    // --- main UV atlas cell ----------------------------------------------
    'MainUVCell', 'MainUVSelect',
    'MainUVRandomDirX', 'MainUVRandomDirY', 'MainUVRandomDirZ',

    // --- tiling overlay ---------------------------------------------------
    'TOverlayMin', 'TOverlayMax', 'TOverlayTintMin', 'TOverlayTintMax',
    'TOverlayUVCell', 'TOverlayUVSelect',
    'TOverlayUVRandomDirX', 'TOverlayUVRandomDirY', 'TOverlayUVRandomDirZ',
    'TilingShadow', 'TilingMidtoneLow', 'TilingMidtoneHigh', 'TilingHighlight',
    'TilingSpecOpacity',

    // --- world-space overlay ---------------------------------------------
    'WSOverlayMin', 'WSOverlayMax', 'WSOverlayTintMin', 'WSOverlayTintMax',
    'WSOverlayUV', 'WSOverlayUVCell', 'WSOverlayUVSelect',
    'WSOverlayUVRandomDirX', 'WSOverlayUVRandomDirY', 'WSOverlayUVRandomDirZ',
    'WSShadow', 'WSMidtoneLow', 'WSMidtoneHigh', 'WSHighlight',
    'WSSpecOpacity', 'WSAxisX', 'WSAxisY', 'WSAxisZ',
    'OverlayEdge', 'OverlayScale',

    // --- detail bump ------------------------------------------------------
    // DetailFrequency is the material's spelling of the shader's g_DetailFreq.
    'DetailFrequency', 'DetailAspect', 'DetailBumpiness', 'UseUV0ForDetailBump',

    // --- vertex colour ----------------------------------------------------
    'EnableVertColor', 'VertColorSeed',

    // --- misc / shared ----------------------------------------------------
    // Material spellings; the shader declares these lower-camel (g_emissiveMin).
    'EmissiveMin', 'EmissiveMax', 'ObjectID',
    'EnableAmbientLighting', 'EnableDiffuseLighting',
    'EnableDirectLighting', 'EnableSpecularLighting',
    'FlatLighting', 'GrayAlbedoMode', 'LowEnd', 'RenderLevel', 'WhitePoint',
];

/** hash -> name, built once. */
const HASH_TO_NAME = new Map();
for (const name of PARAM_NAMES) HASH_TO_NAME.set(oneAtATime(name) >>> 0, name);

/**
 * Parameter class/type codes, as observed across the corpus.
 *
 * Decoding is driven by these rather than by byte length alone, because a
 * 4-byte payload is a float or an int depending on the type code and reading a
 * bool's 1 as a float gives 1.4e-45 — a number that looks like data.
 *
 *   class 4 / type 5   a texture reference; its nameHash IS the semanticHash,
 *                      so the texture is already in asset.json's textures[] and
 *                      re-emitting it here would duplicate it
 *   type 2             int (bools are stored as ints, 0 or 1)
 *   type 3 + 4 bytes   float
 *   type 3 + 16 bytes  float4
 */
const CLASS_TEXTURE = 4;

function rawBytes(param) {
    const d = param.data;
    if (d === undefined || d === null) return null;
    const inner = d.data !== undefined ? d.data : d;
    if (inner === undefined || inner === null || typeof inner === 'number') return null;
    try { return Buffer.from(inner); } catch { return null; }
}

/** Decode one parameter to a JSON-friendly value, or null when unreadable. */
function decodeParam(param) {
    const b = rawBytes(param);
    if (!b) return null;

    if (param.type === 2 && b.length === 4) return b.readInt32LE(0);
    if (param.type === 3 && b.length === 4) return b.readFloatLE(0);
    if (b.length === 16) return [0, 4, 8, 12].map((o) => b.readFloatLE(o));

    // Unknown shape: keep the bytes rather than inventing a reading for them.
    return { hex: b.toString('hex') };
}

/**
 * Decode every material of a parsed DME.
 *
 * Returns one entry per material:
 *
 *   {
 *     nameHash, definitionHash,
 *     params:     { GradientEnabled: 0, TOverlayMax: 1, ... },
 *     unresolved: [ { nameHash, class, type, value } ]
 *   }
 *
 * Texture parameters are omitted — their nameHash is the semanticHash and
 * asset.json already lists them under `textures`.
 */
function resolveMaterialParams(dme) {
    const materials = (dme && dme.dmat && dme.dmat.materials) || [];

    return materials.map((mat) => {
        const params = {};
        const unresolved = [];

        for (const p of mat.parameters || []) {
            if (p.class === CLASS_TEXTURE) continue;

            const hash = p.nameHash >>> 0;
            const value = decodeParam(p);
            const name = HASH_TO_NAME.get(hash);

            if (name) params[name] = value;
            else unresolved.push({ nameHash: hash, class: p.class, type: p.type, value });
        }

        return {
            nameHash: mat.nameHash >>> 0,
            definitionHash: mat.definitionHash >>> 0,
            params,
            unresolved,
        };
    });
}

module.exports = { resolveMaterialParams, decodeParam, PARAM_NAMES, HASH_TO_NAME };
