#!/usr/bin/env node
'use strict';

/*
 * uv1-file.js — the .uv1 sidecar: the second texture coordinate set.
 *
 * ---------------------------------------------------------------------------
 * Why this exists
 *
 * ForgeLight's SuperStructure shader composes a surface from more than one
 * layer, and two of those layers do not sample on the same unwrap as the base
 * colour. From the bytecode trace (_reports/superstructure-composition.md §3):
 * `g_TilingOverlayTexture` (t4) and `g_WSOverlayTexture` (t5) are the grunge
 * and weathering, and the tiling one samples on the SECOND UV set.
 *
 * Both textures are extracted and sit in every city and residential asset
 * folder — `Atlas_City_Structures_Grunge01_TC` and
 * `..._Grunge01WS_OC_CellShrunk`. Both are left unbound in Unity, because the
 * UV set they need has never left the DME. Wavefront OBJ carries exactly one
 * `vt` channel, so, exactly as with skinning, the extra channel travels beside
 * the mesh rather than in place of it. See skin-file.js for why not glTF; every
 * word of that argument applies here.
 *
 * The consequence of the gap is not subtle once you know to look for it: every
 * wall, road and fence in the imported world renders CLEAN. H1Z1's environment
 * art is substantially weathering, and a clean grey building reads as
 * untextured geometry rather than as a grey building.
 *
 * ---------------------------------------------------------------------------
 * DECLARED ONLY, NEVER SCANNED
 *
 * `findUv1` takes the declared `Texcoord1` and nothing else. There is no
 * scanner fallback, deliberately, and the reason is written in
 * _reports/dme-vertex-layout.md: the old UV scanner used to pick Texcoord1 in
 * place of Texcoord0 on 849 meshes and texture them against the wrong channel.
 * Guessing a second UV set has the same failure shape and a worse symptom —
 * The importing project already records what a wrong overlay unwrap looks like:
 * fences in blue and white camouflage. A missing sidecar leaves the overlay
 * unbound and the shader's grey default lands on the ramp's mid-grey pivot,
 * which is an exact no-op. Absent is safe; wrong is not.
 *
 * ---------------------------------------------------------------------------
 * Layout, little-endian throughout
 *
 *   char[4]  'H1U1'
 *   uint32   version        1
 *   uint32   vertexCount V  must equal the sibling .obj's vertex count
 *   V x float32[2]          u, v
 *
 * so a file is 12 + 8*V bytes, checked on read.
 *
 * V IS FLIPPED ON THE WAY OUT, matching what dme2obj does to Texcoord0. The
 * DME stores Direct3D-style coordinates, top-left origin with V increasing
 * downward; OBJ and Unity's Mesh.uv are both bottom-left. The two channels must
 * agree, or the overlay slides against the surface it is weathering — which
 * reads as a wrong overlay texture rather than as a flipped one.
 */

const MAGIC = 'H1U1';
const VERSION = 1;
const HEADER = 12;

/**
 * @param {Float64Array|number[]} uvs interleaved u,v — length 2*vertexCount
 * @param {number} vertexCount
 */
function encodeUv1(uvs, vertexCount) {
    if (uvs.length !== vertexCount * 2) {
        throw new Error(
            `uv1 covers ${uvs.length / 2} vertices, expected ${vertexCount}`);
    }

    const buf = Buffer.alloc(HEADER + vertexCount * 8);
    buf.write(MAGIC, 0, 4, 'ascii');
    buf.writeUInt32LE(VERSION, 4);
    buf.writeUInt32LE(vertexCount, 8);

    for (let v = 0; v < vertexCount; v++) {
        buf.writeFloatLE(uvs[v * 2], HEADER + v * 8);
        buf.writeFloatLE(uvs[v * 2 + 1], HEADER + v * 8 + 4);
    }
    return buf;
}

function decodeUv1(buf) {
    if (buf.length < HEADER) throw new Error('.uv1 shorter than its header');
    const magic = buf.toString('ascii', 0, 4);
    if (magic !== MAGIC) throw new Error(`.uv1 bad magic ${JSON.stringify(magic)}`);

    const version = buf.readUInt32LE(4);
    if (version !== VERSION) throw new Error(`.uv1 version ${version}, expected ${VERSION}`);

    const vertexCount = buf.readUInt32LE(8);
    const expected = HEADER + vertexCount * 8;
    if (buf.length !== expected) {
        throw new Error(`.uv1 is ${buf.length} bytes, ${vertexCount} vertices needs ${expected}`);
    }

    const uvs = new Float32Array(vertexCount * 2);
    for (let v = 0; v < vertexCount; v++) {
        uvs[v * 2] = buf.readFloatLE(HEADER + v * 8);
        uvs[v * 2 + 1] = buf.readFloatLE(HEADER + v * 8 + 4);
    }
    return { version, vertexCount, uvs };
}

module.exports = { encodeUv1, decodeUv1, MAGIC, VERSION };
