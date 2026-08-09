#!/usr/bin/env node
'use strict';

/*
 * analyse-textures.js — what is in each channel of a ForgeLight texture?
 *
 * The pipeline binds base colour, normal and specular and treats the rest as
 * decoration, on the strength of filename suffixes and one measurement of the
 * normal maps. That is thinner evidence than it looks: a suffix is a naming
 * convention, and _DS already turned out to mean Detail Select rather than
 * Diffuse+Specular. This measures the channels instead.
 *
 * ---------------------------------------------------------------------------
 * GROUPED BY SEMANTIC, NOT BY SUFFIX
 *
 * The .adr binds each texture with a Jenkins hash of its semantic name, and
 * that is the only thing that says what the engine does with the file. So the
 * grouping here is by semanticHash where one exists, with the suffix carried
 * alongside as a cross-check rather than used as the key. Where the two
 * disagree, the disagreement is the finding.
 *
 * ---------------------------------------------------------------------------
 * WHAT IS MEASURED, AND WHY EACH TEST
 *
 * Per channel: mean, standard deviation, min/max, the fraction of pixels at the
 * extremes, and the count of distinct values. Those four together separate the
 * cases that matter:
 *
 *   constant           sd 0, one distinct value. Carries nothing. An alpha of a
 *                      flat 255 is an unused channel, not an opaque mask.
 *   two-valued         two distinct values, usually 0 and 255. A binary mask.
 *   smooth mid-grey    mean near 128 with moderate sd and many distinct values.
 *                      What a signed component looks like — a normal's X or Y.
 *   photographic       wide spread, high distinct count, high local variation.
 *                      Albedo or AO.
 *   flat with edges    few distinct values but many pixels, low local variation
 *                      and sharp boundaries. A gloss or material-select mask.
 *
 * LOCAL VARIATION is what separates the last two, and it is the reason this
 * does more than a histogram. Mean absolute difference between horizontally
 * adjacent pixels distinguishes a photograph (high) from a region map painted in
 * flat values (near zero except at boundaries), where the global histogram of
 * the two can look similar.
 *
 * NORMAL MAP FITS. Three readings are scored on every texture, each as the
 * fraction of pixels whose implied vector is within tolerance of unit length:
 *
 *   dxt5nm    x from ALPHA, y from GREEN, z reconstructed. The DXT5 swizzle.
 *   rgb       x from RED, y from GREEN, z from BLUE, the conventional layout.
 *   bc5       x from RED, y from GREEN, z reconstructed. Two-channel.
 *
 * A texture that is not a normal map scores low on all three, so the test
 * doubles as a classifier. It is applied to every group, not only to the ones
 * named Bump, because the point is to find out which channels hold a normal
 * rather than to confirm where we already think one is.
 *
 * Z RECONSTRUCTION is checked separately and directly: for the winning reading,
 * sqrt(1 - x^2 - y^2) is compared against whatever the file's own third channel
 * holds. If they agree the third channel is redundant; if the file has no third
 * channel the reconstruction is the only route and the unit-length fit is what
 * says it is sound.
 *
 * Usage:
 *   node analyse-textures.js [--per-group 10] [--out <dir>] [--groups A,B]
 *   node analyse-textures.js --list-groups
 */

const fs = require('fs');
const path = require('path');
const { Assets, parseAdr } = require('./resolve-asset.js');
const { ddsToRgba, encodePng } = require('./dds2png.js');
const { KNOWN } = require('./jenkins.js');
const { dataPath } = require('./paths');

const DEFAULT_MANIFEST = dataPath('manifest.json');

/* Unit-length tolerance for the normal fits. 0.1 is wide enough to absorb DXT
 * block error on a real normal map and far too narrow for an arbitrary image;
 * the separation observed is 0.9+ against under 0.2, so the exact threshold is
 * not what the conclusion rests on. */
const UNIT_TOLERANCE = 0.1;

/* Analysis is on at most this many pixels per texture, sampled on a regular
 * stride. A 2048x2048 texture is 4.2M pixels and the statistics converge long
 * before that; the stride keeps a 10-texture group under a second. */
const MAX_SAMPLES = 200000;

function suffixOf(name) {
    const stem = path.basename(name, path.extname(name));
    const m = /_([A-Za-z]{1,4})$/.exec(stem);
    return m ? `_${m[1].toUpperCase()}` : '(none)';
}

