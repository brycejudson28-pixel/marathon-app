// The route book: compact lines, picking regulars, locking, and the round trip from the tool to the phone and back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { findRoutes, measureLine, MILE } from '../routes/engine.js';
import { checkRoute } from '../routes/checks.js';
import { choicesFor, milesOf, newIsDue, offBy, placed, pointsOf, regulars, runOf, toRecord } from '../routes/library.js';
import { lock, makeKey, unlock } from '../routes/lock.js';
import { area } from './helpers.js';

const start = { lat: 41.2400, lon: -81.4407 };
const found = () => findRoutes(area('hudson'), { ...start, miles: 5, accept: r => checkRoute(r).pass });
const book = (...routes) => ({ routes: routes.map((r, i) => ({ id: 'r' + i, name: 'R' + i, status: 'regular', workouts: ['easy', 'long'], miles: 5, start: 'home', ...r })), days: {} });
const run = { date: '2026-12-30', miles: 5, workout: 'easy' };
const ids = list => list.map(r => r.id);

test('a stored route keeps its distance, heights and turns', () => {
  const r = found()[0], record = JSON.parse(JSON.stringify(toRecord(r, checkRoute(r)))), points = pointsOf(record);
  assert.equal(points.length, r.points.length);
  assert.ok(Math.abs(measureLine(points) / MILE - r.miles) < .005);
  assert.ok(points.every((p, i) => Math.abs(p[2] - r.points[i][2]) <= .051));
  assert.ok(record.cues.length > 3 && record.miles === +r.miles.toFixed(3));
});

test('plan days turn into runs', () => {
  const of = d => runOf({ date: 'x', distance_mi: 6, ...d })?.workout ?? null;
  assert.equal(of({ type: 'easy', title: '45 min easy + strides' }), 'easy');
  assert.equal(of({ type: 'easy', title: 'Long 10 mi easy' }), 'long');
  assert.equal(of({ type: 'quality', title: 'T1: 3 × 1 mi at 7:20' }), 'intervals');
  assert.equal(of({ type: 'quality', title: '1.5-mi time trial' }), 'intervals');
  assert.equal(of({ type: 'quality', title: '4 mi tempo' }), 'tempo');
  assert.equal(of({ type: 'easy', title: 'Anything', workout: 'tempo' }), 'tempo');
  for (const type of ['rest', 'lift', 'practice']) assert.equal(of({ type, title: 'x' }), null);
  assert.equal(of({ type: 'easy', title: 'Team practice' }), null);
  assert.equal(runOf({ type: 'easy', title: 'Optional', distance_mi: 0 }), null);
});

test('regulars rotate, fit the run and respect ratings', () => {
  const b = book({}, {}, { miles: 5.2 }, { miles: 8 }, { workouts: ['tempo'] }, { status: 'new' }, { start: 'towpath' });
  const log = [{ route: 'r0', date: '2026-12-28', thumb: 'up' }, { route: 'r1', date: '2026-12-10', thumb: 'up' }];
  assert.deepEqual(ids(regulars(b, run, { log, start: 'home' })), ['r1', 'r2', 'r0']);
  assert.deepEqual(ids(regulars(b, run, { log, start: 'home', mine: { r2: 'out', r5: 'regular' } })), ['r5', 'r1', 'r0']);
  assert.deepEqual(ids(regulars(b, { ...run, workout: 'tempo' })), ['r4']);
});

test('the distance that counts is from the door and back', () => {
  const b = book({ miles: 4.26, door: .74 }, {}, { miles: 4.26 });
  assert.deepEqual([milesOf(b.routes[0]), milesOf(b.routes[1])], [5, 5]);
  assert.deepEqual(ids(regulars(b, run)), ['r0', 'r1'], 'a short line alone does not fit');
  assert.deepEqual([offBy(b.routes[0], 5), offBy({ miles: 5.05 }, 5), +offBy({ miles: 3.2 }, 4).toFixed(2)], [0, 0, -.8]);
});

test('something new about one easy run in six, never for a workout', () => {
  const log = n => Array.from({ length: n }, (_, i) => ({ route: 'x', date: `2026-12-${10 + i}`, workout: 'easy', fresh: i === 0 }));
  assert.equal(newIsDue(run, log(5)), false);
  assert.equal(newIsDue(run, log(6)), true);
  assert.equal(newIsDue({ ...run, workout: 'tempo' }, log(6)), false);
  assert.equal(newIsDue(run, log(6), 0), false);
});

test('picks for the day come first, unless the plan has changed since', () => {
  const b = { ...book({}, {}, { status: 'new', workouts: ['long'] }), days: { [run.date]: { miles: 5, workout: 'easy', picks: ['r2', 'r1'], note: 'Cold' } } };
  const got = choicesFor(b, run);
  assert.deepEqual([got.note, got.choices.map(c => c.route.id + ' ' + c.tag)], ['Cold', ['r2 new', 'r1 pick', 'r0 regular']]);
  const changed = choicesFor(b, { ...run, miles: 5.1 });
  assert.deepEqual([changed.note, changed.choices.map(c => c.tag)], ['', ['regular', 'regular']]);
});

