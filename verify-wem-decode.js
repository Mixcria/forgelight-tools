#!/usr/bin/env node
'use strict';

/*
 * verify-wem-decode.js — check `wem2wav.js` against ffmpeg, sample by sample.
 *
 * WHY THIS EXISTS. An ADPCM decoder that is subtly wrong does not fail; it
 * produces audio. A swapped nibble order, a dropped header sample or the wrong
 * multi-channel interleave all yield a file that plays, has roughly the right
 * length and is recognisably the right sound, with a rasp over it that passes
 * for "2016 ADPCM". There is no way to tell by ear. Both mistakes this decoder
 * actually made were found here and neither was visible any other way.
 *
 * TWO CHECKS, because no single one covers both unknowns.
 *
 * 1. AGAINST FFMPEG, EXACTLY. Wwise stores each channel as an independent
 *    sub-block — header, then that channel's own nibbles — which means one
 *    channel's sub-blocks, concatenated, ARE a standard mono MS IMA ADPCM
 *    stream. So a `fmt ` chunk is written in front of them and ffmpeg's own
 *    `adpcm_ima_wav` decodes it. Not one audio byte is altered, so any
 *    difference in the output is a difference between the two decoders and
 *    nothing else. They must agree on every sample.
 *
 *    This also verifies the interleave, indirectly but strictly: if the
 *    sub-block split were wrong the bytes handed to ffmpeg would be a mixture
 *    of two channels and could not match our full-file decode.
 *
 * 2. THE SEAM RATIO, which needs no reference at all. If the block's header
 *    predictor is a real sample and we drop it, the signal is spliced once per
 *    block. So compare the median |x[n] - x[n-1]| ACROSS a block boundary
 *    against the median inside a block: on a correct decode the boundary is an
 *    ordinary step and the ratio sits at ~1. It was 2.09 with the header
 *    dropped, and 145.9 on channel 1 with the MS IMA interleave.
 *
 *    ffmpeg cannot settle this one, because feeding it a whole Wwise stereo
 *    file asks it to decode a layout it does not have — and `nAvgBytesPerSec`,
 *    the obvious metadata check, is computed by Wwise from the nibble count and
 *    agrees with the WRONG answer.
 *
 * Usage:
 *   node verify-wem-decode.js <dir-or-file> [--limit N] [--out <path>]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { readMediaFormat } = require('./wwise');
const { decodeWem, blockGeometry, checkBitrate } = require('./wem2wav');
const { dataPath } = require('./paths');

const DEFAULT_LIMIT = 96;
const DEFAULT_REPORT = dataPath('audio', '_reports', 'wem-decode.json');

/**
 * A seam this much worse than the block interior is a splice, not audio.
 *
 * The correct decode measures 1.0-1.15 across the corpus and the failures
 * measure 2.1 upwards, so anything in between is a result worth looking at
 * rather than a threshold worth tuning.
 */
const SEAM_RATIO_LIMIT = 1.6;

/**
 * Below this median interior step the ratio is quantisation, not signal.
 *
 * A footstep file is mostly digital silence between transients, so its median
 * sample-to-sample step is 1 — the smallest non-zero value there is — and a
 * seam of 2 reads as a ratio of exactly 2.0 while the file is byte-identical to
 * ffmpeg's decode. `FS_RUN_CONCRETE_04` is the worked case: interior median 1,
 * seam median 2, peak 10889, RMS 421, max abs diff vs ffmpeg 0. The floor is
 * what stops a decoder check from failing on quiet audio.
 */
const SEAM_MIN_INTERIOR_STEP = 4;

function findFfmpeg() {
    for (const candidate of ['ffmpeg', 'C:\\msys64\\ucrt64\\bin\\ffmpeg.exe']) {
        try {
            execFileSync(candidate, ['-version'], { stdio: 'ignore' });
            return candidate;
        } catch { /* try the next */ }
    }
    return null;
}

/**
 * Lifts one channel out as a standalone mono MS IMA ADPCM WAV.
 *
 * The payload bytes are copied verbatim, sub-block by sub-block. MS IMA emits
 * its block header as sample 0, which is what we do too, so the two outputs
 * line up with no offset — a comparison that needed an alignment fudge would
 * be checking the fudge.
 */
