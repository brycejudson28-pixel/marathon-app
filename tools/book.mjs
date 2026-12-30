#!/usr/bin/env node
// Keeps the private route book and sends it, locked, to the phone.
//
//   node tools/book.mjs <command> --book /private/book.json [options]
//
//   pair     --code CODE                      add a phone (its pairing code, from the app's Routes section)
//   start    --id home --name Home --lat .. --lon .. [--drive 15 --parking .. --hours .. --water .. --toilets ..]
//   known    --strava runs.json               add past runs, so their roads count as proven
//   prefer   --rule avoid --name "Main Street" --lat .. --lon .. [--within 3] --why ..
//   add      --vet /tmp/vet/wed/vet.json --pick A --name "River loop" --start home --status regular
//            --why "One sentence." [--watch "First|Second"] [--unsure "First|Second"] [--workouts easy,long]
//   day      --date 2026-12-30 --miles 5 --workout easy --pick id,id [--note ..]
//   status   --route id --status regular      regular, new, once or out
//   ratings  --from ratings.txt               take in the text the app sends
//   recheck  --route id --date .. --start 15:30 [--pace 9:00]    weather, daylight and closures, before the run
//   list
//   key      --key /private/key.json          make the key that lets a project take over a book. Prints its code, which is safe to share
//   hand     --to CODE [--out routes/book.locked.json]           lock the routes, and nothing else in the book, for that code
//   take     --key /private/key.json [--from routes/book.locked.json]    open it as a new book
//   publish  [--out routes/locked.json]       write the locked file. This is the only file here made for the public repo
//
// The book holds start points, past runs and preferences: keep it out of the repo. tools/vet.mjs reads it as --prefs.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { WORKOUTS, metres } from '../routes/engine.js';
import { pointsOf } from '../routes/library.js';
import { COMFORT } from '../routes/checks.js';
import { lock, toBytes, toText, unlock } from '../routes/lock.js';
import { closuresOn, printDay, theDay } from './day.mjs';
import { runLines } from './prefs.mjs';

const STATUS = ['regular', 'new', 'once', 'out'], REPO = fileURLToPath(new URL('..', import.meta.url));
const stop = text => { console.error(text); process.exit(2); };
const [command, ...rest] = process.argv.slice(2);
const joined = rest.reduce((all, a) => /^--\w+$/.test(all.at(-1)) ? [...all.slice(0, -1), `${all.at(-1)}=${a}`] : [...all, a], []);
const names = ['book', 'code', 'id', 'name', 'lat', 'lon', 'drive', 'parking', 'hours', 'water', 'toilets', 'strava', 'rule', 'within', 'why', 'source', 'vet', 'pick', 'start', 'status', 'watch', 'unsure', 'workouts', 'date', 'miles', 'workout', 'note', 'route', 'from', 'pace', 'out', 'line', 'key', 'to'];
const { values: arg } = parseArgs({ args: joined, options: Object.fromEntries(names.map(k => [k, { type: 'string' }])) });
const need = k => arg[k] ?? stop(`Missing --${k}`);
const today = () => new Date().toLocaleDateString('en-CA');
const split = text => text ? text.split('|').map(s => s.trim()).filter(Boolean) : [];

const file = resolve(need('book'));
if (file.startsWith(REPO)) stop('Keep the book outside this public repo.');
const book = { phones: [], starts: [], known: [], roads: [], routes: [], days: {}, log: [], got: [], settings: { every: 6, drive: 20 }, ...(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}) };
const routeOf = id => book.routes.find(r => r.id === id) || stop(`No route ${id} in the book.`);
const put = (list, item) => { const i = list.findIndex(x => x.id === item.id); i < 0 ? list.push(item) : list[i] = item; };
const status = text => STATUS.includes(text) ? text : stop(`--status is one of ${STATUS.join(', ')}`);
const day = text => /^\d{4}-\d\d-\d\d$/.test(text) ? text : stop('--date looks like 2026-12-30');

const secret = () => { const f = resolve(need('key')); return f.startsWith(REPO) ? stop('Keep the key outside this public repo.') : f; };
const CURVE = { name: 'ECDH', namedCurve: 'P-256' }, HANDED = `${REPO}routes/book.locked.json`;

