'use strict';

/*
 * terrain-eco.js — the zone's terrain layer table.
 *
 * A zone declares its ground surfaces in the ecos section: a count, then per
 * eco an id, a name, two texture names and a fixed numeric tail. Those two
 * textures are the packed pair the terrain shader binds, and their suffixes
 * are not decoration — the effect reflection names them ColorNormalXMap and
 * SpecBlendNormalYMap, so:
 *
 *   _cnx   RGB colour,      alpha = normal X
 *   _sbny  RGB spec/blend,  alpha = normal Y
 *
 * The tangent normal is therefore split across two files and neither is usable
 * on its own. Z is reconstructed, not stored.
 *
 * Records used to be found by anchoring on two adjacent .dds strings, because
 * the flora tail that follows each eco was undecoded and its length therefore
 * unknown. It is decoded now — see zone-flora.js — so the table is read
 * sequentially instead, which is stronger: the section has to close on its own
 * declared length rather than merely yield the right number of anchors. The two
 * readers were compared before the switch and agree on every field of every eco
 * in both zones.
 *
 * What the sequential read adds here is physicsMaterial, the footstep and decal
 * surface each eco names, and the flora rules themselves.
 *
 * ---------------------------------------------------------------------------
 * The numeric tail, and why it is where the per-layer shader constants live
 *
 * Immediately after the _sbny string sit a uint32 and five floats, then the
 * flora list. The five floats are the per-surface constants the terrain
 * effects take:
 *
 *   detailScale   how many times the surface repeats across a 64 m tile
 *   specMinMax    a float4, matching the shader's specMinMax1..5 declarations
 *
 * This matters because the effects themselves do not carry these values. The
 * compiled Terrain3LayerLod.dx11efb declares float4 detailScale at cb1[6] and
 * float detailScale5 at cb1[7], and its pixel shader scales each layer's UV by
 * its own component (cb1[6].xxyy feeds layers 0 and 1, .zzzz feeds layer 2) —
 * but every value compiled into it is 1.0, an HLSL default rather than
 * authored data. The bytecode gives the semantic; this table gives the number.
 *
 * The reading is corroborated inside the file: four of Z2's surfaces are named
 * by two independent eco records each (z2_pineforest_shade01 by ecos 3 and 12,
 * z2_deciduous by 4 and 11, and both cleanroomgrid variants), and in every
 * case the two records carry identical values. The last four floats match
 * specMinMax's (min, max, min, max) shape and its (0, 1, 0, 1) compiled
 * default, which is what identifies them as that rather than as four
 * unrelated scalars.
 *
 * The uint32 ahead of detailScale is NOT decoded. Observed values across Z2
 * are 1, 6, 8, 12, 14, 16, 20, 25, 30, 33 and 40; it is not the flora count,
 * which is now read directly and disagrees with it everywhere (eco 0 reads 20
 * against 4 flora rules), and the two cleanroomgrid records disagree on it
 * while agreeing on every float, so it is not a per-surface constant either. It
 * is carried through as unknown1 rather than named after a guess.
 */

const fs = require('fs');
const { readEcoTable, sectionOffsets } = require('./zone-flora');

/** Metres of world the terrain shader maps to one unscaled texture repeat. */
const TILE_SIZE_M = 64;

/**
 * Reads the eco table. Index in the returned array is the index the chunk data
 * refers to — tile eco ids and mask channels both address it positionally, so
 * the order must not be sorted or de-duplicated here.
 *
 * The eco's own index field is carried through rather than trusted implicitly:
 * it is sequential in both zones, and a file where it is not would break every
 * positional lookup downstream, so it is worth the assertion.
 */
