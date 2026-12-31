// The Routes section of the training app: shows vetted routes, makes last-minute ones on the phone, and collects ratings.
import { MILE, SHAPES, WORKOUTS, metres, toGPX } from './engine.js';
import { choicesFor, closedOn, milesOf, newIsDue, offBy, packLine, placed, pointsOf, runOf, runsAlong, statusOf } from './library.js';
import { makeKey, unlock } from './lock.js';
import { boxAround } from './area.js';
import { drop, load, save } from './store.js';
import { RouteMap } from './map.js';

const HERE = new URL('./', import.meta.url), url = path => new URL(path, HERE).href;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const WORKOUT_NAME = { easy: 'Easy', long: 'Long run', tempo: 'Tempo', intervals: 'Intervals' };
const HARD = ['tempo', 'intervals'];
const EMPTY = { made: '', starts: [], routes: [], days: {}, rules: { known: [], like: [], avoid: [] }, got: [] };
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dayName = iso => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' }); };
const newId = () => Math.random().toString(36).slice(2, 10);

// ---------- everything the phone knows ----------

const S = {
  book: EMPTY, key: null, problem: '',
  mine: { status: {}, log: [], starts: [], rules: [], every: 6, drive: 20, saved: [], start: '', tuned: '' },
  areas: [], plan: null, trailheads: [], closures: [],
  run: null, custom: false, made: [], pick: 0, busy: '', marking: null, here: null, panel: '',
};
let root = null, map = null;
const keep = () => save('mine', S.mine);

async function begin() {
  const [mine, key, book, grown] = await Promise.all(['mine', 'key', 'book', 'areas'].map(load));
  Object.assign(S.mine, mine); S.key = key || null; S.book = { ...EMPTY, ...book };
  const read = async file => { try { return await (await fetch(url(file))).json(); } catch { return []; } };
  [S.areas, S.trailheads, S.closures] = await Promise.all(['packs/index.json', 'trailheads.json', 'closures.json'].map(read));
  S.areas = [...S.areas.map(a => ({ ...a, url: url(`packs/${a.file}?v=${a.version}`) })), ...(grown || [])];
  await sync();
}

/** Fetch the newest locked routes. With no signal the last ones stay. */
async function sync() {
  if (!S.key) return;
  try {
    const r = await fetch(url('locked.json'), { cache: 'no-cache' });
    if (r.status === 404) return;
    const book = await unlock(await r.text(), S.key);
    if (!book) { S.problem = 'The newest routes were not locked for this phone. Send Claude the pairing code below.'; return; }
    S.problem = '';
    S.book = placed({ ...EMPTY, ...book });
    // Claude has these ratings now. Its status is in the book; marked stretches stay here, because the book never carries them.
    const got = new Set(book.got);
    S.mine.log = S.mine.log.map(l => got.has(l.id) ? { ...l, sent: true } : l);
    S.mine.rules = S.mine.rules.map(r => got.has(r.id) ? { ...r, sent: true } : r);
    for (const [id, s] of Object.entries(S.mine.status)) if (got.has(s.id)) delete S.mine.status[id];
    if (got.has(S.mine.tuned)) S.mine.tuned = '';
    await Promise.all([save('book', S.book), keep()]);
  } catch (e) { if (!S.book.made) S.problem = e.message === 'Failed to fetch' || e.name === 'TypeError' ? '' : e.message; }
}
const ready = begin().catch(e => { S.problem = 'Saved routes could not be opened: ' + e.message; });

const mineStatus = () => Object.fromEntries(Object.entries(S.mine.status).map(([id, s]) => [id, s.to]));
const allRoutes = () => [...S.book.routes, ...S.mine.saved];
const bookNow = () => ({ ...S.book, routes: allRoutes() });
const starts = () => [...S.book.starts, ...S.mine.starts];
/** Places worth driving to for a long run, near one of the saved starts (or all of them when nothing is saved yet). */
const LONG = 12;
const drives = run => run.miles < LONG ? [] : S.trailheads.filter(t => t.drive <= S.mine.drive && !starts().some(s => s.id === t.id) && (!starts().length || starts().some(s => metres(s.lat, s.lon, t.lat, t.lon) < 30000)));
const startOf = id => [...starts(), ...S.trailheads].find(s => s.id === id);
const areaAt = (lat, lon) => S.areas.find(a => lon > a.box[0] && lon < a.box[2] && lat > a.box[1] && lat < a.box[3]);
const waiting = () => [...S.mine.log.filter(l => !l.sent), ...S.mine.rules.filter(r => !r.sent), ...Object.values(S.mine.status), ...(S.mine.tuned ? [1] : [])].length;

