#!/usr/bin/env node
'use strict';

/*
 * doctor.js — is this checkout going to work on your machine?
 *
 * Run this first. Every other tool here reads a game install you supply, and
 * the failure mode when it cannot find one is a stack of ENOENTs several calls
 * deep. This prints what resolved, what did not, and the one thing to fix.
 *
 *   node doctor.js
 */

const fs = require('fs');
const path = require('path');
const { GAME, DATA, packDir, inspectInstall, candidateInstalls } = require('./paths');

const tick = '  [ok]  ';
const cross = '  [!!]  ';
const info = '  [--]  ';

let problems = 0;

console.log('\nforgelight-tools — environment check\n');

// --- Node ---------------------------------------------------------------
const major = Number(process.versions.node.split('.')[0]);
if (major >= 16) {
    console.log(`${tick}Node ${process.versions.node}`);
} else {
    console.log(`${cross}Node ${process.versions.node} — v16 or newer expected`);
    problems++;
}

// --- Game install -------------------------------------------------------
if (!GAME) {
    console.log(`${cross}Game install: NOT FOUND`);
    console.log(`${info}Set FORGELIGHT_GAME to the folder containing Resources/Assets`);
    console.log(`${info}  FORGELIGHT_GAME="D:/path/to/H1Z1"  node doctor.js`);
    problems++;

    // Report near-misses. A .pack2 install found here is the likeliest reason
    // someone lands on this branch, and saying so beats "not found".
    for (const dir of candidateInstalls()) {
        const found = inspectInstall(dir);
        if (found.exists && found.pack2 > 0) {
            console.log(`${info}Found, but not usable: ${dir}`);
            console.log(`${info}  ${found.pack2} .pack2 archives — see the note below`);
        }
    }
    printPack2Note();
} else {
    const found = inspectInstall(GAME);
    const origin = process.env.FORGELIGHT_GAME ? 'from FORGELIGHT_GAME' : 'auto-detected';

    if (!found.exists) {
        console.log(`${cross}Game install: ${GAME}`);
        console.log(`${info}No Resources/Assets under that folder (${origin})`);
        problems++;
    } else if (!found.ok) {
        console.log(`${cross}Game install: ${GAME}`);
        console.log(`${info}${found.pack2} .pack2 archives, 0 .pack archives (${origin})`);
        problems++;
        printPack2Note();
    } else {
        console.log(`${tick}Game install: ${GAME}`);
        console.log(`${info}  ${origin}`);

        const packs = fs.readdirSync(packDir()).filter(f => /\.pack$/i.test(f));
        const bytes = packs.reduce((n, f) => {
            try { return n + fs.statSync(path.join(packDir(), f)).size; } catch { return n; }
        }, 0);
        console.log(`${tick}Pack archives: ${packs.length} .pack files, ${(bytes / 1e9).toFixed(1)} GB`);
        if (found.pack2) {
            console.log(`${info}  (also ${found.pack2} .pack2 archives, ignored)`);
        }
    }

    // Optional, but several audio tools want it.
    const sbi = path.join(GAME, 'Resources', 'Audio', 'pc9', 'SoundbanksInfo.xml');
    if (fs.existsSync(sbi)) {
        console.log(`${tick}SoundbanksInfo.xml present (audio tools can name media files)`);
    } else {
        console.log(`${info}SoundbanksInfo.xml not found — audio extraction still works,`);
        console.log(`${info}  but media keep their numeric ids instead of authored names`);
    }
}

// --- Output directory ---------------------------------------------------
console.log(`${tick}Output directory: ${DATA}`);
console.log(`${info}  ${process.env.FORGELIGHT_DATA ? 'from FORGELIGHT_DATA' : 'default (./data)'}`);
if (!fs.existsSync(DATA)) {
    console.log(`${info}  does not exist yet — tools create it on demand`);
}

// --- Manifest -----------------------------------------------------------
const manifest = path.join(DATA, 'manifest.json');
if (fs.existsSync(manifest)) {
    console.log(`${tick}manifest.json built`);
} else {
    console.log(`${info}No manifest yet. Most tools need one:  node build-manifest.js`);
}

// --- Optional extras ----------------------------------------------------
const ffmpeg = spawnable('ffmpeg');
console.log(ffmpeg
    ? `${tick}ffmpeg on PATH (only needed to re-verify the audio decoder)`
    : `${info}ffmpeg not on PATH — optional, used by verify-wem-decode.js`);

/*
 * The single most common way to end up here with a valid-looking install and
 * nothing working. Worth spelling out rather than leaving as an empty result.
 */
function printPack2Note() {
    console.log('');
    console.log('  These decoders target the 2017 H1Z1 client, which shipped .pack archives.');
    console.log('  The H1Z1 currently on Steam ships .pack2 — a different container, and not');
    console.log('  one this repo reads. PlanetSide 2 is .pack2 as well. If that is what you');
    console.log('  have, ps2ls is the toolkit that handles it.');
}

function spawnable(cmd) {
    const { spawnSync } = require('child_process');
    try {
        return spawnSync(cmd, ['-version'], { stdio: 'ignore' }).status === 0;
    } catch {
        return false;
    }
}

console.log('');
if (problems) {
    console.log(`${problems} problem${problems > 1 ? 's' : ''} above. Fix those first.\n`);
    process.exit(1);
}
console.log('Ready. Start with:  node build-manifest.js\n');