function channelStats(pixels, channel) {
    const n = pixels.length / 4;
    let sum = 0, sumSq = 0, min = 255, max = 0;
    const seen = new Uint8Array(256);

    for (let i = 0; i < n; i++) {
        const v = pixels[i * 4 + channel];
        sum += v; sumSq += v * v;
        if (v < min) min = v;
        if (v > max) max = v;
        seen[v] = 1;
    }

    const mean = sum / n;
    const variance = Math.max(0, sumSq / n - mean * mean);
    let distinct = 0;
    for (let v = 0; v < 256; v++) if (seen[v]) distinct++;

    let atZero = 0, atMax = 0;
    for (let i = 0; i < n; i++) {
        const v = pixels[i * 4 + channel];
        if (v === 0) atZero++;
        if (v === 255) atMax++;
    }

    return { mean, sd: Math.sqrt(variance), min, max, distinct, atZero: atZero / n, atMax: atMax / n };
}

/** Mean |difference| between horizontally adjacent pixels — the texture's own roughness. */
function localVariation(rgba, width, height, channel) {
    let sum = 0, count = 0;
    const step = Math.max(1, Math.floor((width * height) / MAX_SAMPLES));

    for (let y = 0; y < height; y++) {
        for (let x = 0; x + 1 < width; x += step) {
            const a = (y * width + x) * 4 + channel;
            sum += Math.abs(rgba[a] - rgba[a + 4]);
            count++;
        }
    }
    return count ? sum / count : 0;
}

function correlation(pixels, c1, c2) {
    const n = pixels.length / 4;
    let s1 = 0, s2 = 0, s11 = 0, s22 = 0, s12 = 0;
    for (let i = 0; i < n; i++) {
        const a = pixels[i * 4 + c1], b = pixels[i * 4 + c2];
        s1 += a; s2 += b; s11 += a * a; s22 += b * b; s12 += a * b;
    }
    const cov = s12 / n - (s1 / n) * (s2 / n);
    const v1 = s11 / n - (s1 / n) ** 2;
    const v2 = s22 / n - (s2 / n) ** 2;
    return v1 > 0 && v2 > 0 ? cov / Math.sqrt(v1 * v2) : 0;
}

/**
 * How well a (xChannel, yChannel) reading behaves as a unit normal.
 *
 * Reported as the fraction within tolerance AND the mean residual, because they
 * fail differently: a low fraction with a small residual is a near-miss from
 * compression, and a low fraction with a large residual is not a normal map.
 */
function normalFit(pixels, xChannel, yChannel, zChannel) {
    const n = pixels.length / 4;
    let within = 0, residual = 0;

    for (let i = 0; i < n; i++) {
        const x = (pixels[i * 4 + xChannel] / 255) * 2 - 1;
        const y = (pixels[i * 4 + yChannel] / 255) * 2 - 1;
        const z = (pixels[i * 4 + zChannel] / 255) * 2 - 1;
        const r = Math.sqrt(x * x + y * y + z * z);
        if (Math.abs(r - 1) < UNIT_TOLERANCE) within++;
        residual += Math.abs(r - 1);
    }
    return { within: within / n, residual: residual / n };
}

/*
 * A two-channel reading cannot be scored the way a three-channel one is, and
 * pretending otherwise produces nonsense. With x and y taken from two channels
 * and z RECONSTRUCTED as sqrt(1 - x^2 - y^2), the resulting vector is unit by
 * construction — the unit-length test is vacuous and returns ~100% for any
 * image whose two channels happen to sit inside the disc. Scored that way a
 * dark albedo passes at 96.7%, which is how a two-channel test flatters
 * everything it is shown.
 *
 * What is NOT vacuous is whether the reconstruction is defined at all, and how
 * the pair is distributed:
 *
 *   outside     x^2 + y^2 > 1 makes z imaginary. A real two-channel normal map
 *               has essentially none of these; an arbitrary image has plenty
 *               wherever both channels are far from mid-grey.
 *   meanRadius  mean sqrt(x^2+y^2). A tangent-space normal map is dominated by
 *               near-flat normals, so this sits low — 0.1 to 0.3. An image
 *               whose channels are unrelated to a direction spreads much wider.
 *   centre      mean of x and mean of y. A signed component is centred on zero,
 *               i.e. a raw channel mean near 128. Albedo is not.
 */