// ---------- the engine, on its own thread ----------

let worker = null, calls = new Map(), count = 0;
function ask(task, args, move = [], onProgress) {
  if (!worker) {
    worker = new Worker(url('worker.js'), { type: 'module' });
    worker.onmessage = ({ data }) => {
      const call = calls.get(data.id);
      if (!call) return;
      if (data.progress) return call.onProgress?.(data.progress);
      calls.delete(data.id);
      data.error ? call.fail(new Error(data.error)) : call.done(data.done);
    };
    worker.onerror = () => { for (const c of calls.values()) c.fail(new Error('The route engine could not start on this phone.')); calls.clear(); worker = null; opened.clear(); };
  }
  const id = ++count;
  return new Promise((done, fail) => { calls.set(id, { done, fail, onProgress }); worker.postMessage({ id, task, ...args }, move); });
}
const opened = new Map();
function openArea(a) {
  if (!opened.has(a.name)) {
    const job = (async () => ask('open', { name: a.name, url: a.url, bytes: a.url ? undefined : await load('area:' + a.name) }))();
    job.catch(() => opened.delete(a.name));
    opened.set(a.name, job);
  }
  return opened.get(a.name);
}
const localRules = () => {
  const of = rule => S.mine.rules.filter(r => r.rule === rule).map(r => r.line);
  const { known = [], like = [], avoid = [] } = S.book.rules;
  return { known, like: [...like, ...of('like')], avoid: [...avoid, ...of('avoid')], closed: closedOn(S.closures, S.run?.date || today()).map(c => c.line) };
};

// ---------- which run ----------

/** Runs from today on, from Claude's days and the plan. The plan wins when both have a day. */
function runs() {
  const from = today(), out = new Map();
  for (const [date, d] of Object.entries(S.book.days)) if (date >= from) out.set(date, { date, miles: d.miles, workout: d.workout });
  for (const d of S.plan?.days || []) if (d.date >= from) { const r = runOf(d); r ? out.set(d.date, r) : out.delete(d.date); }
  return [...out.values()].sort((a, b) => a.date < b.date ? -1 : 1).slice(0, 8);
}
function choices(run = S.run) {
  if (!run) return { choices: [], note: '' };
  const vetted = choicesFor(bookNow(), run, { log: S.mine.log, mine: mineStatus(), start: run.start && run.start !== 'here' ? run.start : '' });
  const made = run === S.run ? S.made.map(route => ({ route, tag: 'made' })) : [];
  return { note: vetted.note, choices: [...made, ...vetted.choices.filter(v => !made.some(m => m.route.id === v.route.id))] };
}
function setRun(run, custom = false) {
  Object.assign(S, { run: run && { shape: '', start: '', time: '', ...run }, custom, made: [], pick: 0, marking: null, busy: '' });
}

// ---------- pieces of the page ----------

const TAG = { pick: r => r.vetted ? `Vetted ${dayName(r.vetted)}` : 'Not vetted', regular: r => r.vetted ? 'Regular' : 'Regular, not vetted yet', new: r => r.vetted ? 'New, vetted' : 'New, not vetted', made: () => 'Not vetted' };
const facts = r => [`${milesOf(r).toFixed(2)} mi${r.door ? ' door to door' : ''}`, `${r.climb} ft climb`, `${Math.round(r.repeat * 100)}% repeated`].join(' · ');
const chip = (on, data, text) => `<button class="rt-chip" ${on ? 'aria-pressed="true"' : 'aria-pressed="false"'} ${data}>${text}</button>`;
const group = (label, body) => `<div class="rt-group" role="group" aria-label="${label}"><span class="label">${label}</span><div class="rt-chips">${body}</div></div>`;

