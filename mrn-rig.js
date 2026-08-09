#!/usr/bin/env node
'use strict';

/*
 * mrn-rig.js — the rig section of a Morpheme .mrn, as far as it is decoded.
 *
 * The .mrn is an undocumented serialised memory image and almost none of it is
 * understood. This module records the part that IS: the bone name table, the
 * array that indexes it, and a 129-entry hierarchy sitting immediately before
 * them. Everything here is offsets into ThirdPersonMalePhysicsX64.mrn
 * specifically — nothing walks the container, so another .mrn needs its
 * equivalents located before this will read it.
 *
 * ---------------------------------------------------------------------------
 * The three structures, and how each was found
 *
 * STRING BLOB at 0x1dc22a4. NUL-terminated bone names. Found by scanning for
 * printable runs down to 3 characters — an earlier pass with a 5-character
 * minimum missed 'COG' outright and reported the file as having no readable
 * strings at all, which was wrong and cost a round.
 *
 * NAME OFFSET TABLE at 0x1dc20a0. 129 x uint32, each relative to the blob.
 * Found by searching for a run whose consecutive DIFFERENCES equal the name
 * lengths plus one — a signature invariant to whatever base the offsets use,
 * which matters because the values could have been absolute pointers,
 * section-relative or table-relative. It matches 128 of 129 deltas, and
 * 0x1dc20a0 + 129*4 lands exactly on the blob, so the array butts onto the data
 * it indexes.
 *
 * HIERARCHY at 0x1dc1c60. 129 x int32, -1 for the root. Immediately precedes
 * the offset table. It is a valid rooted tree: one root, acyclic, max depth 13,
 * 70 leaves, and — the part that identifies it — two nodes carrying six
 * children of which five each head a chain of two more. Those are the hands:
 * five fingers of three joints, plus the weapon bone. That shape was recovered
 * independently from skin weights by bone-hierarchy.js before this file was
 * found, which is what makes it a confirmation rather than a hopeful reading.
 *
 * ---------------------------------------------------------------------------
 * RESOLVED: the hierarchy is 131 entries, not 129, and two of them have no name
 *
 * This file previously recorded the orderings as irreconcilable — "the first
 * four entries decode correctly and everything after diverges", with a
 * permutation searched for and not found. There is no permutation. The array is
 * simply LONGER than the name table, and every attempt to read 129 of its 131
 * entries drifts out of alignment as soon as it passes an unnamed node.
 *
 * The length is fixed by the only test that needs no labelling: a parent array
 * in any topological order satisfies arr[i] < i everywhere. That holds for
 * i = 0..130 and breaks immediately at 131, where the value is 131 — a
 * self-reference, and in fact the first word of the next structure. So the
 * hierarchy is 131 nodes. Three counts then have to be reconciled: 131
 * hierarchy nodes, 130 animation channel sets (see mrn-anim.js), 129 names.
 *
 * Which two nodes are unnamed was found by enumeration rather than search.
 * There are only C(131,2) = 8515 ways to choose them, and each choice fixes the
 * whole labelling, because the surviving map from names to nodes must be
 * monotone — the name table and the hierarchy are both in the same
 * parent-before-child order. Scoring every choice against 62 parent facts
 * derived from the names alone (finger chains, limb chains, spine, armour and
 * holster attachment, coat panels) gives a single winner:
 *
 *   UNNAMED NODES ARE 0 AND 3.
 *
 * Node 0 is the true root and its only child is worldRoot. Node 3 is a leaf
 * hanging off trajectory, a sibling of COG. With those two removed, name i maps
 * to node i + 1 for i = 0, and to i + 2 from L_hip onward, and all 62 facts
 * hold: L_kneeArmor under L_knee, L_hipHolster under L_hip, spineLower under
 * COG, both coat panel chains intact, camera under trajectory.
 *
 * The one fact that "failed" was the assumption in it. Scoring said worldRoot's
 * parent is node 0 rather than the root, which is not an error — it is the
 * discovery that a hidden reference root sits above worldRoot.
 *
 * Cross-checked against the animation side, which was derived independently.
 * mrn-anim.js measures anim channel k to be rig bone k-1, over 1494 clips, by
 * which channels ever carry non-constant data. That makes the animation channel
 * order [unnamed, worldRoot, trajectory, COG, ...] — exactly this hierarchy
 * with node 3 deleted. Two derivations that share no evidence agree on the
 * same ordering, and together they identify node 3 as the single node with a
 * skeleton slot and no animation channel.
 *
 * So the labels are safe to use. readRig returns `parents` in hierarchy space
 * (131 entries, the raw array) and `nameParents` in name space (129 entries,
 * -1 for a parent that is one of the unnamed nodes), which is the one to feed
 * to a skinned mesh.
 *
 * Usage:
 *   node mrn-rig.js <file.mrn>                names, hierarchy stats
 *   node mrn-rig.js <file.mrn> --tree         print the hierarchy as a tree
 *   node mrn-rig.js <file.mrn> --json         emit names + parents
 */