function channelAsStandardIma(payload, fmt, geom, channel) {
    const blocks = Math.floor(payload.length / fmt.blockAlign);
    const body = Buffer.alloc(blocks * geom.subBlock);

    for (let b = 0; b < blocks; b++) {
        payload.copy(
            body,
            b * geom.subBlock,
            b * fmt.blockAlign + channel * geom.subBlock,
            b * fmt.blockAlign + (channel + 1) * geom.subBlock
        );
    }

    const samplesPerBlock = geom.nibbleSamples + 1;
    const avgBytesPerSec = Math.round((fmt.sampleRate / geom.nibbleSamples) * geom.subBlock);

    const head = Buffer.alloc(48);
    head.write('RIFF', 0, 'ascii');
    head.writeUInt32LE(4 + 8 + 20 + 8 + body.length, 4);
    head.write('WAVE', 8, 'ascii');
    head.write('fmt ', 12, 'ascii');
    head.writeUInt32LE(20, 16);
    head.writeUInt16LE(0x0011, 20);                 // WAVE_FORMAT_IMA_ADPCM
    head.writeUInt16LE(1, 22);                      // mono
    head.writeUInt32LE(fmt.sampleRate, 24);
    head.writeUInt32LE(avgBytesPerSec, 28);
    head.writeUInt16LE(geom.subBlock, 32);
    head.writeUInt16LE(4, 34);
    head.writeUInt16LE(2, 36);                      // cbSize
    head.writeUInt16LE(samplesPerBlock, 38);
    head.write('data', 40, 'ascii');
    head.writeUInt32LE(body.length, 44);

    return { wav: Buffer.concat([head, body]), blocks, samplesPerBlock };
}

/** Reads a canonical PCM WAV back as int16 samples. */
function readWavSamples(buffer) {
    let p = 12;
    while (p + 8 <= buffer.length) {
        const tag = buffer.toString('ascii', p, p + 4);
        const len = buffer.readUInt32LE(p + 4);
        if (tag === 'data') {
            const out = new Int16Array(Math.floor(len / 2));
            for (let i = 0; i < out.length; i++) out[i] = buffer.readInt16LE(p + 8 + i * 2);
            return out;
        }
        p += 8 + len + (len & 1);
    }
    throw new Error('no data chunk in ffmpeg output');
}

function median(values) {
    if (values.length === 0) return 0;
    const sorted = Float64Array.from(values).sort();
    return sorted[sorted.length >> 1];
}

/**
 * Median step inside a block vs across a block boundary, per channel.
 *
 * Returns `null` for a channel too quiet for the ratio to mean anything, so a
 * skipped channel is visible in the report rather than passing as a 1.0.
 */
function seamRatios(samples, channels, samplesPerBlock) {
    const frames = Math.floor(samples.length / channels);
    const blocks = Math.floor(frames / samplesPerBlock);
    const ratios = [];

    for (let c = 0; c < channels; c++) {
        const inner = [];
        const seam = [];

        for (let b = 0; b < blocks; b++) {
            for (let i = 1; i < samplesPerBlock; i++) {
                const n = b * samplesPerBlock + i;
                inner.push(Math.abs(samples[n * channels + c] - samples[(n - 1) * channels + c]));
            }
        }
        for (let b = 1; b < blocks; b++) {
            const n = b * samplesPerBlock;
            seam.push(Math.abs(samples[n * channels + c] - samples[(n - 1) * channels + c]));
        }

        const inside = median(inner);
        ratios.push(inside >= SEAM_MIN_INTERIOR_STEP ? median(seam) / inside : null);
    }

    return ratios;
}

/** The worst measurable ratio, or null if every channel was too quiet. */
function worstRatio(ratios) {
    const measured = ratios.filter((r) => r !== null);
    return measured.length ? Math.max(...measured) : null;
}

function collect(target) {
    if (fs.statSync(target).isFile()) return [target];

    const out = [];
    (function walk(dir) {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) walk(full);
            else if (e.name.toLowerCase().endsWith('.wem')) out.push(full);
        }
    })(target);

    return out.sort();
}

