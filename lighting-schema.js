#!/usr/bin/env node
'use strict';

/*
 * lighting-schema.js — turn a ForgeLight sky XML and a per-zone Lighting
 * datasheet into one lighting.json, plus the URP mapping notes in lighting.md.
 *
 * Z2.zone carries no lighting. Its `lights` section is a single uint32 equal to
 * zero, and the trailing section the zone parser leaves alone is 325 decals
 * (Blood_Trail, BulletHole_*), not lights. The authored sun, fog, sky and grade
 * live in two files pulled out of the packs instead:
 *
 *   sky_Z.xml        Assets_034.pack   clock-keyed curves — sun direction and
 *                                      colour, fog, exposure, post, dome
 *   Lighting_Z2.txt  Assets_218.pack   sun-elevation-keyed state blocks —
 *                                      per-state colours, brightnesses, LUTs
 *
 * The two are complementary, not redundant: the XML interpolates on a 24-hour
 * clock, the datasheet switches on the sun's height. Both are emitted.
 *
 * ---------------------------------------------------------------------------
 * Heading is a compass bearing, and the SwapXZ conversion mirrors it
 *
 * The output carries a `unityYaw` next to every raw `heading`, because the
 * ForgeLight-to-Unity axis swap does not leave azimuths alone. Under
 * `unity.x = source.z, unity.z = source.x` a bearing measured clockwise from
 * source-north comes out as `90 - heading` measured clockwise from Unity +Z.
 *
 * That is not asserted from the transform alone — a determinant of -1 says an
 * azimuth must mirror but not where its zero sits. It is checked against the
 * sun's own arc, which has to run east, south, west in that order:
 *
 *   11:00  heading 270.6  ->  179.4 deg   due south, and pitch peaks here (42.0)
 *   ~6:30  heading ~346   ->  ~104 deg    east, a little south — sunrise
 *   ~17:30 heading ~173   ->  ~277 deg    west, a little north — sunset
 *
 * Three independent points, one reading. The competing readings do not survive:
 * taking heading as already-Unity puts sunrise at 346 (very nearly due north),
 * and negating instead of mirroring puts solar noon in the east.
 *
 * A directional light points along its own forward, so the light's yaw is the
 * bearing plus 180 — `unityYaw = 270 - heading`, which is what is written. At
 * solar noon that is ~0: light travelling north, sun in the south. Correct for
 * the northern hemisphere the arc describes.
 * ---------------------------------------------------------------------------
 *
 * Read-only against the source. Writes only to the output directory.
 *
 * Usage: node lighting-schema.js [--sky <file>] [--datasheet <file>] [--out <dir>]
 */

const fs = require('fs');
const path = require('path');
const { dataPath } = require('./paths');

const DEFAULT_SKY = dataPath('lighting', 'sky_Z.xml');
const DEFAULT_DATASHEET = dataPath('lighting', 'Lighting_Z2.txt');
const DEFAULT_OUT = dataPath('schema');

/* The fog Color curve is authored to 255,255,255 across every keyframe, above a
 * comment from the file's own author saying the newer fog implementation reads
 * those channels differently and that they were reset rather than tuned. They
 * are preserved under `colorIgnored` so the file is represented faithfully, and
 * kept out of `fog.curves` so nothing downstream binds a white fog tint by
 * accident. */
const FOG_COLOR_NOTE =
    'Authored 255,255,255 on every keyframe. The file comments that the newer fog ' +
    'implementation interprets these channels completely differently and that they ' +
    'were reset to default rather than tuned. Not a usable fog tint — derive fog ' +
    'colour from sun colour and Haze instead.';

// ---------------------------------------------------------------------------
// Minimal XML reader
//
// Node ships no XML parser and the corpus tools take no dependencies. The sky
// files need only elements, attributes, self-closing tags and comments — there
// is no mixed content, no CDATA and no entity use anywhere in them. Anything
// outside that shape throws rather than being silently skipped.
// ---------------------------------------------------------------------------

