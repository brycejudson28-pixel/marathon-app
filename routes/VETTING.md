# Vetting a route

How Claude makes and checks a running route before recommending it. The engine only proposes routes. A route is recommended after a person-level look: photos, conditions and preferences.

**This repo is public.** Start points, addresses, past runs, preferences, trip plans and everything the tool writes stay out of it. Work in a folder outside the repo, such as `/tmp/vet`.

## You need

- Node 22 or newer. No packages to install. Playwright with Chromium draws the photo sheets; without it they are left as HTML files.
- `curl` access to `api.weather.gov`, `chartexp1.sha.maryland.gov`, and the state photo server: `mdgeodata.md.gov`, `maps.ohio.gov`, `imagery.pasda.psu.edu` or `kyraster.ky.gov`.
- Maps in this repo: Annapolis and Hudson. Any other place needs a map first (`tools/build_pack.py`, with `--out` outside the repo).

## Steps

1. **Read the run.** Miles, workout, date, start time and start point from the plan. A run set by time uses the plan's estimated miles. `easy`, `long`, `tempo` and `intervals` are the workout names. Warmup and cooldown count toward the miles. No route for rest, lifting or team practice.

2. **Gather proven roads.** Save the answers of Strava's `list_activities` as JSON files outside the repo. Two pages of recent runs near the start are enough. Roads in them count as proven, which lets a route use one that the map alone cannot clear.

3. **Write the preferences** that apply near this start to a file outside the repo:

   ```json
   { "roads": [
     { "rule": "avoid", "name": "Main Street", "near": [41.24, -81.44], "within": 3, "why": "Too many lights", "source": "said", "date": "2026-12-28" },
     { "rule": "like", "name": "Example Trail", "near": [41.24, -81.44], "within": 10, "why": "Shade", "source": "said", "date": "2026-12-28" }
   ] }
   ```

   `within` is in miles. Use only what the runner said, rated or agreed to. An `avoid` is never broken.

4. **Run the tool.**

   ```sh
   node tools/vet.mjs --lat LAT --lon LON --miles 5 --workout easy --date 2026-12-30 --start 15:30 --pace 9:00 \
     --strava runs.json --prefs prefs.json --out /tmp/vet/wed
   ```

   It takes a few seconds. It keeps only routes within 0.05 miles that pass every automatic check, then prints the best three, A to C, with a `LOOK` line for each thing a check could not settle. `--shape loop`, `lollipop` or `outback` changes the shape. `--trail` favors trails, for a run that starts at a trailhead. The top of `tools/vet.mjs` lists the rest.

5. **Look at each photo sheet**, `sheet-A.jpg` and so on. The map is on top and photos of the flagged spots, plus samples along the way, are below. Dots mark the route.

   Reject a route when a photo shows any of these:
   - no visible path, or dirt track where the map says road
   - a private drive, a closed gate, or a turnaround in someone's driveway
   - a busy road where the recorded shoulder is missing or is grass
   - a busy crossing with no light, crosswalk or clear view

   A recorded shoulder always needs a photo. In a test near Hudson, 3 of 16 wide ones were not there, all on 35 mph roads in town. Trees and shadows hide things: say so instead of guessing.

6. **Check the day.** Read the printed weather, alerts, daylight and closures. Anything under `Could not reach` is unknown, not fine. Search the web for closures or events on the named trails and main roads. Search for the trail or road, never for the runner's address.

7. **Compare with preferences and past runs.** Lots of proven road is good for workouts. For an easy run it is fine either way.

8. **Decide.** Pick the best route and up to two backups. If none is good, run again with another `--shape`, up to three rounds. Then offer a route run before, or say there is no vetted route and why. `--allow-repeats` loosens the repeats check only, and has to be mentioned when used. Never loosen another check.

## What to report for each route

- Distance, climb, percent repeated and busy crossings, as printed.
- One sentence on why it was picked.
- What to watch for on the run.
- **Not confirmed:** everything that no source or photo settled.
- The GPX file. Its markers are the turns.

## What the tool does not know

The photos are up to a few years old. Surface is recorded for few neighborhood streets, sidewalks are incomplete, and there is no street lighting. Ice, snow, dogs and new construction are not in any source.

## If something is wrong

A preference is yours to change. A problem with the engine, the checks or the tool goes to the Run route planner project: say what went wrong, give the command and what it printed, and recommend a change. Do not edit this code from another project.