test('only the phones it was locked for can open a file, and it gives nothing away', async () => {
  const [phone, spare, stranger] = await Promise.all([makeKey(), makeKey(), makeKey()]);
  const secret = { note: 'Bancroft Hall', routes: Array(50).fill('38.98') }, text = await lock(secret, [phone.code, spare.code]);
  assert.deepEqual(await unlock(text, phone), secret);
  assert.deepEqual(await unlock(text, spare), secret);
  assert.equal(await unlock(text, stranger), null);
  assert.ok(!text.includes('Bancroft') && !text.includes(phone.code));
  assert.equal(text.length, (await lock({}, [phone.code, spare.code])).length, 'padded to one size');
  const bad = JSON.parse(text); bad.data = 'AAAA' + bad.data.slice(4);
  await assert.rejects(unlock(JSON.stringify(bad), phone));
  await assert.rejects(crypto.subtle.exportKey('pkcs8', phone.privateKey), 'the private half never leaves');
});

test('the book tool: add, plan a day, publish, and take ratings back', async () => {
  const dir = mkdtempSync(tmpdir() + '/book-'), phone = await makeKey(), at = ['--lat', start.lat, '--lon', start.lon];
  const tool = (...a) => execFileSync('node', ['tools/book.mjs', a[0], '--book', dir + '/book.json', ...a.slice(1).map(String)], { encoding: 'utf8', stdio: 'pipe' });
  const routes = found().map((r, i) => { const check = checkRoute(r); return { letter: 'ABC'[i], checks: check.checks, record: toRecord(r, check) }; });
  routes[2].checks = [{ name: 'Busy roads', pass: false, detail: 'x' }];
  writeFileSync(dir + '/vet.json', JSON.stringify({ ...start, workout: 'easy', routes }));
  tool('start', '--id', 'home', '--name', 'Home', ...at);
  tool('pair', '--code', phone.code);
  const add = (pick, name, status) => tool('add', '--vet', dir + '/vet.json', '--pick', pick, '--name', name, '--start', 'home', '--status', status, '--why', 'Quiet.', '--watch', 'Ice|Dogs');
  add('A', 'First loop', 'regular'); add('B', 'Second loop', 'new');
  assert.throws(() => add('C', 'Bad loop', 'regular'), /Busy roads/);
  assert.throws(() => execFileSync('node', ['tools/book.mjs', 'list', '--book', 'routes/book.json'], { stdio: 'pipe' }), /public repo/);
  const soon = new Date(Date.now() + 864e5).toLocaleDateString('en-CA');
  tool('day', '--date', soon, '--miles', 5, '--workout', 'easy', '--pick', 'second-loop');
  tool('publish', '--out', dir + '/locked.json');
  let got = await unlock(readFileSync(dir + '/locked.json', 'utf8'), phone);
  assert.deepEqual([got.routes.map(r => r.id), got.routes[0].watch, got.days[soon].picks], [['first-loop', 'second-loop'], ['Ice', 'Dogs'], ['second-loop']]);
  assert.deepEqual([got.starts, got.rules], [[{ id: 'home', name: 'Home' }], {}], 'no start spot, past run or preference in the file');
  assert.ok(Math.abs(placed(got).starts[0].lat - start.lat) < .001, 'the phone finds the start from the route');
  const sent = { log: [{ id: 'l1', route: 'second-loop', date: soon, workout: 'easy', thumb: 'up', why: '' }], rules: [{ id: 'x1', rule: 'avoid', route: 'first-loop', miles: .3, line: '_p~iF~ps|U_ulLnnqC', date: soon }], status: { 'second-loop': { id: 's1', to: 'regular' }, 'first-loop': { id: 's2', to: 'out' } } };
  writeFileSync(dir + '/ratings.txt', `Route ratings from the app:\nSecond loop, good\n\nroute-ratings ${JSON.stringify(sent)}\n`);
  assert.match(tool('ratings', '--from', dir + '/ratings.txt'), /Second loop: good/);
  assert.equal(tool('ratings', '--from', dir + '/ratings.txt').includes('avoid'), false, 'sending twice counts once');
  tool('publish', '--out', dir + '/locked.json');
  got = await unlock(readFileSync(dir + '/locked.json', 'utf8'), phone);
  assert.deepEqual([got.routes.map(r => r.id + ' ' + r.status), got.rules, got.got], [['second-loop regular'], {}, ['l1', 'x1', 's2', 's1'].sort((a, b) => got.got.indexOf(a) - got.got.indexOf(b))]);
});

