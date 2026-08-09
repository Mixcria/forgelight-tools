'use strict';

/*
 * Shared reader for the ForgeLight .pack directory format.
 *
 * Single source of truth for the layout so the lister and the extractor can
 * never drift apart on it — a bounds check that exists in one and not the
 * other is how a tool ends up quietly writing out garbage.
 *
 * Format (big-endian throughout), confirmed against H1Z1 Assets_000.pack:
 *
 *   chunk @ offset:
 *     uint32  nextChunkOffset   0 terminates the chain
 *     uint32  fileCount
 *     fileCount x entry:
 *       uint32  nameLength
 *       char[]  name            ASCII, not NUL-terminated
 *       uint32  dataOffset      absolute, from start of file
 *       uint32  dataLength
 *       uint32  crc32
 */

/** Longest name we will believe. Real ones are well under this. */
const MAX_NAME_LENGTH = 1024;

/**
 * Walks the chunk chain and returns every directory entry.
 *
 * Throws on the first thing that does not make sense. For a format inferred
 * rather than read from a spec, a loud failure is worth much more than a
 * partial listing that silently drops or invents entries.
 */
function readPack(buffer) {
    const size = buffer.length;
    const entries = [];
    const visited = new Set();

    let chunkOffset = 0;
    let chunkCount = 0;

    while (true) {
        if (visited.has(chunkOffset)) {
            throw new Error(`chunk chain loops back to offset ${chunkOffset}`);
        }
        visited.add(chunkOffset);

        if (chunkOffset + 8 > size) {
            throw new Error(`chunk header at ${chunkOffset} runs past EOF (${size})`);
        }

        const nextChunkOffset = buffer.readUInt32BE(chunkOffset);
        const fileCount = buffer.readUInt32BE(chunkOffset + 4);
        chunkCount++;

        let p = chunkOffset + 8;

        for (let i = 0; i < fileCount; i++) {
            if (p + 4 > size) {
                throw new Error(`entry ${i} of chunk ${chunkCount}: name length past EOF`);
            }

            const nameLength = buffer.readUInt32BE(p);
            p += 4;

            if (nameLength === 0 || nameLength > MAX_NAME_LENGTH || p + nameLength + 12 > size) {
                throw new Error(
                    `entry ${i} of chunk ${chunkCount}: implausible name length ${nameLength} at ${p - 4}`
                );
            }

            const name = buffer.toString('ascii', p, p + nameLength);
            p += nameLength;

            const dataOffset = buffer.readUInt32BE(p);
            const dataLength = buffer.readUInt32BE(p + 4);
            const crc32 = buffer.readUInt32BE(p + 8);
            p += 12;

            if (dataOffset + dataLength > size) {
                throw new Error(`'${name}': data ${dataOffset}+${dataLength} runs past EOF (${size})`);
            }

            entries.push({ name, offset: dataOffset, length: dataLength, crc32 });
        }

        if (nextChunkOffset === 0) break;

        if (nextChunkOffset >= size) {
            throw new Error(`nextChunkOffset ${nextChunkOffset} past EOF (${size})`);
        }

        chunkOffset = nextChunkOffset;
    }

    return { entries, chunkCount };
}

/** Returns the raw bytes for an entry. No decompression is attempted. */
function readEntry(buffer, entry) {
    return buffer.subarray(entry.offset, entry.offset + entry.length);
}

function formatBytes(n) {
    if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
}

module.exports = { readPack, readEntry, formatBytes, MAX_NAME_LENGTH };
