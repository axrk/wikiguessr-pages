// Client-side replacement for the original FastAPI backend.
//
// The page still calls `fetch('api/...')` exactly as it did against the Python server; this file intercepts those
// calls and answers them from handlers registered by the mode modules (flags.js, tableaux_api.js, articles.js).
// Anything that is not `api/...` goes to the real fetch.
//
//   API.route('POST', 'api/flags/guess/:id', async ({ params, query, body }) => ({ ok: true }))
//
// A handler returns a JSON-able value, or throws `new API.HttpError(409, 'Manche terminée')` (the page shows `detail`).
(function () {
  const routes = [];
  class HttpError extends Error {
    constructor(status, detail) { super(detail); this.status = status; this.detail = detail; }
  }
  function route(method, pattern, fn) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:([a-z]+)/gi, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method: method.toUpperCase(), re, keys, fn });
  }
  const realFetch = window.fetch.bind(window);
  function jsonResponse(status, data) {
    return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  }
  window.fetch = async function (input, init) {
    const raw = typeof input === 'string' ? input : (input && input.url) || String(input);
    const u = new URL(raw, document.baseURI);
    const base = new URL('.', document.baseURI).pathname;          // "/" locally, "/<repo>/" on GitHub Pages
    if (u.origin !== location.origin || !u.pathname.startsWith(base + 'api/')) return realFetch(input, init);
    const path = u.pathname.slice(base.length);
    const method = ((init && init.method) || (typeof input !== 'string' && input.method) || 'GET').toUpperCase();
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.re.exec(path);
      if (!m) continue;
      const params = {}; r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      let body = null;
      if (init && init.body) { try { body = JSON.parse(init.body); } catch { body = null; } }
      try {
        return jsonResponse(200, await r.fn({ params, query: Object.fromEntries(u.searchParams), body }));
      } catch (e) {
        if (e instanceof HttpError) return jsonResponse(e.status, { detail: e.detail });
        console.error(e);
        return jsonResponse(500, { detail: 'Erreur interne' });
      }
    }
    return jsonResponse(404, { detail: 'Not found' });
  };
  // Cached JSON files of data/ (fetched once).
  const cache = {};
  function loadJSON(path) { return cache[path] || (cache[path] = realFetch(path).then(r => { if (!r.ok) throw new Error(path); return r.json(); })); }
  function loadText(path) { return realFetch(path).then(r => { if (!r.ok) throw new Error(path); return r.text(); }); }
  window.API = { route, HttpError, loadJSON, loadText };
})();
