#!/usr/bin/env node
'use strict';

/*
 * wem2wav.js — decode Wwise media (.wem) to 16-bit PCM WAV.
 *
 * H1Z1's audio is Wwise IMA ADPCM, not Wwise Vorbis, and that single fact is
 * what makes this a hundred lines instead of a port of ww2ogg: Vorbis in Wwise
 * ships with its codebooks stripped and has to be reassembled from an external
 * table, whereas IMA needs only the two standard tables below.
 *
 * THE FORMAT. Both halves of it were measured, and BOTH readings that "look
 * right from the metadata" are wrong. See `verify-wem-decode.js`.
 *
 * A block is `blockAlign` bytes covering all channels, and it divides into
 * `channels` INDEPENDENT sub-blocks of `blockAlign / channels` bytes. Each
 * sub-block opens with its own 4-byte header — int16 predictor, uint8 step
 * index, uint8 padding — and the rest is that one channel's nibbles, run
 * contiguously, low nibble first:
 *
 *   [ch0 hdr][ch0 nibbles...][ch1 hdr][ch1 nibbles...]
 *
 * This is NOT the MS IMA WAV layout, which alternates 4-byte groups between
 * channels after a run of headers. Mono cannot tell the two apart — it is the
 * same bytes either way — so the mistake survives every mono file in the corpus
 * and only shows up on the 381 stereo ones, where it reads each channel's
 * nibbles out of the other channel's data. Measured on `MX_KotK_Bod_01`, the
 * step across a block boundary against the step inside a block:
 *
 *   MS IMA 4-byte groups     ch0 ratio  29.8    ch1 ratio 145.9
 *   nibble-interleaved       ch0 ratio  21.4    ch1 ratio  ~21
 *   per-channel sub-blocks   ch0 ratio   1.06   ch1 ratio   1.02   <- this one
 *
 * A wrong layout still decodes to audio. It is recognisably the right sound,
 * with a rasp over it that passes for "2016 ADPCM".
 *
 * THE HEADER PREDICTOR IS A SAMPLE and must be emitted, so a 36-byte mono
 * block yields 65 samples, not 64. The metadata argues otherwise and is wrong:
 *
 *   36000 samples/s / 64 samples/block * 36 bytes/block = 20250 bytes/s
 *
 * which is `nAvgBytesPerSec` to the byte. But Wwise computes that field from
 * the nibble count alone, and the audio disagrees — dropping the header splices
 * the signal once per block, taking the boundary step from 1.12x the interior
 * step to 2.09x. `nAvgBytesPerSec` is therefore kept as a check on the block
 * GEOMETRY, which it does pin, and not on the sample count, which it does not.
 *
 * Usage:
 *   node wem2wav.js <in.wem> [out.wav]
 *   node wem2wav.js --dir <in-dir> --out <out-dir> [--verify]
 */

const fs = require('fs');
const path = require('path');
const { readMediaFormat } = require('./wwise');

/* The IMA ADPCM step table. Standard; identical in Wwise. */
const STEP_TABLE = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
    50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
    253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
    1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024,
    3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493,
    10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086,
    29794, 32767,
];

/* Step-index deltas, keyed by the low three bits of the nibble. */
const INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8];

function clamp16(x) {
    if (x > 32767) return 32767;
    if (x < -32768) return -32768;
    return x;
}

/**
 * Expands one nibble. Returns the new predictor; `state` carries the index.
 *
 * Written as the reference formulation (shift-and-add rather than the
 * multiply-and-divide variant) because the two differ in the last bit on some
 * inputs, and the whole point of `--verify` is bit-exactness against ffmpeg.
 */
function expandNibble(nibble, predictor, state) {
    const step = STEP_TABLE[state.index];

    let delta = step >> 3;
    if (nibble & 1) delta += step >> 2;
    if (nibble & 2) delta += step >> 1;
    if (nibble & 4) delta += step;
    if (nibble & 8) delta = -delta;

    state.index += INDEX_TABLE[nibble & 7];
    if (state.index < 0) state.index = 0;
    else if (state.index > 88) state.index = 88;

    return clamp16(predictor + delta);
}

/**
 * Block geometry, derived once so the decoder and the checks cannot disagree.
 *
 * `nibbleSamples` is the number of samples carried by the nibbles;
 * `samplesPerBlock` adds the header predictor, which is emitted. Keeping both
 * is the point — `nAvgBytesPerSec` is expressed in the first and the audio in
 * the second, and collapsing them is how the sample count went wrong once.
 */
