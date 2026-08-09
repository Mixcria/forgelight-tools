'use strict';

/*
 * Shared reader for Wwise soundbanks (.bnk) and the media inside them.
 *
 * Measured against H1Z1's 13 PC banks. SoundbankVersion is 113 (Wwise 2016.1),
 * which is stated in BKHD and checked rather than assumed — the section layout
 * below is stable across versions but the HIRC object payloads are NOT, and a
 * silent version drift is exactly the kind of thing that produces a plausible
 * parse of the wrong bytes.
 *
 * Bank layout — a flat chain of FOURCC sections, each `tag` + u32 length:
 *
 *   BKHD  bank header: version, bank id
 *   DIDX  media index: 12 bytes per entry — id, offset into DATA, size
 *   DATA  the media blobs themselves, back to back
 *   HIRC  the object hierarchy (events, actions, sounds, containers)
 *   STID  bank name strings
 *   STMG  global settings (Init.bnk only)
 *   ENVS  environment curves      PLAT  platform name
 *
 * Everything is little-endian, which is the one thing that differs from the
 * .pack format in the same toolset — mixing them up gives absurd lengths
 * rather than wrong data, so it fails loudly.
 *
 * MEDIA CODECS IN THIS CORPUS, measured over all 4,608 media files:
 *
 *   0x0002  Wwise IMA ADPCM   4,602   (99.87%)
 *   0xFFFE  PCM, 16-bit           1
 *   ADM2                          4   CrankcaseAudio REV engine models
 *   (other)                       1   a 48 kHz float blob, not a RIFF
 *
 * There is NO Vorbis here, which is the finding that made this tractable:
 * Wwise Vorbis needs the stripped codebooks that ww2ogg carries, and IMA ADPCM
 * needs nothing but the standard tables. See `wem2wav.js`.
 */

const SUPPORTED_BANK_VERSION = 113;

/** Wwise media is RIFF/WAVE with these format tags. */
const WWISE_FMT_IMA = 0x0002;
const WWISE_FMT_PCM = 0xfffe;
const WWISE_FMT_PCM_PLAIN = 0x0001;

/**
 * Splits a bank into its sections.
 *
 * A section length that runs past EOF means the chain has been mis-stepped,
 * and continuing would read the next tag out of the middle of audio data — so
 * this throws rather than returning what it has.
 */
function readSections(buffer) {
    const sections = new Map();
    const order = [];
    let p = 0;

    while (p + 8 <= buffer.length) {
        const tag = buffer.toString('ascii', p, p + 4);
        const length = buffer.readUInt32LE(p + 4);

        if (!/^[A-Z0-9]{4}$/.test(tag)) {
            throw new Error(`section tag '${tag}' at ${p} is not a FOURCC`);
        }
        if (p + 8 + length > buffer.length) {
            throw new Error(`section '${tag}' at ${p} claims ${length} bytes, past EOF (${buffer.length})`);
        }

        sections.set(tag, { offset: p + 8, length });
        order.push(tag);
        p += 8 + length;
    }

    if (p !== buffer.length) {
        throw new Error(`section chain ends at ${p}, file is ${buffer.length}`);
    }

    return { sections, order };
}

function readBankHeader(buffer, section) {
    const version = buffer.readUInt32LE(section.offset);
    const bankId = buffer.readUInt32LE(section.offset + 4);

    if (version !== SUPPORTED_BANK_VERSION) {
        throw new Error(
            `bank version ${version}, expected ${SUPPORTED_BANK_VERSION}. ` +
            `HIRC object layouts are version-specific — re-check them before proceeding.`
        );
    }

    return { version, bankId };
}

/**
 * The media index. Offsets are relative to the start of DATA's payload.
 *
 * Returns entries in DIDX order, which is ascending by id and NOT by offset —
 * do not assume one implies the other when checking for gaps.
 */