function parseXml(text) {
    let i = 0;
    const root = { name: '#root', attrs: {}, children: [] };
    const stack = [root];

    const fail = (msg) => {
        const line = text.slice(0, i).split('\n').length;
        throw new Error(`${msg} at line ${line}`);
    };

    while (i < text.length) {
        const lt = text.indexOf('<', i);
        if (lt === -1) break;
        i = lt;

        if (text.startsWith('<!--', i)) {
            const end = text.indexOf('-->', i);
            if (end === -1) fail('unterminated comment');
            i = end + 3;
            continue;
        }

        if (text.startsWith('<?', i)) {
            const end = text.indexOf('?>', i);
            if (end === -1) fail('unterminated declaration');
            i = end + 2;
            continue;
        }

        const gt = text.indexOf('>', i);
        if (gt === -1) fail('unterminated tag');
        const raw = text.slice(i + 1, gt);
        i = gt + 1;

        if (raw.startsWith('/')) {
            const name = raw.slice(1).trim();
            const open = stack.pop();
            if (!open || open === root) fail(`closing tag </${name}> with nothing open`);
            if (open.name !== name) fail(`</${name}> closes <${open.name}>`);
            continue;
        }

        const selfClosing = raw.endsWith('/');
        const body = selfClosing ? raw.slice(0, -1) : raw;

        const nameMatch = body.match(/^([A-Za-z_][\w.\-]*)/);
        if (!nameMatch) fail(`unreadable tag name in <${body}>`);
        const node = { name: nameMatch[1], attrs: {}, children: [] };

        const attrRe = /([A-Za-z_][\w.\-]*)\s*=\s*"([^"]*)"/g;
        let m;
        while ((m = attrRe.exec(body)) !== null) node.attrs[m[1]] = m[2];

        stack[stack.length - 1].children.push(node);
        if (!selfClosing) stack.push(node);
    }

    if (stack.length !== 1) fail(`${stack.length - 1} unclosed element(s), innermost <${stack[stack.length - 1].name}>`);
    return root;
}

const childrenNamed = (node, name) =>
    node ? node.children.filter(c => c.name.toLowerCase() === name.toLowerCase()) : [];

const childNamed = (node, name) => childrenNamed(node, name)[0] || null;

function findDeep(node, name) {
    if (!node) return null;
    for (const c of node.children) {
        if (c.name.toLowerCase() === name.toLowerCase()) return c;
        const hit = findDeep(c, name);
        if (hit) return hit;
    }
    return null;
}

// ---------------------------------------------------------------------------
// Value readers
// ---------------------------------------------------------------------------

/* "6:00" -> 6, "23:50" -> 23.8333. Every Time attribute in these files is
 * h:mm; anything else is a shape change worth failing on rather than coercing
 * to NaN and writing it out. */
function parseClock(value) {
    const m = String(value).trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) throw new Error(`unreadable Time "${value}" — expected h:mm`);
    const h = Number(m[1]), min = Number(m[2]);
    if (h > 23 || min > 59) throw new Error(`Time "${value}" out of range`);
    return Number((h + min / 60).toFixed(6));
}

const num = (v) => {
    if (v === undefined) return undefined;
    const n = Number(String(v).trim());
    if (!Number.isFinite(n)) throw new Error(`expected a number, got "${v}"`);
    return n;
};

const bool = (v) => v === undefined ? undefined : /^(true|1)$/i.test(String(v).trim());

/* Colours are authored 0-255. Both forms are emitted: the raw bytes so the file
 * is represented as written, and a 0-1 form for direct assignment. No gamma
 * conversion is applied here — whether that 0-1 triple is sRGB or linear is a
 * project setting, and guessing at it in the data file would bake in a
 * brightness error that is very hard to see later. See lighting.md. */
function colorFrom(attrs, keys) {
    const [rk, gk, bk] = keys;
    if (attrs[rk] === undefined) return undefined;
    const r = num(attrs[rk]), g = num(attrs[gk]), b = num(attrs[bk]);
    return {
        rgb255: [r, g, b],
        rgb01: [r, g, b].map(c => Number((c / 255).toFixed(6)))
    };
}

const RGB = ['R', 'G', 'B'];
const RGB_LONG = ['Red', 'Green', 'Blue'];

/* Unity directional-light angles for a ForgeLight heading/pitch pair. See the
 * derivation in the file header. */
function unityAngles(heading, pitch) {
    const wrap = (d) => Number((((d % 360) + 360) % 360).toFixed(4));
    return { unityYaw: wrap(270 - heading), unityPitch: Number(pitch.toFixed(4)) };
}