function blockGeometry(fmt) {
    const { channels, blockAlign } = fmt;

    if (channels < 1) throw new Error(`channel count ${channels}`);
    if (blockAlign % channels !== 0) {
        throw new Error(`blockAlign ${blockAlign} does not divide into ${channels} channels`);
    }

    const subBlock = blockAlign / channels;
    if (subBlock <= 4) throw new Error(`sub-block ${subBlock} leaves no room after the 4-byte header`);

    const nibbleSamples = (subBlock - 4) * 2;

    return { subBlock, nibbleSamples, samplesPerBlock: nibbleSamples + 1 };
}

/**
 * Decodes an IMA payload into interleaved int16 samples.
 *
 * A trailing partial block is decoded for whatever whole samples it holds
 * rather than dropped — several files in this corpus end on one, and dropping
 * it truncates the tail of the sound.
 */
function decodeIma(buffer, fmt) {
    const { channels, blockAlign } = fmt;
    const payload = buffer.subarray(fmt.data.offset, fmt.data.offset + fmt.data.length);
    const geom = blockGeometry(fmt);

    const blocks = Math.ceil(payload.length / blockAlign);
    const out = new Int16Array(blocks * geom.samplesPerBlock * channels);
    let written = 0;

    for (let b = 0; b < blocks; b++) {
        const blockStart = b * blockAlign;
        const blockBytes = Math.min(blockAlign, payload.length - blockStart);

        // A tail shorter than one full sub-block per channel cannot be decoded
        // for every channel, and a half-decoded frame is worse than a short file.
        const perChannelBytes = Math.floor(blockBytes / channels);
        if (perChannelBytes <= 4) break;

        const count = Math.min(geom.samplesPerBlock, (perChannelBytes - 4) * 2 + 1);
        let produced = 0;

        for (let c = 0; c < channels; c++) {
            // Each channel is its own contiguous sub-block: header, then that
            // channel's nibbles. Not the MS IMA interleave — see the note above.
            const subStart = blockStart + c * geom.subBlock;
            const dataStart = subStart + 4;

            let predictor = payload.readInt16LE(subStart);
            const state = { index: payload[subStart + 2] };
            if (state.index > 88) state.index = 88;

            // The header predictor is sample 0 of this block.
            out[b * geom.samplesPerBlock * channels + c] = predictor;
            let emitted = 1;

            for (let i = 0; i < count - 1; i++) {
                const byteOffset = dataStart + (i >> 1);
                if (byteOffset >= payload.length) break;

                const nibble = (payload[byteOffset] >> (i & 1 ? 4 : 0)) & 0x0f;
                predictor = expandNibble(nibble, predictor, state);
                out[(b * geom.samplesPerBlock + i + 1) * channels + c] = predictor;
                emitted++;
            }

            produced = c === 0 ? emitted : Math.min(produced, emitted);
        }

        written = b * geom.samplesPerBlock + produced;
    }

    return {
        samples: out.subarray(0, written * channels),
        frames: written,
        samplesPerBlock: geom.samplesPerBlock,
        nibbleSamples: geom.nibbleSamples,
        subBlock: geom.subBlock,
    };
}

/** PCM media is already what we want; this only unwraps it. */
function decodePcm(buffer, fmt) {
    if (fmt.bitsPerSample !== 16) {
        throw new Error(`PCM at ${fmt.bitsPerSample} bits is not handled (only 16)`);
    }

    const payload = buffer.subarray(fmt.data.offset, fmt.data.offset + fmt.data.length);
    const frames = Math.floor(payload.length / (2 * fmt.channels));
    const out = new Int16Array(frames * fmt.channels);

    for (let i = 0; i < out.length; i++) out[i] = payload.readInt16LE(i * 2);

    return { samples: out, frames, samplesPerBlock: 1, nibbleSamples: 1, subBlock: 0 };
}

function decodeWem(buffer) {
    const fmt = readMediaFormat(buffer);

    if (fmt.kind === 'ima') return { fmt, ...decodeIma(buffer, fmt) };
    if (fmt.kind === 'pcm') return { fmt, ...decodePcm(buffer, fmt) };

    const err = new Error(`unsupported media: ${fmt.codec}`);
    err.kind = fmt.kind;
    err.fmt = fmt;
    throw err;
}

/** Wraps interleaved int16 samples as a canonical 16-bit PCM WAV. */
function writeWav(samples, channels, sampleRate) {
    const dataBytes = samples.length * 2;
    const out = Buffer.alloc(44 + dataBytes);

    out.write('RIFF', 0, 'ascii');
    out.writeUInt32LE(36 + dataBytes, 4);
    out.write('WAVE', 8, 'ascii');
    out.write('fmt ', 12, 'ascii');
    out.writeUInt32LE(16, 16);
    out.writeUInt16LE(1, 20);                       // PCM
    out.writeUInt16LE(channels, 22);
    out.writeUInt32LE(sampleRate, 24);
    out.writeUInt32LE(sampleRate * channels * 2, 28);
    out.writeUInt16LE(channels * 2, 32);
    out.writeUInt16LE(16, 34);
    out.write('data', 36, 'ascii');
    out.writeUInt32LE(dataBytes, 40);

    for (let i = 0; i < samples.length; i++) out.writeInt16LE(samples[i], 44 + i * 2);

    return out;
}

