#!/usr/bin/env node
'use strict';

/*
 * dds2png.js — decode a ForgeLight .dds to PNG, with no external tools.
 *
 * Written rather than shelled out to because nothing usable is installed: the
 * `convert` on PATH is Windows' filesystem utility, not ImageMagick, and
 * calling it would silently do something entirely unrelated.
 *
 * Only the formats this corpus actually contains are implemented, surveyed
 * across the 1198 textures the Z2 zone models reference:
 *
 *   DXT5 (BC3)          731    RGB blocks + interpolated alpha
 *   DXT1 (BC1)          360    RGB blocks, optional 1-bit alpha
 *   uncompressed 32bpp   97    A8R8G8B8, stored B,G,R,A
 *   DXT3 (BC2)            1    RGB blocks + explicit 4-bit alpha
 *
 * There is no DX10-header texture in the set, so that path is not guessed at —
 * an unsupported format throws rather than producing a plausible-looking image,
 * because a silently wrong decode is far more expensive to notice downstream
 * than a hard failure here.
 *
 * Only mip level 0 is decoded; the rest of the chain is skipped.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DDS_MAGIC = 'DDS ';
const HEADER_BYTES = 128;
const DDPF_FOURCC = 0x4;

/* ---------------------------------------------------------------- PNG ---- */

let crcTable = null;

function crc32(buf) {
    if (crcTable === null) {
        crcTable = new Int32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            crcTable[n] = c;
        }
    }

    let c = -1;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
}

function chunk(type, data) {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
}

/** RGBA8 pixels -> PNG. Filter type 0 on every row; zlib does the real work. */
function encodePng(rgba, width, height) {
    const stride = width * 4;
    const raw = Buffer.alloc((stride + 1) * height);

    for (let y = 0; y < height; y++) {
        raw[y * (stride + 1)] = 0; // filter: none
        rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;  // bit depth
    ihdr[9] = 6;  // colour type: RGBA
    ihdr[10] = 0; // deflate
    ihdr[11] = 0; // adaptive filtering
    ihdr[12] = 0; // no interlace

    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
        chunk('IEND', Buffer.alloc(0))
    ]);
}

/* ------------------------------------------------------------ decoding ---- */

function rgb565(value, out, at) {
    out[at] = ((value >> 11) & 0x1f) * 255 / 31 | 0;
    out[at + 1] = ((value >> 5) & 0x3f) * 255 / 63 | 0;
    out[at + 2] = (value & 0x1f) * 255 / 31 | 0;
}

/**
 * The 4x4 colour block shared by BC1, BC2 and BC3.
 *
 * hasSeparateAlpha distinguishes the two callers and controls two things at
 * once, because both follow from the same fact:
 *
 *   - The c0 > c1 three-colour mode is BC1-only. BC2 and BC3 always use the
 *     four-colour interpolation; applying BC1's rule to them punches holes in
 *     textures that have none.
 *   - This function must not write the alpha channel for BC2/BC3. Their alpha
 *     block has already written the real values, and an unconditional write of
 *     255 here silently erased every one of them — which reads as "every
 *     texture is fully opaque" rather than as a decode fault, and cost a round
 *     of confusing normal-map statistics before a synthetic block caught it.
 */