/**
 * Collects a repeated, Time-keyed element into a curve sorted by time.
 *
 * Every curve in these files is expressed the same way — the same element
 * repeated with a Time attribute and a payload — so one reader covers Bloom,
 * Exposure, Haze, Distribution and the rest. `read` maps one element's
 * attributes to its payload.
 */
function curve(parent, tag, read) {
    const rows = childrenNamed(parent, tag).map(node => {
        const time = node.attrs.Time;
        const out = { time, hours: parseClock(time), ...read(node.attrs, node) };
        return out;
    });
    rows.sort((a, b) => a.hours - b.hours);
    return rows;
}

// ---------------------------------------------------------------------------
// sky_Z.xml
// ---------------------------------------------------------------------------

function parseSky(file) {
    const text = fs.readFileSync(file, 'utf8');
    const root = parseXml(text);
    const sky = childNamed(root, 'Sky') || root;

    const includes = childrenNamed(findDeep(sky, 'Includes') || sky, 'Include')
        .map(n => n.attrs.File)
        .filter(Boolean);

    const transition = childNamed(sky, 'Transition');
    const tod = childNamed(sky, 'TimeOfDay');
    const wind = childNamed(sky, 'Wind');
    const sway = wind ? childNamed(wind, 'Sway') : null;
    const sun = childNamed(sky, 'SunLight');
    const post = childNamed(sky, 'Post');
    const probe = childNamed(sky, 'Probe');
    const dome = childNamed(sky, 'Dome');
    const rain = childNamed(sky, 'Rain');
    const fog = childNamed(sky, 'Fog');

    if (!sun) throw new Error(`${path.basename(file)} has no <SunLight> — not a sky file`);

    const timeOfDay = {};
    if (tod) {
        for (const phase of ['Dawn', 'Day', 'Dusk', 'Night']) {
            const el = childNamed(tod, phase);
            if (el) timeOfDay[phase.toLowerCase()] = {
                startTime: el.attrs.StartTime,
                hours: parseClock(el.attrs.StartTime)
            };
        }
    }

    const out = {
        file: path.basename(file),
        includes,
        transitionTime: transition ? num(transition.attrs.Time) : undefined,
        timeOfDay,

        sun: {
            shadows: bool((childNamed(sun, 'Shadows') || { attrs: {} }).attrs.Enabled),
            direction: curve(sun, 'Direction', a => {
                const heading = num(a.Heading), pitch = num(a.Pitch);
                return { heading, pitch, ...unityAngles(heading, pitch) };
            }),
            color: curve(sun, 'Color', a => ({
                ...colorFrom(a, RGB),
                brightness: num(a.Brightness)
            }))
        },

        post: post ? {
            ambientOcclusion: curve(post, 'AmbientOcclusion', a => ({
                sharpness: num(a.Sharpness), size: num(a.Size), strength: num(a.Strength)
            })),
            bloom: curve(post, 'Bloom', a => ({ strength: num(a.Strength) })),
            haze: curve(post, 'Haze', a => ({ ...colorFrom(a, RGB), strength: num(a.Strength) })),
            exposure: curve(post, 'Exposure', a => ({ whitePoint: num(a.WhitePoint) })),
            film: curve(post, 'Film', a => ({
                midtoneContrast: num(a.MidtoneContrast), localAdaptation: num(a.LocalAdaptation)
            })),
            grain: curve(post, 'Grain', a => ({
                strength: num(a.Strength), toe: num(a.Toe), frameRate: num(a.FrameRate)
            })),
            lensEffects: curve(post, 'LensEffects', a => ({
                vignette: num(a.Vignette), graduatedDensity: num(a.GraduatedDensity)
            })),
            colorGrading: curve(childNamed(post, 'ColorGrading') || { children: [] }, 'Texture',
                a => ({ file: a.File }))
        } : undefined,

        probe: probe ? {
            colorMap: (childNamed(probe, 'ColorMap') || { attrs: {} }).attrs.File,
            normalMap: (childNamed(probe, 'NormalMap') || { attrs: {} }).attrs.File,
            location: (() => {
                const l = childNamed(probe, 'Location');
                return l ? [num(l.attrs.X), num(l.attrs.Y), num(l.attrs.Z)] : undefined;
            })()
        } : undefined,

        dome: dome ? curve(dome, 'Texture', a => ({ file: a.File, evComp: num(a.EvComp) })) : [],

        rain: rain ? curve(rain, 'Intensity', a => ({ value: num(a.Value) })) : [],

        wind: wind ? {
            direction: [num(wind.attrs.X), num(wind.attrs.Y), num(wind.attrs.Z)],
            scale: num(wind.attrs.Scale),
            sway: sway ? {
                spacing: num(sway.attrs.Spacing),
                wavefrontScale: num(sway.attrs.WavefrontScale),
                speed: num(sway.attrs.Speed),
                boil: num(sway.attrs.Boil),
                dir: num(sway.attrs.Dir),
                smoothing: num(sway.attrs.Smoothing),
                strength: num(sway.attrs.Strength)
            } : undefined
        } : undefined,

        fog: fog ? (() => {
            const range = childNamed(fog, 'Range');
            const fade = childNamed(fog, 'FadeRange');
            const turb = childNamed(fog, 'Turbulence');
            const colors = curve(fog, 'Color', a => colorFrom(a, RGB));
            return {
                colorIgnored: { note: FOG_COLOR_NOTE, curve: colors },
                distribution: curve(fog, 'Distribution', a => ({
                    density: num(a.Density), gradient: num(a.Gradient), floor: num(a.Floor),
                    uniform: num(a.Uniform), albedo: num(a.Albedo)
                })),
                range: range ? { near: num(range.attrs.Near), far: num(range.attrs.Far) } : undefined,
                fadeRange: fade ? { near: num(fade.attrs.Near), far: num(fade.attrs.Far) } : undefined,
                turbulence: turb ? {
                    enable: num(turb.attrs.Enable) === 1,
                    scale: num(turb.attrs.Scale), heading: num(turb.attrs.Heading),
                    pitch: num(turb.attrs.Pitch), speed: num(turb.attrs.Speed),
                    boilSpeed: num(turb.attrs.BoilSpeed), densityRange: num(turb.attrs.DensityRange)
                } : undefined
            };
        })() : undefined,

        satellites: childrenNamed(findDeep(sky, 'Satellites') || { children: [] }, 'Satellite')
            .map(sat => {
                const uvs = childNamed(sat, 'UVs');
                const depth = childNamed(sat, 'Depth');
                return {
                    // <Sun/> marks the sun disc; the rest are moon and starfield layers.
                    isSun: childrenNamed(sat, 'Sun').length > 0,
                    texture: (childNamed(sat, 'Texture') || { attrs: {} }).attrs.File,
                    uvs: uvs ? {
                        uOffset: num(uvs.attrs.UOffset), vOffset: num(uvs.attrs.VOffset),
                        uScale: num(uvs.attrs.UScale), vScale: num(uvs.attrs.VScale)
                    } : undefined,
                    depth: depth ? num(depth.attrs.Value) : undefined,
                    orientation: curve(sat, 'Orientation', a => {
                        // Sun and moon carry Heading/Pitch; starfields carry Yaw/Pitch/Roll.
                        if (a.Heading !== undefined) {
                            const heading = num(a.Heading), pitch = num(a.Pitch);
                            return { heading, pitch, ...unityAngles(heading, pitch) };
                        }
                        return { yaw: num(a.Yaw), pitch: num(a.Pitch), roll: num(a.Roll) };
                    }),
                    brightness: curve(sat, 'Brightness', a => ({ value: num(a.Value) })),
                    color: curve(sat, 'Color', a => colorFrom(a, RGB_LONG)),
                    size: curve(sat, 'Size', a => ({ value: num(a.Value) }))
                };
            })
    };

    return out;
}

