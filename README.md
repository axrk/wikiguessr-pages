# Wikiguessr (static / GitHub Pages)

Wikiguessr without a server: the game logic that lived in a FastAPI backend now runs in the browser.
Three modes: Articles (Pedantix-style on fr.wikipedia), Drapeaux, Tableaux.

## How it works
- `js/shim.js` intercepts the page's `fetch('api/...')` calls and answers them from handlers in `js/flags.js`,
  `js/tableaux_api.js` and `js/articles.js`, so `index.html` is almost the original front end.
- Articles are fetched live from the Wikipedia API (CORS) in the visitor's browser. Hint data (word vectors, lemmas,
  categories) is pre-built into `data/articles/` by `tools/build_web_data.py` (needs the original project's Python env).
- Flags come from flagcdn.com, paintings from WikiArt (hotlinked, no referrer).
- All answers are in the page, so a determined visitor can look them up: fine for a hobby game.

## Run locally
    python3 -m http.server 8000     # then open http://localhost:8000

## Deploy
Push to `main`; enable Settings → Pages → Source: **GitHub Actions**. The site works under a subpath (all URLs are relative).

## Tests
    node tests/articles.test.mjs