/**
 * The self-check that pins the block GEOMETRY.
 *
 * `nAvgBytesPerSec` is the encoder's own statement of a quantity we otherwise
 * derive, so a disagreement means `blockAlign`, `channels` and `sampleRate` are
 * not relating the way this decoder assumes. Wwise computes it from the nibble
 * count and ignores the header sample, so it is checked against
 * `nibbleSamples` — checking it against the emitted `samplesPerBlock` would
 * fail every file in the corpus by 1/65.
 *
 * A 1% tolerance absorbs the encoder's rounding on rates that do not divide
 * evenly. The failures worth catching are far coarser: a halved or doubled
 * sub-block size moves this by a factor of two.
 */
function checkBitrate(fmt, nibbleSamples) {
    if (fmt.kind !== 'ima') return { ok: true, skipped: true };

    const implied = (fmt.sampleRate / nibbleSamples) * fmt.blockAlign;
    const error = Math.abs(implied - fmt.avgBytesPerSec) / fmt.avgBytesPerSec;

    return { ok: error < 0.01, implied, declared: fmt.avgBytesPerSec, error };
}

function convertFile(inPath, outPath, opts = {}) {
    const buffer = fs.readFileSync(inPath);
    const decoded = decodeWem(buffer);

    if (opts.verify) {
        const check = checkBitrate(decoded.fmt, decoded.nibbleSamples);
        if (!check.ok) {
            throw new Error(
                `${path.basename(inPath)}: block geometry implies ${check.implied.toFixed(0)} B/s ` +
                `but the file declares ${check.declared} (${(check.error * 100).toFixed(2)}% off)`
            );
        }
    }

    const wav = writeWav(decoded.samples, decoded.fmt.channels, decoded.fmt.sampleRate);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, wav);

    return {
        frames: decoded.frames,
        channels: decoded.fmt.channels,
        sampleRate: decoded.fmt.sampleRate,
        seconds: decoded.frames / decoded.fmt.sampleRate,
        bytes: wav.length,
    };
}

function walk(dir, base = dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, base, out);
        else if (entry.name.toLowerCase().endsWith('.wem')) out.push(path.relative(base, full));
    }
    return out;
}

function main() {
    const argv = process.argv.slice(2);
    const args = { in: null, out: null, dir: null, verify: false };

    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--dir') args.dir = argv[++i];
        else if (a === '--out') args.out = argv[++i];
        else if (a === '--verify') args.verify = true;
        else if (!args.in) args.in = a;
        else if (!args.out) args.out = a;
    }

    if (args.dir) {
        if (!args.out) {
            console.error('--dir needs --out');
            process.exit(2);
        }

        const files = walk(args.dir);
        let ok = 0;
        let seconds = 0;
        const failures = [];

        for (const rel of files) {
            const target = path.join(args.out, rel.replace(/\.wem$/i, '.wav'));
            try {
                const r = convertFile(path.join(args.dir, rel), target, { verify: args.verify });
                seconds += r.seconds;
                ok++;
            } catch (e) {
                failures.push(`${rel}: ${e.message}`);
            }
        }

        console.log(`decoded  : ${ok} / ${files.length}`);
        console.log(`duration : ${(seconds / 60).toFixed(1)} min`);

        if (failures.length) {
            console.log(`\nfailed   : ${failures.length}`);
            for (const f of failures.slice(0, 40)) console.log(`  ${f}`);
            if (failures.length > 40) console.log(`  ... and ${failures.length - 40} more`);
        }
        return;
    }

    if (!args.in) {
        console.error('usage: node wem2wav.js <in.wem> [out.wav]');
        console.error('       node wem2wav.js --dir <in-dir> --out <out-dir> [--verify]');
        process.exit(2);
    }

    const out = args.out || args.in.replace(/\.wem$/i, '.wav');
    const r = convertFile(args.in, out, { verify: args.verify });

    console.log(`${path.basename(out)}  ${r.channels}ch ${r.sampleRate} Hz  ${r.seconds.toFixed(3)}s  ${r.bytes} bytes`);
}

if (require.main === module) main();

module.exports = {
    decodeWem,
    decodeIma,
    decodePcm,
    blockGeometry,
    writeWav,
    checkBitrate,
    convertFile,
    STEP_TABLE,
    INDEX_TABLE,
};