// ---------------------------------------------------------------------------
// Lighting_Z2.txt
//
// INI-shaped: [Section] headers over Key=Value lines. Three value shapes occur —
// a scalar, a whitespace-separated colour triple, and a filename. Typing them by
// content rather than by key name keeps the reader working on the other zones'
// sheets, whose key sets are not guaranteed to match this one.
// ---------------------------------------------------------------------------

const STATE_SECTIONS = ['Day', 'Dusk', 'Twilight', 'Night', 'FalseDawn', 'Dawn'];

function parseDatasheetValue(raw) {
    const v = raw.trim();

    const parts = v.split(/\s+/);
    if (parts.length === 3 && parts.every(p => /^-?\d+(\.\d+)?$/.test(p))) {
        const rgb = parts.map(Number);
        return { rgb255: rgb, rgb01: rgb.map(c => Number((c / 255).toFixed(6))) };
    }

    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);

    return v;
}

function parseDatasheet(file) {
    const text = fs.readFileSync(file, 'utf8');
    const sections = {};
    let current = null;

    text.split(/\r?\n/).forEach((line, n) => {
        const s = line.trim();
        if (!s || s.startsWith(';') || s.startsWith('#')) return;

        const header = s.match(/^\[(.+)\]$/);
        if (header) { current = header[1]; sections[current] = {}; return; }

        const eq = s.indexOf('=');
        if (eq === -1) throw new Error(`${path.basename(file)}:${n + 1} — no '=' in "${s}"`);
        if (!current) throw new Error(`${path.basename(file)}:${n + 1} — key before any [section]`);

        sections[current][s.slice(0, eq).trim()] = parseDatasheetValue(s.slice(eq + 1));
    });

    const states = {};
    for (const name of STATE_SECTIONS) if (sections[name]) states[name] = sections[name];

    /* The state blocks are meant to be parallel — the same knobs re-tuned per
     * sun elevation. A key present in one and missing from another is worth
     * surfacing rather than leaving for a consumer to trip over. */
    const keySets = Object.values(states).map(s => Object.keys(s).sort().join('\u0000'));
    const uniform = new Set(keySets).size <= 1;

    const unclaimed = Object.keys(sections)
        .filter(k => k !== 'SunAngleTimes' && k !== 'Globals' && !STATE_SECTIONS.includes(k));

    return {
        file: path.basename(file),
        sunAngleTimes: sections.SunAngleTimes || {},
        globals: sections.Globals || {},
        states,
        stateKeysUniform: uniform,
        stateKeyCount: Object.keys(states.Day || {}).length,
        unclaimedSections: unclaimed
    };
}