function form() {
  const r = S.run, start = r.start || S.mine.start || starts()[0]?.id || 'here';
  return `<section class="card"><div class="label">Make a route on this phone</div>
    <label class="rt-field"><span class="label">Miles</span><input id="rt-miles" type="number" inputmode="decimal" min="1" max="30" step="0.1" value="${r.miles}"></label>
    ${group('Kind of run', WORKOUTS.map(w => chip(r.workout === w, `data-workout="${w}"`, WORKOUT_NAME[w])).join(''))}
    ${group('Shape', [['', 'Best fit'], ...Object.entries(SHAPES)].map(([k, n]) => chip(r.shape === k, `data-shape="${k}"`, n)).join(''))}
    ${group('Start', [...starts(), ...drives(r)].map(s => chip(start === s.id, `data-start="${esc(s.id)}"`, esc(s.name) + (s.drive ? ` · ${s.drive} min drive` : ''))).concat(chip(start === 'here', 'data-start="here"', 'Where I am now')).join(''))}
    ${driveNote(startOf(start))}
    <button class="rt-main" data-do="make" ${S.busy ? 'disabled' : ''}>${S.busy || (S.made.length ? 'Make another set' : 'Make routes')}</button>
    <p class="p muted" style="margin:0">These pass the automatic checks, but Claude hasn’t looked at them. Ask Claude in chat for a vetted one.</p>
    ${S.addArea ? `<div class="alert"><b>No map here yet</b><div>Add this area to make routes here. It downloads 10 to 50 MB, so Wi-Fi helps.</div><button class="rt-main" data-do="area" ${S.busy ? 'disabled' : ''}>Add this area</button></div>` : ''}
    ${S.error ? `<div class="alert"><b>That didn’t work</b><div>${esc(S.error)}</div></div>` : ''}</section>`;
}

function driveNote(start) {
  if (!start?.drive) return '';
  const rows = [['Parking', start.parking], ['Hours', start.hours], ['Water', start.water], ['Bathrooms', start.toilets]].filter(r => r[1]);
  return `<div class="p"><b>${start.drive} min drive to ${esc(start.name)}.</b> ${rows.map(([k, v]) => `${k}: ${esc(v)}.`).join(' ')}</div>`;
}

function detail({ route: r, tag }) {
  const off = offBy(r, S.run.miles);
  const shut = closedOn(S.closures, S.run.date).filter(c => runsAlong(pointsOf(r), c.line)), status = statusOf(r, mineStatus()), regular = status === 'regular', list = (title, items) => items?.length ? `<div><div class="label">${title}</div><ul class="list" style="margin-top:6px">${items.map(i => `<li>${esc(i)}</li>`).join('')}</ul></div>` : '';
  const done = S.mine.log.find(l => l.route === r.id && l.date === S.run.date);
  return `<section class="card">
    <div><div style="font-size:16px;font-weight:600">${esc(r.name || SHAPES[r.shape])}</div>
      <div class="p muted">${facts(r)} · ${r.crossings} busy crossing${r.crossings === 1 ? '' : 's'}${r.trail >= .1 ? ` · ${Math.round(r.trail * 100)}% trail` : ''}</div></div>
    ${off ? `<div class="alert"><b>${Math.abs(off).toFixed(2)} mi ${off < 0 ? 'shorter' : 'longer'} than this run</b><div>The run is ${S.run.miles} mi. This route is ${milesOf(r).toFixed(2)}.</div></div>` : ''}
    ${r.door ? `<div class="p">The line on the map is ${r.miles.toFixed(2)} mi. The other ${r.door.toFixed(2)} mi is getting to it from your door and back. The miles in the turn list start where the line starts.</div>` : ''}
    ${shut.map(c => `<div class="alert"><b>Closed that day</b><div>${esc(c.name)}: ${esc(c.why)}.</div></div>`).join('')}
    ${driveNote(startOf(r.start))}
    ${r.why ? `<div class="p">${esc(r.why)}</div>` : ''}
    ${list('Watch for', r.watch)}
    ${list(tag === 'made' ? 'Look at these yourself' : 'Not confirmed', tag === 'made' ? r.look : r.unsure)}
    <button class="rt-main" data-do="send">Send to watch app</button>
    <details class="rt-turns"><summary>${r.cues.length} turns</summary><ol class="list">${r.cues.map(c => `<li><span class="num muted">${c[0].toFixed(1)}</span> ${esc(c[1])}</li>`).join('')}</ol></details>
    <div class="rt-chips">
      ${chip(regular, `data-do="regular"`, regular ? 'In your regulars' : 'Add to regulars')}
      ${chip(!!S.marking, 'data-do="mark"', S.marking ? 'Stop marking' : 'Mark a stretch')}
      ${chip(S.here, 'data-do="here"', 'Show where I am')}
    </div>
    ${S.run.date <= today() || done ? `<div class="rt-group" role="group" aria-label="How was it?"><span class="label">How was it?</span><div class="rt-chips">${chip(done?.thumb === 'up', 'data-thumb="up"', 'Good')}${chip(done?.thumb === 'down', 'data-thumb="down"', 'Wouldn’t run again')}</div>
      ${done ? `<label class="rt-field"><span class="label">Why? (optional)</span><input id="rt-why" value="${esc(done.why)}" maxlength="200"></label>` : ''}</div>` : ''}
  </section>`;
}
function marking() {
  const m = S.marking;
  if (m.to === undefined) return `<div class="p" role="status">Tap the ${m.from === undefined ? 'start' : 'end'} of the stretch on the map.</div>`;
  return `<div class="rt-chips">${chip(false, 'data-rule="like"', 'I like this stretch')}${chip(false, 'data-rule="avoid"', 'Never again')}${chip(false, 'data-do="mark-again"', 'Pick again')}</div>`;
}

