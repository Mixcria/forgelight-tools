'use strict';

/*
 * paths.js — the two directories every tool in this repo needs.
 *
 * There are exactly two, and keeping them in one file is the difference
 * between a toolkit and a set of scripts that only ran on one machine:
 *
 *   GAME  the game install. Read-only, always. This is the folder that
 *         contains `Resources/Assets/*.pack`. Nothing here ever writes to it.
 *
 *   DATA  where extracted output goes. Created on demand, and gitignored,
 *         because everything in it is the publisher's and not yours to
 *         redistribute.
 *
 * Both are overridable by environment variable, which is the supported way:
 *
 *   FORGELIGHT_GAME=/path/to/H1Z1        (or PlanetSide 2, or Just Survive)
 *   FORGELIGHT_DATA=/path/to/output      (default: ./data next to this file)
 *
 * If FORGELIGHT_GAME is unset, the usual Steam locations are probed and the
 * first one that exists wins. That covers most people without configuration;
 * everyone else sets the variable. Run `node doctor.js` to see what resolved.
 */

const fs = require('fs');
const path = require('path');

/**
 * Where Steam puts the ForgeLight titles, in the order we would rather find
 * them. These are guesses about someone else's disk, so each is checked for
 * existence before it is believed — an unchecked guess here would send every
 * tool at a directory that is not there and report it as an empty archive.
 */
const STEAM_LIBRARIES = [
    'C:\\Program Files (x86)\\Steam\\steamapps\\common',
    'C:\\Program Files\\Steam\\steamapps\\common',
    'D:\\Steam\\steamapps\\common',
    'D:\\SteamLibrary\\steamapps\\common',
    'E:\\SteamLibrary\\steamapps\\common',
    path.join(process.env.HOME || '', '.steam/steam/steamapps/common'),
    path.join(process.env.HOME || '', 'Library/Application Support/Steam/steamapps/common'),
];

/** Folder names the ForgeLight titles ship under. */
const TITLES = ['H1Z1', 'Just Survive', 'H1Z1 Just Survive', 'King of the Kill', 'PlanetSide 2'];

/**
 * What archives a candidate install actually holds.
 *
 * The distinction matters more than it looks, and getting it wrong is the
 * single most likely way for someone to waste an afternoon here:
 *
 *   `.pack`   the 2017 H1Z1 client. This is what these tools decode.
 *   `.pack2`  the later format, shipped by the H1Z1 currently on Steam and by
 *             PlanetSide 2. Different container entirely. NOT decoded here.
 *
 * An install with only `.pack2` looks completely valid from the outside — it
 * has `Resources/Assets` and 17 GB of archives in it — and every tool here
 * would report it as empty rather than as unsupported. So the probe checks the
 * extensions, not just the directory.
 */
function inspectInstall(dir) {
    const assets = path.join(dir, 'Resources', 'Assets');
    let names = [];
    try {
        names = fs.readdirSync(assets);
    } catch {
        return { ok: false, exists: false, pack: 0, pack2: 0 };
    }

    let pack = 0;
    let pack2 = 0;
    for (const n of names) {
        const lower = n.toLowerCase();
        if (lower.endsWith('.pack2')) pack2++;
        else if (lower.endsWith('.pack')) pack++;
    }

    return { ok: pack > 0, exists: true, pack, pack2 };
}

/** True only for an install these tools can actually read. */
function looksLikeInstall(dir) {
    return inspectInstall(dir).ok;
}

function candidateInstalls() {
    const candidates = [];
    for (const lib of STEAM_LIBRARIES) {
        if (!lib) continue;
        for (const title of TITLES) candidates.push(path.join(lib, title));
    }
    // The author's own install, last, so it never shadows a real detection.
    candidates.push('C:\\h2z2');
    return candidates;
}

function detectGame() {
    return candidateInstalls().find(looksLikeInstall) || null;
}

const GAME = process.env.FORGELIGHT_GAME
    ? path.resolve(process.env.FORGELIGHT_GAME)
    : detectGame();

const DATA = path.resolve(process.env.FORGELIGHT_DATA || path.join(__dirname, 'data'));

/**
 * A path inside the game install.
 *
 * Deliberately does not throw when the install was not found: several tools
 * build their default paths at module load, and throwing there would break
 * `--help` for someone who has not configured anything yet. The sentinel is
 * obviously wrong on sight, and `requireGame()` below is the checked form for
 * the moment a tool actually goes to read.
 */
function gamePath(...parts) {
    return path.join(GAME || '<set FORGELIGHT_GAME>', ...parts);
}

/** The pack archive directory — the entry point for nearly every tool here. */
function packDir() {
    return gamePath('Resources', 'Assets');
}

/** A path inside the extraction output directory. */
function dataPath(...parts) {
    return path.join(DATA, ...parts);
}

/** Create a DATA subdirectory and return it. */
function ensureData(...parts) {
    const dir = dataPath(...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/**
 * Assert the game install is present, with a message that says what to do.
 * Call this before reading packs if you want a good error instead of ENOENT.
 */
function requireGame() {
    if (GAME && looksLikeInstall(GAME)) return GAME;

    if (GAME) {
        const found = inspectInstall(GAME);
        if (found.pack2 > 0 && found.pack === 0) {
            throw new Error(
                `That install uses the .pack2 format, which these tools do not decode.\n` +
                `  ${GAME}\n` +
                `  Found ${found.pack2} .pack2 archives and no .pack archives.\n` +
                `  These decoders target the 2017 H1Z1 client, which shipped .pack.\n` +
                `  The H1Z1 currently on Steam, and PlanetSide 2, both ship .pack2 —\n` +
                `  a different container. For those, look at ps2ls instead.`
            );
        }
    }

    const tried = process.env.FORGELIGHT_GAME
        ? `FORGELIGHT_GAME is set to ${process.env.FORGELIGHT_GAME}`
        : 'FORGELIGHT_GAME is not set, and no install with .pack archives was found';

    throw new Error(
        `Cannot find a usable ForgeLight game install.\n` +
        `  ${tried}\n` +
        `  Expected to find: <install>/Resources/Assets/*.pack\n` +
        `  Set it with:  FORGELIGHT_GAME="D:/path/to/H1Z1"\n` +
        `  Then check:   node doctor.js`
    );
}

module.exports = {
    GAME, DATA, gamePath, packDir, dataPath, ensureData,
    requireGame, looksLikeInstall, inspectInstall, candidateInstalls,
};