function readMediaIndex(buffer, didx, data) {
    if (didx.length % 12 !== 0) {
        throw new Error(`DIDX is ${didx.length} bytes, not a multiple of 12`);
    }

    const count = didx.length / 12;
    const media = [];

    for (let i = 0; i < count; i++) {
        const p = didx.offset + i * 12;
        const id = buffer.readUInt32LE(p);
        const offset = buffer.readUInt32LE(p + 4);
        const size = buffer.readUInt32LE(p + 8);

        if (offset + size > data.length) {
            throw new Error(`media ${id}: ${offset}+${size} runs past DATA (${data.length})`);
        }

        media.push({ id, offset, size, dataOffset: data.offset + offset });
    }

    return media;
}

/**
 * Everything a bank holds, parsed as far as it is safe to.
 *
 * `hirc` is left as a raw slice: see `wwise-hirc.js` for the object walk, which
 * is deliberately separate because it is the version-fragile half.
 */
function readBank(buffer) {
    const { sections, order } = readSections(buffer);

    const bkhd = sections.get('BKHD');
    if (!bkhd) throw new Error('no BKHD — not a Wwise soundbank');

    const header = readBankHeader(buffer, bkhd);
    const didx = sections.get('DIDX');
    const data = sections.get('DATA');

    let media = [];
    if (didx && data) {
        media = readMediaIndex(buffer, didx, data);
    } else if (didx || data) {
        throw new Error('DIDX and DATA must appear together');
    }

    return {
        version: header.version,
        bankId: header.bankId,
        sections: order,
        media,
        hirc: sections.get('HIRC') || null,
        stid: sections.get('STID') || null,
    };
}

/** Splits a RIFF file into its chunks. Chunks are word-aligned. */
function readRiffChunks(buffer) {
    const chunks = new Map();
    let p = 12;

    while (p + 8 <= buffer.length) {
        const tag = buffer.toString('ascii', p, p + 4);
        const length = buffer.readUInt32LE(p + 4);
        if (p + 8 + length > buffer.length) break;
        chunks.set(tag, { offset: p + 8, length });
        p += 8 + length + (length & 1);
    }

    return chunks;
}

/**
 * Reads a media blob's format, or reports why it has none.
 *
 * The five non-RIFF blobs in this corpus are real data rather than a parse
 * failure — four are CrankcaseAudio REV engine models ('ADM2') for the
 * vehicles, one is an uncontained 48 kHz blob — so this returns a `kind`
 * instead of throwing, and the caller decides.
 */
function readMediaFormat(buffer) {
    const magic = buffer.toString('ascii', 0, 4);

    if (magic === 'ADM2') return { kind: 'rev', codec: 'CrankcaseAudio REV' };
    if (magic !== 'RIFF') return { kind: 'unknown', codec: `magic '${magic}'` };

    const chunks = readRiffChunks(buffer);
    const fmt = chunks.get('fmt ');
    const data = chunks.get('data');

    if (!fmt || !data) return { kind: 'unknown', codec: 'RIFF with no fmt/data' };

    const o = fmt.offset;
    const formatTag = buffer.readUInt16LE(o);
    const channels = buffer.readUInt16LE(o + 2);
    const sampleRate = buffer.readUInt32LE(o + 4);
    const avgBytesPerSec = buffer.readUInt32LE(o + 8);
    const blockAlign = buffer.readUInt16LE(o + 12);
    const bitsPerSample = buffer.readUInt16LE(o + 14);

    let kind = 'unsupported';
    if (formatTag === WWISE_FMT_IMA) kind = 'ima';
    else if (formatTag === WWISE_FMT_PCM || formatTag === WWISE_FMT_PCM_PLAIN) kind = 'pcm';

    return {
        kind,
        codec: `0x${formatTag.toString(16).padStart(4, '0')}`,
        formatTag,
        channels,
        sampleRate,
        avgBytesPerSec,
        blockAlign,
        bitsPerSample,
        data,
    };
}

module.exports = {
    SUPPORTED_BANK_VERSION,
    WWISE_FMT_IMA,
    WWISE_FMT_PCM,
    readSections,
    readBank,
    readRiffChunks,
    readMediaFormat,
};