function regularList() {
  const list = allRoutes().filter(r => statusOf(r, mineStatus()) === 'regular').sort((a, b) => milesOf(a) - milesOf(b));
  if (!list.length) return '<p class="p muted" style="margin:0">None yet. Claude is choosing a starter set, and you can add any route you like.</p>';
  return list.map(r => { const last = S.mine.log.filter(l => l.route === r.id).at(-1); return `<div class="rt-row"><button data-open="${esc(r.id)}"><span style="font-weight:600">${esc(r.name)}</span><span class="p muted">${facts(r)}${last ? ` · last ${dayName(last.date)}` : ''}</span></button><button class="rt-small" data-out="${esc(r.id)}" aria-label="Remove ${esc(r.name)} from regulars">Remove</button></div>`; }).join('');
}

function settings() {
  const every = S.mine.every;
  return `${group('Try something new', [[4, 'Every 4th easy run'], [6, 'Every 6th'], [10, 'Every 10th'], [0, 'Never']].map(([n, t]) => chip(every === n, `data-every="${n}"`, t)).join(''))}
    ${group('Longest drive to a start', [10, 20, 30].map(n => chip(S.mine.drive === n, `data-drive="${n}"`, `${n} min`)).join(''))}
    <div class="rt-group"><span class="label">Start spots</span>${starts().map(s => `<div class="rt-row"><span class="p">${esc(s.name)}</span>${S.mine.starts.includes(s) ? `<button class="rt-small" data-unstart="${esc(s.id)}">Remove</button>` : ''}</div>`).join('')}
      <div class="rt-chips"><label class="rt-field" style="flex:1"><span class="label">Name this spot</span><input id="rt-spot" maxlength="30" placeholder="Cabin"></label></div><div class="rt-chips">${chip(false, 'data-do="spot"', 'Save where I am now')}</div></div>
    <div class="rt-group"><span class="label">Areas on this phone</span>${S.areas.map(a => `<div class="rt-row"><span class="p">${esc(a.label)}</span>${a.url ? '' : `<button class="rt-small" data-unarea="${esc(a.name)}">Remove</button>`}</div>`).join('')}</div>
    <div class="rt-group"><span class="label">Pairing with Claude</span>
      ${S.key ? `<div class="p muted">Vetted routes are locked so that only this phone can open them. ${S.book.made ? `Last ones came ${dayName(S.book.made.slice(0, 10))}.` : 'None have arrived yet.'}</div><div class="rt-chips">${chip(false, 'data-do="code"', 'Copy pairing code')}</div>`
        : `<div class="p muted">Pair this phone to get the routes Claude vets. Copy the code, then paste it to Claude in the Marathon project. The code is safe to share.</div><button class="rt-main" data-do="pair">Pair this phone</button>`}</div>`;
}

