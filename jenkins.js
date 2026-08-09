#!/usr/bin/env node
'use strict';

/*
 * jenkins.js — ForgeLight's name hash, and the parameter names recovered with it.
 *
 * THE FUNCTION
 *
 * Jenkins one-at-a-time, but computed in SIGNED 32-bit arithmetic and cast to
 * unsigned only on return. That distinction is the whole thing. The textbook
 * one-at-a-time is unsigned throughout, so its `>>` is a logical shift; this
 * variant lets the accumulator go negative and shifts arithmetically, which
 * diverges the moment the high bit is set. A previous sweep of 144
 * hash/mutation combinations found zero matches against any observed hash
 * precisely because it used the unsigned form.
 *
 * Taken from ps2ls (Cryptography/Jenkins.cs), whose own source comment records
 * the same trap: "you need to use signed ints (so Int32) inside the function
 * and cast to UInt32 on return".
 *
 * JS needs no special handling to reproduce it — bitwise operators are already
 * signed 32-bit and `>>` is already arithmetic. The `| 0` calls only pin the
 * intermediate additions back into Int32.
 *
 * EVIDENCE
 *
 * Confirmed against 94 observed .adr semantic hashes: the signed form resolves
 * 33, the unsigned form resolves 0. With ~695k candidate forms tested against
 * 94 targets in a 2^32 space the expected false-positive count is ~0.015, so
 * even one match is far outside chance.
 *
 * Two independent checks corroborate it, neither of which the hash function
 * could have faked:
 *
 *   Texture suffixes agree with the recovered names. "Bump" resolves the hash
 *   whose textures are 4032/4332 _N (normal maps); "Spec" the one that is
 *   4094/4357 _S; "BaseDiffuse" the one that is 2567/2922 _C; and the small
 *   ones are exact -- BlendMask 8/8 _BM, Flow 8/8 _F, FoamNormal 5/5 _N.
 *
 *   No collisions. Across every candidate string in H1Z1.exe and every effect
 *   semantic, not one of the 33 hashes admits two different source strings.
 *
 * Case is significant, and the data shows it rather than assuming it:
 * "baseDiffuse" and "BaseDiffuse" are separate hashes, as are "detailBump"
 * and "DetailBump".
 *
 * WHAT IS NOT HERE
 *
 * 4 of the 94 remain unresolved. The earlier gap was not a hash problem at all:
 * 57 of the then-unresolved hashes are .adr <TintAliases> rather than texture
 * semantics -- per-material RGB values with no textureName, which is why they
 * showed an empty texture-suffix distribution and why a UIName-based harvest
 * missed them (they carry InstanceCached annotations, not UIName). Sweeping the
 * effect binaries for NON-texture parameter names resolved them.
 *
 * Usage:
 *   node jenkins.js <string>...     hash strings
 *   node jenkins.js --lookup <hash> name a known hash
 */

/** Signed-Int32 Jenkins one-at-a-time. Returns uint32. */
function oneAtATime(key) {
    let hash = 0;

    for (let i = 0; i < key.length; i++) {
        hash = (hash + key.charCodeAt(i)) | 0;
        hash = (hash + (hash << 10)) | 0;
        hash = (hash ^ (hash >> 6)) | 0;
    }

    hash = (hash + (hash << 3)) | 0;
    hash = (hash ^ (hash >> 11)) | 0;
    hash = (hash + (hash << 15)) | 0;

    return hash >>> 0;
}

/**
 * Recovered parameter names, keyed by hash. Verified, not guessed: every entry
 * is a string that actually occurs in the client and hashes to that value, and
 * no entry has a competing candidate.
 */
