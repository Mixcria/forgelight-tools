#!/usr/bin/env node
'use strict';

/*
 * fx-disasm.js — pull an effect out of the packs and disassemble every shader in it.
 *
 * A ForgeLight effect ships as four platform builds of the same thing:
 *
 *   .dx11efb   DirectX 11   DXBC bytecode   <- the only one this can read
 *   .fxo       DirectX 9    older bytecode
 *   .efb       PS4          "OrbShdr"
 *   .xefb      Xbox One     "HLSL Shader Compiler For Durango"
 *
 * D3DDisassemble only understands DXBC, so .dx11efb is the default and the
 * others are rejected rather than half-read.
 *
 * What this is for: the parameter *names* in an effect can be recovered from
 * its string table, but names only tell you what a value is called. The
 * arithmetic — how a mask is remapped, which channel selects what — is in the
 * bytecode, and guessing it from names is how a plausible-but-wrong reading
 * gets shipped. The Structure.dx11efb tint ramp is the worked example: the
 * names implied a monotonic four-stop gradient, and the instructions turned out
 * to be a symmetric ramp pivoting at mid-grey, which behaves differently
 * everywhere except the endpoints.
 *
 * The disassembly's header block is often more useful than the instructions:
 * it lists every cbuffer variable with its *default value*, and every texture
 * binding with its HLSL name against its tN register. That alone resolves
 * "which sampler is this" without reading a single opcode.
 *
 * Usage:
 *   node fx-disasm.js <EffectName> [-o <dir>] [--ext .dx11efb] [--manifest <path>]
 *   node fx-disasm.js Structure -o out/structure
 *   node fx-disasm.js Terrain3LayerLod
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');
const DISASM = path.join(__dirname, 'bin', 'fx-disasm', 'fx-disasm.exe');
const DEFAULT_EXT = '.dx11efb';

function parseArgs(argv) {
    const a = { name: null, out: null, ext: DEFAULT_EXT, manifest: DEFAULT_MANIFEST };
    for (let i = 0; i < argv.length; i++) {
        const v = argv[i];
        if (v === '-o' || v === '--out') a.out = argv[++i];
        else if (v === '--ext') a.ext = argv[++i];
        else if (v === '--manifest') a.manifest = argv[++i];
        else if (!a.name) a.name = v;
    }
    return a;
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args.name) {
        console.error('usage: node fx-disasm.js <EffectName> [-o <dir>] [--ext .dx11efb]');
        process.exit(2);
    }

    if (!fs.existsSync(DISASM)) {
        console.error(`missing ${DISASM}\nbuild it first: sh src/build-fx-disasm.sh`);
        process.exit(1);
    }

    if (args.ext !== '.dx11efb') {
        console.error(`refusing '${args.ext}': only .dx11efb holds DXBC. See the note at the top ` +
                      `of this file for what the other three variants are.`);
        process.exit(2);
    }

    const manifest = JSON.parse(fs.readFileSync(args.manifest, 'utf8'));

    /* Case-folded lookup, matching resolve-asset.js. The corpus is inconsistent
     * about casing and an effect named in one file is not always spelled the
     * way the pack directory spells it. */
    const wanted = (args.name.toLowerCase().endsWith(args.ext)
        ? args.name : args.name + args.ext).toLowerCase();

    let key = null;
    for (const n of Object.keys(manifest.files)) {
        if (n.toLowerCase() === wanted) { key = n; break; }
    }

    if (!key) {
        const near = Object.keys(manifest.files)
            .filter((n) => n.toLowerCase().endsWith(args.ext) &&
                           n.toLowerCase().includes(args.name.toLowerCase()))
            .slice(0, 10);
        console.error(`no '${wanted}' in the manifest.`);
        if (near.length) console.error('did you mean:\n  ' + near.join('\n  '));
        process.exit(1);
    }

    const entry = manifest.files[key];
    const outDir = args.out || path.join(process.cwd(), path.basename(key, args.ext));
    fs.mkdirSync(outDir, { recursive: true });

    // Read straight out of the pack at the manifest's offset — no full-pack
    // index walk, and nothing is written back into the data directory.
    const packPath = path.join(manifest.source, entry.pack);
    const fd = fs.openSync(packPath, 'r');
    const buf = Buffer.alloc(entry.size);
    fs.readSync(fd, buf, 0, entry.size, entry.offset);
    fs.closeSync(fd);

    const efbPath = path.join(outDir, key);
    fs.writeFileSync(efbPath, buf);

    console.log(`${key}  ${entry.size} bytes  (${entry.pack} @${entry.offset})`);

    try {
        const out = execFileSync(DISASM, [efbPath, outDir], { encoding: 'utf8' });
        process.stdout.write(out);
    } catch (e) {
        if (e.stdout) process.stdout.write(e.stdout);
        if (e.stderr) process.stderr.write(e.stderr);
        console.error('fx-disasm reported failures; see above.');
        process.exitCode = 1;
    }
}

if (require.main === module) main();