function page() {
  const list = runs(), { choices: c, note } = choices(), now = c[S.pick], due = S.run && !S.custom && newIsDue(S.run, S.mine.log, S.mine.every);
  return `<h1 class="page">Routes</h1>
  ${S.problem ? `<section class="alert"><b>Routes from Claude</b><div>${esc(S.problem)}</div></section>` : ''}
  ${!S.key ? '<section class="alert"><b>Pair this phone</b><div>Claude’s vetted routes come locked to your phone. It takes one copy and paste.</div><button class="rt-main" data-do="pair">Pair this phone</button></section>' : ''}
  ${S.toast ? `<div class="p" role="status">${esc(S.toast)}</div>` : ''}
  <div class="rt-days" role="group" aria-label="Which run">${list.map(r => chip(!S.custom && S.run?.date === r.date, `data-day="${r.date}"`, `${r.date === today() ? 'Today' : dayName(r.date)}<br><b>${r.miles} mi</b> ${WORKOUT_NAME[r.workout].toLowerCase()}`)).join('')}${chip(S.custom, 'data-do="custom"', 'Other<br><b>Any distance</b>')}</div>
  ${now ? `<div class="rt-map"><canvas id="rt-map" role="img" aria-label="Map of ${esc(now.route.name || 'the route')}, ${facts(now.route)}"></canvas><span class="rt-credit">© OpenStreetMap, Overture Maps</span></div>` : ''}
  ${S.marking ? marking() : ''}
  ${note ? `<p class="p" style="margin:0">${esc(note)}</p>` : ''}
  ${due && !c.some(x => x.tag === 'new') ? '<p class="p muted" style="margin:0">Good day for a new route, if you want one.</p>' : ''}
  ${c.length > 1 ? `<div class="rt-choices" role="group" aria-label="Choices">${c.map((x, i) => `<button class="rt-choice" aria-pressed="${i === S.pick}" data-pick="${i}"><span class="rt-tag ${x.route.vetted ? '' : 'warn'}">${TAG[x.tag](x.route)}</span><span style="font-weight:600">${esc(x.route.name || SHAPES[x.route.shape])}</span><span class="p muted">${facts(x.route)}</span></button>`).join('')}</div>` : now ? `<span class="rt-tag ${now.route.vetted ? '' : 'warn'}">${TAG[now.tag](now.route)}</span>` : ''}
  ${now ? detail(now) : S.run && !S.custom ? '<section class="card"><p class="p" style="margin:0">Claude hasn’t sent a route for this run yet.</p></section>' : ''}
  ${S.run ? now && !S.custom && !S.form ? '<button class="rt-second" data-do="form">Change distance, shape or start</button>' : form() : ''}
  <details class="lc" data-panel="regulars" ${S.panel === 'regulars' ? 'open' : ''}><summary><span style="font-size:16px;font-weight:600">Regular routes</span></summary>${regularList()}</details>
  ${waiting() ? `<section class="card"><div class="p"><b>${waiting()} note${waiting() === 1 ? '' : 's'} for Claude.</b> They already count on this phone. Send them so Claude’s next routes use them too.</div><button class="rt-main" data-do="ratings">Send to Claude</button></section>` : ''}
  <details class="lc" data-panel="settings" ${S.panel === 'settings' ? 'open' : ''}><summary><span style="font-size:16px;font-weight:600">Route settings</span></summary><div class="lift">${settings()}</div></details>`;
}

// ---------- drawing ----------

let shown = '';
function paint() {
  if (!root?.isConnected) return;
  const at = document.activeElement?.id;
  map?.close(); map = null;
  root.innerHTML = page();
  if (at) document.getElementById(at)?.focus();
  const canvas = root.querySelector('#rt-map');
  if (!canvas) return;
  const { route } = choices().choices[S.pick], points = pointsOf(route), p = points[0];
  map = new RouteMap(canvas, {
    roads: async (box, fine) => { const a = areaAt(p[0], p[1]); if (!a) throw new Error('no map'); await openArea(a); return ask('roads', { area: a.name, box, fine }); },
    onTap: t => {
      if (!S.marking || S.marking.to !== undefined || !t.near) return;
      if (S.marking.from === undefined) S.marking = { from: t.at };
      else if (t.at !== S.marking.from) S.marking = { from: Math.min(S.marking.from, t.at), to: Math.max(S.marking.from, t.at) };
      paint();
    } });
  map.points = points;
  if (shown === route.id && view?.w) Object.assign(map, { x: view.x, y: view.y, scale: view.scale });
  if (S.marking?.from !== undefined) map.marks = [{ from: S.marking.from, to: S.marking.to ?? S.marking.from + 1, rule: '' }];
  map.marks.push(...S.mine.rules.filter(r => r.route === route.id).map(r => ({ from: r.from, to: r.to, rule: r.rule })));
  map.here = S.here;
  const same = shown === route.id && view?.w, fit = map.fit.bind(map);
  if (same) { map.fit = () => { map.fit = fit; map.draw(); }; }
  view = map; shown = route.id;
}
let view = null;
const say = text => { S.toast = text; paint(); clearTimeout(say.t); say.t = setTimeout(() => { S.toast = ''; const el = root?.querySelector('[role=status]'); if (el?.textContent === text) el.remove(); }, 6000); };

// ---------- actions ----------

