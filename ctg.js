'use strict';

/*
 * ctg.js — read a ForgeLight .ctg chunk-texture file.
 *
 * These hold the terrain blend masks and were not previously decoded. The
 * container is byte-for-byte the one .cnk uses — 'CTG'+lod | uint32 version=1 |
 * uint32 uncSize | uint32 compSize | LZHAM — so the existing decompressor is
 * reused rather than a second one written. Only the three-letter tag differs,
 * which is why the copy handed to it is patched to 'CNK' first; that was
 * verified by round-tripping several files and landing on the declared uncSize
 * exactly.
 *
 * The decompressed payload is a flat sequence of length-prefixed DDS files:
 *
 *   repeat { uint32 length; byte[length] dds }
 *
 * For LOD0 there is exactly one entry per tile, in the same order as the CNK0
 * tile table. Higher LODs hold fewer, larger, pre-composited images. As with
 * parse-cnk, a payload is only accepted if the walk lands exactly on the end:
 * a length that does not fit is a structure that is wrong somewhere, and the
 * remainder is the only thing that says so.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DECOMPRESSOR = path.join(__dirname, 'bin', 'cnk-decompress.exe');
const DDS_HEADER_BYTES = 128;

/**
 * Inflates a .ctg buffer and returns the raw payload.
 *
 * Writes through a temp file because the decompressor is an exe that takes
 * paths. The caller may supply a directory so that parallel runs do not race
 * on the same names.
 */
function inflate(buffer, tmpDir) {
    const tag = buffer.toString('ascii', 0, 3);
    if (tag !== 'CTG' && tag !== 'CNK') {
        throw new Error(`not a .ctg: tag '${tag.replace(/[^\x20-\x7e]/g, '?')}'`);
    }

    const declared = buffer.readUInt32LE(8);

    // The decompressor validates the tag, so hand it a copy wearing the one it
    // knows. Copied rather than mutated: the caller's buffer may be a pack view.
    const patched = Buffer.from(buffer);
    patched[0] = 0x43; patched[1] = 0x4e; patched[2] = 0x4b;   // 'CNK'

    const dir = tmpDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ctg-'));
    fs.mkdirSync(dir, { recursive: true });
    const inPath = path.join(dir, 'ctg.in');
    const outPath = path.join(dir, 'ctg.out');

    fs.writeFileSync(inPath, patched);
    execFileSync(DECOMPRESSOR, [inPath, outPath, '--quiet'], { stdio: 'pipe' });
    const payload = fs.readFileSync(outPath);

    if (payload.length !== declared) {
        // Not fatal on its own — report it rather than silently accepting a
        // payload of a size the header did not predict.
        payload.sizeMismatch = declared;
    }
    return payload;
}

/**
 * Walks the length-prefixed DDS entries. Each entry records where its pixel
 * data starts so a decoder can read it in place.
 */
function entries(payload) {
    const out = [];
    let p = 0;

    while (p + 4 <= payload.length) {
        const length = payload.readUInt32LE(p);
        p += 4;
        if (length === 0 || p + length > payload.length) {
            throw new Error(`entry ${out.length}: declared length ${length} does not fit ` +
                            `(${payload.length - p} bytes remain)`);
        }
        if (payload.toString('ascii', p, p + 4) !== 'DDS ') {
            throw new Error(`entry ${out.length} at ${p} is not a DDS`);
        }

        const pixelFlags = payload.readUInt32LE(p + 80);
        out.push({
            index: out.length,
            offset: p,
            length,
            width: payload.readUInt32LE(p + 16),
            height: payload.readUInt32LE(p + 12),
            mips: payload.readUInt32LE(p + 28),
            format: (pixelFlags & 0x4)
                ? payload.toString('ascii', p + 84, p + 88).replace(/\0/g, '')
                : `${payload.readUInt32LE(p + 88)}bpp`,
            dataOffset: p + DDS_HEADER_BYTES
        });
        p += length;
    }

    if (p !== payload.length) {
        throw new Error(`payload has ${payload.length - p} trailing byte(s) after ${out.length} entries`);
    }
    return out;
}

/** Channels a mask actually carries. DXT1 has no alpha, so it holds three. */
function channelCount(format) {
    return format === 'DXT1' ? 3 : 4;
}

function read(buffer, tmpDir) {
    const payload = inflate(buffer, tmpDir);
    return { payload, entries: entries(payload) };
}

module.exports = { read, inflate, entries, channelCount };
