#!/usr/bin/env node
'use strict';

/*
 * export-weapon-anims.js — the rifle clips a weapon animation layer needs.
 *
 * Sibling of the locomotion export. That one covers a character with empty
 * hands; this one covers the same character holding a rifle, which in H1Z1's
 * container is an entirely separate set of clips rather than a modifier on the
 * first.
 *
 * ---------------------------------------------------------------------------
 * THE CLIP NAMES DESCRIBE THE ARCHITECTURE, AND IT IS WORTH READING THEM
 *
 * Three suffixes carry the whole design:
 *
 *   _PartialUpper   an UPPER-BODY-ONLY clip, authored to be layered over
 *                   whatever the legs are doing. That is exactly an Animator
 *                   layer with an avatar mask, and it is why the weapon layer
 *                   does not need its own copy of every locomotion direction —
 *                   the legs keep running the unarmed blend tree underneath.
 *
 *   _Additive       an offset from a reference pose rather than a pose. The aim
 *                   clips are all additive and 1.033s long: they are not meant
 *                   to be PLAYED, they are meant to be SAMPLED at a normalised
 *                   time equal to the aim angle, which is how ForgeLight gets a
 *                   continuous up/down and left/right aim offset out of a fixed
 *                   clip.
 *
 *   Passive/Active/IronSights   the three weapon postures: lowered, shouldered
 *                   but not aiming, and aiming down the sights. "Passive" is
 *                   the one the 2017 footage shows while running around, and
 *                   the one an armed player is in most of the time.
 *
 * ---------------------------------------------------------------------------
 * RESOLVED BY NAME, NEVER BY INDEX
 *
 * mrn-export-clip.js takes a clip INDEX, and an index is a position in one
 * file's chunk list — it means nothing in another container and nothing after a
 * patch. So the table below is names, and the indices are looked up here, in
 * the same process that exports them. A stale index would silently export the
 * wrong animation, which is the sort of error that survives review because the
 * character does move.
 *
 * The container stores each clip's name DOUBLED with a hash suffix
 * (`X_X_deadbeef`), so a plain prefix match on `Male_Rifle_IdleActive` would
 * also catch `Male_Rifle_IdleActive_PartialUpper`. Matching on the doubled form
 * is what keeps those two apart.
 *
 * Usage:
 *   node export-weapon-anims.js [--mrn <file>] [--out <dir>] [--list]
 */

const fs = require('fs');
const path = require('path');

const M = require('./mrn-anim.js');
const { exportClip } = require('./mrn-export-clip.js');
const { dataPath } = require('./paths');

const DEFAULT_MRN = dataPath('anims-src', 'ThirdPersonMalePhysicsX64.mrn');
const DEFAULT_OUT = dataPath('anims');

/**
 * role -> clip name, without the doubled suffix.
 *
 * Roles are what the Unity side asks for; the names are what the container
 * calls them. Keeping the mapping here means it is decided once, beside the
 * evidence, rather than re-derived from a naming convention on the other side.
 */