const locate = () => new Promise((done, fail) => navigator.geolocation ? navigator.geolocation.getCurrentPosition(p => done([p.coords.latitude, p.coords.longitude]),
  () => fail(new Error('Your location is off for this app. Turn it on in Settings, or pick a saved start.')), { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }) : fail(new Error('This phone does not share its location with the app.')));

async function spot() {
  const id = S.run.start || S.mine.start || starts()[0]?.id || 'here', s = startOf(id);
  if (s) return { lat: s.lat, lon: s.lon, trail: !!s.drive };
  const [lat, lon] = await locate();
  return { lat, lon };
}

async function make() {
  const miles = +root.querySelector('#rt-miles').value;
  Object.assign(S, { error: '', addArea: null });
  if (!(miles >= 1 && miles <= 30)) { S.error = 'Pick a distance from 1 to 30 miles.'; return paint(); }
  const again = S.made.length > 0 && miles === S.run.miles;
  S.run = { ...S.run, miles, seed: again ? (S.run.seed || 1) + 1 : 1 };
  S.busy = 'Finding routes…'; paint();
  try {
    const at = await spot(), area = areaAt(at.lat, at.lon);
    if (!area) { S.addArea = at; return; }
    await openArea(area);
    const { routes } = await ask('find', { area: area.name, run: { ...S.run, ...at, date: S.run.date || today(), time: S.run.date === today() ? new Date().toTimeString().slice(0, 5) : '' }, rules: localRules() });
    if (!routes.length) S.error = 'No route from here passes the checks. Try another distance, shape or start.';
    else {
      const start = S.run.start && S.run.start !== 'here' ? S.run.start : '';
      const used = new Set(), by = r => { const s = r.streets.find(x => !used.has(x)); used.add(s); return s; };
      S.made = routes.map(r => ({ ...r, id: 'phone-' + newId(), start, status: 'once', workouts: HARD.includes(r.workout) ? HARD : ['easy', 'long'], name: `${r.miles.toFixed(1)} mi ${(s => s ? 'by ' + s : SHAPES[r.shape].toLowerCase())(by(r))}` }));
      S.pick = 0;
    }
  } catch (e) { S.error = e.message; } finally { S.busy = ''; paint(); if (S.made.length) root.querySelector('.rt-map')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
}

async function addArea() {
  const at = S.addArea, name = 'phone-' + newId(), box = boxAround(at.lat, at.lon);
  S.busy = 'Starting the download…'; S.error = ''; paint();
  try {
    let step = '';
    const { bytes } = await ask('build', { name, box, index: url('area-index.json.gz') }, [], p => {
      step = p.step || step; S.busy = `${step} · ${(p.bytes / 1e6).toFixed(0)} MB`;
      const b = root?.querySelector('[data-do=make]'); if (b) b.textContent = S.busy;
    });
    await save('area:' + name, bytes);
    const area = { name, label: `Added ${dayName(today())}`, box };
    S.areas.push(area); opened.set(name, Promise.resolve());
    await save('areas', S.areas.filter(a => !a.url));
    S.addArea = null; S.busy = '';
    return make();
  } catch (e) { S.error = e.message; } finally { S.busy = ''; paint(); }
}

async function send(r) {
  const cues = r.cues.map(([mile, text, lat, lon]) => ({ mile, text, lat, lon })), name = r.name || `${r.miles} mi`;
  const file = new File([toGPX(pointsOf(r), name, cues)], name.replace(/[^\w.-]+/g, '-') + '.gpx', { type: 'application/gpx+xml' });
  if (navigator.canShare?.({ files: [file] })) { try { return await navigator.share({ files: [file] }); } catch (e) { if (e.name === 'AbortError') return; } }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: file.name });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 6e4);
  say('Saved the file. Open it in your watch app.');
}

