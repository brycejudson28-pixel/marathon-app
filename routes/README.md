# Route planner guide

For Claude in the Marathon project, and anyone else who runs or changes this. `VETTING.md` is the step-by-step for checking one route. This page is everything around it.

**This repo is public.** Start points, past runs, preferences, trip places and vetted routes are private. They live in the route book, outside the repo. Vetted routes reach the phone in locked form. Start spots, past runs and preferences never go in the repo, not even locked.

## What it does

The training app has a Routes tab. For each run in `plan.json` it shows, in this order:

1. The routes Claude picked for that date.
2. Regular routes that fit the distance and workout, least recently run first.
3. Routes the phone makes itself, marked "Not vetted".

Routes are within 0.05 miles of the plan, counted from the door and back. When one is not, the app shows the difference in a warning. The runner can send one to a watch app as a GPX file, rate it, and mark stretches as good or never again.

Maps in the app: Hudson, Annapolis, and Washington, D.C. with Arlington and nearby Maryland. "Add this area" builds a map on the phone for anywhere else in the US.

## Who does what

| Marathon project | Run route planner project |
|---|---|
| Picks and checks the route for each run | Engine, checks, maps and the app itself |
| Keeps the route book: starts, regulars, preferences, ratings | New regions, new data sources |
| Changes `closures.json` and `trailheads.json` | Anything under "Ask first" below |

## First-time setup

Do this once. Keep the book and the key in the Marathon project's own files, never in the repo.

1. Make a key: `node tools/book.mjs key --book BOOK --key KEYFILE`. It prints a code. The code is safe to share; the key file is not.
2. Send that code to the Run route planner project. It locks the starter routes for you and puts them at `routes/book.locked.json`.
3. Open it: `node tools/book.mjs take --book BOOK --key KEYFILE`. Then run `list` to see the regular routes. Phones already paired in that book stay paired. The file holds only routes, so add the rest yourself: `known --strava runs.json` for past runs, `prefer` for liked and avoided roads, and `start` to give a start a better name.
4. Ask the runner to open Routes in the app, tap "Pair this phone", and paste the code it copies. Add it with `node tools/book.mjs pair --book BOOK --code CODE`.
5. Publish, below.

## Each week

1. **Take in ratings.** When the runner pastes a message with a `route-ratings` line, save it to a file and run `ratings --from FILE`. It updates past runs, avoided and liked stretches, and regulars. A line starting `VET THIS` is a route made on the phone that they want as a regular: check it with `VETTING.md` first.
2. **Pick routes.** For each run in the plan, use a regular that fits: `list` shows them.
   - Rotate. Do not repeat last week's route when another fits.
   - About one easy or long run in six gets a new route. Tempo and interval runs always use a proven one. The runner sets the number in the app, and `ratings` brings it in.
   - No route for rest, lifting or team practice.
   - For a run of about 12 miles or more in Hudson, compare a trailhead start (`trailheads.json`). In Annapolis the start is always on foot.
3. **Recheck a regular** close to the run: `recheck --route ID --date 2026-12-30 --start 15:30`. It covers weather, daylight and closures without opening photos. Then do the web search for closures that it asks for.
4. **Vet a new route** with `VETTING.md`, then `add` it. Use `--status new`. After a good rating, make it `regular`.
5. **Set the day:** `day --date 2026-12-30 --miles 5 --workout easy --pick ID,ID`. Miles and workout have to match the plan, or the app ignores the pick.
   - It refuses a route more than 0.05 miles off, counted from the door. For a regular up to 0.3 miles off, `--off "Why it is fine."` allows it, and the app shows the reason. `publish` measures every coming run again.
   - A line that does not begin at the start needs its door distance: `add ... --door 0.25` is the miles one way, on foot. The app leads with the total. It hints at where the start is, so keep it out of `plan.json`, commit messages and every readable file.
   - A line drawn by hand never went through the checks. `add` refuses it without `--unchecked "What was looked at instead."`, and the app then says "Not vetted". Never write a `vet.json` by hand to get around that. Ask the Run route planner project for a checked route instead.
   - `correct --route ID` sets either one on a route already in the book.
6. **Publish:** `publish` writes `routes/locked.json`. Commit only that file and push it to `main`. The app has it a few minutes later. Stretches the runner marks stay on the phone, but routes the phone makes itself do not know about past runs or about preferences given in chat.

