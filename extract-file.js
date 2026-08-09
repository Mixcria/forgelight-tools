#!/usr/bin/env node
'use strict';

/*
 * extract-file.js — pull named entries out of a .pack.
 *
 * Deliberately targeted rather than an extract-all: this is a spike, and the
 * corpus is 12.9 GB across 256 packs. Names are matched case-insensitively
 * because the listing shows inconsistent casing (LOD0 vs Lod0) even within a
 * single pack.
 *
 * Usage:
 *   node extract-file.js <file.pack> <name> [<name>...] [--out <dir>]
 *   node extract-file.js <file.pack> --ext .dme [--out <dir>]
 */

const fs = require('fs');
const path = require('path');
const { readPack, readEntry, formatBytes } = require('./pack');
const { DATA } = require('./paths');

const DEFAULT_OUT = DATA;

function parseArgs(argv) {
    const args = { pack: null, names: [], ext: null, out: DEFAULT_OUT };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--out') args.out = argv[++i];
        else if (arg === '--ext') args.ext = argv[++i].toLowerCase();
        else if (!args.pack) args.pack = arg;
        else args.names.push(arg.toLowerCase());
    }

    return args;
}

function main() {
    const args = parseArgs(process.argv.slice(2));

    if (!args.pack || (args.names.length === 0 && !args.ext)) {
        console.error('usage: node extract-file.js <file.pack> <name>... [--out <dir>]');
        console.error('       node extract-file.js <file.pack> --ext .dme [--out <dir>]');
        process.exit(2);
    }

    const buffer = fs.readFileSync(args.pack);
    const { entries } = readPack(buffer);

    const wanted = entries.filter((e) => {
        const lower = e.name.toLowerCase();
        if (args.ext) return lower.endsWith(args.ext);
        return args.names.includes(lower);
    });

    if (wanted.length === 0) {
        console.error(`no matching entries in ${path.basename(args.pack)}`);
        process.exit(1);
    }

    fs.mkdirSync(args.out, { recursive: true });

    for (const entry of wanted) {
        const target = path.join(args.out, entry.name);
        const bytes = readEntry(buffer, entry);

        // The directory said how long this is; if the slice disagrees the
        // entry is truncated and writing it would produce a corrupt file that
        // fails much later, somewhere less obvious.
        if (bytes.length !== entry.length) {
            throw new Error(`'${entry.name}': expected ${entry.length} bytes, sliced ${bytes.length}`);
        }

        fs.writeFileSync(target, bytes);
        console.log(`${formatBytes(entry.length).padStart(10)}  ${entry.name}`);
    }

    console.log(`\n${wanted.length} file(s) -> ${path.resolve(args.out)}`);
}

main();
