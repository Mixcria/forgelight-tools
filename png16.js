'use strict';

/*
 * png16.js — minimal 16-bit greyscale PNG writer.
 *
 * Only what is needed to look at height data: colour type 0, bit depth 16, no
 * interlacing. Samples are big-endian per the PNG spec, which is the opposite
 * of the little-endian source data, so the conversion is explicit below rather
 * than a buffer copy.
 */

const zlib = require('zlib');

function chunk(type, data) {
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    const crc = zlib.crc32(out.subarray(4, 8 + data.length)) >>> 0;
    out.writeUInt32BE(crc, 8 + data.length);
    return out;
}

/**
 * @param {Uint16Array} samples row-major, length width*height
 */
function encodeGrey16(samples, width, height) {
    if (samples.length !== width * height) {
        throw new Error(`expected ${width * height} samples, got ${samples.length}`);
    }

    const stride = width * 2;
    const raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) {
        const rowStart = y * (stride + 1);
        raw[rowStart] = 0; // filter type 0 (None)
        for (let x = 0; x < width; x++) {
            raw.writeUInt16BE(samples[y * width + x], rowStart + 1 + x * 2);
        }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 16;  // bit depth
    ihdr[9] = 0;   // colour type: greyscale
    ihdr[10] = 0;  // compression: deflate
    ihdr[11] = 0;  // filter method
    ihdr[12] = 0;  // no interlace

    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0))
    ]);
}

module.exports = { encodeGrey16 };