// ---------------------------------------------------------------------------

function parseArgs(argv) {
    const args = { sky: DEFAULT_SKY, datasheet: DEFAULT_DATASHEET, out: DEFAULT_OUT };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--sky') args.sky = argv[++i];
        else if (argv[i] === '--datasheet') args.datasheet = argv[++i];
        else if (argv[i] === '--out') args.out = argv[++i];
        else throw new Error(`unrecognised argument "${argv[i]}"`);
    }
    return args;
}

function main() {
    const args = parseArgs(process.argv.slice(2));

    for (const f of [args.sky, args.datasheet]) {
        if (!fs.existsSync(f)) {
            console.error(`missing input: ${f}`);
            console.error('Extract it first, e.g.:');
            console.error('  node extract-file.js "$FORGELIGHT_GAME\\Resources\\Assets\\Assets_034.pack" sky_Z.xml --out $FORGELIGHT_DATA\\lighting');
            process.exit(1);
        }
    }

    const sky = parseSky(args.sky);
    const datasheet = parseDatasheet(args.datasheet);

    const out = {
        generated: new Date().toISOString(),
        note: 'Authored lighting for the Z2 zone. Z2.zone itself carries none — its ' +
              'lights section is a zero count. See lighting.md for the URP mapping.',
        sources: [
            { file: sky.file, pack: 'Assets_034.pack' },
            { file: datasheet.file, pack: 'Assets_218.pack' }
        ],
        sky,
        datasheet
    };

    fs.mkdirSync(args.out, { recursive: true });
    const jsonPath = path.join(args.out, 'lighting.json');
    fs.writeFileSync(jsonPath, JSON.stringify(out, null, 2) + '\n');

    const counts = [
        `sun.direction ${sky.sun.direction.length}`,
        `sun.color ${sky.sun.color.length}`,
        `fog.distribution ${sky.fog ? sky.fog.distribution.length : 0}`,
        `dome ${sky.dome.length}`,
        `satellites ${sky.satellites.length}`,
        `states ${Object.keys(datasheet.states).length} x ${datasheet.stateKeyCount} keys`
    ].join(', ');

    console.log(`${jsonPath}`);
    console.log(`  ${counts}`);
    if (!datasheet.stateKeysUniform) console.log('  WARNING: state blocks do not share a key set');
    if (datasheet.unclaimedSections.length)
        console.log(`  WARNING: unclaimed sections: ${datasheet.unclaimedSections.join(', ')}`);
}

main();
