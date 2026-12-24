// Drapeaux mode, ported from flags.py. Rounds live in memory in the browser tab; the helpers (geometry, hints,
// country table) are exported as window.FlagsCore for tableaux_api.js, which shares them.
(function () {
  const { HttpError, loadJSON } = API;
  const MICRO_RADIUS_KM = 150;
  const R_EARTH = 6371.0;
  const ARTICLES = new Set(['le', 'la', 'les', 'l', 'de', 'du', 'des', 'd', 'the', 'of', 'et', 'and']);
  const rad = d => d * Math.PI / 180;
  const deg = r => r * 180 / Math.PI;

  function norm(s) {
    s = String(s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    return s.split(/[^a-z0-9]+/).filter(Boolean).filter(t => !ARTICLES.has(t)).map(t => (t === 'st' ? 'saint' : t === 'ste' ? 'sainte' : t)).join('');
  }
  function withinOneEdit(a, b) {
    if (a === b) return true;
    const la = a.length, lb = b.length;
    if (Math.abs(la - lb) > 1) return false;
    if (la === lb) {
      const diff = [];
      for (let i = 0; i < la; i++) if (a[i] !== b[i]) diff.push(i);
      if (diff.length === 1) return true;
      return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]];
    }
    if (la > lb) [a, b] = [b, a];
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return a.slice(i) === b.slice(i + 1);
  }

  function haversine(lat1, lon1, lat2, lon2) {
    const p1 = rad(lat1), p2 = rad(lat2);
    const a = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
    return R_EARTH * 2 * Math.asin(Math.sqrt(a));
  }
  // Direction as seen on the flat world map: within 5000 km the shortest way across the antimeridian is used.
  function flatBearing(lat1, lon1, lat2, lon2, km) {
    let dlon = lon2 - lon1;
    if (km <= 5000) dlon = ((((dlon + 180) % 360) + 360) % 360) - 180;
    const dx = dlon * Math.cos(rad((lat1 + lat2) / 2));
    return (deg(Math.atan2(dx, lat2 - lat1)) + 360) % 360;
  }
  const COMPASS = ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ouest', 'ouest', 'nord-ouest'];
  const compass = d => COMPASS[Math.floor((d + 22.5) / 45) % 8];
  const HEAT = [[300, 4, 'brûlant'], [1000, 3, 'chaud'], [2500, 2, 'tiède'], [5000, 1, 'froid']];
  function heat(km) {
    for (const [limit, level, label] of HEAT) if (km < limit) return { level, label };
    return { level: 0, label: 'glacial' };
  }
  const ARROWS = { nord: '↑', 'nord-est': '↗', est: '→', 'sud-est': '↘', sud: '↓', 'sud-ouest': '↙', ouest: '←', 'nord-ouest': '↖' };
  const loc = d => (d === 'est' || d === 'ouest' ? 'à l’' + d : 'au ' + d);
  function kmLabel(km) {
    if (km < 100) return 'moins de 100 km';
    const step = km < 1000 ? 10 : km < 5000 ? 50 : 100;
    return '≈ ' + String(Math.round(km / step) * step).replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f') + ' km';
  }
  const REL = { voisin: ['Voisin', 3], sousregion: ['Même sous-région', 2], continent: ['Même continent', 1], autre: ['Autre continent', 0] };
  const HEAT_LABELS = ['glacial', 'froid', 'tiède', 'chaud', 'brûlant'];

  const TERR = {
    '580': 'Îles Mariannes du Nord', '850': 'Îles Vierges des États-Unis', '316': 'Guam', '016': 'Samoa américaines',
    '630': 'Porto Rico', '239': 'Géorgie du Sud-et-les Îles Sandwich du Sud', '086': 'Territoire britannique de l’océan Indien',
    '654': 'Sainte-Hélène', '612': 'Îles Pitcairn', '660': 'Anguilla', '238': 'Îles Malouines', '136': 'Îles Caïmans',
    '060': 'Bermudes', '092': 'Îles Vierges britanniques', '796': 'Îles Turques-et-Caïques', '500': 'Montserrat',
    '832': 'Jersey', '831': 'Guernesey', '833': 'Île de Man', '570': 'Niue', '184': 'Îles Cook', '533': 'Aruba',
    '531': 'Curaçao', '732': 'Sahara occidental', '666': 'Saint-Pierre-et-Miquelon', '876': 'Wallis-et-Futuna',
    '663': 'Saint-Martin', '652': 'Saint-Barthélemy', '258': 'Polynésie française', '540': 'Nouvelle-Calédonie',
    '260': 'Terres australes françaises', '248': 'Åland', '304': 'Groenland', '234': 'Îles Féroé', '446': 'Macao',
    '344': 'Hong Kong', '334': 'Îles Heard-et-McDonald', '574': 'Île Norfolk', '534': 'Sint Maarten', '010': 'Antarctique',
  };

  let COUNTRIES, BY_NUM, CANDS, SEMIO, ILLUS, ready = null;
  function init() {
    return ready || (ready = (async () => {
      const [countries, semio, illus] = await Promise.all([loadJSON('data/flags.json'), loadJSON('data/semiologie.json'), loadJSON('data/flag_illustrations.json')]);
      COUNTRIES = countries; ILLUS = illus; BY_NUM = {}; SEMIO = {};
      countries.forEach(c => { if (c.num) BY_NUM[c.num] = c; });
      semio.forEach(e => { SEMIO[e.id] = e; });
      CANDS = new Map();
      countries.forEach((c, i) => {
        for (const n of [c.nom, c.en, ...(c.aliases || [])]) {
          const k = norm(n);
          if (!k) continue;
          if (!CANDS.has(k)) CANDS.set(k, new Set());
          CANDS.get(k).add(i);
        }
      });
      window.FlagsCore.COUNTRIES = COUNTRIES;
      window.FlagsCore.BY_NUM = BY_NUM;
    })());
  }
  const only = set => (set.size === 1 ? set.values().next().value : null);
  function findCountry(guess) {
    const g = norm(guess);
    if (!g) return null;
    const exact = CANDS.get(g);
    if (exact) return only(exact);
    if (g.length < 7) return null;
    const near = new Set();
    for (const [k, s] of CANDS) if (withinOneEdit(g, k)) s.forEach(i => near.add(i));
    return only(near);
  }
  function nameMatches(guess, idx) {
    const set = CANDS.get(norm(guess));
    return (set && set.has(idx)) || findCountry(guess) === idx;
  }
  function nameHint(gi, ti) {
    const g = COUNTRIES[gi], t = COUNTRIES[ti];
    const km = haversine(g.lat, g.lon, t.lat, t.lon);
    const d = compass(flatBearing(g.lat, g.lon, t.lat, t.lon, km));
    let kind, zone = null;
    if ((g.voisins || []).includes(t.a2)) kind = 'voisin';
    else if (g.sousregion === t.sousregion) { kind = 'sousregion'; zone = g.sousregion; }
    else if (g.continent === t.continent) { kind = 'continent'; zone = g.continent; }
    else kind = 'autre';
    const [label, floor] = REL[kind];
    const level = Math.max(heat(km).level, floor);
    const h = { level, label: HEAT_LABELS[level] };
    const rel = label + (zone ? ` · ${zone}` : '');
    return { known: true, nom: g.nom, kind, relation: label, zone, km: Math.round(km), km_label: kmLabel(km), dir: d, arrow: ARROWS[d],
      dir_label: loc(d), heat: h, text: `${g.nom} : ${rel}, ${kmLabel(km)}, la réponse est ${loc(d)} (${h.label})` };
  }
  function clickHint(km, brg, clicked) {
    const d = compass(brg), h = heat(km), where = clicked || 'en pleine mer';
    return { clicked, km: Math.round(km), km_label: kmLabel(km), dir: d, arrow: ARROWS[d], dir_label: loc(d), heat: h,
      text: `Clic : ${where}, ${kmLabel(km)}, la réponse est ${loc(d)} (${h.label})` };
  }

  // nearest border point of a country, from the TopoJSON the map already uses
  const ALIAS = { Somaliland: '706', 'N. Cyprus': '196', Kosovo: 'XKX' };
  const segCache = {};
  function arcPoints(t, i) {
    const [sx, sy] = t.transform.scale, [tx, ty] = t.transform.translate;
    let x = 0, y = 0;
    return t.arcs[i].map(([dx, dy]) => {
      x += dx; y += dy;
      const lon = rad(x * sx + tx), lat = rad(y * sy + ty);
      return [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
    });
  }
  function countrySegments(t, num) {
    if (num in segCache) return segCache[num];
    const ids = new Set();
    const walk = x => { for (const y of x) { if (Array.isArray(y)) walk(y); else ids.add(y >= 0 ? y : ~y); } };
    for (const g of t.objects.countries.geometries) {
      if ((g.id || ALIAS[g.properties && g.properties.name]) === num) walk(g.arcs);
    }
    const segs = [];
    for (const i of ids) { const pts = arcPoints(t, i); for (let k = 0; k + 1 < pts.length; k++) segs.push([pts[k], pts[k + 1]]); }
    return (segCache[num] = segs.length ? segs : null);
  }
  async function distanceToCountry(lat, lon, c) {
    const seg = c.num ? countrySegments(await loadJSON('static/vendor/countries-50m.json'), c.num) : null;
    if (!seg) { const km = haversine(lat, lon, c.lat, c.lon); return [km, flatBearing(lat, lon, c.lat, c.lon, km)]; }
    const la = rad(lat), lo = rad(lon);
    const p = [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
    let best = -2, bq = null;
    for (const [a, b] of seg) {
      const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const den = Math.max(ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2], 1e-18);
      const t = Math.min(1, Math.max(0, ((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1] + (p[2] - a[2]) * ab[2]) / den));
      const q = [a[0] + t * ab[0], a[1] + t * ab[1], a[2] + t * ab[2]];
      const n = Math.hypot(q[0], q[1], q[2]);
      q[0] /= n; q[1] /= n; q[2] /= n;
      const cos = q[0] * p[0] + q[1] * p[1] + q[2] * p[2];
      if (cos > best) { best = cos; bq = q; }
    }
    const qlat = deg(Math.asin(Math.max(-1, Math.min(1, bq[2])))), qlon = deg(Math.atan2(bq[1], bq[0]));
    const km = R_EARTH * Math.acos(Math.max(-1, Math.min(1, best)));
    return [km, flatBearing(lat, lon, qlat, qlon, km)];
  }

  window.FlagsCore = { init, norm, haversine, clickHint, distanceToCountry, TERR, MICRO_RADIUS_KM, COUNTRIES: null, BY_NUM: null };

  const GAMES = new Map();
  let deck = [];
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('');
  function draw() {
    if (!deck.length) {
      deck = COUNTRIES.map((_, i) => i);
      for (let i = deck.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [deck[i], deck[j]] = [deck[j], deck[i]]; }
    }
    return deck.pop();
  }
  function getGame(id) {
    const g = GAMES.get(id);
    if (!g) throw new HttpError(404, 'Manche inconnue');
    return g;
  }
  function reveal(c, g) {
    return { nom: c.nom, cap: c.cap, sym: c.sym, num: c.num, lat: c.lat, lon: c.lon, micro: c.micro, a2: c.a2, assisted: !!g.assisted,
      histoire: c.histoire || '', illus: ILLUS[c.a2] || [], tags: c.tags || [], semio: (c.tags || []).filter(t => SEMIO[t]).map(t => SEMIO[t]) };
  }
  const flagUrl = (c, w) => `https://flagcdn.com/w${w}/${c.a2.toLowerCase()}.png`;

  API.route('POST', 'api/flags/new', async () => {
    await init();
    const id = newId(), idx = draw();
    GAMES.set(id, { idx, stage: 1 });
    while (GAMES.size > 500) GAMES.delete(GAMES.keys().next().value);
    const c = COUNTRIES[idx];
    return { id, total: COUNTRIES.length, img: flagUrl(c, 640), img_large: flagUrl(c, 2560) };   // straight from flagcdn: no server to proxy it
  });
  API.route('GET', 'api/flags/names', async () => {
    await init();
    const out = { ...TERR };
    for (const [n, c] of Object.entries(BY_NUM)) out[n] = c.nom;
    return out;
  });
  API.route('POST', 'api/flags/name', async ({ body }) => {
    await init();
    const g = getGame(body.id);
    if (g.stage === 3) throw new HttpError(409, 'Manche terminée');
    if (g.stage === 2 || nameMatches(body.name, g.idx)) { g.stage = 2; return { ok: true, nom: COUNTRIES[g.idx].nom }; }
    const other = findCountry(body.name);
    if (other === null) return { ok: false, known: false, text: 'Pays inconnu' };
    g.tried = g.tried || new Set();
    const dup = g.tried.has(other);
    g.tried.add(other);
    return { ok: false, dup, ...nameHint(other, g.idx) };
  });
  API.route('POST', 'api/flags/revealname', async ({ body }) => {
    await init();
    const g = getGame(body.id);
    if (g.stage === 3) throw new HttpError(409, 'Manche terminée');
    if (g.stage === 1) { g.stage = 2; g.assisted = true; }
    return { ok: true, nom: COUNTRIES[g.idx].nom, assisted: true };
  });
  API.route('POST', 'api/flags/locate', async ({ body }) => {
    await init();
    const g = getGame(body.id);
    if (g.stage === 1) throw new HttpError(409, 'Trouvez d’abord le nom du pays');
    if (g.stage === 3) throw new HttpError(409, 'Manche terminée');
    const c = COUNTRIES[g.idx];
    const num = body.num || null, hasXY = body.lat != null && body.lon != null;
    let ok = num !== null && num === c.num;
    if (!ok && c.micro && hasXY) ok = haversine(body.lat, body.lon, c.lat, c.lon) <= MICRO_RADIUS_KM;
    if (ok) { g.stage = 3; return { ok: true, ...reveal(c, g) }; }
    const other = num ? BY_NUM[num] : null;
    const clicked = other ? other.nom : (TERR[num] || ((body.land || num) ? 'Territoire non listé' : null));
    const out = { ok: false, clicked };
    if (hasXY) { const [km, brg] = await distanceToCountry(body.lat, body.lon, c); Object.assign(out, clickHint(km, brg, clicked)); }
    return out;
  });
  API.route('POST', 'api/flags/giveup', async ({ body }) => {
    await init();
    const g = getGame(body.id);
    g.stage = 3;
    return { ok: false, ...reveal(COUNTRIES[g.idx], g) };
  });
})();
