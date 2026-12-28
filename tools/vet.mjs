#!/usr/bin/env node
// Makes candidate routes for one run and everything needed to judge them.
//
//   node tools/vet.mjs --lat 41.24 --lon -81.44 --miles 5 --workout easy --date 2026-12-30 --start 09:00 --pace 9:00 \
//     --out /tmp/vet [--shape loop] [--map private.bin.gz] [--prefs prefs.json] [--strava runs.json,more.json] [--count 10] [--finalists 3]
//
// --strava takes saved answers of Strava's list_activities tool. Roads run at least once there count as proven.
// --trail stays on trails as long as it can, for a start that was driven to for its trail.
// --allow-repeats keeps routes that fail only the repeats check, for places with few safe roads. Say so when you recommend one.
// --roads-only leaves out paths, tracks and busy roads, for places where trails on the map do not exist on the ground.
//
// Writes to --out: vet.json, and for each finalist (A, B, C) a GPX file and sheet-A-map.jpg, sheet-A1.jpg and
// so on: the route map, then aerial photos of every flagged spot, crossing and turn. Prints a summary. All of it shows where a run starts: never commit it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { KIND, MILE, SHAPES, isBusy, DEFAULT_SHAPE, WORKOUTS, covers, decodePolyline, edgesNear, findRoutes, metres, toGPX, turnCues } from '../routes/engine.js';
import { checkRoute } from '../routes/checks.js';
import { toRecord } from '../routes/library.js';
import { closuresOn, get, printDay, theDay } from './day.mjs';
import { preferences } from './prefs.mjs';
import { loadPack, packFor } from './packs.mjs';
import { drawRoutes } from './draw.mjs';

// Join each value to its name first, because parseArgs takes a bare negative longitude for another option.
const switches = new Set(process.argv.filter(a => ['--allow-repeats', '--roads-only', '--trail'].includes(a)));
const args = process.argv.slice(2).filter(a => !switches.has(a)).reduce((all, a) => /^--\w+$/.test(all.at(-1)) ? [...all.slice(0, -1), `${all.at(-1)}=${a}`] : [...all, a], []);
const { values: arg } = parseArgs({ args, options: Object.fromEntries(
  ['lat', 'lon', 'miles', 'workout', 'shape', 'date', 'start', 'pace', 'map', 'prefs', 'strava', 'count', 'finalists', 'out'].map(k => [k, { type: 'string' }])) });
const need = k => { if (!arg[k]) { console.error(`Missing --${k}`); process.exit(2); } return arg[k]; };
const lat = +need('lat'), lon = +need('lon'), miles = +need('miles'), out = need('out'), workout = arg.workout || 'easy';
if (!WORKOUTS.includes(workout)) { console.error(`--workout is one of ${WORKOUTS.join(', ')}`); process.exit(2); }
mkdirSync(out, { recursive: true });

// ---------- aerial photos ----------