function discFit(pixels, xChannel, yChannel) {
    const n = pixels.length / 4;
    let outside = 0, radius = 0, sx = 0, sy = 0;

    for (let i = 0; i < n; i++) {
        const x = (pixels[i * 4 + xChannel] / 255) * 2 - 1;
        const y = (pixels[i * 4 + yChannel] / 255) * 2 - 1;
        const r2 = x * x + y * y;
        if (r2 > 1) outside++;
        radius += Math.sqrt(r2);
        sx += x; sy += y;
    }
    return { outside: outside / n, meanRadius: radius / n, cx: sx / n, cy: sy / n };
}

/** Mean |a - b| between two channels — is one a copy of the other? */
function channelDelta(pixels, c1, c2) {
    const n = pixels.length / 4;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += Math.abs(pixels[i * 4 + c1] - pixels[i * 4 + c2]);
    return sum / n;
}

function classify(stats, variation) {
    if (stats.distinct <= 1) return 'constant — carries nothing';
    if (stats.distinct <= 3) return 'binary/near-binary mask';
    if (stats.sd < 6) return 'near-constant';
    if (stats.mean > 100 && stats.mean < 155 && stats.sd > 15 && stats.distinct > 100 && variation < 12) {
        return 'smooth mid-grey — signed component (normal X/Y)';
    }
    if (variation > 14 && stats.distinct > 150) return 'photographic — albedo/AO';
    if (variation < 5 && stats.distinct < 120) return 'flat with sharp boundaries — gloss/material mask';
    if (variation < 9) return 'smooth, low detail — gradient or mask';
    return 'detailed, non-photographic';
}

/** One channel written out as a greyscale-in-RGBA PNG so it can be eyeballed. */
function channelPng(rgba, width, height, channel) {
    const out = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        const v = rgba[i * 4 + channel];
        out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255;
    }
    return encodePng(out, width, height);
}

/** Regular-stride subsample, so statistics do not cost 4M pixels per texture. */
function subsample(rgba, width, height) {
    const total = width * height;
    if (total <= MAX_SAMPLES) return rgba;

    const step = Math.ceil(total / MAX_SAMPLES);
    const count = Math.floor(total / step);
    const out = Buffer.alloc(count * 4);
    for (let i = 0; i < count; i++) rgba.copy(out, i * 4, i * step * 4, i * step * 4 + 4);
    return out;
}

function buildSemanticIndex(assets) {
    const index = new Map();   // texture (lower) -> Map(semanticHash -> count)
    const adrs = assets.names('.adr');

    for (const name of adrs) {
        let adr;
        try { adr = parseAdr(assets.read(name).toString('utf8')); } catch { continue; }
        for (const alias of adr.aliases) {
            const key = alias.textureName.toLowerCase();
            if (!index.has(key)) index.set(key, new Map());
            const m = index.get(key);
            m.set(alias.semanticHash, (m.get(alias.semanticHash) || 0) + 1);
        }
    }
    return index;
}