`plan.json` drives the tab. When its dates run out, the app shows no runs, so update the plan before picking routes. The top of `tools/book.mjs` lists every command and option.

## Usage

A full check of one new route costs roughly 10,000 to 20,000 tokens, nearly all of it photo pages at about 1,700 each. A recheck prints about 200 tokens, plus one web search. These are estimates from page sizes, not readings from a meter. To keep it low:

- Reuse regulars. That is most weeks' cheapest and best choice.
- Look at route A's pages first. Open B and C only when A is rejected or a backup is wanted.
- Do not vet the same route twice. A recheck is enough unless the route changed, a rating complained, or it is more than about a year old.

## What you can change

Small settings that need no code:

- **Preferences:** `prefer --rule avoid` or `like`, from what the runner said or rated. Say where it came from in `--why`. An avoid is never broken. Never guess one.
- **Starts:** `start`. Private, so they stay in the book.
- **Regulars:** `status --route ID --status regular`, `new`, `once` or `out`.
- **Long closures:** `routes/closures.json`. Each has a name, a reason, first and last dates, the official source, the day it was checked, and `line`, the closed stretch as an encoded polyline. Remove one when the source says it reopened.
- **Trailheads:** `routes/trailheads.json`. Public trailheads only. Give a source for parking, hours, water and bathrooms, and write "not confirmed" when there is none.

After changing either JSON file, run `node --test tests/checks.test.js`. If a test fails, undo the change.

## Ask first

Send these to the Run route planner project instead of editing: `engine.js`, `checks.js`, `worker.js`, `app.js`, `area.js`, `lock.js`, `sw.js`, the maps, and everything in `tools/`. A large change to how routes are made or judged also needs the runner's OK.

A good request has:

- what the runner wanted, or what went wrong
- the command you ran and what it printed
- which photo or mile shows the problem
- the change you recommend, and why

Leave out addresses and start points unless the problem depends on them. If you see the same problem twice, or the runner complains about the same thing twice, recommend a change without waiting to be asked.

## How it works

1. **Map.** `packs/` holds each area as roads and paths joined at junctions, from Overture Maps, with state records for shoulders, speed limits and traffic, and ground heights. `tools/build_pack.py` makes them.
2. **Cost.** The engine gives every road a cost from its size, traffic, sidewalk, shoulder, hills and surface, then adjusts it for the workout and for liked and proven roads. Avoided roads are removed.
3. **Search.** It builds loops, lollipops and out and backs that keep the cost low and the distance right. An out and back turns around exactly halfway.
4. **Checks.** `checks.js` rejects a route that is off by more than 0.05 miles, repeats too much, uses a busy road with no safe place to run, crosses an unsafe spot, or does not suit the workout. What it cannot settle becomes a `LOOK` line.
5. **Vetting.** Claude looks at photos, the day and the preferences. The checks alone are never enough to recommend a route.
6. **Locking.** `lock.js` encrypts the published file for each paired phone. The phone's private key never leaves it, so a lost phone or an erased app means pairing again.

A busy road is allowed only with a sidewalk, a wide shoulder, or a past run on it. Past runs come from Strava, and count as proof that a road is fine.

## Known limits

- Closures are checked live only on Maryland state roads. Everywhere else needs a web search.
- Shoulder records were wrong for 3 of 16 wide ones in a Hudson test. Always look at the photo.
- There is no data for street lighting, ice, dogs or crime.
- Ohio, Kentucky, Maryland, Pennsylvania, D.C. and northern Virginia have state traffic records. Elsewhere the engine judges by road type, and is more cautious.
- "Add this area" reads Overture's monthly release, and old releases go offline. `.github/workflows/map-index.yml` refreshes the index twice a month.
- Drive times to trailheads are estimates.

## When something breaks

| You see | Do this |
|---|---|
| The app shows an old version | Close it and open it again, twice. |
| "The newest routes were not locked for this phone" | Pair again with the code the app shows, then publish. |
| `Could not reach` in the output | Treat it as unknown. Check by hand and say so. |
| No route passes | Try another shape, then a route run before. Never loosen a check other than repeats. |
| A map or tool fails | Send the command and its output to the Run route planner project. |
