#!/usr/bin/env node
'use strict';

/*
 * list-pack.js — list the contents of a ForgeLight .pack archive.
 *
 * SPIKE TOOL. Read-only: it never writes into the game directory and never
 * extracts file data. It walks the directory chunks and reports what is there.
 *
 * Format (confirmed empirically against H1Z1 Assets_000.pack, all big-endian):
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
 *
 * Everything is bounds-checked against the real file size. A wrong guess about
 * this format produces plausible-looking garbage rather than an error, so the
 * checks are the difference between "a listing" and "a listing you can trust".
 *
 * Usage:
 *   node list-pack.js <file.pack> [--limit N] [--out <path>] [--json]
 */

const fs = require('fs');
const path = require('path');

/** Longest name we will believe. Real ones are well under this. */
const MAX_NAME_LENGTH = 1024;

function parseArgs(argv) {
    const args = { file: null, limit: 40, out: null, json: false };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--limit') args.limit = Number(argv[++i]);
        else if (arg === '--out') args.out = argv[++i];
        else if (arg === '--json') args.json = true;
        else if (!args.file) args.file = arg;
    }

    return args;
}

/**
 * Walks the chunk chain and returns every directory entry.
 *
 * Throws on the first thing that does not make sense. For a format we are
 * inferring rather than reading from a spec, a loud failure is worth far more
 * than a partial listing that silently drops or invents entries.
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

            // The payload is the part we are NOT reading here, so this is the
            // only chance to notice the directory is pointing somewhere absurd.
            if (dataOffset + dataLength > size) {
                throw new Error(
                    `'${name}': data ${dataOffset}+${dataLength} runs past EOF (${size})`
                );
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

function formatBytes(n) {
    if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
}

function summarise(entries) {
    const byExt = new Map();

    for (const entry of entries) {
        const dot = entry.name.lastIndexOf('.');
        const ext = dot === -1 ? '(none)' : entry.name.slice(dot).toLowerCase();
        const bucket = byExt.get(ext) || { count: 0, bytes: 0 };
        bucket.count++;
        bucket.bytes += entry.length;
        byExt.set(ext, bucket);
    }

    return [...byExt.entries()].sort((a, b) => b[1].count - a[1].count);
}

function main() {
    const args = parseArgs(process.argv.slice(2));

    if (!args.file) {
        console.error('usage: node list-pack.js <file.pack> [--limit N] [--out <path>] [--json]');
        process.exit(2);
    }

    const buffer = fs.readFileSync(args.file);
    const { entries, chunkCount } = readPack(buffer);

    const totalBytes = entries.reduce((sum, e) => sum + e.length, 0);
    const packed = buffer.length;

    console.log(`file        : ${path.resolve(args.file)}`);
    console.log(`pack size   : ${formatBytes(packed)} (${packed} bytes)`);
    console.log(`chunks      : ${chunkCount}`);
    console.log(`entries     : ${entries.length}`);
    console.log(`payload     : ${formatBytes(totalBytes)} (${((totalBytes / packed) * 100).toFixed(1)}% of pack)`);
    console.log();

    console.log('by extension:');
    for (const [ext, { count, bytes }] of summarise(entries)) {
        console.log(`  ${ext.padEnd(10)} ${String(count).padStart(6)}  ${formatBytes(bytes).padStart(10)}`);
    }
    console.log();

    const shown = entries.slice(0, args.limit);
    console.log(`first ${shown.length} of ${entries.length} entries:`);
    for (const e of shown) {
        console.log(`  ${String(e.length).padStart(9)}  ${e.name}`);
    }

    if (args.out) {
        fs.mkdirSync(path.dirname(args.out), { recursive: true });
        const payload = args.json
            ? JSON.stringify({ file: path.resolve(args.file), chunkCount, entries }, null, 2)
            : entries.map((e) => `${e.length}\t${e.offset}\t${e.name}`).join('\n') + '\n';
        fs.writeFileSync(args.out, payload);
        console.log(`\nfull listing -> ${path.resolve(args.out)}`);
    }
}

main();