test('a route that misses the distance, or was never checked, cannot slip through', async () => {
  const dir = mkdtempSync(tmpdir() + '/book-'), phone = await makeKey(), file = dir + '/book.json';
  const tool = (...a) => execFileSync('node', ['tools/book.mjs', a[0], '--book', file, ...a.slice(1).map(String)], { encoding: 'utf8', stdio: 'pipe' });
  const r = found()[0], check = checkRoute(r), record = toRecord(r, check), soon = new Date(Date.now() + 864e5).toLocaleDateString('en-CA');
  writeFileSync(dir + '/vet.json', JSON.stringify({ ...start, workout: 'easy', routes: [{ letter: 'A', checks: check.checks, record }, { letter: 'B', checks: [], record }, { letter: 'C', checks: check.checks, record: { ...record, miles: 6 } }] }));
  const add = (pick, id, at, ...more) => tool('add', '--vet', dir + '/vet.json', '--pick', pick, '--name', id, '--start', at, '--why', 'x', ...more);
  const pick = (miles, id, ...more) => tool('day', '--date', soon, '--miles', miles, '--workout', 'easy', '--pick', id, ...more);
  const publish = () => tool('publish', '--out', dir + '/locked.json'), saved = () => JSON.parse(readFileSync(file, 'utf8'));
  tool('pair', '--code', phone.code);
  tool('start', '--id', 'home', '--name', 'Home', '--lat', start.lat, '--lon', start.lon);
  tool('start', '--id', 'door', '--name', 'Door', '--lat', start.lat + .0008, '--lon', start.lon);

  assert.throws(() => add('B', 'drawn', 'home'), /never ran: Distance, Access/);
  assert.match(add('B', 'drawn', 'home', '--unchecked', 'Looked at on photos.'), /not vetted/);
  assert.equal(saved().routes[0].vetted, undefined);
  assert.match(saved().routes[0].unsure[0], /never ran.*Looked at on photos/);
  assert.throws(() => add('C', 'wrong', 'home'), /says 6.00 mi, but its line measures \d\.\d\d/);
  assert.match(add('A', 'loop', 'home'), /^Added loop: \d\.\d\d mi$/m);

  assert.throws(() => pick(5.7, 'loop'), /short of the 5.7 planned/);
  assert.throws(() => pick(5.7, 'loop', '--off', 'Close enough'), /short of the 5.7 planned/, 'no reason covers this much');
  assert.throws(() => pick(5.2, 'loop'), /give --off/);
  pick(5.2, 'loop', '--note', 'Cold.', '--off', 'Short is fine today.');
  assert.deepEqual([saved().days[soon].note, saved().days[soon].off], ['Cold. Short is fine today.', true]);
  pick(5, 'loop');
  publish();

  // The line begins about 290 feet from the door, and it is .1 miles each way on foot.
  assert.throws(() => add('A', 'far', 'door', '--door', '0'), /shorter than the straight way/);
  add('A', 'far', 'door', '--door', '.1,.12');
  assert.equal(saved().routes.at(-1).door, .22);
  assert.throws(() => pick(5, 'far'), /door to door, .* over the 5 planned/);

  tool('correct', '--route', 'loop', '--door', '.25');
  assert.throws(publish, /Nothing was published[^]*loop is \d\.\d\d mi door to door/, 'a route changed after its day was set');
  tool('correct', '--route', 'loop', '--door', '0');
  assert.equal(saved().routes.find(x => x.id === 'loop').door, undefined);
  publish();
});

test('the book can be handed to another project without anyone else reading it', () => {
  const dir = mkdtempSync(tmpdir() + '/book-'), tool = (book, a, ...rest) => execFileSync('node', ['tools/book.mjs', a, '--book', `${dir}/${book}.json`, ...rest], { encoding: 'utf8', stdio: 'pipe' });
  const routes = found().map((r, i) => ({ ...toRecord(r, checkRoute(r)), id: `loop-${i}`, name: 'Loop', start: 'home', status: 'regular' }));
  const mine = { phones: ['x'], starts: [{ id: 'home', name: 'Secret Street', lat: 41.24, lon: -81.44 }], known: ['_p~iF~ps|U_ulLnnqC'], roads: [{ rule: 'avoid', why: 'Secret' }], routes, settings: { every: 5, drive: 15 } };
  writeFileSync(dir + '/mine.json', JSON.stringify(mine));
  const code = tool('theirs', 'key', '--key', dir + '/key.json').trim();
  assert.equal(tool('theirs', 'key', '--key', dir + '/key.json').trim(), code, 'asking again keeps the key');
  tool('mine', 'hand', '--to', code, '--out', dir + '/handed.json');
  tool('theirs', 'pair', '--code', code); // any pairing code will do: a phone paired first stays paired
  const take = key => tool('theirs', 'take', '--key', `${dir}/${key}.json`, '--from', dir + '/handed.json');
  tool('other', 'key', '--key', dir + '/wrong.json');
  assert.throws(() => take('wrong'), /not locked for this key/);
  take('key');
  const theirs = JSON.parse(readFileSync(dir + '/theirs.json', 'utf8'));
  assert.deepEqual([theirs.routes, theirs.settings, theirs.phones], [JSON.parse(JSON.stringify(routes)), mine.settings, [code]]);
  assert.deepEqual([theirs.starts.map(s => s.name), theirs.known, theirs.roads], [['home'], [], []], 'only routes are handed over');
  assert.throws(() => take('key'), /already has routes/);
  assert.throws(() => execFileSync('node', ['tools/book.mjs', 'key', '--book', dir + '/x.json', '--key', 'routes/key.json'], { stdio: 'pipe' }), /public repo/);
});