// The sharpest free state photos: about 6 inches a pixel, 3 in Kentucky. Elsewhere the national set is only good for a rough look.
const PHOTOS = [
  { name: 'D.C.', box: [-77.12, 38.79, -76.90, 39.00], url: 'https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Ortho2025/MapServer/export' },
  { name: 'Maryland', box: [-79.49, 37.88, -75.05, 39.72], url: 'https://mdgeodata.md.gov/imagery/rest/services/SixInch/SixInchImagery2023_2024_2025/MapServer/export' },
  { name: 'Ohio', box: [-84.82, 38.40, -80.52, 41.98], url: 'https://maps.ohio.gov/image/rest/services/osip_most_current/ImageServer/exportImage' },
  { name: 'Pennsylvania', box: [-80.52, 39.72, -74.69, 42.27], url: 'https://imagery.pasda.psu.edu/server/rest/services/PEMAImagery2021_2023/MapServer/export' },
  { name: 'Kentucky', box: [-89.58, 36.49, -81.96, 39.15], url: 'https://kyraster.ky.gov/arcgis/rest/services/ImageServices/Ky_KYAPED_Phase3_3IN_KYSPN/ImageServer/exportImage' },
  { name: 'Virginia', box: [-83.68, 36.54, -75.24, 39.47], url: 'https://vginmaps.vdem.virginia.gov/arcgis/rest/services/VBMP_Imagery/MostRecentImagery_WGS/MapServer/export' },
  { name: 'USGS', box: [-180, 0, 0, 90], url: 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/export' }];
const HALF = 30; // metres from the middle of a photo to its edge

async function photo(at) {
  const dx = HALF / (111320 * Math.cos(at.lat * Math.PI / 180)), dy = HALF / 111000;
  const box = [at.lon - dx, at.lat - dy, at.lon + dx, at.lat + dy];
  for (const p of PHOTOS) {
    if (at.lon < p.box[0] || at.lon > p.box[2] || at.lat < p.box[1] || at.lat > p.box[3]) continue;
    const jpg = await get(`${p.url}?bbox=${box}&bboxSR=4326&imageSR=3857&size=480,480&format=jpg&f=image`);
    if (jpg?.length > 9000 && jpg[0] === 0xff) return { ...at, from: p.name, box, src: 'data:image/jpeg;base64,' + jpg.toString('base64') };
  }
  return { ...at, from: 'no photo', box, src: '' };
}

/**
 * Flagged spots first, then busy crossings and turns, then evenly spaced ones, so that no long stretch goes unseen.
 * Returns the spots and the miles of turns and crossings that did not fit.
 */
function spotsOf(route, check, most = 24) {
  const spots = [], missed = [], near = s => spots.find(o => metres(o.lat, o.lon, s.lat, s.lon) < 25);
  const add = (s, room) => {
    const same = near(s);
    if (same) { if (!same.why.includes(s.why)) same.why += ', ' + s.why; } else if (spots.length < room) spots.push({ ...s }); else return false;
    return true;
  };
  const cues = turnCues(route).filter(c => route.shape !== 'outback' || c.mile <= route.miles / 2 + .05);
  for (const s of check.spots) add(s, most - 4) || missed.push(s.mile);
  for (const c of route.crossings) add({ mile: c.at / MILE, lat: c.lat, lon: c.lon, why: 'busy crossing' }, most - 4) || missed.push(c.at / MILE);
  // Sharp turns onto unnamed ground come first: those are the ones a map gets wrong.
  for (const c of cues.sort((a, b) => / on the /.test(b.text) - / on the /.test(a.text))) add({ mile: c.mile, lat: c.lat, lon: c.lon, why: c.text.toLowerCase().includes('around') ? 'turnaround' : 'turn' }, most - 4) || missed.push(c.mile);
  const half = route.shape === 'outback' ? .5 : 1;
  for (let n = 1; n < 40 && spots.length < most; n += 2) {
    const want = route.miles * half * ((n * .38197) % 1);
    let run = 0, i = 1;
    for (; i < route.points.length - 1 && run < want * MILE; i++) run += metres(route.points[i - 1][0], route.points[i - 1][1], route.points[i][0], route.points[i][1]);
    const s = { mile: want, lat: route.points[i][0], lon: route.points[i][1], why: 'sample' };
    if (spots.every(o => metres(o.lat, o.lon, s.lat, s.lon) > 80)) spots.push(s);
  }
  return { spots: spots.sort((a, b) => a.mile - b.mile), missed: [...new Set(missed.map(m => m.toFixed(2)))].sort((a, b) => a - b) };
}

/** Pages of one route: the map, then the photos twelve at a time, so that no picture is shrunk to nothing. */
function sheets(pack, route, letter, photos) {
  const line = p => route.points.filter(q => Math.abs(q[0] - p.lat) < .002 && Math.abs(q[1] - p.lon) < .002)
    .map(q => `${((q[1] - p.box[0]) / (p.box[2] - p.box[0]) * 300).toFixed(1)},${((p.box[3] - q[0]) / (p.box[3] - p.box[1]) * 300).toFixed(1)}`).join(' ');
  const card = (p, i) => `<figure><div>${p.src ? `<img src="${p.src}">` : ''}<svg width="300" height="300"><polyline points="${line(p)}" fill="none" stroke="#2f7bff" stroke-width="2" stroke-dasharray="3 9"/></svg></div>
    <figcaption><b>${i + 1}</b> mile ${p.mile.toFixed(2)} · ${p.why} · ${p.from}</figcaption></figure>`;
  const page = body => `<!doctype html><meta charset="utf-8"><style>body{margin:12px;width:1236px;font:14px Arial;background:#fff}figure{margin:0;display:inline-block;width:300px;margin:0 9px 9px 0;vertical-align:top}
    figure div{position:relative;height:300px;background:#ddd}img{width:300px;height:300px}figure svg{position:absolute;left:0;top:0}</style>${body}`;
  const out = [page(`${drawRoutes(pack, [route], { width: 1236, height: 760 })}<p>Route ${letter}. The photos are on the next pages.</p>`)];
  for (let i = 0; i < photos.length; i += 12)
    out.push(page(`<p>Route ${letter}. Each photo is ${Math.round(HALF * 2 * 3.28)} ft across, north up. Dots are the route.</p>${photos.slice(i, i + 12).map((p, k) => card(p, i + k)).join('')}`));
  return out;
}

/** Runs in the page: brightens dark photos, such as Ohio's winter ones, up to an ordinary daylight level. */
function brighten() {
  for (const img of document.images) {
    const c = Object.assign(document.createElement('canvas'), { width: 32, height: 32 }), g = c.getContext('2d');
    g.drawImage(img, 0, 0, 32, 32);
    const d = g.getImageData(0, 0, 32, 32).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += .3 * d[i] + .59 * d[i + 1] + .11 * d[i + 2];
    const gain = Math.min(2.2, 125 / (sum / 1024 || 1));
    if (gain > 1.1) img.style.filter = `brightness(${gain.toFixed(2)})`;
  }
}

async function render(pages) {
  let chromium;
  try { ({ chromium } = createRequire(import.meta.url)('playwright')); }
  catch { console.log('No Playwright here, so the sheets are left as HTML.'); return; }
  const browser = await chromium.launch();
  await Promise.all(pages.map(async name => {
    const page = await browser.newPage({ viewport: { width: 1260, height: 900 } });
    await page.goto(`file://${out.startsWith('/') ? out : process.cwd() + '/' + out}/${name}.html`);
    await page.evaluate(brighten);
    await page.screenshot({ path: `${out}/${name}.jpg`, type: 'jpeg', quality: 80, fullPage: true });
  }));
  await browser.close();
}

// ---------- run ----------

const pack = arg.map ? loadPack(arg.map) : packFor(lat, lon);
if (!covers(pack, lat, lon)) { console.error('That map does not cover this start.'); process.exit(2); }
const rules = preferences(pack, arg.prefs, arg.strava), day = await theDay({ lat, lon, miles, date: arg.date, start: arg.start, pace: arg.pace });
if (switches.has('--roads-only')) for (let e = 0; e < pack.edges; e++) if (pack.kind[e] <= KIND.TRACK && pack.kind[e] !== KIND.SIDEWALK && pack.kind[e] !== KIND.CROSSWALK || isBusy(pack.kind[e], pack.flags[e])) rules.avoid.add(e);
for (const e of edgesNear(pack, day.long.map(c => decodePolyline(c.line)), 15)) rules.avoid.add(e);
const passes = r => checkRoute(r, options).checks.every(c => c.pass || c.name === 'Repeats' && switches.has('--allow-repeats'));
const options = { avoid: rules.avoid, finish: day.finish, sunset: day.sunset };
const wanted = arg.shape || DEFAULT_SHAPE[workout], finalists = +(arg.finalists || 3);
let routes = [], tried = [];
for (const shape of [wanted, ...Object.keys(SHAPES).filter(s => s !== wanted)]) {
  if (routes.length >= finalists) break;
  tried.push(shape);
  routes.push(...findRoutes(pack, { lat, lon, miles, workout, shape, count: +(arg.count || 10), ...rules, trail: switches.has('--trail'), accept: passes }));
}

printDay(day, arg.date);
if (!routes.length) { console.log(`No route passed the checks from here (tried ${tried.join(', ')}). Try another start.`); process.exit(1); }

const results = [];
for (const [i, r] of routes.entries()) {
  const letter = String.fromCharCode(65 + i), check = checkRoute(r, options), feet = Math.round(r.climbFt);
  const streets = [...new Set(r.parts.filter(p => p.length > 150).map(p => p.name).filter(Boolean))];
  const closures = closuresOn(day, r.points);
  results.push({ letter, shape: r.shape, miles: r.miles, climbFt: feet, repeat: r.repeat, crossings: r.crossings.length, known: r.share.known, streets, checks: check.checks, look: check.look, closures, record: toRecord(r, check) });
  if (i >= finalists) continue;
  console.log(`\n${letter}  ${SHAPES[r.shape]}, ${r.miles.toFixed(2)} mi, ${feet} ft climb, ${Math.round(r.repeat * 100)}% repeated, ${r.crossings.length} busy crossings, ${Math.round(r.share.known * 100)}% run before`);
  console.log(`   ${streets.slice(0, 12).join(', ')}`);
  for (const c of check.checks) if (!c.pass) console.log(`   ALLOWED: ${c.name}, ${c.detail}`);
  for (const l of [...check.look, ...closures.map(c => 'CLOSURE: ' + c)]) console.log(`   LOOK: ${l}`);
}
writeFileSync(`${out}/vet.json`, JSON.stringify({ lat, lon, miles, workout, date: arg.date, start: arg.start, weather: day.hours, alerts: day.alerts, missing: day.missing, routes: results }));
const pages = (await Promise.all(routes.slice(0, finalists).map(async (r, i) => {
  const { letter } = results[i], { spots, missed } = spotsOf(r, checkRoute(r, options));
  writeFileSync(`${out}/${letter}.gpx`, toGPX(r.points, `${miles} mi ${workout} ${letter}`, turnCues(r)));
  results[i].noPhoto = missed;
  return sheets(pack, r, letter, await Promise.all(spots.map(photo))).map((html, n) => {
    const name = `sheet-${letter}${n || '-map'}`;
    writeFileSync(`${out}/${name}.html`, html);
    return name;
  });
}))).flat();
for (const r of results) if (r.noPhoto?.length) console.log(`${r.letter}: no photo of the turns and crossings at mile ${r.noPhoto.join(', ')}`);
await render(pages);
console.log(`\n${routes.length} passed (${tried.join(', ')}). Look at ${pages.map(p => `${out}/${p}.jpg`).join(', ')}`);