function decodeColourBlock(src, at, rgba, width, height, bx, by, hasSeparateAlpha) {
    const opaque = hasSeparateAlpha;
    const c0 = src.readUInt16LE(at);
    const c1 = src.readUInt16LE(at + 2);
    const bits = src.readUInt32LE(at + 4);

    const palette = new Uint8Array(16);
    rgb565(c0, palette, 0);
    rgb565(c1, palette, 4);
    palette[3] = 255; palette[7] = 255;

    if (c0 > c1 || opaque) {
        for (let i = 0; i < 3; i++) {
            palette[8 + i] = (2 * palette[i] + palette[4 + i]) / 3 | 0;
            palette[12 + i] = (palette[i] + 2 * palette[4 + i]) / 3 | 0;
        }
        palette[11] = 255; palette[15] = 255;
    } else {
        for (let i = 0; i < 3; i++) palette[8 + i] = (palette[i] + palette[4 + i]) / 2 | 0;
        palette[11] = 255;
        palette[12] = palette[13] = palette[14] = palette[15] = 0; // transparent
    }

    for (let py = 0; py < 4; py++) {
        const y = by + py;
        if (y >= height) break;

        for (let px = 0; px < 4; px++) {
            const x = bx + px;
            if (x >= width) continue;

            const index = (bits >> (2 * (py * 4 + px))) & 0x3;
            const dst = (y * width + x) * 4;
            rgba[dst] = palette[index * 4];
            rgba[dst + 1] = palette[index * 4 + 1];
            rgba[dst + 2] = palette[index * 4 + 2];
            if (!hasSeparateAlpha) rgba[dst + 3] = palette[index * 4 + 3];
        }
    }
}

/** BC3 alpha: two endpoints plus 3-bit indices, same interpolation rule as BC1 colour. */
function decodeAlphaBlockBc3(src, at, rgba, width, height, bx, by) {
    const a0 = src[at];
    const a1 = src[at + 1];

    const alpha = new Uint8Array(8);
    alpha[0] = a0; alpha[1] = a1;
    if (a0 > a1) {
        for (let i = 1; i < 7; i++) alpha[i + 1] = ((7 - i) * a0 + i * a1) / 7 | 0;
    } else {
        for (let i = 1; i < 5; i++) alpha[i + 1] = ((5 - i) * a0 + i * a1) / 5 | 0;
        alpha[6] = 0; alpha[7] = 255;
    }

    // Six bytes of packed 3-bit indices, read as two 24-bit halves.
    const lo = src[at + 2] | (src[at + 3] << 8) | (src[at + 4] << 16);
    const hi = src[at + 5] | (src[at + 6] << 8) | (src[at + 7] << 16);

    for (let i = 0; i < 16; i++) {
        const py = i >> 2, px = i & 3;
        const y = by + py, x = bx + px;
        if (y >= height || x >= width) continue;

        const index = i < 8 ? (lo >> (3 * i)) & 0x7 : (hi >> (3 * (i - 8))) & 0x7;
        rgba[(y * width + x) * 4 + 3] = alpha[index];
    }
}

function decodeAlphaBlockBc2(src, at, rgba, width, height, bx, by) {
    for (let i = 0; i < 16; i++) {
        const py = i >> 2, px = i & 3;
        const y = by + py, x = bx + px;
        if (y >= height || x >= width) continue;

        const nibble = (src[at + (i >> 1)] >> ((i & 1) * 4)) & 0xf;
        rgba[(y * width + x) * 4 + 3] = nibble * 17; // 0..15 -> 0..255
    }
}

function decodeBlocks(src, offset, width, height, fourCC) {
    const rgba = Buffer.alloc(width * height * 4);
    const blockBytes = fourCC === 'DXT1' ? 8 : 16;
    const blocksX = Math.max(1, Math.ceil(width / 4));
    const blocksY = Math.max(1, Math.ceil(height / 4));

    const needed = blocksX * blocksY * blockBytes;
    if (offset + needed > src.length) {
        throw new Error(`truncated: ${fourCC} ${width}x${height} needs ${needed} bytes, ` +
                        `only ${src.length - offset} available`);
    }

    let at = offset;
    for (let by = 0; by < blocksY; by++) {
        for (let bx = 0; bx < blocksX; bx++) {
            if (fourCC === 'DXT1') {
                decodeColourBlock(src, at, rgba, width, height, bx * 4, by * 4, false);
            } else if (fourCC === 'DXT3') {
                decodeAlphaBlockBc2(src, at, rgba, width, height, bx * 4, by * 4);
                decodeColourBlock(src, at + 8, rgba, width, height, bx * 4, by * 4, true);
            } else {
                decodeAlphaBlockBc3(src, at, rgba, width, height, bx * 4, by * 4);
                decodeColourBlock(src, at + 8, rgba, width, height, bx * 4, by * 4, true);
            }
            at += blockBytes;
        }
    }
    return rgba;
}

