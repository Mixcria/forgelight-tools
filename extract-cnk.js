#!/usr/bin/env node
'use strict';

/*
 * extract-cnk.js — pull .cnk terrain chunks out of the packs and inflate them.
 *
 * Locates each chunk through manifest.json (so the pack holding it need not be
 * known), writes the raw container, then runs cnk-decompress.exe to produce the
 * body that parse-cnk.js reads.
 *
 * Usage:
 *   node extract-cnk.js --lod 0 --out <dir> [--limit N] [--filter <regex>] [--keep-raw]
 *   node extract-cnk.js <Name.cnk> [...] --out <dir>
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { Assets } = require('./resolve-asset');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');
const DECOMPRESSOR = path.join(__dirname, 'bin', 'cnk-decompress.exe');

function parseArgs(argv) {
    const a = { names: [], lod: null, out: null, limit: Infinity, filter: null,
                manifest: DEFAULT_MANIFEST, keepRaw: false };
    for (let i = 0; i < argv.length; i++) {
        const v = argv[i];
        if (v === '--lod') a.lod = Number(argv[++i]);
        else if (v === '--out') a.out = argv[++i];
        else if (v === '--limit') a.limit = Number(argv[++i]);
        else if (v === '--filter') a.filter = new RegExp(argv[++i], 'i');
        else if (v === '--manifest') a.manifest = argv[++i];
        else if (v === '--keep-raw') a.keepRaw = true;
        else a.names.push(v);
    }
    return a;
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args.out || (args.names.length === 0 && args.lod === null)) {
        console.error('usage: node extract-cnk.js --lod 0 --out <dir> [--limit N] [--filter re]');
        console.error('       node extract-cnk.js <Name.cnk> [...] --out <dir>');
        process.exit(2);
    }
    if (!fs.existsSync(DECOMPRESSOR)) {
        console.error(`missing ${DECOMPRESSOR} — build it first (see src/build-cnk-decompress.sh)`);
        process.exit(1);
    }

    const assets = new Assets(args.manifest);

    let names = args.names;
    if (names.length === 0) {
        names = assets.names('.cnk').filter((n) => new RegExp(`_${args.lod}\\.cnk$`, 'i').test(n));
        if (args.filter) names = names.filter((n) => args.filter.test(n));
        names.sort();
        if (names.length > args.limit) names = names.slice(0, args.limit);
    }

    fs.mkdirSync(args.out, { recursive: true });

    let ok = 0, failed = 0, rawBytes = 0, outBytes = 0;
    for (const [i, name] of names.entries()) {
        const rawPath = path.join(args.out, name);
        const binPath = rawPath.replace(/\.cnk$/i, '.bin');
        try {
            const bytes = assets.read(name);
            fs.writeFileSync(rawPath, bytes);
            rawBytes += bytes.length;
            execFileSync(DECOMPRESSOR, [rawPath, binPath, '--quiet'], { stdio: 'pipe' });
            outBytes += fs.statSync(binPath).size;
            if (!args.keepRaw) fs.unlinkSync(rawPath);
            ok++;
        } catch (err) {
            failed++;
            console.log(`  FAILED ${name}: ${String(err.message).split('\n')[0]}`);
        }
        if ((i + 1) % 100 === 0 || i === names.length - 1) {
            process.stderr.write(`\r${i + 1}/${names.length} chunks  `);
        }
    }
    process.stderr.write('\n');

    const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
    console.log(`chunks     : ${ok} ok, ${failed} failed`);
    console.log(`compressed : ${mb(rawBytes)}`);
    console.log(`inflated   : ${mb(outBytes)}`);
    console.log(`out        : ${path.resolve(args.out)}`);
    assets.close();
    if (failed) process.exitCode = 1;
}

if (require.main === module) main();