function readEcos(zonePath) {
    const ecos = readEcoTable(fs.readFileSync(zonePath));

    return ecos.map((eco, i) => {
        if (eco.index !== i) {
            throw new Error(
                `eco ${i} declares index ${eco.index} — the table is not positional and ` +
                `chunk eco ids cannot be resolved against it`);
        }

        return {
            index: eco.index,
            name: eco.name,
            colorNxMap: eco.colorNxMap,
            specNyMap: eco.specNyMap,
            // Footstep and decal surface. Several ecos share one.
            physicsMaterial: eco.physicsMaterial,
            unknown1: eco.unknown1,
            detailScale: eco.detailScale,
            specMinMax: eco.specMinMax,
            /*
             * Metres per repeat: 1 / detailScale, NOT TILE_SIZE_M / detailScale.
             *
             * This was the latter, on the reasoning that the shader scales a
             * 1/64 base by detailScale. Disassembling Terrain3LayerLod and
             * Terrain5LayerLod shows that conflated two different UV paths.
             * There are two, and the 1/64 is on the other one:
             *
             *   TEXCOORD0  gridIndex * uvScale * fPositionScale + uvOffset,
             *              uvScale = 0x3c800000 = 1/64. Samples t0, the
             *              detailMaskTexture, and nothing else. cb0[0] appears
             *              in exactly two VS instructions and both write o2.
             *   TEXCOORD1  m44World * (grid * fPositionScale, height * 0.03125,
             *              ...) — world position in METRES, the 0.03125 being
             *              the same counts-to-metres constant the CNK parser
             *              uses. The pixel shader multiplies it by cb1[6]
             *              (detailScale) and samples the albedo and spec
             *              textures with the result.
             *
             * So one repeat spans 1 / detailScale metres of world.
             *
             * What this does NOT establish is that the eco tail's float reaches
             * that uniform unchanged; see terrain-layers.js, which is where the
             * consequences of assuming it does are recorded.
             */
            repeatMetres: eco.detailScale > 0 ? 1 / eco.detailScale : null,
            // Scatter rules, unresolved against the catalogue. Use
            // zone-flora.js's readZoneFlora to get them linked to their models.
            floraRules: eco.floraRules
        };
    });
}

/**
 * Collapses ecos onto the distinct texture pairs they use, which is what a
 * Unity TerrainLayer corresponds to. Several ecos share a pair — the same
 * ground under two authoring names — and one names a texture that does not
 * ship, which gets no layer at all rather than a broken one.
 *
 * Where several ecos collapse onto one layer they must agree on the shader
 * constants, and this throws when they do not. They do agree throughout Z2,
 * which is part of why the tail is read as detailScale at all; a zone where
 * they diverge means the per-layer model is wrong and picking one arbitrarily
 * would hide that behind ground that merely looks slightly off.
 */
function layersFromEcos(ecos, exists) {
    const byPair = new Map();
    const ecoToLayer = new Array(ecos.length).fill(-1);

    for (const eco of ecos) {
        if (!exists(eco.colorNxMap) || !exists(eco.specNyMap)) continue;
        const key = (eco.colorNxMap + '|' + eco.specNyMap).toLowerCase();
        if (!byPair.has(key)) {
            byPair.set(key, {
                index: byPair.size,
                name: eco.colorNxMap.replace(/_cnx\.dds$/i, ''),
                colorNxMap: eco.colorNxMap,
                specNyMap: eco.specNyMap,
                detailScale: eco.detailScale,
                specMinMax: eco.specMinMax,
                repeatMetres: eco.repeatMetres,
                ecos: []
            });
        }
        const layer = byPair.get(key);

        if (layer.ecos.length) {
            const same = layer.detailScale === eco.detailScale &&
                String(layer.specMinMax) === String(eco.specMinMax);
            if (!same) {
                throw new Error(
                    `ecos ${layer.ecos.join(',')} and ${eco.index} share ${eco.colorNxMap} but ` +
                    `disagree on the shader constants: detailScale ${layer.detailScale} vs ` +
                    `${eco.detailScale}, specMinMax [${layer.specMinMax}] vs [${eco.specMinMax}]`);
            }
        }

        layer.ecos.push(eco.index);
        ecoToLayer[eco.index] = layer.index;
    }

    return { layers: [...byPair.values()], ecoToLayer };
}

module.exports = { readEcos, layersFromEcos, sectionOffsets, TILE_SIZE_M };
