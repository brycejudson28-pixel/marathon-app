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
//            [--door 0.25]                  miles from the start to the line, when the line begins somewhere else. 0.25,0.3 when the way back differs
//            [--unchecked "Drawn by hand, looked at on photos."]    for a line that vet.mjs never checked: the app then says "Not vetted"
//   correct  --route id [--door 0.25] [--unchecked "..."]          the same two things, for a route already in the book
//   day      --date 2026-12-30 --miles 5 --workout easy --pick id,id [--note ..]     refuses a route more than 0.05 miles off
//            [--off "Why it is fine."]      lets one be up to 0.3 miles off. The app shows the reason and the difference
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
import { MILE, WORKOUTS, metres } from '../routes/engine.js';
import { EXACT, NEAR, lineMiles, milesOf, offBy, pointsOf, runOf } from '../routes/library.js';
import { lock, toBytes, toText, unlock } from '../routes/lock.js';
import { closuresOn, printDay, theDay } from './day.mjs';
import { runLines } from './prefs.mjs';

const STATUS = ['regular', 'new', 'once', 'out'], REPO = fileURLToPath(new URL('..', import.meta.url));
const stop = text => { console.error(text); process.exit(2); };
const [command, ...rest] = process.argv.slice(2);
const joined = rest.reduce((all, a) => /^--\w+$/.test(all.at(-1)) ? [...all.slice(0, -1), `${all.at(-1)}=${a}`] : [...all, a], []);
const names = ['book', 'code', 'id', 'name', 'lat', 'lon', 'drive', 'parking', 'hours', 'water', 'toilets', 'strava', 'rule', 'within', 'why', 'source', 'vet', 'pick', 'start', 'status', 'watch', 'unsure', 'workouts', 'date', 'miles', 'workout', 'note', 'route', 'from', 'pace', 'out', 'line', 'key', 'to', 'door', 'unchecked', 'off'];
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

