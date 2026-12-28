// Weather, warnings, daylight and road closures for one run.
import { execFile } from 'node:child_process';
import { decodePolyline, metres } from '../routes/engine.js';
import { sunset } from '../routes/checks.js';
import { closedOn, runsAlong } from '../routes/library.js';
import { readFileSync } from 'node:fs';

const LONG = JSON.parse(readFileSync(new URL('../routes/closures.json', import.meta.url), 'utf8'));
/** Long closures from routes/closures.json that are in force that day (today when no day is given). */
export const longClosures = date => closedOn(LONG, date || new Date().toLocaleDateString('en-CA'));

// curl follows this machine's proxy settings; Node's own fetch does not always.
export const get = (url, seconds = 25) => new Promise(done =>
  execFile('curl', ['-sfL', '-m', String(seconds), '-A', 'route-vetting', url], { encoding: 'buffer', maxBuffer: 5e7 }, (err, body) => done(err ? null : body)));
const getJSON = async url => { try { return JSON.parse(await get(url)); } catch { return null; } };

const offset = (date, zone) => { const s = new Date(`${date}T12:00:00Z`).toLocaleString('en-US', { timeZone: zone, timeZoneName: 'longOffset' }); return s.match(/GMT([+-]\d\d:\d\d)?/)[1] || 'Z'; };

// Where to look for closures by hand. Only Maryland's state roads have a feed that is free and current.
const PLACES = [
  { name: 'Hudson', box: [-81.6, 41.13, -81.3, 41.35], pages: ['https://hudson.oh.us/m/newsflash?cat=1%2C20 (city news)', 'https://www.nps.gov/cuva/planyourvisit/conditions.htm (towpath and national park)'] },
  { name: 'Washington, D.C.', box: [-77.2, 38.76, -76.9, 39.05], pages: ['https://mpdc.dc.gov/newsroom (police street closures for events and security)', 'https://ddot.dc.gov/newsroom (weekly traffic advisories)', 'https://www.nps.gov/nama/planyourvisit/conditions.htm (the Mall)', 'https://www.nps.gov/rocr/planyourvisit/conditions.htm (Rock Creek)', 'https://www.nps.gov/choh/planyourvisit/conditions.htm (C&O towpath)', 'https://www.nps.gov/gwmp/planyourvisit/conditions.htm (Mount Vernon Trail)'] }];

/** The conditions for a run: { begin, finish, sunset, zone, hours, alerts, closures, missing }. */
export async function theDay({ lat, lon, miles, date, start, pace = '9:00' }) {
  const day = { alerts: [], hours: [], closures: null, zone: 'America/New_York', missing: [], long: longClosures(date).filter(c => decodePolyline(c.line).some(p => metres(p[0], p[1], lat, lon) < 40000)) };
  const [point, alerts] = await Promise.all([getJSON(`https://api.weather.gov/points/${lat.toFixed(3)},${lon.toFixed(3)}`),
    getJSON(`https://api.weather.gov/alerts/active?point=${lat.toFixed(3)},${lon.toFixed(3)}`)]);
  if (point) day.zone = point.properties.timeZone;
  if (date && start) {
    const [min, sec] = pace.split(':'), minutes = miles * (+min + +sec / 60);
    day.begin = new Date(`${date}T${start}:00${offset(date, day.zone)}`);
    day.finish = new Date(+day.begin + minutes * 6e4);
    day.sunset = sunset(date, lat, lon);
  }
  const hourly = point && await getJSON(point.properties.forecastHourly);
  if (hourly && day.begin) for (const h of hourly.properties.periods) if (new Date(h.endTime) > day.begin && new Date(h.startTime) < day.finish)
    day.hours.push(`${h.temperature}°F, wind ${h.windSpeed} ${h.windDirection}, ${h.probabilityOfPrecipitation?.value ?? 0}% rain or snow, ${h.shortForecast}`);
  if (!day.hours.length) day.missing.push('forecast');
  // Warnings are for now. One that ends before the run starts says nothing about it.
  if (alerts) day.alerts = alerts.features.filter(f => !day.begin || new Date(f.properties.ends || f.properties.expires) > day.begin).map(f => `${f.properties.event} until ${f.properties.ends || f.properties.expires}`); else day.missing.push('weather alerts');
  day.place = PLACES.find(p => lat > p.box[1] && lat < p.box[3] && lon > p.box[0] && lon < p.box[2]);
  if (lat > 37.9 && lat < 39.73 && lon > -79.5 && lon < -75) {
    const got = await getJSON('https://chartexp1.sha.maryland.gov/CHARTExportClientService/getActiveClosureMapDataJSON.do');
    if (got) day.closures = got.data || []; else day.missing.push('Maryland road closures');
  }
  return day;
}

export function printDay(day, date) {
  const time = d => d.toLocaleTimeString('en-US', { timeZone: day.zone, hour: 'numeric', minute: '2-digit' });
  if (day.begin) console.log(`${date}, ${time(day.begin)} to ${time(day.finish)}, sunset ${time(day.sunset)}`);
  console.log(`Weather: ${[...new Set(day.hours)].join(' / ') || 'none found'}. Alerts: ${day.alerts.join('; ') || 'none'}`);
  console.log(`Closures: ${day.closures ? 'only Maryland state roads were checked' : 'NOT CHECKED here'}. Search the web for the trails and main roads on the route${day.place ? `, and look at ${day.place.pages.join(', ')}` : ', and the news page of the town'}`);
  for (const c of day.long) console.log(`Closed that day, from routes/closures.json: ${c.name}. Checked ${c.checked}: ${c.source}`);
  if (day.missing.length) console.log(`Could not reach: ${day.missing.join(', ')}`);
}

/** Closures within 60 m of a route's points. */
export const closuresOn = (day, points) => [...(day.long || []).filter(c => runsAlong(points, c.line)).map(c => `${c.name}: ${c.why}`), ...(day.closures || []).filter(c => c.lat && points.some(p => metres(p[0], p[1], +c.lat, +c.lon) < 60)).map(c => c.description || c.name)];