const commands = {
  async key() {
    const f = secret();
    if (existsSync(f)) return console.log(JSON.parse(readFileSync(f, 'utf8')).code);
    const pair = await crypto.subtle.generateKey(CURVE, true, ['deriveBits']), code = toText(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
    writeFileSync(f, JSON.stringify({ code, jwk: await crypto.subtle.exportKey('jwk', pair.privateKey) }), { mode: 0o600 });
    console.log(code);
  },
  async hand() {
    const text = await lock({ routes: book.routes, settings: book.settings }, [need('to').trim()]);
    writeFileSync(arg.out || HANDED, text);
    console.log(`${book.routes.length} routes, locked for that code: ${arg.out || HANDED}. Starts, past runs and preferences are not in it`);
  },
  async take() {
    if (book.routes.length || book.starts.length) stop('That book already has routes or starts. Move it away first, so nothing in it is lost.');
    const { code, jwk } = JSON.parse(readFileSync(secret(), 'utf8')), privateKey = await crypto.subtle.importKey('jwk', jwk, CURVE, false, ['deriveBits']);
    Object.assign(book, await unlock(readFileSync(arg.from || HANDED, 'utf8'), { privateKey, code }) || stop('That file was not locked for this key.'));
    const trailheads = JSON.parse(readFileSync(`${REPO}routes/trailheads.json`, 'utf8'));
    for (const id of new Set(book.routes.map(r => r.start))) {
      const [lat, lon] = pointsOf(book.routes.find(r => r.start === id))[0], { name, drive, parking, hours, water, toilets } = trailheads.find(t => t.id === id) || { name: id };
      put(book.starts, { id, name, lat, lon, ...(drive && { drive, parking, hours, water, toilets }) });
    }
    console.log(`${book.routes.length} routes from ${book.starts.map(s => s.id).join(', ')}. Add past runs with known, and preferences with prefer`);
  },
  pair() {
    const code = need('code').trim();
    if (toBytes(code).length !== 65) stop('That is not a whole pairing code.');
    if (!book.phones.includes(code)) book.phones.push(code);
  },
  start() {
    const s = { id: need('id'), name: need('name'), lat: +need('lat'), lon: +need('lon') };
    if (arg.drive) Object.assign(s, { drive: +arg.drive, parking: arg.parking || 'not confirmed', hours: arg.hours || 'not confirmed', water: arg.water || 'not confirmed', toilets: arg.toilets || 'not confirmed' });
    put(book.starts, s);
  },
  known() {
    const before = book.known.length;
    book.known = [...new Set([...book.known, ...runLines(need('strava'))])];
    console.log(`${book.known.length - before} new runs, ${book.known.length} in all`);
  },
  prefer() {
    if (!['like', 'avoid'].includes(need('rule'))) stop('--rule is like or avoid');
    book.roads.push({ rule: arg.rule, ...(arg.line ? { line: arg.line } : { name: need('name'), near: [+need('lat'), +need('lon')], within: +(arg.within || 5) }), why: need('why'), source: arg.source || 'said', date: today() });
  },
  add() {
    const vet = JSON.parse(readFileSync(need('vet'), 'utf8')), found = vet.routes.find(r => r.letter === need('pick').toUpperCase()) || stop('No such route in that vet.json.');
    const failed = found.checks.filter(c => !c.pass), start = book.starts.find(s => s.id === need('start')) || stop('Add that start first.');
    if (metres(start.lat, start.lon, vet.lat, vet.lon) > 100) stop('That route was made from another start.');
    if (failed.some(c => !COMFORT.has(c.name))) stop(`It failed ${failed.map(c => c.name).join(', ')}.`);
    const unsure = [...split(arg.unsure), ...failed.map(c => c.detail)];
    const id = arg.id || need('name').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    put(book.routes, { ...found.record, id, name: need('name'), start: start.id, workouts: (arg.workouts || (['tempo', 'intervals'].includes(vet.workout) ? 'tempo,intervals' : 'easy,long')).split(','),
      status: status(arg.status || 'once'), vetted: today(), why: need('why'), watch: split(arg.watch), unsure });
    console.log(`Added ${id}`);
  },
  day() {
    if (!WORKOUTS.includes(need('workout'))) stop(`--workout is one of ${WORKOUTS.join(', ')}`);
    const picks = need('pick').split(',');
    picks.forEach(routeOf);
    book.days[day(need('date'))] = { miles: +need('miles'), workout: arg.workout, picks, note: arg.note || '' };
  },
  status() { routeOf(need('route')).status = status(need('status')); },
  ratings() {
    const text = readFileSync(need('from'), 'utf8'), found = text.match(/^route-ratings (\{.*\})\s*$/m) || stop('No ratings line in that file.');
    const { log = [], rules = [], status: changed = {}, saved = [], every, drive, tuned } = JSON.parse(found[1]), seen = new Set(book.got);
    const name = id => book.routes.find(r => r.id === id)?.name || saved.find(r => r.id === id)?.name || id;
    for (const l of log) if (!seen.has(l.id)) { book.log = book.log.filter(o => o.route !== l.route || o.date !== l.date); book.log.push(l); console.log(`${l.date} ${name(l.route)}: ${l.thumb === 'up' ? 'good' : 'would not run again'}${l.why ? `, ${l.why}` : ''}`); }
    for (const r of rules) if (!seen.has(r.id)) { book.roads.push({ rule: r.rule, line: r.line, why: `Marked in the app on ${name(r.route)}`, source: 'rated', date: r.date }); console.log(`${r.rule}: ${r.miles} mi on ${name(r.route)}`); }
    for (const [id, s] of Object.entries(changed)) {
      const r = book.routes.find(x => x.id === id);
      if (r) { r.status = status(s.to); console.log(`${r.name}: now ${s.to}`); }
      else { const mine = saved.find(x => x.id === id); if (mine && s.to !== 'out') console.log(`VET THIS: ${mine.name} was made on the phone and asked for as a regular. Points: ${pointsOf(mine).length}`); if (mine) (book.asked ||= []).push(mine); }
    }
    if (tuned) { book.settings = { every, drive }; console.log(`A new route every ${every || 'never'} easy runs, drives up to ${drive} min`); }
    const asked = new Set(book.asked?.map(r => r.id));
    book.got = [...seen, ...log.map(l => l.id), ...rules.map(r => r.id), ...Object.entries(changed).filter(([id]) => !asked.has(id)).map(([, s]) => s.id), ...(tuned ? [tuned] : [])].filter((id, i, all) => all.indexOf(id) === i).slice(-500);
  },
  async recheck() {
    const r = routeOf(need('route')), points = pointsOf(r), when = await theDay({ lat: points[0][0], lon: points[0][1], miles: r.miles, date: day(need('date')), start: need('start'), pace: arg.pace });
    printDay(when, arg.date);
    const closed = closuresOn(when, points), woods = r.trail * r.miles;
    for (const c of closed) console.log(`CLOSURE: ${c}`);
    if (when.finish > when.sunset) console.log(`Finishes after sunset${woods > .1 ? `, with ${woods.toFixed(1)} mi of trail: pick another route or time` : ''}`);
    console.log(closed.length || when.alerts.length ? 'Look at this before sending it' : `Nothing found against ${r.name}`);
  },
  list() {
    for (const r of [...book.routes].sort((a, b) => a.miles - b.miles)) console.log(`${r.status.padEnd(8)} ${r.miles.toFixed(2).padStart(5)} mi  ${r.id}  (${r.start}; ${r.workouts}; vetted ${r.vetted})`);
    for (const [date, d] of Object.entries(book.days).sort()) console.log(`${date}  ${d.miles} mi ${d.workout}: ${d.picks.join(', ')}`);
  },
  async publish() {
    if (!book.phones.length) stop('Pair a phone first.');
    const from = new Date(Date.now() - 7 * 864e5).toLocaleDateString('en-CA'), days = Object.fromEntries(Object.entries(book.days).filter(([d]) => d >= from));
    const used = new Set(Object.values(days).flatMap(d => d.picks)), routes = book.routes.filter(r => r.status === 'regular' || used.has(r.id));
    // Start spots, past runs and preferences never go in the public repo, not even locked.
    const starts = book.starts.filter(s => routes.some(r => r.start === s.id)).map(({ lat, lon, ...s }) => s);
    const text = await lock({ made: new Date().toISOString(), starts, routes, days, rules: {}, got: book.got }, book.phones);
    const out = arg.out || `${REPO}routes/locked.json`;
    writeFileSync(out, text);
    console.log(`${routes.length} routes and ${Object.keys(days).length} days, locked for ${book.phones.length} phone${book.phones.length > 1 ? 's' : ''}: ${out}, ${Math.round(text.length / 1024)} KB`);
  },
};
if (!commands[command]) stop(`Commands: ${Object.keys(commands).join(', ')}`);
await commands[command]();
if (!['list', 'publish', 'recheck', 'key', 'hand'].includes(command)) writeFileSync(file, JSON.stringify(book, null, 1));
