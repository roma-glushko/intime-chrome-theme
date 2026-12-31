#!/usr/bin/env node
/*
 * Measures each theme's tab bar against WCAG 2.x level AA and exits 1 if a required check fails.
 *
 *   node tools/check-contrast.mjs                 both themes
 *   node tools/check-contrast.mjs theme           one of: theme | theme-light
 *   node tools/check-contrast.mjs --strict        also enforce the 3:1 "state" and favicon rules below
 *
 * It reads the manifest colours and the rendered textures and takes the WORST pixel pair, not the gradient's end points,
 * because text can land on any row. Chrome anchors the textures to the top of the window: theme_frame.png is the tab strip
 * (it never shows more than its top 60 rows), theme_toolbar.png is the selected tab (rows ~8-50), the toolbar and the
 * bookmarks bar; this checks all of those rows.
 *
 *   required   text (titles, bookmarks, address bar)       >= 4.5:1   (1.4.3), also while hovered and in an inactive window
 *   required   icons (+ button, tab search, close x, toolbar buttons)   >= 3:1   (1.4.11)
 *   reported   selected tab against the strip     (--strict: >= 3:1)  the selected tab can also be told apart by shape
 *   reported   black / white favicon on the strip (--strict: >= 3:1)  the artwork is the site's, not the theme's
 *
 * Not covered: Incognito windows (Chrome ignores extension themes there and draws its own dark look). The numbers are WCAG
 * relative luminance on sRGB values, like Chrome's own contrast checks.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const THEMES = ['theme', 'theme-light'];

// ---- minimal PNG reader (8-bit RGB/RGBA, not interlaced: what tools/render.mjs produces) -------------------------------------

function readPng(file) {
  const buf = readFileSync(file);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error(`${file}: not a PNG`);
  let pos = 8, width = 0, height = 0, depth = 0, type = 0, interlace = 0;
  const idat = [];
  while (pos < buf.length) {
    const length = buf.readUInt32BE(pos), kind = buf.toString('latin1', pos + 4, pos + 8), data = buf.subarray(pos + 8, pos + 8 + length);
    if (kind === 'IHDR') [width, height, depth, type, interlace] = [data.readUInt32BE(0), data.readUInt32BE(4), data[8], data[9], data[12]];
    else if (kind === 'IDAT') idat.push(data);
    pos += 12 + length;
  }
  const channels = { 2: 3, 6: 4 }[type];
  if (depth !== 8 || !channels || interlace) throw new Error(`${file}: expected 8-bit RGB(A), not interlaced`);
  const raw = inflateSync(Buffer.concat(idat)), stride = width * channels, out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? out[y * stride + x - channels] : 0;
      const up = y ? out[(y - 1) * stride + x] : 0;
      const upLeft = y && x >= channels ? out[(y - 1) * stride + x - channels] : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft, pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      out[y * stride + x] = (line[x] + add) & 255;
    }
  }
  const pixel = (x, y) => {
    const i = y * stride + x * channels;
    if (channels === 4 && out[i + 3] !== 255) throw new Error(`${file}: textures must be opaque`);
    return [out[i], out[i + 1], out[i + 2]];
  };
  return { width, height, pixel };
}

/** The distinct colours in rows y0..y1-1 (gradients plus scan lines are only a few dozen). */
function colorsIn(png, y0, y1) {
  const seen = new Map();
  for (let y = y0; y < Math.min(y1, png.height); y++)
    for (let x = 0; x < png.width; x++) {
      const c = png.pixel(x, y);
      seen.set(c.join(','), c);
    }
  return [...seen.values()];
}

// ---- WCAG 2.x ---------------------------------------------------------------------------------------------------------------

const channel = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const luminance = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (hi + 0.05) / (lo + 0.05); };
const blend = (over, under, alpha) => over.map((v, i) => Math.round(v * alpha + under[i] * (1 - alpha)));

/** Lowest contrast over every pair from two colour sets, and the pair that gives it. */
function worst(setA, setB) {
  let min = Infinity, at = null;
  for (const a of setA) for (const b of setB) { const c = contrast(a, b); if (c < min) { min = c; at = [a, b]; } }
  return { min, at };
}

// ---- the checks -------------------------------------------------------------------------------------------------------------