const KNOWN = {
    1716414136:  "DetailMask",            //  4541 aliases
    67211600:    "Spec",                  //  4357 aliases
    789998085:   "Bump",                  //  4332 aliases
    339833724:   "TilingOverlay",         //  3361 aliases
    3034785256:  "Overlay2",              //  3276 aliases
    2999197982:  "BaseDiffuse",           //  2922 aliases
    4169328203:  "detailBump",            //  2606 aliases
    2438181367:  "DetailBump",            //  1929 aliases
    2984117135:  "Lookup",                //  1473 aliases
    3496442337:  "Gradient",              //  1473 aliases
    1755631368:  "TilingHighlight",       //   936 aliases
    1800635719:  "TilingMidtoneHigh",     //   936 aliases
    3155542089:  "TilingShadow",          //   936 aliases
    3972755664:  "TilingMidtoneLow",      //   936 aliases
    1735042216:  "baseDiffuse",           //   785 aliases
    678189709:   "BumpMap",               //   766 aliases
    2413386653:  "VertColorSeed",         //   738 aliases
    856930671:   "WSMidtoneHigh",         //   736 aliases
    1843592170:  "WSHighlight",           //   736 aliases
    2136487335:  "WSShadow",              //   736 aliases
    3510688240:  "WSMidtoneLow",          //   736 aliases
    3521712495:  "SpecGlow",              //   666 aliases
    481313238:   "TOverlayUVCell",        //   640 aliases
    806575590:   "WSOverlayUVCell",       //   640 aliases
    1856393795:  "MainUVCell",            //   640 aliases
    2049196619:  "WSOverlayUVSelect",     //   640 aliases
    2222440838:  "MainUVSelect",          //   640 aliases
    2236658968:  "TOverlayUVSelect",      //   640 aliases
    3033118253:  "Overlay",               //   361 aliases
    737405572:   "OverlayMidtoneLow",     //   168 aliases
    1364799598:  "OverlayHighlight",      //   168 aliases
    2953539777:  "OverlayMidtoneHigh",    //   168 aliases
    3698386343:  "OverlayShadow",         //   168 aliases
    607383897:   "DamageCube",            //   144 aliases
    1773671075:  "ObjectColor",           //    92 aliases
    2471833041:  "ShieldColor",           //    71 aliases
    3414268513:  "TintSemantic",          //    65 aliases
    170150817:   "TintMask",              //    64 aliases
    3452395312:  "Diffuse",               //    64 aliases
    966252751:   "Color",                 //    59 aliases
    2901663286:  "SpecMap",               //    37 aliases
    722670166:   "OverlayA",              //    36 aliases
    2561142134:  "OverlayB",              //    36 aliases
    3431840573:  "OverlayScale",          //    36 aliases
    3801659787:  "DamageB",               //    26 aliases
    4024030221:  "DamageA",               //    26 aliases
    2414013317:  "TilingTint",            //    25 aliases
    3989194025:  "DecalTint",             //    25 aliases
    2573861599:  "Tint",                  //    23 aliases
    1422441133:  "Color1",                //    22 aliases
    93651242:    "BaseTintShadowA",       //    21 aliases
    465982410:   "TilingTintHighlight",   //    21 aliases
    799081002:   "BaseTintMidtoneA",      //    21 aliases
    937944527:   "BaseTintShadowB",       //    21 aliases
    1081191752:  "TilingTintShadow",      //    21 aliases
    1376449557:  "DecalTintHighlight",    //    21 aliases
    1552580905:  "DecalTintShadow",       //    21 aliases
    2312058501:  "BaseTintMidtoneB",      //    21 aliases
    3077783009:  "TilingTintMidtone",     //    21 aliases
    3096656321:  "BaseTintHighlightA",    //    21 aliases
    3097098055:  "DecalTintMidtone",      //    21 aliases
    3394559300:  "BaseTintHighlightB",    //    21 aliases
    832149656:   "TOverlayAlpha",         //    11 aliases
    2168777456:  "OverlayAlpha",          //    11 aliases
    2206604040:  "TilingMaskVertColor",   //    11 aliases
    2370155086:  "OverlayMaskVertColor",  //    11 aliases
    2986397868:  "UseVertColor",          //    11 aliases
    720781129:   "Flow",                  //     8 aliases
    824378915:   "TilingOverlayB",        //     8 aliases
    1963414002:  "DetailAspect",          //     8 aliases
    2632014573:  "BlendMask",             //     8 aliases
    3364859625:  "DiffuseB",              //     8 aliases
    3670538597:  "DetailSelectB",         //     8 aliases
    4177877784:  "SpecB",                 //     8 aliases
    777519584:   "DecalTintTranslation",  //     6 aliases
    1949429259:  "BumpMap2",              //     6 aliases
    3831575631:  "DecalTintScale",        //     6 aliases
    60282692:    "FoamNormal",            //     5 aliases
    392516915:   "Caustics",              //     5 aliases
    1092061151:  "BumpMap1",              //     5 aliases
    1230181611:  "CausticsNM",            //     5 aliases
    1617206093:  "Foam",                  //     5 aliases
    4188199334:  "ShieldPattern",         //     4 aliases
    534335691:   "Color2",                //     3 aliases
    843511206:   "Color3",                //     3 aliases
    743729426:   "Background",            //     2 aliases
    2016590828:  "Tint1",                 //     2 aliases
    2698480937:  "Tint3",                 //     2 aliases
    2860884101:  "Tint2",                 //     2 aliases
    13187447:    "PatternColor",          //     1 aliases
};

function main() {
    const argv = process.argv.slice(2);

    if (argv[0] === '--lookup') {
        const h = Number(argv[1]) >>> 0;
        console.log(KNOWN[h] !== undefined ? KNOWN[h] : '(unknown hash)');
        return;
    }

    if (!argv.length) {
        console.error('usage: node jenkins.js <string>... | --lookup <hash>');
        process.exit(2);
    }

    for (const s of argv) {
        const h = oneAtATime(s);
        console.log(String(h).padStart(11) + '  ' + JSON.stringify(s) +
            (KNOWN[h] !== undefined ? '   (known: ' + KNOWN[h] + ')' : ''));
    }
}

if (require.main === module) main();

module.exports = { oneAtATime, KNOWN };