/** Ratings as text Bryce can paste or share to Claude. The line at the end is for tools/book.mjs. */
function ratings() {
  const log = S.mine.log.filter(l => !l.sent), rules = S.mine.rules.filter(r => !r.sent), data = { log, rules, status: S.mine.status, tuned: S.mine.tuned, saved: S.mine.saved.filter(r => S.mine.status[r.id] && !S.book.routes.some(b => b.id === r.id)), every: S.mine.every, drive: S.mine.drive };
  const name = id => allRoutes().find(r => r.id === id)?.name || id;
  const lines = [...log.map(l => `${dayName(l.date)}: ${name(l.route)}, ${l.thumb === 'up' ? 'good' : 'would not run again'}${l.why ? ` (${l.why})` : ''}`),
    ...rules.map(r => `${r.rule === 'like' ? 'Likes' : 'Never again'}: ${r.miles} mi on ${name(r.route)}`),
    ...(S.mine.tuned ? [`Settings: a new route every ${S.mine.every || 'never'} easy runs, drives up to ${S.mine.drive} min`] : []),
    ...Object.entries(S.mine.status).map(([id, s]) => `${name(id)}: ${s.to === 'regular' ? 'add to regulars' : 'take out of regulars'}`)];
  return `Route ratings from the app for the Marathon project:\n${lines.join('\n')}\n\nroute-ratings ${JSON.stringify(data)}`;
}
async function copy(text, done) {
  try { await navigator.clipboard.writeText(text); say(done); }
  catch { S.problem = ''; prompt('Copy this:', text); }
}
const setStatus = (r, to) => {
  if (!S.book.routes.some(b => b.id === r.id) && !S.mine.saved.some(b => b.id === r.id)) S.mine.saved.push({ ...r, vetted: '' });
  S.mine.status[r.id] = { id: newId(), to };
};

const DO = {
  make, area: addArea,
  custom() { setRun({ miles: S.run?.miles || 5, workout: S.run?.workout || 'easy', date: today() }, true); },
  form() { S.form = true; },
  send: r => (send(r), false),
  regular(r) { const on = statusOf(r, mineStatus()) === 'regular'; setStatus(r, on ? 'out' : 'regular'); keep(); say(on ? 'Taken out of your regulars.' : 'Added to your regulars.'); return false; },
  mark() { S.marking = S.marking ? null : {}; if (S.marking) { paint(); root.querySelector('.rt-map').scrollIntoView({ behavior: 'smooth', block: 'start' }); return false; } },
  'mark-again'() { S.marking = {}; },
  async here() { if (S.here) S.here = null; else try { S.here = await locate(); } catch (e) { say(e.message); return false; } },
  async pair() { S.key = await makeKey(); await save('key', S.key); navigator.storage?.persist?.(); S.panel = 'settings'; await copy(S.key.code, 'Pairing code copied. Paste it to Claude in the Marathon project.'); return false; },
  code() { copy(S.key.code, 'Pairing code copied.'); return false; },
  async ratings() {
    const text = ratings();
    if (navigator.share) { try { await navigator.share({ text }); return false; } catch (e) { if (e.name === 'AbortError') return false; } }
    copy(text, 'Copied. Paste it to Claude in the Marathon project.'); return false;
  },
  async spot() {
    const name = root.querySelector('#rt-spot').value.trim();
    if (!name) { say('Give the spot a name first.'); return false; }
    try { const [lat, lon] = await locate(); S.mine.starts.push({ id: 'phone-' + newId(), name, lat, lon }); keep(); say(`Saved ${name}.`); } catch (e) { say(e.message); }
    return false;
  },
};