const CLIPS = {
    // The three postures, upper body only.
    'rifle.idle.passive': 'Male_Rifle_IdlePassive_PartialUpper',
    'rifle.idle.active': 'Male_Rifle_IdleActive_PartialUpper',
    'rifle.idle.ads': 'Male_Rifle_IdleIronSights_PartialUpper',

    // Crouched equivalents. Prone has no rifle upper-body clip of its own.
    'rifle.crouch.passive': 'Male_Rifle_CrouchIdlePassive_PartialUpper',
    'rifle.crouch.ads': 'Male_Rifle_CrouchIdleIronSights_PartialUpper',

    // The per-shot kick and its settle. 6 frames and 20 frames.
    'rifle.fire.start': 'Male_Rifle_FireStartActive_PartialUpper',
    'rifle.fire.end': 'Male_Rifle_FireEndActive_PartialUpper',
    'rifle.crouch.fire.start': 'Male_Rifle_CrouchFireStartActive_PartialUpper',

    // Reloads are per weapon family and full-body.
    'rifle.reload.m4': 'Male_Rifle_M4ReloadStartActive_3P',
    'rifle.reload.ak': 'Male_Rifle_AK47ReloadStart_3P',

    // Out of breath, matching the unarmed layer's own exhausted idle.
    'rifle.idle.exhausted': 'Male_Rifle_IdleExhausted',

    /*
     * Locomotion, eight directions per posture.
     *
     * These are `_Full` rather than `_PartialUpper` — the container has no
     * upper-body-only movement clips, because a full-body clip layered through
     * an upper-body mask gives the same result and costs nothing extra. The
     * mask takes the arms and chest; the legs stay with the unarmed blend tree
     * underneath, which is already running the same gait at the same speed.
     *
     * The direction names are the container's, and they are not symmetrical:
     * forward is North, sideways is StrafeEast/StrafeWest, and backwards is
     * BackPedalSouth*. Mapping them onto the compass suffixes the Unity blend
     * tree uses happens here rather than there, so the tree's eight children
     * can be addressed uniformly.
     */
    'rifle.run.n': 'Male_Rifle_RunNorthPassive_Full',
    'rifle.run.ne': 'Male_Rifle_RunNorthEastPassive_Full',
    'rifle.run.e': 'Male_Rifle_RunStrafeEastPassive_Full',
    'rifle.run.se': 'Male_Rifle_RunBackPedalSouthEastPassive_Full',
    'rifle.run.s': 'Male_Rifle_RunBackPedalSouthPassive_Full',
    'rifle.run.sw': 'Male_Rifle_RunBackPedalSouthWestPassive_Full',
    'rifle.run.w': 'Male_Rifle_RunStrafeWestPassive_Full',
    'rifle.run.nw': 'Male_Rifle_RunNorthWestPassive_Full',

    // Aiming moves at walk pace, and the container only authors iron-sight
    // movement at that speed — there is no RunNorthIronSights.
    'rifle.ads.n': 'Male_Rifle_WalkNorthIronSights_Full',
    'rifle.ads.ne': 'Male_Rifle_WalkNorthEastIronSights_Full',
    'rifle.ads.e': 'Male_Rifle_WalkStrafeEastIronSights_Full',
    'rifle.ads.se': 'Male_Rifle_WalkBackPedalSouthEastIronSights_Full',
    'rifle.ads.s': 'Male_Rifle_WalkBackPedalSouthIronSights_Full',
    'rifle.ads.sw': 'Male_Rifle_WalkBackPedalSouthWestIronSights_Full',
    'rifle.ads.w': 'Male_Rifle_WalkStrafeWestIronSights_Full',
    'rifle.ads.nw': 'Male_Rifle_WalkNorthWestIronSights_Full',

    /*
     * Sprint is forward-only, which is measured rather than assumed — a
     * SprintNorth clip exists for every weapon and no other sprint direction
     * exists anywhere in the 1512-clip container. This is the one where the
     * rifle drops to the character's side.
     */
    'rifle.sprint': 'Male_Rifle_SprintNorthPassive_Full',

    /*
     * ---------------------------------------------------------------------
     * PISTOL
     *
     * The same roles again for the one-handed family. Two differences from the
     * rifle set are worth naming rather than discovering:
     *
     *   - the per-shot kick is `FireBurstStartActive`, not `FireStartActive`
     *   - the standing idles are full-body, with no `_PartialUpper` variant
     *     (only the crouched one has it). Harmless: the mask takes the upper
     *     body either way.
     *
     * The revolver reloads differently from a magazine-fed pistol and the
     * container authors it separately, so the .44 Magnum gets its own clip.
     */
    'pistol.idle.passive': 'Male_Pistol_IdlePassive',
    'pistol.idle.active': 'Male_Pistol_IdleActive',
    'pistol.idle.ads': 'Male_Pistol_IdleIronSights',
    'pistol.crouch.passive': 'Male_Pistol_CrouchIdlePassive_PartialUpper',
    'pistol.crouch.ads': 'Male_Pistol_CrouchIdleIronSights',

    'pistol.fire.start': 'Male_Pistol_FireBurstStartActive_PartialUpper',
    'pistol.fire.end': 'Male_Pistol_FireBurstEndActive_PartialUpper',

    'pistol.reload': 'Male_Pistol_ReloadWeaponActive',
    'pistol.reload.revolver': 'Male_Pistol_Revolver_ReloadActive',

    'pistol.run.n': 'Male_Pistol_RunNorthPassive',
    'pistol.run.ne': 'Male_Pistol_RunNorthEastPassive',
    'pistol.run.e': 'Male_Pistol_RunStrafeEastPassive',
    'pistol.run.se': 'Male_Pistol_RunBackPedalSouthEastPassive',
    'pistol.run.s': 'Male_Pistol_RunBackPedalSouthPassive',
    'pistol.run.sw': 'Male_Pistol_RunBackPedalSouthWestPassive',
    'pistol.run.w': 'Male_Pistol_RunStrafeWestPassive',
    'pistol.run.nw': 'Male_Pistol_RunNorthWestPassive',

    'pistol.ads.n': 'Male_Pistol_WalkNorthIronSights',
    'pistol.ads.ne': 'Male_Pistol_WalkNorthEastIronSights',
    'pistol.ads.e': 'Male_Pistol_WalkStrafeEastIronSights',
    'pistol.ads.se': 'Male_Pistol_WalkBackpedalSouthEastIronSights',
    'pistol.ads.s': 'Male_Pistol_WalkBackpedalSouthIronSights',
    'pistol.ads.sw': 'Male_Pistol_WalkBackpedalSouthWestIronSights',
    'pistol.ads.w': 'Male_Pistol_WalkStrafeWestIronSights',
    'pistol.ads.nw': 'Male_Pistol_WalkNorthWestIronSights',

    'pistol.sprint': 'Male_Pistol_SprintNorthPassive',
};

