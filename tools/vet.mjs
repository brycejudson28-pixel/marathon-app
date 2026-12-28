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
// Writes to --out: vet.json, and for each finalist (A, B, C) a GPX file and sheet-A.jpg, which holds the route map
// and aerial photos of every flagged spot. Prints a summary. All of it shows where a run starts: never commit it.
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { KIND, MILE, SHAPES, isBusy, DEFAULT_SHAPE, WORKOUTS, covers, decodePolyline, edgesNear, findRoutes, metres, toGPX, turnCues } from '../routes/engine.js';
import { checkRoute, sunset } from '../routes/checks.js';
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

// curl follows this machine's proxy settings; Node's own fetch does not always.
const get = (url, seconds = 25) => new Promise(done =>
  execFile('curl', ['-sfL', '-m', String(seconds), '-A', 'route-vetting', url], { encoding: 'buffer', maxBuffer: 5e7 }, (err, body) => done(err ? null : body)));
const getJSON = async url => { try { return JSON.parse(await get(url)); } catch { return null; } };

// ---------- preferences ----------

/** Every run line in a saved Strava answer, however deep it is wrapped. Other sports do not prove a road is good to run. */
function polylines(o) {
  if (typeof o === 'string') { if (!/^\s*[[{]/.test(o)) return []; try { return polylines(JSON.parse(o)); } catch { return []; } }
  if (!o || typeof o !== 'object') return [];
  if (Array.isArray(o)) return o.flatMap(polylines);
  if (o.sport_type && !/run/i.test(o.sport_type)) return [];
  return Object.entries(o).flatMap(([k, v]) => /polyline$/.test(k) && typeof v === 'string' ? v.length > 20 ? [v] : [] : polylines(v));
}

/**
 * prefs.json: { roads: [{ rule: 'like' | 'avoid', name, near: [lat, lon], within: miles, line, why, source, date }], known: [line, ...] }
 * A rule covers roads whose name contains `name` within so many miles of `near`, or the ground along `line` (an encoded polyline).
 */
function preferences(pack, file, strava) {
  const rules = { liked: new Set(), avoid: new Set(), known: new Set() };
  if (strava) {
    const lines = strava.split(',').flatMap(f => polylines(JSON.parse(readFileSync(f, 'utf8'))));
    rules.known = edgesNear(pack, lines.map(decodePolyline));
    console.log(`${lines.length} past runs read, ${(([...rules.known].reduce((sum, e) => sum + pack.cm[e], 0)) / 100 / MILE).toFixed(0)} miles of this map already run`);
  }
  if (!file) return rules;
  const prefs = JSON.parse(readFileSync(file, 'utf8'));
  if (prefs.known?.length) for (const e of edgesNear(pack, prefs.known.map(l => decodePolyline(l)))) rules.known.add(e);
  for (const r of prefs.roads || []) {
    const set = { like: rules.liked, avoid: rules.avoid }[r.rule];
    if (!set || !(r.line || r.name && r.near)) throw new Error(`Rule needs like or avoid, and a line or a name with near: ${JSON.stringify(r)}`);
    if (r.line) { for (const e of edgesNear(pack, [decodePolyline(r.line)])) set.add(e); continue; }
    const wanted = r.name.toLowerCase(), names = new Set(pack.names.flatMap((n, i) => n.toLowerCase().includes(wanted) ? [i] : []));
    for (let e = 0; e < pack.edges; e++) if (names.has(pack.name[e])) {
      const i = pack.start[e];
      if (metres(r.near[0], r.near[1], (pack.y[i] + pack.base[1]) / 1e6, (pack.x[i] + pack.base[0]) / 1e6) < (r.within || 5) * MILE) set.add(e);
    }
  }
  return rules;
}

// ---------- the day ----------

const offset = zone => { const s = new Date(`${arg.date}T12:00:00Z`).toLocaleString('en-US', { timeZone: zone, timeZoneName: 'longOffset' }); return s.match(/GMT([+-]\d\d:\d\d)?/)[1] || 'Z'; };

async function theDay() {
  const day = { alerts: [], hours: [], closures: null, zone: 'America/New_York', missing: [] };
  const [point, alerts] = await Promise.all([getJSON(`https://api.weather.gov/points/${lat.toFixed(3)},${lon.toFixed(3)}`),
    getJSON(`https://api.weather.gov/alerts/active?point=${lat.toFixed(3)},${lon.toFixed(3)}`)]);
  if (point) day.zone = point.properties.timeZone;
  if (arg.date && arg.start) {
    const pace = (arg.pace || '9:00').split(':'), minutes = miles * (+pace[0] + +pace[1] / 60);
    day.begin = new Date(`${arg.date}T${arg.start}:00${offset(day.zone)}`);
    day.finish = new Date(+day.begin + minutes * 6e4);
    day.sunset = sunset(arg.date, lat, lon);
  }
  const hourly = point && await getJSON(point.properties.forecastHourly);
  if (hourly && day.begin) for (const h of hourly.properties.periods) if (new Date(h.endTime) > day.begin && new Date(h.startTime) < day.finish)
    day.hours.push(`${h.temperature}°F, wind ${h.windSpeed} ${h.windDirection}, ${h.probabilityOfPrecipitation?.value ?? 0}% rain or snow, ${h.shortForecast}`);
  if (!day.hours.length) day.missing.push('forecast');
  if (alerts) day.alerts = alerts.features.map(f => `${f.properties.event} until ${f.properties.ends || f.properties.expires}`); else day.missing.push('weather alerts');
  if (lat > 37.9 && lat < 39.73 && lon > -79.5 && lon < -75) {
    const got = await getJSON('https://chartexp1.sha.maryland.gov/CHARTExportClientService/getActiveClosureMapDataJSON.do');
    if (got) day.closures = got.data || []; else day.missing.push('Maryland road closures');
  }
  return day;
}

// ---------- aerial photos ----------

// The sharpest free state photos: about 6 inches a pixel, 3 in Kentucky. Elsewhere the national set is only good for a rough look.
const PHOTOS = [
  { name: 'Maryland', box: [-79.49, 37.88, -75.05, 39.72], url: 'https://mdgeodata.md.gov/imagery/rest/services/SixInch/SixInchImagery2023_2024_2025/MapServer/export' },
  { name: 'Ohio', box: [-84.82, 38.40, -80.52, 41.98], url: 'https://maps.ohio.gov/image/rest/services/osip_most_current/ImageServer/exportImage' },
  { name: 'Pennsylvania', box: [-80.52, 39.72, -74.69, 42.27], url: 'https://imagery.pasda.psu.edu/server/rest/services/PEMAImagery2021_2023/MapServer/export' },
  { name: 'Kentucky', box: [-89.58, 36.49, -81.96, 39.15], url: 'https://kyraster.ky.gov/arcgis/rest/services/ImageServices/Ky_KYAPED_Phase3_3IN_KYSPN/ImageServer/exportImage' },
  { name: 'USGS', box: [-180, 0, 0, 90], url: 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/export' }];
const HALF = 30; // metres from the middle of a photo to its edge

async function photo(at) {
  const dx = HALF / (111320 * Math.cos(at.lat * Math.PI / 180)), dy = HALF / 111000;
  const box = [at.lon - dx, at.lat - dy, at.lon + dx, at.lat + dy];
  for (const p of PHOTOS) {
    if (at.lon < p.box[0] || at.lon > p.box[2] || at.lat < p.box[1] || at.lat > p.box[3]) continue;
    const jpg = await get(`${p.url}?bbox=${box}&bboxSR=4326&imageSR=3857&size=480,480&format=jpg&f=image`);
    if (jpg?.length > 3000 && jpg[0] === 0xff) return { ...at, from: p.name, box, src: 'data:image/jpeg;base64,' + jpg.toString('base64') };
  }
  return { ...at, from: 'no photo', box, src: '' };
}

/** Flagged spots first, then evenly spaced ones, so that no long stretch goes unseen. */
function spotsOf(route, check, most = 12) {
  const spots = [], far = s => spots.every(o => metres(o.lat, o.lon, s.lat, s.lon) > 80);
  for (const s of check.spots) if (spots.length < most - 4 && far(s)) spots.push(s);
  const half = route.shape === 'outback' ? .5 : 1;
  for (let n = 1; n < 40 && spots.length < most; n += 2) {
    const want = route.miles * half * ((n * .38197) % 1);
    let run = 0, i = 1;
    for (; i < route.points.length - 1 && run < want * MILE; i++) run += metres(route.points[i - 1][0], route.points[i - 1][1], route.points[i][0], route.points[i][1]);
    const s = { mile: want, lat: route.points[i][0], lon: route.points[i][1], why: 'sample' };
    if (far(s)) spots.push(s);
  }
  return spots.sort((a, b) => a.mile - b.mile);
}

function sheet(pack, route, letter, photos) {
  const line = p => route.points.filter(q => Math.abs(q[0] - p.lat) < .002 && Math.abs(q[1] - p.lon) < .002)
    .map(q => `${((q[1] - p.box[0]) / (p.box[2] - p.box[0]) * 300).toFixed(1)},${((p.box[3] - q[0]) / (p.box[3] - p.box[1]) * 300).toFixed(1)}`).join(' ');
  const cards = photos.map((p, i) => `<figure><div>${p.src ? `<img src="${p.src}">` : ''}<svg width="300" height="300"><polyline points="${line(p)}" fill="none" stroke="#2f7bff" stroke-width="2" stroke-dasharray="3 9"/></svg></div>
    <figcaption><b>${i + 1}</b> mile ${p.mile.toFixed(2)} · ${p.why} · ${p.from}</figcaption></figure>`).join('');
  return `<!doctype html><meta charset="utf-8"><style>body{margin:12px;width:1236px;font:14px Arial;background:#fff}figure{margin:0;display:inline-block;width:300px;margin:0 9px 9px 0}
    figure div{position:relative;height:300px;background:#ddd}img{width:300px;height:300px}figure svg{position:absolute;left:0;top:0}main{display:block;margin-bottom:12px}</style>
    <main>${drawRoutes(pack, [route], { width: 1236, height: 760 })}</main><p>Route ${letter}. Each photo is ${Math.round(HALF * 2 * 3.28)} ft across; dots are the route.</p>${cards}`;
}

async function render(pages) {
  let chromium;
  try { ({ chromium } = createRequire(import.meta.url)('playwright')); }
  catch { console.log('No Playwright here, so the sheets are left as HTML.'); return; }
  const browser = await chromium.launch();
  await Promise.all(pages.map(async name => {
    const page = await browser.newPage({ viewport: { width: 1260, height: 900 } });
    await page.goto(`file://${out.startsWith('/') ? out : process.cwd() + '/' + out}/${name}.html`);
    await page.screenshot({ path: `${out}/${name}.jpg`, type: 'jpeg', quality: 80, fullPage: true });
  }));
  await browser.close();
}

// ---------- run ----------

const pack = arg.map ? loadPack(arg.map) : packFor(lat, lon);
if (!covers(pack, lat, lon)) { console.error('That map does not cover this start.'); process.exit(2); }
const rules = preferences(pack, arg.prefs, arg.strava), day = await theDay();
if (switches.has('--roads-only')) for (let e = 0; e < pack.edges; e++) if (pack.kind[e] <= KIND.TRACK && pack.kind[e] !== KIND.SIDEWALK && pack.kind[e] !== KIND.CROSSWALK || isBusy(pack.kind[e], pack.flags[e])) rules.avoid.add(e);
const passes = r => checkRoute(r, options).checks.every(c => c.pass || c.name === 'Repeats' && switches.has('--allow-repeats'));
const options = { avoid: rules.avoid, finish: day.finish, sunset: day.sunset };
const wanted = arg.shape || DEFAULT_SHAPE[workout], finalists = +(arg.finalists || 3);
let routes = [], tried = [];
for (const shape of [wanted, ...Object.keys(SHAPES).filter(s => s !== wanted)]) {
  if (routes.length >= finalists) break;
  tried.push(shape);
  routes.push(...findRoutes(pack, { lat, lon, miles, workout, shape, count: +(arg.count || 10), ...rules, trail: switches.has('--trail'), accept: passes }));
}

const time = d => d.toLocaleTimeString('en-US', { timeZone: day.zone, hour: 'numeric', minute: '2-digit' });
if (day.begin) console.log(`${arg.date}, ${time(day.begin)} to ${time(day.finish)}, sunset ${time(day.sunset)}`);
console.log(`Weather: ${[...new Set(day.hours)].join(' / ') || 'none found'}. Alerts: ${day.alerts.join('; ') || 'none'}`);
if (day.missing.length) console.log(`Could not reach: ${day.missing.join(', ')}`);
if (!routes.length) { console.log(`No route passed the checks from here (tried ${tried.join(', ')}). Try another start.`); process.exit(1); }

const results = [];
for (const [i, r] of routes.entries()) {
  const letter = String.fromCharCode(65 + i), check = checkRoute(r, options), feet = Math.round(r.climbFt);
  const streets = [...new Set(r.parts.filter(p => p.length > 150).map(p => p.name).filter(Boolean))];
  const closures = (day.closures || []).filter(c => c.lat && r.points.some(p => metres(p[0], p[1], +c.lat, +c.lon) < 60)).map(c => c.description || c.name);
  results.push({ letter, shape: r.shape, miles: r.miles, climbFt: feet, repeat: r.repeat, crossings: r.crossings.length, known: r.share.known, streets, checks: check.checks, look: check.look, closures, cues: turnCues(r), points: r.points.map(p => p.map(v => +v.toFixed(6))) });
  if (i >= finalists) continue;
  console.log(`\n${letter}  ${SHAPES[r.shape]}, ${r.miles.toFixed(2)} mi, ${feet} ft climb, ${Math.round(r.repeat * 100)}% repeated, ${r.crossings.length} busy crossings, ${Math.round(r.share.known * 100)}% run before`);
  console.log(`   ${streets.slice(0, 12).join(', ')}`);
  for (const c of check.checks) if (!c.pass) console.log(`   ALLOWED: ${c.name}, ${c.detail}`);
  for (const l of [...check.look, ...closures.map(c => 'CLOSURE: ' + c)]) console.log(`   LOOK: ${l}`);
}
writeFileSync(`${out}/vet.json`, JSON.stringify({ lat, lon, miles, workout, date: arg.date, start: arg.start, weather: day.hours, alerts: day.alerts, missing: day.missing, routes: results }));
const pages = await Promise.all(routes.slice(0, finalists).map(async (r, i) => {
  const { letter, cues } = results[i], name = `sheet-${letter}`;
  writeFileSync(`${out}/${letter}.gpx`, toGPX(r.points, `${miles} mi ${workout} ${letter}`, cues));
  writeFileSync(`${out}/${name}.html`, sheet(pack, r, letter, await Promise.all(spotsOf(r, checkRoute(r, options)).map(photo))));
  return name;
}));
await render(pages);
console.log(`\n${routes.length} passed (${tried.join(', ')}). Look at ${pages.map(p => `${out}/${p}.jpg`).join(', ')}`);