const fs = require('fs');

/** Offsets into ThirdPersonMalePhysicsX64.mrn. Not portable to other .mrn files. */
const LAYOUT = {
    hierarchy: 0x1dc1c60,   // 131 x int32, -1 = root
    nameOffsets: 0x1dc20a0, // 129 x uint32, relative to blob
    stringBlob: 0x1dc22a4,

    /* Two counts, not one. The old single boneCount: 129 was right for the name
     * table and wrong for the hierarchy, and reading 129 of the hierarchy's 131
     * entries is what made the two orderings look irreconcilable. They are
     * separate numbers about separate arrays and must stay separate. */
    nameCount: 129,
    hierarchyCount: 131,

    /** Hierarchy nodes with no entry in the name table. See the header. */
    unnamedNodes: [0, 3],
};

function readRig(buf, layout = LAYOUT) {
    const { hierarchy, nameOffsets, stringBlob, nameCount, hierarchyCount, unnamedNodes } = layout;

    const names = [];
    for (let i = 0; i < nameCount; i++) {
        const rel = buf.readUInt32LE(nameOffsets + i * 4);
        let s = stringBlob + rel, e = s;
        while (e < buf.length && buf[e] !== 0) e++;
        names.push(buf.toString('latin1', s, e));
    }

    // Raw hierarchy, in hierarchy space: 131 entries including the unnamed two.
    const parents = [];
    for (let i = 0; i < hierarchyCount; i++) parents.push(buf.readInt32LE(hierarchy + i * 4));

    /* name index -> hierarchy index, and its inverse. Monotone by construction,
     * which is the property that made the unnamed pair recoverable at all: both
     * arrays list parents before children, so the map cannot reorder. */
    const unnamed = new Set(unnamedNodes);
    const nameToNode = new Int32Array(nameCount);
    const nodeToName = new Int32Array(hierarchyCount).fill(-1);
    for (let i = 0, j = 0; i < nameCount; i++, j++) {
        while (unnamed.has(j)) j++;
        nameToNode[i] = j;
        nodeToName[j] = i;
    }

    /* Parents in name space, which is what a skinned mesh wants. -1 covers both
     * the real root and a parent that is one of the unnamed nodes; worldRoot
     * takes it for the second reason, since node 0 sits above it. */
    const nameParents = [];
    for (let i = 0; i < nameCount; i++) {
        const raw = parents[nameToNode[i]];
        nameParents.push(raw < 0 ? -1 : nodeToName[raw]);
    }

    return { names, parents, nameParents, nameToNode, nodeToName, layout };
}

/**
 * Structural facts about the hierarchy, independent of any labelling.
 *
 * These are what a candidate permutation has to reproduce, so they are the
 * useful output while the ordering is unsettled.
 */
function shape(parents) {
    const n = parents.length;
    const kids = new Map();
    for (let i = 0; i < n; i++) {
        if (!kids.has(parents[i])) kids.set(parents[i], []);
        kids.get(parents[i]).push(i);
    }
    const childrenOf = (i) => kids.get(i) || [];

    const roots = [];
    for (let i = 0; i < n; i++) if (parents[i] < 0) roots.push(i);

    let acyclic = true;
    for (let i = 0; i < n; i++) {
        let c = parents[i], g = 0;
        while (c >= 0) { if (c === i) { acyclic = false; break; } c = parents[c]; if (g++ > n) break; }
    }

    const depth = new Array(n).fill(0);
    for (let i = 0; i < n; i++) { let d = 0, c = parents[i]; while (c >= 0 && d < n) { d++; c = parents[c]; } depth[i] = d; }

    /* Simple-chain length below a node: how far you can walk while each step
     * has exactly one child. Fingers are chains of 2; this is what identifies
     * the hands. */
    const chainBelow = (i) => { let d = 0, c = i; while (childrenOf(c).length === 1) { c = childrenOf(c)[0]; d++; } return d; };

    const hands = [];
    for (let i = 0; i < n; i++) {
        const ch = childrenOf(i);
        if (ch.length < 5) continue;
        const fingers = ch.filter(c => chainBelow(c) >= 2).length;
        if (fingers >= 5) hands.push({ node: i, children: ch.length, fingers });
    }

    return {
        roots, acyclic, depth,
        maxDepth: Math.max(...depth),
        leaves: [...Array(n).keys()].filter(i => childrenOf(i).length === 0).length,
        childrenOf, hands,
    };
}

