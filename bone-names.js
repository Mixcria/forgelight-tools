#!/usr/bin/env node
'use strict';

/*
 * bone-names.js — the survivor rig's 129 bone names, and the hash that binds
 * them to a DME.
 *
 * WHERE THESE CAME FROM
 *
 * ThirdPersonMalePhysicsX64.mrn carries them as a NUL-terminated table at
 * 0x1dc22bf..0x1dc2890, in the .mrn's own rig order, running worldRoot to
 * camera. They are copied in here rather than read at run time because the
 * .mrn is 37.9 MB, lives outside the repo, and none of the rest of the file is
 * decoded — carrying 129 short strings is cheaper than carrying a dependency on
 * a format we cannot yet parse.
 *
 * THE BINDING
 *
 * A DME names its bones only by hash. The hash is Jenkins one-at-a-time (the
 * signed variant, see jenkins.js) of the name UPPERCASED.
 *
 * Measured, and worth stating because the first reading looked like a dead end:
 * hashing the names as written matches 1 of 130 table entries, and hashing them
 * uppercased matches 129 — the 130th "entry" being 0xCD filler, MSVC's
 * uninitialised-heap byte. The single as-written match is 'COG', which is
 * already uppercase. One lone hit out of 130 reads as coincidence and very
 * nearly buried this.
 *
 * All 129 uppercased hashes are distinct, so the lookup cannot be ambiguous.
 *
 * WHAT THE NAMES SETTLE
 *
 * They confirm, from the engine's own data, three things bone-hierarchy.js had
 * to infer from skin weights alone:
 *
 *   - 'L_shoulderRoll' and 'R_shoulderRoll' are real. Those are the twist bones
 *     whose co-weighting corrupts an inferred hierarchy, named outright.
 *   - The bones no mesh weights are 'L_kneeArmor', 'L_hipHolster', 'hat',
 *     'glasses', 'L_weapon', 'backpackUpper', 'L_longCoat_midRear', 'camera'
 *     and their kin — equipment and attachment anchors, which deform nothing.
 *   - The five three-joint chains per hand are thumb/index/middle/ring/pinky
 *     A, B and C.
 *
 * The order below is the .mrn's, NOT the DME's — they differ on 127 of 129
 * bones, so index into this array only via the hash.
 */

const { oneAtATime } = require('./jenkins.js');

/** In .mrn rig order. Index here is NOT a DME bone index. */
const NAMES = [
    'worldRoot', 'trajectory', 'COG', 'L_hip',
    'L_knee', 'L_ankle', 'L_ball', 'L_toe',
    'L_kneeArmor', 'L_shinHolster', 'L_hipHolster', 'spineLower',
    'spineMiddle', 'spineUpper', 'neck', 'head',
    'jaw', 'tongue', 'L_lip_lower', 'L_lip_corner',
    'R_lip_corner', 'R_lip_lower', 'L_lip_upper', 'L_cheek',
    'L_brow', 'L_eye', 'L_eyelid_lower', 'L_eyelid_upper',
    'R_eyelid_upper', 'R_eyelid_lower', 'R_eye', 'R_brow',
    'R_cheek', 'R_lip_upper', 'hat', 'glasses',
    'headset', 'ponytailA_1', 'ponytailA_2', 'ponytailB_1',
    'ponytailB_2', 'L_clavicle', 'L_shoulder', 'L_shoulderRoll',
    'L_elbow', 'L_forearm', 'L_wristAttachment', 'L_wrist',
    'L_thumbA', 'L_thumbB', 'L_thumbC', 'L_indexA',
    'L_indexB', 'L_indexC', 'L_middleA', 'L_middleB',
    'L_middleC', 'L_ringA', 'L_ringB', 'L_ringC',
    'L_pinkyA', 'L_pinkyB', 'L_pinkyC', 'L_weapon',
    'L_shoulderArmor', 'R_clavicle', 'R_shoulder', 'R_shoulderRoll',
    'R_elbow', 'R_forearm', 'R_wristAttachment', 'R_wrist',
    'R_thumbA', 'R_thumbB', 'R_thumbC', 'R_indexA',
    'R_indexB', 'R_indexC', 'R_middleA', 'R_middleB',
    'R_middleC', 'R_ringA', 'R_ringB', 'R_ringC',
    'R_pinkyA', 'R_pinkyB', 'R_pinkyC', 'R_weapon',
    'R_shoulderArmor', 'R_longWeapon_2', 'R_longWeapon_1', 'R_longWeapon_3',
    'backpackUpper', 'bedroll_top', 'backpackLower', 'bedroll_bottom',
    'chestPack_Armor', 'L_breast', 'R_breast', 'stomachFat',
    'R_hip', 'R_knee', 'R_ankle', 'R_ball',
    'R_toe', 'R_kneeArmor', 'R_shinHolster', 'R_hipHolster',
    'R_shortWeapon_1', 'R_shortWeapon_2', 'R_shortWeapon_3', 'L_shortWeapon_1',
    'L_shortWeapon_2', 'L_shortWeapon_3', 'L_longCoat_main', 'L_longCoat_midRear',
    'L_longCoat_bottomRear', 'L_longCoat_midSide', 'L_longCoat_bottomSide', 'L_longCoat_midFront',
    'L_longCoat_bottomFront', 'R_longCoat_main', 'R_longCoat_midRear', 'R_longCoat_bottomRear',
    'R_longCoat_midSide', 'R_longCoat_bottomSide', 'R_longCoat_midFront', 'R_longCoat_bottomFront',
    'camera',
];

/** hash of the UPPERCASED name -> name. Built once, checked for collisions. */
const BY_HASH = new Map();
for (const n of NAMES) {
    const h = oneAtATime(n.toUpperCase()) >>> 0;
    if (BY_HASH.has(h)) throw new Error(`bone name hash collision: ${n} and ${BY_HASH.get(h)}`);
    BY_HASH.set(h, n);
}

/** Name for a DME bone hash, or null. Unsigned or signed input both work. */
function nameForHash(hash) {
    return BY_HASH.get(hash >>> 0) || null;
}

/**
 * Names for a parsed DME skeleton, aligned to ITS bone indices.
 *
 * Returns an array of boneCount entries, null where the hash is unknown — which
 * is the honest answer for a rig this table does not cover (the 80-bone head
 * rig and the 59-bone deer, for instance, are different skeletons).
 */
function namesForSkeleton(skeleton) {
    return skeleton.hashes.map(h => nameForHash(h));
}

module.exports = { NAMES, nameForHash, namesForSkeleton, BY_HASH };

if (require.main === module) {
    const arg = process.argv[2];
    if (!arg) {
        NAMES.forEach((n, i) => console.log(`${String(i).padStart(3)}  ${(oneAtATime(n.toUpperCase()) >>> 0).toString(16).padStart(8, '0')}  ${n}`));
        console.log(`\n${NAMES.length} names, ${BY_HASH.size} distinct hashes`);
        return;
    }
    const { parseDme } = require('./parse-dme.js');
    const dme = parseDme(require('fs').readFileSync(arg));
    const names = namesForSkeleton(dme.skeleton);
    const known = names.filter(Boolean).length;
    names.forEach((n, i) => console.log(`  dme ${String(i).padStart(3)}  ${n || '(unknown)'}`));
    console.log(`\n${known}/${dme.skeleton.boneCount} bones named`);
}