function main() {
    const argv = process.argv.slice(2);
    const args = { target: null, limit: DEFAULT_LIMIT, out: DEFAULT_REPORT };

    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--limit') args.limit = Number(argv[++i]);
        else if (a === '--out') args.out = argv[++i];
        else if (!args.target) args.target = a;
    }

    if (!args.target) {
        console.error('usage: node verify-wem-decode.js <dir-or-file> [--limit N] [--out <path>]');
        process.exit(2);
    }

    const ffmpeg = findFfmpeg();
    if (!ffmpeg) {
        console.error('ffmpeg not found — check 1 has no independent source without it');
        process.exit(1);
    }

    const all = collect(args.target);

    // Spread the sample across the corpus rather than taking the first N: the
    // tree is grouped by bank and then by category, so an alphabetical prefix
    // would be one bank's ambience and would never reach a stereo file.
    const stride = Math.max(1, Math.floor(all.length / args.limit));
    const files = all.filter((_, i) => i % stride === 0).slice(0, args.limit);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wemverify-'));
    const results = [];

    let exact = 0;
    let compared = 0;
    let skipped = 0;
    let worstDiff = 0;
    let worstSeam = 0;
    let seamSkipped = 0;
    const channelCounts = {};

    for (const file of files) {
        const buffer = fs.readFileSync(file);
        const fmt = readMediaFormat(buffer);

        if (fmt.kind !== 'ima') {
            skipped++;
            continue;
        }

        const geom = blockGeometry(fmt);
        const payload = buffer.subarray(fmt.data.offset, fmt.data.offset + fmt.data.length);
        const mine = decodeWem(buffer);

        channelCounts[fmt.channels] = (channelCounts[fmt.channels] || 0) + 1;

        let maxDiff = 0;
        let differing = 0;
        let checkedSamples = 0;
        let error = null;

        for (let c = 0; c < fmt.channels && !error; c++) {
            const { wav } = channelAsStandardIma(payload, fmt, geom, c);
            const refPath = path.join(tmp, `ref${c}.wav`);
            const outPath = path.join(tmp, `out${c}.wav`);
            fs.writeFileSync(refPath, wav);

            try {
                execFileSync(
                    ffmpeg,
                    ['-hide_banner', '-loglevel', 'error', '-y', '-i', refPath, '-c:a', 'pcm_s16le', outPath],
                    { stdio: 'pipe' }
                );
            } catch (e) {
                error = `ffmpeg: ${String(e.message).split('\n')[0]}`;
                break;
            }

            const theirs = readWavSamples(fs.readFileSync(outPath));
            const frames = Math.min(theirs.length, Math.floor(mine.samples.length / fmt.channels));

            for (let i = 0; i < frames; i++) {
                const d = Math.abs(mine.samples[i * fmt.channels + c] - theirs[i]);
                if (d > 0) {
                    differing++;
                    if (d > maxDiff) maxDiff = d;
                }
            }
            checkedSamples += frames;
        }

        if (error) {
            results.push({ file: path.basename(file), error });
            continue;
        }

        const ratios = seamRatios(mine.samples, fmt.channels, mine.samplesPerBlock);
        const seam = worstRatio(ratios);
        const bitrate = checkBitrate(fmt, mine.nibbleSamples);

        compared++;
        if (maxDiff === 0) exact++;
        if (maxDiff > worstDiff) worstDiff = maxDiff;
        if (seam === null) seamSkipped++;
        else if (seam > worstSeam) worstSeam = seam;

        results.push({
            file: path.basename(file),
            channels: fmt.channels,
            sampleRate: fmt.sampleRate,
            blockAlign: fmt.blockAlign,
            subBlock: geom.subBlock,
            samplesPerBlock: mine.samplesPerBlock,
            checkedSamples,
            maxDiff,
            differing,
            seamRatios: ratios.map((r) => (r === null ? null : Number(r.toFixed(3)))),
            bitrateOk: bitrate.ok,
        });
    }

    fs.rmSync(tmp, { recursive: true, force: true });

    const seamFails = results.filter((r) => {
        if (r.error) return false;
        const w = worstRatio(r.seamRatios);
        return w !== null && w > SEAM_RATIO_LIMIT;
    });
    const bitrateFails = results.filter((r) => !r.error && !r.bitrateOk);
    const ffmpegFails = results.filter((r) => r.error);

    console.log(`corpus          : ${all.length} media`);
    console.log(`sampled         : ${files.length} (every ${stride})`);
    console.log(`skipped         : ${skipped} (not IMA)`);
    console.log(`channels seen   : ${JSON.stringify(channelCounts)}`);
    console.log();
    console.log(`1. vs ffmpeg    : ${exact} / ${compared} sample-exact, worst abs diff ${worstDiff}`);
    console.log(`2. seam ratio   : ${compared - seamSkipped - seamFails.length} / ${compared - seamSkipped} under ${SEAM_RATIO_LIMIT}, worst ${worstSeam.toFixed(3)}`);
    console.log(`   (${seamSkipped} too quiet to measure — interior step below ${SEAM_MIN_INTERIOR_STEP})`);
    console.log(`   geometry     : ${compared - bitrateFails.length} / ${compared} agree with nAvgBytesPerSec`);
    if (ffmpegFails.length) console.log(`   ffmpeg errors: ${ffmpegFails.length}`);

    for (const r of results.filter((x) => !x.error && x.maxDiff > 0).slice(0, 10)) {
        console.log(`  DIFF ${r.file}: max ${r.maxDiff} over ${r.differing} samples (${r.channels}ch)`);
    }
    for (const r of seamFails.slice(0, 10)) {
        console.log(`  SEAM ${r.file}: ${r.seamRatios.join(', ')} (${r.channels}ch)`);
    }
    for (const r of ffmpegFails.slice(0, 5)) {
        console.log(`  FAIL ${r.file}: ${r.error}`);
    }

    const report = {
        generated: new Date().toISOString(),
        target: path.resolve(args.target),
        ffmpeg,
        corpus: all.length,
        sampled: files.length,
        compared,
        exact,
        worstAbsDiff: worstDiff,
        worstSeamRatio: Number(worstSeam.toFixed(3)),
        seamRatioLimit: SEAM_RATIO_LIMIT,
        seamSkipped,
        seamFailures: seamFails.length,
        bitrateDisagreements: bitrateFails.length,
        ffmpegErrors: ffmpegFails.length,
        channelCounts,
        results,
    };

    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, JSON.stringify(report, null, 2));
    console.log(`\nreport -> ${path.resolve(args.out)}`);

    // A single differing sample is a decoder bug, not a tolerance to widen.
    const ok = exact === compared && seamFails.length === 0 && ffmpegFails.length === 0;
    process.exit(ok ? 0 : 1);
}

main();