/** A8R8G8B8: stored little-endian, so the bytes arrive as B,G,R,A. */
function decodeUncompressed32(src, offset, width, height) {
    const needed = width * height * 4;
    if (offset + needed > src.length) {
        throw new Error(`truncated: 32bpp ${width}x${height} needs ${needed} bytes, ` +
                        `only ${src.length - offset} available`);
    }

    const rgba = Buffer.alloc(needed);
    for (let i = 0; i < width * height; i++) {
        rgba[i * 4] = src[offset + i * 4 + 2];
        rgba[i * 4 + 1] = src[offset + i * 4 + 1];
        rgba[i * 4 + 2] = src[offset + i * 4];
        rgba[i * 4 + 3] = src[offset + i * 4 + 3];
    }
    return rgba;
}

/**
 * Decodes mip 0 to straight RGBA8, without encoding a PNG.
 *
 * Split out from ddsToPng because the terrain pipeline wants the samples, not
 * an image: a mask's channels are blend weights, and an eco pair's alpha
 * channels are the two halves of a normal. Re-encoding to PNG and decoding
 * again to reach them would be lossy for no reason.
 *
 * @param {Buffer} buffer a whole .dds file
 * @param {{ offset?: number, width?: number, height?: number }} [view]
 *        decode a sub-image at an explicit offset — used for the DDS blobs
 *        packed inside a .ctg payload, where the header sits mid-buffer.
 */
function ddsToRgba(buffer, view) {
    const base = view && view.offset !== undefined ? view.offset : 0;

    if (buffer.length < base + HEADER_BYTES || buffer.toString('ascii', base, base + 4) !== DDS_MAGIC) {
        throw new Error('not a DDS file');
    }

    const height = buffer.readUInt32LE(base + 12);
    const width = buffer.readUInt32LE(base + 16);
    const pixelFlags = buffer.readUInt32LE(base + 80);
    const fourCC = buffer.toString('ascii', base + 84, base + 88);
    const bitCount = buffer.readUInt32LE(base + 88);

    if (width <= 0 || height <= 0 || width > 16384 || height > 16384) {
        throw new Error(`implausible dimensions ${width}x${height}`);
    }

    const data = base + HEADER_BYTES;
    let rgba;
    if (pixelFlags & DDPF_FOURCC) {
        if (fourCC === 'DXT1' || fourCC === 'DXT3' || fourCC === 'DXT5') {
            rgba = decodeBlocks(buffer, data, width, height, fourCC);
        } else {
            throw new Error(`unsupported compressed format '${fourCC.replace(/[^\x20-\x7e]/g, '?')}'`);
        }
    } else if (bitCount === 32) {
        rgba = decodeUncompressed32(buffer, data, width, height);
    } else {
        throw new Error(`unsupported uncompressed format, ${bitCount} bits per pixel`);
    }

    return { rgba, width, height, format: (pixelFlags & DDPF_FOURCC) ? fourCC : `${bitCount}bpp` };
}

function ddsToPng(buffer) {
    const r = ddsToRgba(buffer);
    return { png: encodePng(r.rgba, r.width, r.height), width: r.width, height: r.height, format: r.format };
}

function main() {
    const argv = process.argv.slice(2);
    if (argv.length < 1) {
        console.error('usage: node dds2png.js <file.dds> [-o <out.png>]');
        process.exit(2);
    }

    const outIndex = argv.findIndex((a) => a === '-o' || a === '--out');
    const file = argv.find((a, i) => !a.startsWith('-') && i !== outIndex + 1);
    const dest = outIndex >= 0 ? argv[outIndex + 1]
        : path.join(path.dirname(file), path.basename(file, path.extname(file)) + '.png');

    const result = ddsToPng(fs.readFileSync(file));
    fs.writeFileSync(dest, result.png);
    console.log(`${result.width}x${result.height} ${result.format} -> ${dest} (${result.png.length} bytes)`);
}

if (require.main === module) main();

module.exports = { ddsToPng, ddsToRgba, encodePng };