/** Miles to the line and back again, from --door. Never less than the straight way there. */
function doorOf(route, start) {
  const line = pointsOf(route), gaps = [line[0], line.at(-1)].map(p => metres(start.lat, start.lon, p[0], p[1]) / MILE);
  if (!arg.door) return Math.max(...gaps) > .06 ? stop(`That line begins or ends ${Math.max(...gaps).toFixed(2)} miles from ${start.name} in a straight line. Give --door with the miles to it on foot.`) : 0;
  const ways = arg.door.split(',').map(Number), [out, back = out] = ways;
  if (ways.length > 2 || !(out >= 0 && back >= 0 && out < 3 && back < 3)) stop('--door is miles one way, such as 0.25, or out and back, such as 0.25,0.3');
  if (out + .03 < gaps[0] || back + .03 < gaps[1]) stop(`--door is shorter than the straight way, ${gaps.map(g => g.toFixed(2)).join(' out and ')} miles back.`);
  return +(out + back).toFixed(3);
}
const setDoor = (route, start) => { const door = doorOf(route, start); if (door) route.door = door; else delete route.door; };
const noChecks = (route, why) => { delete route.vetted; route.unsure = [...new Set([...route.unsure || [], `The automatic checks never ran on this route. ${why}`])]; };
/** Why a route cannot be used for a run of this many miles, or nothing when it can. */
function misfit(r, miles, allowed) {
  const line = lineMiles(r), off = offBy(r, miles);
  if (Math.abs(line - r.miles) > EXACT) return `${r.name} says ${r.miles.toFixed(2)} mi, but its line measures ${line.toFixed(2)}. Add it again.`;
  if (!off || allowed && Math.abs(off) <= NEAR) return '';
  return `${r.name} is ${milesOf(r).toFixed(2)} mi${r.door ? ' door to door' : ''}, ${Math.abs(off).toFixed(2)} ${off < 0 ? 'short of' : 'over'} the ${miles} planned.${Math.abs(off) <= NEAR ? ' If that is fine, give --off with the reason.' : ' Pick or make another route.'}`;
}
/** Checks that vet.mjs always runs. Without them a route was not vetted. */
const CHECKS = ['Distance', 'Access', 'Busy roads', 'Crossings', 'Repeats', 'Never again'];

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
    if (failed.some(c => c.name !== 'Repeats')) stop(`It failed ${failed.map(c => c.name).join(', ')}.`);
    const missing = CHECKS.filter(n => !found.checks.some(c => c.name === n)), line = lineMiles(found.record);
    if (missing.length && !arg.unchecked) stop(`These checks never ran: ${missing.join(', ')}. Make the route with tools/vet.mjs, or give --unchecked with what was looked at instead.`);
    if (Math.abs(line - found.record.miles) > EXACT) stop(`It says ${found.record.miles.toFixed(2)} mi, but its line measures ${line.toFixed(2)}.`);
    const unsure = [...split(arg.unsure), ...failed.map(c => c.detail)];
    const id = arg.id || need('name').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const route = { ...found.record, id, name: need('name'), start: start.id, workouts: (arg.workouts || (['tempo', 'intervals'].includes(vet.workout) ? 'tempo,intervals' : 'easy,long')).split(','),
      status: status(arg.status || 'once'), vetted: today(), why: need('why'), watch: split(arg.watch), unsure };
    setDoor(route, start);
    if (missing.length || arg.unchecked) noChecks(route, arg.unchecked);
    put(book.routes, route);
    console.log(`Added ${id}: ${milesOf(route).toFixed(2)} mi${route.door ? ' door to door' : ''}${route.vetted ? '' : ', not vetted'}`);
  },
  correct() {
    const r = routeOf(need('route'));
    if (arg.door === undefined && !arg.unchecked) stop('Give --door, --unchecked or both.');
    if (arg.door !== undefined) setDoor(r, book.starts.find(s => s.id === r.start) || stop('Add its start first.'));
    if (arg.unchecked) noChecks(r, arg.unchecked);
    console.log(`${r.name}: ${milesOf(r).toFixed(2)} mi${r.door ? ' door to door' : ''}${r.vetted ? '' : ', not vetted'}`);
  },
  day() {
    if (!WORKOUTS.includes(need('workout'))) stop(`--workout is one of ${WORKOUTS.join(', ')}`);
    const picks = need('pick').split(',');
    const date = day(need('date')), miles = +need('miles') || stop('--miles is a number.'), bad = picks.map(id => misfit(routeOf(id), miles, arg.off)).filter(Boolean);
    if (bad.length) stop(bad.join('\n'));
    const off = !!arg.off && picks.some(id => offBy(routeOf(id), miles));
    book.days[date] = { miles, workout: arg.workout, picks, note: [arg.note, off && arg.off].filter(Boolean).join(' '), ...(off && { off }) };
    const plan = runOf(JSON.parse(readFileSync(`${REPO}plan.json`, 'utf8')).days.find(d => d.date === date));
    if (plan && (Math.abs(plan.miles - miles) > EXACT || plan.workout !== arg.workout)) console.log(`plan.json has ${plan.miles} mi ${plan.workout} that day. Until they match, the app ignores this pick.`);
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
    const r = routeOf(need('route')), points = pointsOf(r), when = await theDay({ lat: points[0][0], lon: points[0][1], miles: milesOf(r), date: day(need('date')), start: need('start'), pace: arg.pace });
    printDay(when, arg.date);
    const closed = closuresOn(when, points), woods = r.trail * r.miles;
    for (const c of closed) console.log(`CLOSURE: ${c}`);
    if (when.finish > when.sunset) console.log(`Finishes after sunset${woods > .1 ? `, with ${woods.toFixed(1)} mi of trail: pick another route or time` : ''}`);
    console.log(closed.length || when.alerts.length ? 'Look at this before sending it' : `Nothing found against ${r.name}`);
  },
  list() {
    for (const r of [...book.routes].sort((a, b) => milesOf(a) - milesOf(b))) console.log(`${r.status.padEnd(8)} ${milesOf(r).toFixed(2).padStart(5)} mi${r.door ? ` door to door, line ${r.miles.toFixed(2)}` : ''}  ${r.id}  (${r.start}; ${r.workouts}; ${r.vetted ? `vetted ${r.vetted}` : 'not vetted'})`);
    for (const [date, d] of Object.entries(book.days).sort()) console.log(`${date}  ${d.miles} mi ${d.workout}: ${d.picks.join(', ')}`);
  },
  async publish() {
    if (!book.phones.length) stop('Pair a phone first.');
    // A route can change after its day was set, so every run still to come is measured again.
    const bad = Object.entries(book.days).filter(([d]) => d >= today()).flatMap(([d, { miles, picks, off }]) => picks.map(id => misfit(routeOf(id), miles, off)).filter(Boolean).map(text => `${d}: ${text}`));
    if (bad.length) stop(`Nothing was published.\n${bad.join('\n')}`);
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