async function click(e) {
  const b = e.target.closest('button');
  if (!b || !root.contains(b)) return;
  const d = b.dataset, now = choices().choices[S.pick]?.route;
  if (d.do) { if (await DO[d.do](now) === false) return; }
  else if (d.day) { S.form = false; S.error = ''; setRun(runs().find(r => r.date === d.day)); }
  else if (d.pick) { S.pick = +d.pick; S.marking = null; }
  else if (d.workout) change({ workout: d.workout });
  else if (d.shape !== undefined) change({ shape: d.shape });
  else if (d.start) { change({ start: d.start }); if (starts().some(s => s.id === d.start)) { S.mine.start = d.start; keep(); } }
  else if (d.thumb) rate(now, d.thumb);
  else if (d.rule) {
    const points = pointsOf(now).slice(S.marking.from, S.marking.to + 1);
    let run = 0; for (let i = 1; i < points.length; i++) run += metres(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
    S.mine.rules.push({ id: newId(), rule: d.rule, route: now.id, from: S.marking.from, to: S.marking.to, miles: +(run / MILE).toFixed(2), line: packLine(points), date: today() });
    S.marking = null; keep(); return say(d.rule === 'like' ? 'Marked as a stretch you like.' : 'Marked. New routes will stay off it.');
  }
  else if (d.open) { const r = allRoutes().find(x => x.id === d.open); setRun({ miles: +milesOf(r).toFixed(2), workout: r.workout, date: today() }, true); S.made = []; S.panel = 'regulars'; S.shownRegular = r.id; S.pick = Math.max(0, choices().choices.findIndex(c => c.route.id === r.id)); scrollTo(0, 0); }
  else if (d.out) { setStatus(allRoutes().find(x => x.id === d.out), 'out'); S.panel = 'regulars'; keep(); }
  else if (d.every) { S.mine.every = +d.every; S.mine.tuned = newId(); S.panel = 'settings'; keep(); }
  else if (d.drive) { S.mine.drive = +d.drive; S.mine.tuned = newId(); S.panel = 'settings'; keep(); }
  else if (d.unstart) { S.mine.starts = S.mine.starts.filter(s => s.id !== d.unstart); S.panel = 'settings'; keep(); }
  else if (d.unarea) { S.areas = S.areas.filter(a => a.name !== d.unarea); S.panel = 'settings'; await drop('area:' + d.unarea); await save('areas', S.areas.filter(a => !a.url)); }
  else return;
  paint();
}
/** Change one thing about the run and keep the typed distance. */
function change(what) { const miles = +root.querySelector('#rt-miles')?.value; S.run = { ...S.run, ...(miles ? { miles } : {}), ...what }; S.panel = ''; }
function rate(r, thumb) {
  const old = S.mine.log.findIndex(l => l.route === r.id && l.date === S.run.date), tag = choices().choices[S.pick].tag;
  if (old >= 0 && S.mine.log[old].thumb === thumb) { S.mine.log.splice(old, 1); return keep(); }
  const entry = { id: newId(), route: r.id, date: S.run.date, workout: S.run.workout, thumb, why: '', fresh: tag !== 'regular' };
  old >= 0 ? S.mine.log[old] = { ...S.mine.log[old], ...entry } : S.mine.log.push(entry);
  // A liked route joins the regulars and a disliked one leaves, as agreed. Routes made on the phone wait until Claude has vetted them.
  if (thumb === 'down') setStatus(r, 'out'); else if (r.vetted && r.status !== 'regular') setStatus(r, 'regular');
  keep();
}

// ---------- hooks for index.html ----------

function mount(el) {
  if (el.querySelector('#routes')) return;
  root = Object.assign(document.createElement('div'), { id: 'routes' });
  el.replaceChildren(root);
  root.addEventListener('click', click);
  root.addEventListener('change', e => {
    if (e.target.id === 'rt-why') { const id = choices().choices[S.pick].route.id, l = S.mine.log.find(x => x.route === id && x.date === S.run.date); if (l) { l.why = e.target.value.trim(); l.sent = false; l.id = newId(); keep(); } }
    if (e.target.id === 'rt-miles') {
      const before = drives(S.run).length;
      S.run.miles = +e.target.value || S.run.miles;
      if (drives(S.run).length !== before) { if (!drives(S.run).some(t => t.id === S.run.start) && S.trailheads.some(t => t.id === S.run.start)) S.run.start = ''; paint(); }
    }
  });
  root.addEventListener('toggle', e => { if (e.target.dataset?.panel) S.panel = e.target.open ? e.target.dataset.panel : S.panel === e.target.dataset.panel ? '' : S.panel; }, true);
  if (!S.run) setRun(runs()[0] || { miles: 5, workout: 'easy', date: today() }, !runs().length);
  paint();
}

/** A small line for the Today and Week tabs: the best route for that day. */
function line(day) {
  const run = runOf(day);
  if (!run || run.date < today()) return '';
  const best = choices(run).choices[0]?.route;
  return `<button class="rt-line" data-route-day="${esc(run.date)}"><span class="label">Route</span><span>${best ? `${esc(best.name)} · ${milesOf(best).toFixed(2)} mi${offBy(best, run.miles) ? `, not ${run.miles}` : ''}` : 'Find a route'}</span></button>`;
}

window.Routes = {
  mount, line,
  setPlan(plan) { S.plan = plan; if (root?.isConnected && !S.busy && !S.custom && S.run && !runs().some(r => r.date === S.run.date && r.miles === S.run.miles)) { setRun(runs()[0] || { miles: 5, workout: 'easy', date: today() }, !runs().length); paint(); } },
  open(date) { const r = runs().find(x => x.date === date); if (r) { S.form = false; setRun(r); } },
};
ready.then(() => { if (root?.isConnected) { if (!S.custom && runs()[0] && !S.busy) setRun(runs().find(r => r.date === S.run?.date) || runs()[0]); paint(); } dispatchEvent(new Event('routes-ready')); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync().then(() => { if (!S.busy && !S.marking && document.activeElement?.tagName !== 'INPUT') paint(); }); });
