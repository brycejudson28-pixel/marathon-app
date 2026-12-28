# B&A Training

Home-screen training app for the B&A Trail Marathon (Sun 7 Mar 2027).

- `index.html`: the app. It reads everything from `plan.json`.
- `plan.json`: the data. The weekly review and plan updates rewrite only this file.
- `sw.js`: offline cache. It always fetches the newest plan first.
- `routes/`: the Routes section. `engine.js` makes routes, `checks.js` checks them, `packs/` holds the maps. `routes/README.md` is the full guide, and `VETTING.md` says how Claude vets one.
- `tools/`: map builder, vetting tool and private route book. They run on a computer, not in the app.
- `tests/`: `node --test tests/*.test.js`. The Washington file takes about five minutes.

This repo is public. Start points, addresses, past runs and trip plans never go in it. Vetted routes are published only in locked form.