function main() {
    const argv = process.argv.slice(2);
    const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };

    const mrnPath = arg('--mrn', DEFAULT_MRN);
    const outDir = arg('--out', DEFAULT_OUT);
    const listOnly = argv.includes('--list');

    if (!fs.existsSync(mrnPath)) {
        console.error(`no such .mrn: ${mrnPath}`);
        console.error('extract it with: node extract-file.js <pack> ThirdPersonMalePhysicsX64.mrn --out <dir>');
        process.exit(2);
    }

    const buf = fs.readFileSync(mrnPath);
    const chunks = M.walkChunks(buf);
    const anims = chunks.filter((c) => c.type === M.TYPE.ANIM);
    const names = M.readClipNames(buf, chunks);

    // name -> index, matching the container's doubled form exactly.
    const index = new Map();
    for (let i = 0; i < anims.length; i++) {
        const full = names[i] ? names[i].name : '';
        index.set(full, i);
    }

    /*
     * Matched case-INSENSITIVELY, because the container's own capitalisation is
     * not consistent and cannot be relied on.
     *
     * Within the pistol family alone it writes both `RunBackPedalSouthPassive`
     * and `RunBackpedalSouthActive`, and both `WalkBackpedalSouthIronSights` and
     * `WalkBackpedalSouthWestIronsights` — the same two words capitalised three
     * different ways across clips that are otherwise siblings. A case-sensitive
     * table would have to reproduce each typo exactly, and getting one wrong
     * drops a direction out of a blend tree, which shows up as the character
     * sliding sideways in that direction rather than as a missing file.
     *
     * The exact name found is what goes into the manifest, so the Unity side
     * still addresses the asset by its real name.
     */
    const findIndex = (stem) => {
        const prefix = `${stem}_${stem}_`.toLowerCase();
        for (const [full, i] of index) {
            if (full.toLowerCase().startsWith(prefix)) return { i, full };
        }
        return null;
    };

    fs.mkdirSync(outDir, { recursive: true });

    const manifest = { generated: new Date().toISOString(), generator: 'export-weapon-anims.js',
        source: path.basename(mrnPath),
        note: 'role -> clip name. Names are the .nsa stem, which is also the .anim asset name.',
        clips: [] };

    let written = 0;
    const missing = [];
    const failed = [];

    for (const [role, stem] of Object.entries(CLIPS)) {
        const hit = findIndex(stem);
        if (!hit) { missing.push(`${role}  (${stem})`); continue; }

        if (listOnly) {
            console.log(`  ${role.padEnd(26)} ${hit.i.toString().padStart(4)}  ${hit.full}`);
            manifest.clips.push({ role, clip: hit.full.replace(/\.nsa$/, '') });
            continue;
        }

        /*
         * Per-clip, never fatal. convert-asset.js states the rule for the asset
         * pipeline and it applies just as well here: a batch over dozens of
         * clips that aborts on the first oddity is useless, and it takes the
         * successful ones down with it.
         *
         * This is not hypothetical. `Male_Pistol_FireBurstEndActive_PartialUpper`
         * carries keyframe data in a layout mrn-export-clip.js does not decode,
         * and before this the whole run died on it — losing the twenty clips
         * that had already converted and the fifteen after it.
         */
        let out;
        try {
            out = exportClip(buf, hit.i, { sourceName: path.basename(mrnPath) });
        } catch (e) {
            failed.push(`${role}  (${hit.full.replace(/\.nsa$/, '')}): ${e.message}`);
            continue;
        }

        const clean = { ...out };
        delete clean._internal;

        const dest = path.join(outDir, out.meta.clip + '.json');
        fs.writeFileSync(dest, JSON.stringify(clean, null, 1));

        manifest.clips.push({
            role,
            clip: out.meta.clip,
            duration: out.meta.duration,
            frames: out.meta.frameCount,
        });

        console.log(`  ${role.padEnd(26)} ${out.meta.duration.toFixed(3)}s ` +
            `${String(out.meta.frameCount).padStart(4)}f  ${out.meta.clip}`);
        written++;
    }

    if (!listOnly) {
        const manifestPath = path.join(outDir, 'weapon-anim-manifest.json');
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 1));
        console.log(`\n${written} clip(s) -> ${outDir}`);
        console.log(`manifest -> ${manifestPath}`);
    }

    if (missing.length) {
        console.log('\nNOT FOUND (the container does not name these):');
        missing.forEach((m) => console.log('  ' + m));
        process.exitCode = 1;
    }

    if (failed.length) {
        console.log('\nFOUND BUT NOT DECODED (mrn-export-clip.js does not handle their layout):');
        failed.forEach((m) => console.log('  ' + m));
        process.exitCode = 1;
    }
}

if (require.main === module) main();
module.exports = { CLIPS };