/**
 * The tree's automorphism group, exactly.
 *
 * This is the answer to "how many labellings of the hierarchy are consistent
 * with its structure", and it is a count rather than a search: two labellings
 * satisfying the same structural constraints differ by an automorphism, and for
 * a rooted tree Aut factorises as the product over nodes of m! over each class
 * of isomorphic child subtrees. Classes come from AHU canonical forms, which
 * are exact — no heuristic anywhere in it.
 *
 * The result for the survivor rig is |Aut| = 1.8e27, so structure alone
 * under-determines the labelling by twenty-seven orders of magnitude. The
 * useful part is not the number but the factorisation: the ambiguity is 15
 * independent sibling groups, most of them small, and each one is a separate
 * question that positions can settle. See the note on --aut output.
 */
function automorphisms(parents) {
    const n = parents.length;
    const s = shape(parents);

    const canon = new Array(n).fill(null);
    const byDepth = [...Array(n).keys()].sort((a, b) => s.depth[b] - s.depth[a]);
    for (const i of byDepth) canon[i] = '(' + s.childrenOf(i).map(c => canon[c]).sort().join('') + ')';

    const fact = (k) => { let r = 1n; for (let x = 2n; x <= BigInt(k); x++) r *= x; return r; };

    let total = 1n;
    const groups = [];
    for (let i = 0; i < n; i++) {
        const byForm = new Map();
        for (const c of s.childrenOf(i)) {
            if (!byForm.has(canon[c])) byForm.set(canon[c], []);
            byForm.get(canon[c]).push(c);
        }
        for (const [form, members] of byForm) {
            if (members.length > 1) { total *= fact(members.length); groups.push({ parent: i, members, form }); }
        }
    }
    groups.sort((a, b) => b.members.length - a.members.length);
    return { total, groups, canon };
}

function main() {
    const file = process.argv[2];
    if (!file) {
        console.error('usage: node mrn-rig.js <file.mrn> [--tree] [--json]');
        process.exit(2);
    }

    const buf = fs.readFileSync(file);
    const rig = readRig(buf);
    const s = shape(rig.parents);

    if (process.argv.includes('--json')) {
        console.log(JSON.stringify({ names: rig.names, parents: rig.parents, layout: rig.layout }, null, 1));
        return;
    }

    console.log(`${rig.names.length} bones`);
    console.log(`  hierarchy   0x${LAYOUT.hierarchy.toString(16)}   ${LAYOUT.hierarchyCount} x int32` +
                `   (unnamed nodes ${LAYOUT.unnamedNodes.join(', ')})`);
    console.log(`  offsets     0x${LAYOUT.nameOffsets.toString(16)}   ${LAYOUT.nameCount} x uint32 -> blob`);
    console.log(`  strings     0x${LAYOUT.stringBlob.toString(16)}`);
    console.log(`\n  roots ${s.roots.join(',')}   acyclic ${s.acyclic}   maxDepth ${s.maxDepth}   leaves ${s.leaves}`);
    console.log(`  hands (>=5 children heading chains of >=2): ` +
                s.hands.map(h => `node ${h.node} (${h.children} children, ${h.fingers} fingers)`).join('; '));

    console.log('\nHierarchy indices are NOT name-table indices: the hierarchy has 131 nodes');
    console.log(`and ${LAYOUT.unnamedNodes.length} of them (${LAYOUT.unnamedNodes.join(', ')}) have no name. ` +
                'Name index i is node');
    console.log('nameToNode[i], and nameParents gives the tree in name space — see the header.');

    if (process.argv.includes('--aut')) {
        const a = automorphisms(rig.parents);
        console.log(`\n|Aut(T)| = ${a.total}`);
        console.log('\ninterchangeable sibling groups — structure cannot tell these apart:');
        for (const g of a.groups)
            console.log(`   under node ${String(g.parent).padStart(3)}: ${g.members.length} identical subtrees ` +
                        `{${g.members.join(',')}}`);
        console.log('\nEach group is an independent question. Positions settle them; structure');
        console.log('cannot, and the name-implied constraints do not help because the');
        console.log('constrained fragments ARE the symmetric parts — the five A/B/C finger');
        console.log('chains under each hand are one such group.');
        return;
    }

    if (process.argv.includes('--tree')) {
        console.log('\nhierarchy (unlabelled — node numbers are hierarchy indices):');
        const walk = (i, d) => {
            const ch = s.childrenOf(i);
            console.log('  ' + '  '.repeat(d) + `${i}` + (ch.length ? `  (${ch.length} children)` : ''));
            for (const c of ch) walk(c, d + 1);
        };
        for (const r of s.roots) walk(r, 0);
    } else {
        console.log('\nnames, in name-table order:');
        for (let i = 0; i < rig.names.length; i += 4)
            console.log('  ' + rig.names.slice(i, i + 4).map(n => n.padEnd(24)).join(''));
    }
}

if (require.main === module) main();

module.exports = { readRig, shape, LAYOUT };