function main() {
    const argv = process.argv.slice(2);
    const arg = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
    const perGroup = Number(arg('--per-group', '10'));
    const outDir = arg('--out', null);
    const only = arg('--groups', null);
    const listOnly = argv.includes('--list-groups');

    const assets = new Assets(arg('--manifest', DEFAULT_MANIFEST));

    process.stderr.write('indexing .adr texture semantics...\n');
    const semantics = buildSemanticIndex(assets);

    /*
     * Group key: the semantic name where the hash resolves, the hash where it
     * does not, and the suffix for textures no .adr binds at all. A texture
     * bound under two different semantics is counted under both — that is legal
     * and it is exactly what a slot- or suffix-based reading cannot express.
     */
    const groups = new Map();
    for (const name of assets.names('.dds')) {
        const bound = semantics.get(name.toLowerCase());
        const suffix = suffixOf(name);

        const keys = [];
        if (bound) {
            for (const hash of bound.keys()) {
                if (hash === null) keys.push(`(no semanticHash) ${suffix}`);
                else keys.push(KNOWN[hash] !== undefined ? KNOWN[hash] : `hash ${hash}`);
            }
        } else {
            keys.push(`(unbound) ${suffix}`);
        }

        for (const key of keys) {
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push({ name, suffix });
        }
    }

    const wanted = only ? new Set(only.split(',')) : null;
    const ordered = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);

    if (listOnly) {
        console.log(`${ordered.length} groups over ${assets.names('.dds').length} textures\n`);
        for (const [key, files] of ordered) {
            const bySuffix = new Map();
            for (const f of files) bySuffix.set(f.suffix, (bySuffix.get(f.suffix) || 0) + 1);
            const spread = [...bySuffix.entries()].sort((a, b) => b[1] - a[1])
                .slice(0, 5).map(([s, n]) => `${s} ${n}`).join(', ');
            console.log(`${String(files.length).padStart(5)}  ${key.padEnd(28)}  ${spread}`);
        }
        assets.close();
        return;
    }

    if (outDir) fs.mkdirSync(outDir, { recursive: true });

    for (const [key, files] of ordered) {
        if (wanted && !wanted.has(key)) continue;
        if (files.length < 3) continue;

        /* Evenly spaced through the group rather than the first N, so a run of
         * files from one asset cannot stand in for the whole semantic. */
        const stride = Math.max(1, Math.floor(files.length / perGroup));
        const sample = [];
        for (let i = 0; i < files.length && sample.length < perGroup; i += stride) sample.push(files[i]);

        const agg = {
            channels: [[], [], [], []],
            variation: [[], [], [], []],
            fits: { rgb: [], agOutside: [], agRadius: [], rgOutside: [], rgRadius: [] },
            deltas: { rg: [], ra: [] },
            formats: new Map(), undecodable: new Map(), corr: { rg: [], rb: [], ra: [] },
            classes: [new Map(), new Map(), new Map(), new Map()],
        };

        const rows = [];
        for (const file of sample) {
            let img;
            /*
             * A decode failure is data, not noise. dds2png.js implements only
             * the formats the Z2 survey found and throws by name on anything
             * else, so "is this group BC5?" is answered by whether it throws
             * 'unsupported compressed format ATI2' — not by a fit score on an
             * image that never decoded.
             */
            try { img = ddsToRgba(assets.read(file.name)); }
            catch (err) {
                agg.undecodable.set(err.message, (agg.undecodable.get(err.message) || 0) + 1);
                continue;
            }

            const { rgba, width, height, format } = img;
            agg.formats.set(format, (agg.formats.get(format) || 0) + 1);

            const sampled = subsample(rgba, width, height);
            const st = [0, 1, 2, 3].map((c) => channelStats(sampled, c));
            const lv = [0, 1, 2, 3].map((c) => localVariation(rgba, width, height, c));
            for (let c = 0; c < 4; c++) {
                agg.channels[c].push(st[c]);
                agg.variation[c].push(lv[c]);
                const cls = classify(st[c], lv[c]);
                agg.classes[c].set(cls, (agg.classes[c].get(cls) || 0) + 1);
            }

            const fits = {
                rgb: normalFit(sampled, 0, 1, 2),
                ag: discFit(sampled, 3, 1),   // DXT5nm: x from alpha, y from green
                rg: discFit(sampled, 0, 1),   // BC5-style: x from red, y from green
            };
            agg.fits.rgb.push(fits.rgb.within);
            agg.fits.agOutside.push(fits.ag.outside);
            agg.fits.agRadius.push(fits.ag.meanRadius);
            agg.fits.rgOutside.push(fits.rg.outside);
            agg.fits.rgRadius.push(fits.rg.meanRadius);

            agg.corr.rg.push(correlation(sampled, 0, 1));
            agg.corr.rb.push(correlation(sampled, 0, 2));
            agg.corr.ra.push(correlation(sampled, 0, 3));
            agg.deltas.rg.push(channelDelta(sampled, 0, 1));
            agg.deltas.ra.push(channelDelta(sampled, 3, 1));

            rows.push({ file: file.name, suffix: file.suffix, width, height, format, st, lv, fits });

            if (outDir) {
                const stem = path.basename(file.name, path.extname(file.name));
                const dir = path.join(outDir, key.replace(/[^\w.-]+/g, '_'));
                fs.mkdirSync(dir, { recursive: true });
                for (const [c, label] of [[0, 'R'], [1, 'G'], [2, 'B'], [3, 'A']]) {
                    fs.writeFileSync(path.join(dir, `${stem}.${label}.png`), channelPng(rgba, width, height, c));
                }
            }
        }

        if (rows.length === 0) {
            if (agg.undecodable.size) {
                console.log(`\n${key}: none of ${sample.length} sampled textures decoded — ` +
                    [...agg.undecodable.entries()].map(([m, n]) => `${m} (x${n})`).join('; '));
            }
            continue;
        }

        const med = (a) => { const s = [...a].filter((v) => v !== null).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
        const fmtGroup = [...agg.formats.entries()].sort((a, b) => b[1] - a[1]).map(([f, n]) => `${f} x${n}`).join(', ');

        console.log(`\n${'='.repeat(78)}`);
        console.log(`${key}   —  ${files.length} textures in corpus, ${rows.length} sampled   [${fmtGroup}]`);
        console.log('='.repeat(78));

        /*
         * Median AND range, because a median taken over each statistic
         * independently is not a description of any texture in the group. An
         * earlier run printed "mean 12.4, distinct 1, at0 100%" for the same
         * channel — three numbers from three different files, describing
         * nothing. The range is what shows a group is not homogeneous.
         */
        const span = (a) => {
            const s = [...a].filter((v) => v !== null).sort((x, y) => x - y);
            return s.length ? { med: s[Math.floor(s.length / 2)], lo: s[0], hi: s[s.length - 1] } : null;
        };
        const pair = (v, digits = 1) => v ? `${v.med.toFixed(digits)} [${v.lo.toFixed(digits)}..${v.hi.toFixed(digits)}]` : '-';

        for (const [c, label] of [[0, 'R'], [1, 'G'], [2, 'B'], [3, 'A']]) {
            const mean = span(agg.channels[c].map((s) => s.mean));
            const sd = span(agg.channels[c].map((s) => s.sd));
            const distinct = span(agg.channels[c].map((s) => s.distinct));
            const lv = span(agg.variation[c]);
            const constant = agg.channels[c].filter((s) => s.distinct <= 1).length;
            const top = [...agg.classes[c].entries()].sort((a, b) => b[1] - a[1])[0];

            console.log(`  ${label}  mean ${pair(mean).padEnd(22)} sd ${pair(sd).padEnd(20)} ` +
                        `distinct ${pair(distinct, 0).padEnd(16)} localvar ${pair(lv).padEnd(18)} ` +
                        `constant in ${constant}/${rows.length}`);
            console.log(`     -> ${top ? top[0] : ''} (${top ? top[1] : 0}/${rows.length})`);
        }

        console.log(`  three-channel unit fit  x=R y=G z=B : ${(med(agg.fits.rgb) * 100).toFixed(1)}% of pixels`);
        console.log(`  two-channel readings (z = sqrt(1 - x^2 - y^2); unit length is automatic, so what is`);
        console.log(`  measured is whether z is REAL and whether the pair behaves like a tangent-space normal):`);
        console.log(`     x=A y=G (DXT5nm)   ${(med(agg.fits.agOutside) * 100).toFixed(2)}% of pixels outside the unit disc, mean radius ${med(agg.fits.agRadius).toFixed(3)}`);
        console.log(`     x=R y=G (BC5)      ${(med(agg.fits.rgOutside) * 100).toFixed(2)}% of pixels outside the unit disc, mean radius ${med(agg.fits.rgRadius).toFixed(3)}`);
        console.log(`  channel correlation:  R-G ${med(agg.corr.rg).toFixed(3)}   R-B ${med(agg.corr.rb).toFixed(3)}   R-A ${med(agg.corr.ra).toFixed(3)}`);
        console.log(`  mean |R-G| ${med(agg.deltas.rg).toFixed(2)}   mean |A-G| ${med(agg.deltas.ra).toFixed(2)}`);

        const suffixes = new Map();
        for (const r of rows) suffixes.set(r.suffix, (suffixes.get(r.suffix) || 0) + 1);
        console.log(`  suffixes sampled: ${[...suffixes.entries()].sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} x${n}`).join(', ')}`);
        if (agg.undecodable.size) {
            console.log(`  UNDECODABLE: ${[...agg.undecodable.entries()].map(([m, n]) => `${m} (x${n})`).join('; ')}`);
        }
    }

    assets.close();
}

if (require.main === module) main();

module.exports = { channelStats, localVariation, normalFit, classify, suffixOf };