const BLACK = [0, 0, 0], WHITE = [255, 255, 255];
const STRIP_ROWS = 60;     // Chrome's tallest frame: the strip never shows more of theme_frame.png than this
const TAB_ROWS = 51;       // the selected tab covers rows ~8-50 of theme_toolbar.png; rows 0-50 is the conservative superset
const strict = process.argv.includes('--strict');
let failures = 0;

function checkTheme(dir) {
  const manifest = JSON.parse(readFileSync(join(root, dir, 'manifest.json'), 'utf8'));
  const { colors, tints = {}, images } = manifest.theme;
  const png = (key) => readPng(join(root, dir, images[key]));

  const frame = png('theme_frame'), tabTex = png('theme_tab_background'), toolbar = png('theme_toolbar');
  const strip = [...colorsIn(frame, 0, STRIP_ROWS), ...colorsIn(tabTex, 0, tabTex.height)];
  const selected = colorsIn(toolbar, 0, TAB_ROWS);
  const bar = colorsIn(toolbar, TAB_ROWS - 7, toolbar.height);
  const toolbarColor = colors.toolbar;

  const rows = [];
  const required = (what, need, result) => rows.push({ what, need, got: result.min, enforced: true });
  const reported = (what, need, result) => rows.push({ what, need, got: result.min, enforced: strict });

  required('unselected tab title, +, search, close x', 4.5, worst([colors.tab_background_text], strip));
  required('  ...while hovered (Chrome mixes in 40% toolbar)', 4.5, worst([colors.tab_background_text], strip.map((c) => blend(toolbarColor, c, 0.4))));
  required('  ...in an inactive window', 4.5, worst([colors.tab_background_text_inactive ?? colors.tab_background_text], strip));
  required('selected tab title', 4.5, worst([colors.tab_text], selected));
  required('bookmark text on the toolbar', 4.5, worst([colors.bookmark_text], bar));
  required('toolbar button icons', 3, worst([colors.toolbar_button_icon], [...selected, ...bar]));
  required('address bar text', 4.5, worst([colors.omnibox_text], [colors.omnibox_background]));
  // The tab and the strip are painted side by side at the same window row (Chrome anchors both textures to the window top).
  let sideBySide = Infinity;
  for (let y = 8; y < 42; y++) sideBySide = Math.min(sideBySide, contrast(frame.pixel(0, y), toolbar.pixel(0, y)));
  reported('selected tab vs strip, side by side (rows 8-41)', 3, { min: sideBySide });
  reported('black favicon on the strip', 3, worst([BLACK], strip));
  reported('white favicon on the strip', 3, worst([WHITE], strip));

  // Chrome lightens an inactive window's frame unless the theme neutralises it; then none of the numbers above would apply.
  const tint = tints.frame_inactive;
  const neutral = Array.isArray(tint) && tint.length === 3 && tint.every((v) => v < 0 || v > 1);
  rows.push({ what: 'inactive window keeps the same strip', ok: neutral, note: neutral ? 'tints.frame_inactive is "no change"' : 'set tints.frame_inactive to [-1, -1, -1]' });

  console.log(`\n${dir}  —  ${manifest.name}`);
  for (const row of rows) {
    const ok = row.ok ?? row.got >= row.need;
    const fail = !ok && (row.enforced ?? true);
    if (fail) failures++;
    const label = ok ? 'PASS' : fail ? 'FAIL' : 'note';
    const figure = row.got === undefined ? '' : `${row.got.toFixed(2)}:1`.padStart(8) + `  (${row.enforced ? 'needs' : 'target'} ${row.need}:1)`;
    console.log(`  ${label}  ${row.what.padEnd(48)}${figure}${row.note ? '  ' + row.note : ''}`);
  }
  console.log(`  info  favicons on the selected tab: black ${worst([BLACK], selected).min.toFixed(2)}:1, white ${worst([WHITE], selected).min.toFixed(2)}:1`);
}

const wanted = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
for (const dir of wanted.length ? wanted : THEMES) {
  if (!THEMES.includes(dir)) { console.error(`unknown theme "${dir}"; use one of: ${THEMES.join(', ')}`); process.exit(2); }
  checkTheme(dir);
}
console.log(failures ? `\n${failures} required check(s) failed` : `\nAll required checks passed (WCAG 2.x AA${strict ? ', strict' : ''})`);
process.exit(failures ? 1 : 0);
