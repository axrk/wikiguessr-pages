// Articles mode, client side: a port of server.py (Game, pools, Wikipedia fetching, hint engine) of the original
// Python Wikiguessr. It registers the routes the page already calls (POST api/new, POST api/guess, POST api/giveup/:id,
// GET api/media/:id) on the fetch shim (js/shim.js). The same file also runs under Node (tests/articles.test.mjs).
//
// Behavioural differences from the Python original (everything else is a line-by-line port):
//  1. Lemmas: simplemma cannot run here. The whole simplemma French dictionary is shipped (data/articles/lex.tsv.gz,
//     249k forms) plus 88 extra vocabulary words where simplemma's rules disagree with a dictionary lookup, so the
//     lemma of any word of the dictionary or of the shipped vocabularies is identical to the original. A form that is
//     in none of them (a typo, a rare proper noun typed as a guess) keeps itself as lemma; the original's rule-based
//     fallbacks for unknown words are not reproduced.
//  2. Vectors: spaCy md is complete (all 20k rows, int8-quantised, and every lowercase alphanumeric word that borrows a
//     row). frWac is trimmed to its 50 000 most frequent words (int8). A word beyond that rank has no frWac vector
//     (spaCy and WordNet still apply). Quantisation moves a cosine by ~0.002.
//  3. `hints_fold` (accent-less spelling -> frWac/WordNet words) only sees the shipped 50k frWac words + WordNet lemmas.
//     `VEC_FOLD` lists words in spaCy row order, not hash order (the original order is arbitrary anyway).
//  4. Pools: the semi-niche, geography, Africa, topic and popular-pageviews pools and their shares are the original's.
//     The featured/good-article pool (NICHE_SHARE = 0 by default in the original) is not shipped.
//  5. No background thread: a stock of articles is prefetched asynchronously from the browser (fr.wikipedia.org with
//     origin=*), the played list and the stock are kept in localStorage instead of dotfiles. The popular list is cached
//     in localStorage for a day.
//  6. Game state lives in memory (a page reload ends the game, which the page does anyway). DEBUG output is dropped.
(function (root) {
  'use strict';
  const IN_NODE = typeof window === 'undefined';

  // ---------------- settings (same defaults as server.py / hints.py) ----------------
  const SIM_THRESHOLD = 0.55, TH = 0.55, MD_T = 0.65, FW_T = 0.52, WN_GATE = 0.3;
  const NUM_RANGE = 0.2, CAT_THRESHOLD = 0.55, CAT_MARGIN = 0.04, SHARED_VEC_SIM = 0.9;
  const MID_MIN_VIEWS = 1000, MID_SHARE = 0.60, GEO_SHARE = 0.095, AFRICA_SHARE = 0.045, TOPIC_SHARE = 0.1;
  const PEOPLE_KEEP = 0.1, MIN_WORDS = 300, MIN_VIEWS = 3000, GEO_KM = 2000, GEO_SAME_CONTINENT = 0.30;
  const BATCH = 20, BUFFER_MIN = 12, SERVED_KEEP = 500, MIN_INTERVAL = 500;
  const API_URL = 'https://fr.wikipedia.org/w/api.php';
  const DATA = 'data/articles/';

  class RateLimited extends Error {}
  const HttpError = () => (root.API && root.API.HttpError) || class extends Error { constructor(s, d) { super(d); this.status = s; this.detail = d; } };

  // ---------------- data loading ----------------
  let nodeRoot = null;                      // set by the Node tests: repository root
  async function readBytes(rel) {
    if (IN_NODE) {
      const fs = await import('node:fs'), path = await import('node:path');
      return new Uint8Array(fs.readFileSync(path.join(nodeRoot, rel)));
    }
    const r = await fetch(rel);
    if (!r.ok) throw new Error('data: ' + rel);
    return new Uint8Array(await r.arrayBuffer());
  }
  async function gunzip(bytes) {
    if (IN_NODE) { const z = await import('node:zlib'); return new Uint8Array(z.gunzipSync(bytes)); }
    const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  const loadGz = async name => gunzip(await readBytes(DATA + name));
  const loadGzText = async name => new TextDecoder().decode(await loadGz(name));
  async function loadJSONfile(rel) {
    if (IN_NODE) return JSON.parse(new TextDecoder().decode(await readBytes(rel)));
    return root.API.loadJSON(rel);
  }
  async function loadText(rel) { return new TextDecoder().decode(await readBytes(rel)); }

  // ---------------- text helpers ----------------
  const WORD_RE_G = /[\p{L}\p{N}]+/gu, WORD_FULL = /^[\p{L}\p{N}]+$/u;
  const cpLen = s => { let n = 0; for (const _ of s) n++; return n; };
  const wordsOf = s => s.match(WORD_RE_G) || [];
  const isAscii = s => /^[\x00-\x7f]*$/.test(s);
  function norm(s) {
    s = s.toLowerCase().replace(/œ/g, 'oe').replace(/æ/g, 'ae').replace(/’/g, "'");
    if (isAscii(s)) return s;
    return s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  }
  function key(s) { const n = norm(s); return n.length > 3 && 'sx'.includes(n[n.length - 1]) ? n.slice(0, -1) : n; }
  function lemmaNorm(lemma) {
    const n = norm(lemma);
    if (n.endsWith('trice') && n.length > 6) return n.slice(0, -5) + 'teur';
    if (n.endsWith('euse') && n.length > 5) return n.slice(0, -4) + 'eur';
    return n;
  }
  const isDigits = s => /^[0-9]+$/.test(s);
  const r3 = x => Math.round(x * 1000) / 1000;
  const overlap = (a, b) => { if (a.size > b.size) [a, b] = [b, a]; for (const x of a) if (b.has(x)) return true; return false; };

  // ---------------- lexicon (filled by loadCore) ----------------
  const L = {
    lemma: new Map(), extra: new Map(), fold: new Map(), known: new Map(), stopKeys: new Set(),
    spRow: new Map(), spRowWords: [], vecFold: new Map(), fwIndex: new Map(), fwWords: [], hintsFold: new Map(),
    wn: null, locs: new Map(), catNames: new Map(), catSeeds: {}, cats: {}, catIds: [], topics: [], topicSet: new Set(),
    mid: [], geo: [], africa: [], samples: [], meta: null, ready: null, vecReady: null,
    spVec: null, spInv: null, fwVec: null, fwInv: null, catMat: null,
  };
  const FUNC_GROUPS = {
    de: 'de d du des', a: 'a au aux', le: 'le la les l', je: 'je j', me: 'me m', te: 'te t', se: 'se s', ne: 'ne n', ce: 'ce c',
    que: 'que qu', jusque: 'jusque jusqu', lorsque: 'lorsque lorsqu', puisque: 'puisque puisqu', quoique: 'quoique quoiqu',
  };
  const FUNC_KEY = new Map();
  for (const [g, ws] of Object.entries(FUNC_GROUPS)) for (const w of ws.split(' ')) FUNC_KEY.set(w, '#' + g);

  function lemmatize(low) {   // simplemma.lemmatize(low, lang="fr"), see difference 1
    const a = L.lemma.get(low);
    if (a) return a;
    const b = L.extra.get(low);
    return b || low;
  }
  const keysCache = new Map();
  function keys(s, guess = false) {
    const ck = (guess ? '1' : '0') + s;
    let out = keysCache.get(ck);
    if (out) return out;
    const n = norm(s), low = s.toLowerCase();
    const fk = FUNC_KEY.get(low) || (low === 'à' ? '#a' : null);
    if (fk) out = new Set(low === 'a' ? [fk, 'avoir'] : [fk]);
    else {
      out = new Set([key(s), lemmaNorm(lemmatize(low))]);
      if (guess && n === low) for (const x of (L.fold.get(n) || [])) out.add(x);
    }
    if (keysCache.size > 50000) keysCache.clear();
    keysCache.set(ck, out);
    return out;
  }
  const isHintable = w => w.length >= 3 && !isDigits(w) && !overlap(keys(w), L.stopKeys);

  function km(a, b) {
    const R = Math.PI / 180, la1 = a[0] * R, lo1 = a[1] * R, la2 = b[0] * R, lo2 = b[1] * R;
    const h = Math.sin((la2 - la1) / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin((lo2 - lo1) / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(h));
  }
  function geoScore(a, b) {
    const d = km(a, b), base = a[2] && a[2] === b[2] ? GEO_SAME_CONTINENT : 0;
    return [Math.min(0.95, base + (1 - base) * Math.exp(-d / GEO_KM)), Math.round(d / 10) * 10];
  }
  function lev(a, b) {
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] !== b[j - 1] ? 1 : 0)));
      prev = cur;
    }
    return prev[prev.length - 1];
  }
  const ALPHA = 'abcdefghijklmnopqrstuvwxyz';
  function edits1(w) {
    const out = new Set();
    for (let i = 0; i <= w.length; i++) {
      const l = w.slice(0, i), r = w.slice(i);
      if (r) out.add(l + r.slice(1));
      if (r.length > 1) out.add(l + r[1] + r[0] + r.slice(2));
      for (const c of ALPHA) { if (r) out.add(l + c + r.slice(1)); out.add(l + c + r); }
    }
    return out;
  }

  // ---------------- WordNet (hints.py) ----------------
  class WordNet {
    constructor(d) {
      this.lemmas = new Map(Object.entries(d.lemmas)); this.parents = d.parents; this.depth = d.depth; this.anc = new Map();
    }
    senses(w) { return this.lemmas.get(w) || []; }
    ancestors(s) {
      let out = this.anc.get(s);
      if (out) return out;
      out = new Map([[s, 0]]);
      let frontier = [s], d = 0;
      while (frontier.length && d < 20) {
        d++;
        const nxt = [];
        for (const x of frontier) for (const p of this.parents[x]) if (!out.has(p)) { out.set(p, d); nxt.push(p); }
        frontier = nxt;
      }
      if (this.anc.size > 200000) this.anc.clear();
      this.anc.set(s, out);
      return out;
    }
    relation(g, w) {
      let best = 0, cat = false;
      for (const a of this.senses(g)) for (const b of this.senses(w)) {
        if (a === b) return [0.95, false];
        const ancB = this.ancestors(b);
        if (ancB.has(a) && this.depth[a] >= 5) {
          const d = ancB.get(a), sc = d <= 2 ? 0.92 : d <= 4 ? 0.88 : d <= 8 ? 0.82 : 0;
          if (sc > best) { best = sc; cat = true; }
        }
        for (const [c, da] of this.ancestors(a)) {
          if (da >= 1 && da <= 2 && ancB.has(c) && ancB.get(c) >= 1 && ancB.get(c) <= 2 && this.depth[c] >= 6) {
            const sc = Math.max(da, ancB.get(c)) === 1 ? 0.88 : 0.72;
            if (sc > best) { best = sc; cat = false; }
          }
        }
      }
      return [best, cat];
    }
  }

  // ---------------- core data (words, lemmas, lexicon): needed to start a game ----------------
  function loadCore() {
    if (L.ready) return L.ready;
    L.ready = (async () => {
      const [lex, lemx, spw, fww, meta, flags, wn] = await Promise.all([
        loadGzText('lex.tsv.gz'), loadGzText('lemx.tsv.gz'), loadGzText('spacy.words.gz'), loadGzText('frwac.words.gz'),
        loadJSONfile(DATA + 'meta.json'), loadJSONfile('data/flags.json'), loadJSONfile('data/wordnet_fr.json'),
      ]);
      L.meta = meta; L.wn = new WordNet(wn);
      // simplemma dictionary: lemmas, FOLD_INDEX (accented forms) and KNOWN (spell-check dictionary)
      for (const line of lex.split('\n')) {
        if (!line) continue;
        const t = line.indexOf('\t'), form = line.slice(0, t), lem = line.slice(t + 1) || form;
        if (!L.lemma.has(form)) L.lemma.set(form, lem);
        const n = norm(form);
        if (n !== form.toLowerCase()) { let s = L.fold.get(n); if (!s) L.fold.set(n, s = new Set()); s.add(lemmaNorm(lem)); }
        const f = form.toLowerCase();
        if (/^\p{L}+$/u.test(f)) {
          const k = L.known.get(n);
          if (k === undefined || (n === f && k !== n)) L.known.set(n, f);
        }
      }
      for (const line of lemx.split('\n')) { if (!line) continue; const t = line.indexOf('\t'); L.extra.set(line.slice(0, t), line.slice(t + 1)); }
      // spaCy: word -> vector row, accent-less -> accented words
      L.spRowWords = spw.split('\n');
      L.spRowWords.forEach((ln, r) => {
        if (!ln) return;
        for (const w of ln.split(' ')) {
          L.spRow.set(w, r);
          const n = norm(w);
          if (n !== w) { let a = L.vecFold.get(n); if (!a) L.vecFold.set(n, a = []); if (!a.includes(w)) a.push(w); }
        }
      });
      L.fwWords = fww.split('\n');
      L.fwWords.forEach((w, i) => L.fwIndex.set(w, i));
      for (const w of [...L.fwWords, ...L.wn.lemmas.keys()]) {
        const n = norm(w);
        if (n !== w) { let a = L.hintsFold.get(n); if (!a) L.hintsFold.set(n, a = []); if (!a.includes(w)) a.push(w); }
      }
      // stop words, categories
      for (const w of meta.stop_words) for (const k of keys(w)) L.stopKeys.add(k);
      L.cats = meta.categories;
      for (const [cid, d] of Object.entries(L.cats)) {
        const sk = new Set();
        for (const sd of d.seeds.split(/\s+/).filter(Boolean)) for (const k of keys(sd)) sk.add(k);
        L.catSeeds[cid] = sk;
        for (const n of d.names) if (!n.includes(' ') && !n.includes("'")) for (const k of keys(n)) {
          let s = L.catNames.get(k); if (!s) L.catNames.set(k, s = new Set()); s.add(cid);
        }
      }
      L.topics = meta.topics;
      for (const t of L.topics) { L.topicSet.add(t); L.topicSet.add(t.replace(/ /g, '_')); }
      // geography for distance hints (countries and capitals, single words)
      for (const c of flags) for (const nm of [c.nom, c.en, c.cap, ...(c.aliases || [])]) {
        if (nm && nm.length >= 3 && WORD_FULL.test(nm)) { const k = norm(nm); if (!L.locs.has(k)) L.locs.set(k, [c.lat, c.lon, c.continent || '']); }
      }
      // pools
      const lines = t => [...new Set(t.split('\n').map(x => x.trim()).filter(x => x && !x.startsWith('#')))];
      const [mid, geo, afr] = await Promise.all([loadJSONfile('data/mid_pool.json'), loadText('data/geo_titles.txt'), loadText('data/africa_titles.txt')]);
      L.mid = Object.entries(mid).filter(([t, v]) => v >= MID_MIN_VIEWS && !NICHE_BAD.test(t)).map(([t]) => t);
      L.geo = lines(geo); L.africa = lines(afr);
      try { L.samples = (await loadText(DATA + 'samples.txt')).split('\n=====\n').filter(s => s.trim()); } catch { L.samples = []; }
    })();
    L.ready.catch(() => { L.ready = null; });
    return L.ready;
  }

  // ---------------- vectors (heavy: ~20 MB), loaded in the background / at the first guess ----------------
  function rowsToInv(i8, n, dim) {
    const inv = new Float32Array(n);
    for (let r = 0; r < n; r++) { let s = 0; for (let j = r * dim, e = j + dim; j < e; j++) s += i8[j] * i8[j]; inv[r] = 1 / (Math.sqrt(s) + 1e-9); }
    return inv;
  }
  function loadVectors() {
    if (L.vecReady) return L.vecReady;
    L.vecReady = (async () => {
      await loadCore();
      const [sp, fw] = await Promise.all([loadGz('spacy.vec.gz'), loadGz('frwac.vec.gz')]);
      const m = L.meta;
      L.spVec = new Int8Array(sp.buffer, sp.byteOffset, sp.byteLength); L.spInv = rowsToInv(L.spVec, m.spacy.rows, m.spacy.dim);
      L.fwVec = new Int8Array(fw.buffer, fw.byteOffset, fw.byteLength); L.fwInv = rowsToInv(L.fwVec, m.frwac.n, m.frwac.dim);
      // category centroids: mean of the unit vectors of the seeds, renormalised (server.py _build_categories)
      const dim = m.spacy.dim, cent = [];
      for (const [cid, d] of Object.entries(L.cats)) {
        const acc = new Float32Array(dim); let n = 0;
        for (const sd of d.seeds.split(/\s+/).filter(Boolean)) {
          const v = spVec(sd);
          if (v) { for (let j = 0; j < dim; j++) acc[j] += v[j]; n++; }
        }
        if (!n) continue;
        let s = 0; for (let j = 0; j < dim; j++) { acc[j] /= n; s += acc[j] * acc[j]; }
        s = Math.sqrt(s) + 1e-9; for (let j = 0; j < dim; j++) acc[j] /= s;
        L.catIds.push(cid); cent.push(acc);
      }
      L.catMat = cent;
    })();
    L.vecReady.catch(() => { L.vecReady = null; });
    return L.vecReady;
  }
  const spHas = w => L.spRow.has(w);
  const fwHas = w => L.fwIndex.has(w);
  function unitRow(i8, inv, row, dim) {
    const out = new Float32Array(dim), o = row * dim, k = inv[row];
    for (let j = 0; j < dim; j++) out[j] = i8[o + j] * k;
    return out;
  }
  function spVec(w) { const r = L.spRow.get(w); return r === undefined ? null : unitRow(L.spVec, L.spInv, r, L.meta.spacy.dim); }
  function fwVec(w) { const r = L.fwIndex.get(w); return r === undefined ? null : unitRow(L.fwVec, L.fwInv, r, L.meta.frwac.dim); }
  function dot(a, aOff, b, n) { let s = 0; for (let j = 0; j < n; j++) s += a[aOff + j] * b[j]; return s; }
  const rescale = (s, t) => TH + (s - t) * (1 - TH) / (1 - t);

  // ---------------- Wikipedia: pools and fetching ----------------
  const NICHE_BAD = /étape|saison|championnat|\bcoupe\b|tournoi|grand prix|heures d|jeux olympiques|jeux paralympiques|épisode|\((?:jeu vidéo|série|album|chanson|single|film|téléfilm|émission|groupe|club|football|rugby|basket|cyclisme)|classique|critérium|ligue |élections? |tour de france/i;
  const BAD_WORDS = ['pornograph', 'érotique', 'x-rated', 'hentai'];
  const ARTIST = /peintre|sculpt|compositeu|compositrice|architecte|écrivain|romancier|romancière|poète|poétesse|photographe|dessinat|illustrat|dramaturge|cinéaste|réalisat|musicien|pianiste|violon|chef d'orchestre|philosophe|mathématicien|physicien|chimiste|biologiste|astronome|historien|économiste|inventeur|explorateur|roi |reine |empereur|impératrice|pharaon|général|révolutionnaire/i;
  const LIFESPAN = /\(([^)]{0,80}?)(\d{3,4})[^)\d]{0,40}?[-–—][^)\d]{0,40}?(\d{3,4})[^)]{0,30}\)/;
  const BORN = /(?<![\p{L}\p{N}_])(?:né|née)(?![\p{L}\p{N}_])[^.]{0,30}?\b(\d{4})\b|\(\s*né|nom de naissance/u;
  const POP_CULTURE = /jeu vidéo|série télévisée|série d'animation|\bfilm\b|téléfilm|\balbum\b|\bsingle\b|chanson|club de|championnat|épisode|\bmanga\b|dessin animé|émission de|\bsaison\b|course cycliste|grand prix/i;
  const NOT_PEOPLE = /footballeu|joueu|acteu|actrice|chanteu|animateu|humoris|youtub|rappeu/i;
  let rng = Math.random;
  const choice = a => a[Math.floor(rng() * a.length)];
  const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } };

  function personOk(title, text) {
    if (L.topicSet.has(title.replace(/ /g, '_'))) return true;
    const head = text.slice(0, 350);
    if (POP_CULTURE.test(head)) return false;
    const m = LIFESPAN.exec(head), born = BORN.exec(head);
    if (!(m || born)) return true;
    if (m && parseInt(m[3], 10) <= 1950) return true;
    if (ARTIST.test(head) && !NOT_PEOPLE.test(head)) return true;
    return rng() < PEOPLE_KEEP;
  }
  function badTitle(t) {
    return t.includes(':') || t === 'Accueil' || t === 'Wikipédia' || t === 'Main_Page' ||
      /^(Liste_|Listes_|Catégorie|Portail|Cookie)/.test(t) || /^(?:[\d_]+|\d+_en_[\p{L}\p{N}_]+|Décès_en_.*|Mort_.*)$/u.test(t);
  }

  let popular = null;
  async function loadPopular() {
    if (popular) return popular;
    const today = new Date().toISOString().slice(0, 10);
    try {
      const c = JSON.parse(localStorage.getItem('wg_popular') || 'null');
      if (c && c.day === today && c.titles.length) return (popular = c.titles);
    } catch { /* no storage */ }
    const titles = new Map();
    let y = new Date().getFullYear(), m = new Date().getMonth() + 1;
    for (let k = 0; k < 4; k++) {   // look back up to 4 months, keep what works
      m -= 1;
      if (m === 0) { y -= 1; m = 12; }
      try {
        const r = await fetch(`https://wikimedia.org/api/rest_v1/metrics/pageviews/top/fr.wikipedia/all-access/${y}/${String(m).padStart(2, '0')}/all-days`);
        if (!r.ok) continue;
        for (const a of (await r.json()).items[0].articles) {
          if (a.views >= MIN_VIEWS && !badTitle(a.article)) titles.set(a.article, Math.max(titles.get(a.article) || 0, a.views));
        }
      } catch { continue; }
      if (titles.size > 1500) break;
    }
    popular = [...titles.keys()];
    try { if (popular.length) localStorage.setItem('wg_popular', JSON.stringify({ day: today, titles: popular })); } catch { /* ignore */ }
    return popular;
  }

  async function pickTitles(n) {
    const out = new Set();
    while (out.size < n) {
      const r = rng(), mid = L.mid.length ? MID_SHARE : 0, geo = L.geo.length ? GEO_SHARE : 0, afr = L.africa.length ? AFRICA_SHARE : 0;
      const topic = TOPIC_SHARE + (MID_SHARE - mid) + (GEO_SHARE - geo) + (AFRICA_SHARE - afr);
      if (r < mid) out.add(choice(L.mid));
      else if (r < mid + geo) out.add(choice(L.geo));
      else if (r < mid + geo + afr) out.add(choice(L.africa));
      else if (r < mid + geo + afr + topic) out.add(choice(L.topics));
      else { const p = await loadPopular(); out.add(p.length ? choice(p) : choice(L.topics)); }
    }
    return [...out];
  }

  let lastCall = 0, chain = Promise.resolve();
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function wikiGet(params, base = API_URL) {
    const run = async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const wait = lastCall + MIN_INTERVAL - Date.now();
        if (wait > 0) await sleep(wait);
        lastCall = Date.now();
        const u = new URL(base);
        for (const [k, v] of Object.entries({ ...params, origin: '*' })) u.searchParams.set(k, v);
        const r = await fetch(u.toString());
        if (r.status === 429) {
          const retry = parseFloat(r.headers.get('retry-after') || '0') || 0;
          if (attempt === 0 && retry <= 5) { await sleep((retry + 0.5) * 1000); continue; }
          throw new RateLimited('Wikipedia rate limit');
        }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }
      throw new RateLimited('Wikipedia rate limit');
    };
    const p = chain.then(run);
    chain = p.catch(() => {});
    return p;
  }

  const nWords = t => wordsOf(t).length;
  function clean(t) {
    t = t.replace(/\(\s*[;,:\s]*\)/g, '').replace(/==+[^=\n]+==+/g, '').replace(/[ \t]+/g, ' ');
    return t.replace(/\n{2,}/g, '\n\n').trim();
  }
  function takeMin(text) {
    const out = []; let count = 0;
    for (const para of text.split('\n')) {
      if (!para.trim()) continue;
      out.push(para.trim()); count += nWords(para);
      if (count >= MIN_WORDS) break;
    }
    return out.join('\n\n');
  }
  function accept(title, raw) {
    const text = clean(raw || ''), low = text.toLowerCase();
    if (nWords(text) < MIN_WORDS || low.includes('peut désigner') || BAD_WORDS.some(b => low.includes(b))) return null;
    return [title, text];
  }
  async function fetchBatch(titles) {
    const data = await wikiGet({ action: 'query', format: 'json', prop: 'extracts|pageprops', explaintext: 1, exintro: 1, exlimit: 'max', redirects: 1,
      titles: titles.map(t => t.replace(/_/g, ' ')).join('|') });
    const ready = [], short = [];
    for (const page of Object.values((data.query || {}).pages || {})) {
      if ((page.pageprops || {}).disambiguation !== undefined) continue;
      const raw = page.extract || '', got = accept(page.title, raw);
      if (got && !personOk(got[0], got[1])) continue;
      if (got) ready.push(got); else if (nWords(raw) >= 50) short.push(page.title);
    }
    return [ready, short];
  }
  async function fetchFull(title) {
    const data = await wikiGet({ action: 'query', format: 'json', prop: 'extracts|pageprops', explaintext: 1, redirects: 1, titles: title.replace(/_/g, ' ') });
    const page = Object.values((data.query || {}).pages || {})[0] || {};
    if ((page.pageprops || {}).disambiguation !== undefined) return null;
    const got = accept(page.title || title, takeMin(clean(page.extract || '')));
    return got && personOk(got[0], got[1]) ? got : null;
  }

  // stock of ready articles (the original's prefetch thread) and the list of already played titles
  let buffer = [], pending = [];
  const served = [];                      // keys, oldest first
  const tkey = t => t.replace(/_/g, ' ').trim().toLowerCase();
  function store(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } }
  function restore(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } }
  function loadStock() {
    if (IN_NODE) return;
    for (const t of restore('wg_served') || []) served.push(t);
    const seen = new Set(served);
    for (const x of restore('wg_buffer') || []) if (!seen.has(tkey(x[0]))) { seen.add(tkey(x[0])); buffer.push(x); }
    shuffle(buffer);
  }
  const saveStock = () => { if (!IN_NODE) { store('wg_buffer', buffer.slice(-30)); store('wg_served', served.slice(-SERVED_KEEP)); } };
  function played(art) {
    served.push(tkey(art[0]));
    while (served.length > SERVED_KEEP) served.shift();
    saveStock();
    return art;
  }
  let mutex = Promise.resolve();
  const withLock = fn => { const p = mutex.then(fn); mutex = p.catch(() => {}); return p; };
  async function fetchMore() {
    const title = pending.pop();
    if (title) {
      const got = await fetchFull(title);
      if (got && !served.includes(tkey(got[0])) && buffer.every(b => tkey(b[0]) !== tkey(got[0]))) buffer.push(got);
      return;
    }
    const [r0, s0] = await fetchBatch(await pickTitles(BATCH));
    const have = new Set([...served, ...buffer.map(b => tkey(b[0]))]);
    buffer.push(...r0.filter(r => !have.has(tkey(r[0]))));
    pending.push(...s0.filter(t => !have.has(tkey(t))));
    shuffle(buffer); shuffle(pending); pending.length = Math.min(pending.length, 60);
  }
  let refilling = false;
  async function refill() {   // background prefetch: keeps BUFFER_MIN articles ready
    if (refilling) return;
    refilling = true;
    let failures = 0;
    try {
      await loadCore();
      while (buffer.length < BUFFER_MIN && failures < 5) {
        try { await withLock(fetchMore); saveStock(); failures = 0; await sleep(1000); }
        catch (e) { failures++; await sleep(e instanceof RateLimited ? 15000 : 20000); }
      }
    } finally { refilling = false; }
  }

  async function randomArticle() {
    await loadCore();
    if (buffer.length) { const a = played(buffer.pop()); refill(); return a; }
    try {
      const got = await withLock(async () => {
        for (let k = 0; k < 10; k++) {
          if (buffer.length) return played(buffer.pop());
          await fetchMore();
        }
        return null;
      });
      refill();
      if (got) return got;
    } catch (e) {
      if (e instanceof RateLimited) throw new (HttpError())(503, 'Wikipédia limite temporairement les requêtes — réessayez dans quelques secondes.');
      console.warn('Wikipedia fetch failed, using bundled samples:', e);
    }
    if (!L.samples.length) throw new (HttpError())(503, 'Impossible de joindre Wikipédia (réseau ?) — réessayez.');
    const s = choice(L.samples), i = s.indexOf('\n');
    return [s.slice(0, i).trim(), s.slice(i + 1).trim()];
  }

  // ---------------- game ----------------
  class Game {
    constructor(title, text) {
      this.title = title; this.text = text;
      const shown = title.replace(/\s*\([^)]*\)\s*$/, '').trim() || title;
      const full = shown + '\n\n' + text;
      this.tokens = []; this.words = [];
      let pos = 0;
      for (const m of full.matchAll(WORD_RE_G)) {
        if (m.index > pos) this.tokens.push({ p: full.slice(pos, m.index) });
        const tok = { w: cpLen(m[0]), i: this.words.length };
        if (m.index < shown.length) tok.h = 1;
        this.tokens.push(tok); this.words.push(m[0]);
        pos = m.index + m[0].length;
      }
      if (pos < full.length) this.tokens.push({ p: full.slice(pos) });
      this.keys = this.words.map(w => keys(w));
      this.locs = new Map();
      this.words.forEach((w, i) => { if (w[0] !== w[0].toLowerCase() && w[0] === w[0].toUpperCase() && L.locs.has(norm(w))) this.locs.set(i, L.locs.get(norm(w))); });
      this.tried = new Set(); this.over = false; this.media = null; this.revealed = new Set();
      const titleIdx = this.tokens.filter(t => t.h).map(t => t.i);
      const need = titleIdx.filter(i => !overlap(this.keys[i], L.stopKeys));
      this.titleNeed = need.length ? need : titleIdx;
      this.titleNorm = wordsOf(shown).map(norm).join(' ');
      this.numPos = new Map();
      this.words.forEach((w, i) => { if (isDigits(w) && w.length >= 2 && !w.startsWith('0')) { const v = parseInt(w, 10); if (!this.numPos.has(v)) this.numPos.set(v, []); this.numPos.get(v).push(i); } });
      // hintable words known to spaCy or frWac (deduplicated); the matrices are built at the first guess (vectors loaded)
      const uniq = new Map();
      this.words.forEach((w, i) => {
        const lw = w.toLowerCase();
        if (isHintable(w) && (spHas(lw) || fwHas(lw))) { if (!uniq.has(lw)) uniq.set(lw, []); uniq.get(lw).push(i); }
      });
      this.vecWords = [...uniq.keys()]; this.vecPos = this.vecWords.map(w => uniq.get(w));
      this.vecRows = Int32Array.from(this.vecWords, w => (L.spRow.has(w) ? L.spRow.get(w) : -1));
      this.M = null; this.F = null; this.catS = null;
    }
    buildMatrices() {
      if (this.M) return;
      const n = this.vecWords.length, sd = L.meta.spacy.dim, fd = L.meta.frwac.dim;
      this.M = new Float32Array(n * sd); this.F = new Float32Array(n * fd);
      this.vecWords.forEach((w, r) => {
        const a = spVec(w); if (a) this.M.set(a, r * sd);
        const b = fwVec(w); if (b) this.F.set(b, r * fd);
      });
    }
    won() { return this.titleNeed.every(i => this.revealed.has(i)); }
    catScores() {   // (unique hintable words x categories); listed members of a category always score 0.85
      if (!this.catS) {
        const n = this.vecWords.length, nc = L.catIds.length, sd = L.meta.spacy.dim, S = new Float32Array(n * nc);
        for (let r = 0; r < n; r++) {
          for (let j = 0; j < nc; j++) S[r * nc + j] = dot(this.M, r * sd, L.catMat[j], sd);
          const ks = keys(this.vecWords[r]);
          for (let j = 0; j < nc; j++) if (overlap(ks, L.catSeeds[L.catIds[j]])) S[r * nc + j] = Math.max(S[r * nc + j], 0.85);
        }
        this.catS = S;
      }
      return this.catS;
    }
    correct(g) {
      const n = norm(g);
      if (n.length < 4 || !isAscii(n) || !/^[a-z]+$/.test(n) || L.known.has(n) || spHas(g.toLowerCase()) || L.vecFold.get(n) || fwHas(g.toLowerCase())) return null;
      const gk = keys(g, true);
      if (this.keys.some(ks => overlap(ks, gk))) return null;
      let best = null, bestRank = null;
      const art = new Map(this.words.map(w => [norm(w), w]));
      const cmp = (a, b) => a[0] - b[0] || a[1] - b[1];
      for (const c of edits1(n)) {
        let rank, disp;
        if (art.has(c)) { rank = [0, 0]; disp = art.get(c).toLowerCase(); }
        else if (L.known.has(c)) {
          disp = L.known.get(c);
          const row = L.spRow.get(disp);
          rank = row !== undefined ? [1, row] : [2, 0];
        } else continue;
        if (bestRank === null || cmp(rank, bestRank) < 0 || (cmp(rank, bestRank) === 0 && disp < best)) { best = disp; bestRank = rank; }
      }
      if (best === null && n.length >= 5) {   // two edits away: only against this article's own words
        for (const [c, w] of art) if (Math.abs(c.length - n.length) <= 2 && c.length >= 5 && lev(n, c) <= 2 && (best === null || w.toLowerCase() < best)) best = w.toLowerCase();
      }
      return best;
    }
    guessOne(g) {
      let orig = null;
      const fixed = this.correct(g);
      if (fixed) { orig = g; g = fixed; }
      const gk = keys(g, true);
      if (overlap(gk, this.tried)) return { word: g, already: true, matches: [], hints: [], best: null, corrected_from: orig };
      for (const k of gk) this.tried.add(k);
      let positions = [];
      this.keys.forEach((ks, i) => { if (overlap(ks, gk)) positions.push(i); });
      const hadMatch = positions.length > 0;
      positions = positions.filter(i => !this.revealed.has(i));
      const already = !positions.length && hadMatch;
      positions.forEach(i => this.revealed.add(i));
      let hints = [], best = null;
      const wnCat = new Map();
      const unrevealed = r => this.vecPos[r].some(i => !this.revealed.has(i));
      if (!already && isHintable(g)) {
        const gl = g.toLowerCase(), spell = [gl];
        if (norm(g) === gl) {   // typed without accents: also every accented spelling it may stand for
          for (const w of (L.vecFold.get(gl) || []).slice(0, 8)) if (!spell.includes(w)) spell.push(w);
          for (const w of this.vecWords) if (norm(w) === gl && !spell.includes(w)) spell.push(w);
          for (const w of (L.hintsFold.get(gl) || []).slice(0, 8)) if (!spell.includes(w)) spell.push(w);
        }
        const n = this.vecWords.length;
        if (n) {
          const sd = L.meta.spacy.dim, fd = L.meta.frwac.dim;
          const sims = new Float32Array(n).fill(-1), raw = new Float32Array(n).fill(-1);
          for (const c of spell) {
            const v = spVec(c);
            if (v) {   // spaCy md
              const row = L.spRow.get(c);
              for (let r = 0; r < n; r++) {
                const s = dot(this.M, r * sd, v, sd);
                if (s > raw[r]) raw[r] = s;
                let x = Math.min(rescale(s, MD_T), 1);
                if (this.vecRows[r] === row && this.vecWords[r] !== c) x = Math.min(x, SHARED_VEC_SIM);   // sibling sharing one vector
                if (x > sims[r]) sims[r] = x;
              }
            }
            const fv = fwVec(c);
            if (fv) {   // frWac
              for (let r = 0; r < n; r++) {
                const s = dot(this.F, r * fd, fv, fd);
                if (s > raw[r]) raw[r] = s;
                const x = Math.min(rescale(s, FW_T), 1);
                if (x > sims[r]) sims[r] = x;
              }
            }
          }
          for (const c of spell) {   // WordNet
            if (!L.wn.senses(c).length) continue;
            for (let r = 0; r < n; r++) {
              if (!(raw[r] >= WN_GATE)) continue;
              const w = this.vecWords[r];
              if (w === c) continue;
              const [sc, isCat] = L.wn.relation(c, w);
              if (isCat && sc >= SIM_THRESHOLD) wnCat.set(r, Math.max(wnCat.get(r) || 0, sc));
              else if (sc > sims[r]) sims[r] = sc;
            }
          }
          // only the single closest hidden word is hinted (all its occurrences)
          let bestR = -1;
          for (let r = 0; r < n; r++) if (sims[r] >= SIM_THRESHOLD && unrevealed(r) && (bestR < 0 || sims[r] > sims[bestR])) bestR = r;
          if (bestR >= 0) hints = this.vecPos[bestR].filter(i => !this.revealed.has(i)).map(i => ({ i, s: r3(sims[bestR]) }));
          let mx = null;
          for (let r = 0; r < n; r++) if (!this.revealed.has(this.vecPos[r][0]) && (mx === null || sims[r] > mx)) mx = sims[r];
          if (mx !== null) best = r3(mx);
        }
      } else if (!already && isDigits(g) && g.length >= 2 && !g.startsWith('0')) {
        const gv = parseInt(g, 10);
        let near = null;
        for (const [v, pos] of this.numPos) {
          if (String(v).length === g.length && pos.some(i => !this.revealed.has(i))) { const d = Math.abs(v - gv); if (!near || d < near[0] || (d === near[0] && v < near[1])) near = [d, v]; }
        }
        if (near) {
          const [d, v] = near, rel = d / Math.max(v, gv);
          if (rel <= NUM_RANGE) {
            const sim = r3(SIM_THRESHOLD + (0.95 - SIM_THRESHOLD) * (1 - rel / NUM_RANGE));
            hints = this.numPos.get(v).filter(i => !this.revealed.has(i)).map(i => ({ i, s: sim }));
            best = sim;
          }
        }
      }
      const cats = new Set();
      for (const k of gk) for (const c of (L.catNames.get(k) || [])) cats.add(c);
      if ((cats.size || wnCat.size) && !already && this.vecWords.length) {
        const S = this.catScores(), nc = L.catIds.length, n = this.vecWords.length;
        const rowmax = new Float32Array(n);
        for (let r = 0; r < n; r++) { let m = -Infinity; for (let j = 0; j < nc; j++) m = Math.max(m, S[r * nc + j]); rowmax[r] = m; }
        const merged = new Map(hints.map(h => [h.i, h.s]));
        for (const [r, sc] of wnCat) for (const i of this.vecPos[r]) if (!this.revealed.has(i)) merged.set(i, Math.max(merged.get(i) || 0, r3(sc)));
        for (const c of cats) {
          const j = L.catIds.indexOf(c), tau = Math.max(CAT_THRESHOLD, L.cats[c].tau || 0);
          for (let r = 0; r < n; r++) {
            const col = S[r * nc + j];
            if (!(col >= tau && col >= rowmax[r] - CAT_MARGIN)) continue;
            if (this.vecWords[r] === g.toLowerCase() || !unrevealed(r)) continue;
            for (const i of this.vecPos[r]) if (!this.revealed.has(i)) merged.set(i, Math.max(merged.get(i) || 0, r3(col)));
          }
        }
        hints = [...merged].sort((a, b) => a[0] - b[0]).map(([i, s]) => ({ i, s }));
        if (merged.size) best = Math.max(...merged.values(), best || -Infinity);
      }
      const gp = already ? null : L.locs.get(norm(g));
      if (gp) {   // a country/capital name: the nearest hidden place of the article lights up, colour = distance
        let near = null;
        for (const [i, p] of this.locs) {
          if (this.revealed.has(i) || (p[0] === gp[0] && p[1] === gp[1])) continue;
          const d = km(gp, p);
          if (!near || d < near[0] || (d === near[0] && i < near[1])) near = [d, i];
        }
        if (near) {
          const tgt = this.locs.get(near[1]), [sc, kmv] = geoScore(gp, tgt), geo = [];
          for (const [i, p] of this.locs) if (!this.revealed.has(i) && p[0] === tgt[0] && p[1] === tgt[1]) geo.push({ i, s: r3(sc), geo: true, km: kmv });
          const gi = new Set(geo.map(x => x.i));
          hints = hints.filter(h => !gi.has(h.i)).concat(geo);
          best = Math.max(best || 0, r3(sc));
        }
      }
      return { word: g, already, matches: positions.map(i => ({ i, w: this.words[i] })), hints, best, corrected_from: orig };
    }
  }

  // ---------------- media (photos, flag) ----------------
  const COUNTRY_TYPES = new Set(['Q6256', 'Q3624078', 'Q112099', 'Q15634554']);
  const CITY_TYPES = new Set(['Q515', 'Q1549591', 'Q5119', 'Q484170', 'Q486972', 'Q3957', 'Q15284', 'Q1637706', 'Q200250', 'Q702492', 'Q15221242',
    'Q1066670', 'Q2514025', 'Q7930989', 'Q174844', 'Q1115575', 'Q3199915', 'Q22865', 'Q253030', 'Q2989470', 'Q42744322']);
  const BAD_IMG = /(?<![a-z])(?:logo|flag|drapeau|blason|coat[_ ]of|armoiries|map|carte|locator|icon|symbol|signature|commons-logo|diagram|plan|sceau|seal|disambig|question|edit|ambox|stub|portal|location|blank|pictogram)(?![a-z])/i;
  const WIKIDATA = 'https://www.wikidata.org/w/api.php';
  async function claimsOf(qid) {
    for (let k = 0; k < 3; k++) {
      try {
        const d = await wikiGet({ action: 'wbgetentities', ids: qid, props: 'claims', format: 'json' }, WIKIDATA);
        return ((d.entities || {})[qid] || {}).claims || {};
      } catch (e) { if (k === 2) throw e; await sleep(3000); }
    }
  }
  const kindsOf = c => new Set((c.P31 || []).map(x => (((x.mainsnak || {}).datavalue || {}).value || {}).id));
  function flagUrl(claims) {
    const flag = claims.P41 || [];
    if (!flag.length) return null;
    const cur = flag.filter(c => c.rank === 'preferred');
    const noEnd = flag.filter(c => !(c.qualifiers || {}).P582);
    const pick = cur.length ? cur : (noEnd.length ? noEnd : flag);
    return 'https://commons.wikimedia.org/wiki/Special:FilePath/' + encodeURIComponent(pick[pick.length - 1].mainsnak.datavalue.value) + '?width=320';
  }
  async function gallery(title, main, limit = 8) {
    const d = await wikiGet({ action: 'query', format: 'json', generator: 'images', titles: title, redirects: 1, gimlimit: 40, prop: 'imageinfo',
      iiprop: 'url|mime|size|extmetadata', iiextmetadatafilter: 'ImageDescription', iiurlwidth: 640 });
    const fn = u => { let f; try { f = decodeURIComponent(u.split('?')[0].split('/').pop()); } catch { f = u; } return f.replace(/_/g, ' ').toLowerCase().replace(/^(\d+px-)?((file|fichier):)?/, ''); };
    const seen = new Set(main ? [fn(main)] : []), out = [];
    const pages = Object.values((d.query || {}).pages || {}).sort((a, b) => (a.index || 0) - (b.index || 0));
    for (const p of pages) {
      const info = (p.imageinfo || [{}])[0], name = p.title || '';
      if (info.mime !== 'image/jpeg' || BAD_IMG.test(name)) continue;
      if ((info.width || 0) < 500 || (info.height || 0) < 300) continue;
      const url = info.thumburl || info.url;
      if (!url || seen.has(fn(name))) continue;
      seen.add(fn(name));
      const fallback = name.replace(/^[^:]+:|\.\w+$/g, '').replace(/_/g, ' ');
      const em = info.extmetadata && typeof info.extmetadata === 'object' ? info.extmetadata : {};
      const desc = (((em.ImageDescription || {}).value) || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      out.push({ url, caption: desc.length >= 8 && desc.length <= 160 && !/^(photo|picture|image|credit|author|own work|by )\b/i.test(desc) ? desc : fallback });
      if (out.length >= limit) break;
    }
    return out;
  }
  async function media(title) {
    const out = {}; let failed = false;
    try {
      const d = await wikiGet({ action: 'query', format: 'json', prop: 'pageimages|pageprops', piprop: 'thumbnail', pithumbsize: 720, redirects: 1, titles: title });
      const page = Object.values((d.query || {}).pages || {})[0] || {};
      const src = (page.thumbnail || {}).source || '';
      let fname = src.split('?')[0].split('/').pop(); try { fname = decodeURIComponent(fname); } catch { /* keep */ }
      if (src && !BAD_IMG.test(fname)) out.image = src;
      const qid = (page.pageprops || {}).wikibase_item;
      if (qid) {
        const claims = await claimsOf(qid), kinds = kindsOf(claims);
        if ([...kinds].some(k => COUNTRY_TYPES.has(k))) out.flag = flagUrl(claims);
        else if ([...kinds].some(k => CITY_TYPES.has(k)) && (claims.P17 || []).length) {
          const cq = (((claims.P17[0].mainsnak || {}).datavalue || {}).value || {}).id;
          if (cq) out.flag = flagUrl(await claimsOf(cq));
        }
        if (!out.flag) delete out.flag;
      }
    } catch (e) { console.warn('media fetch failed:', e); failed = true; }
    try { const more = await gallery(title, out.image); if (more.length) out.pics = more.slice(0, 8); }
    catch (e) { console.warn('gallery fetch failed:', e); failed = true; }
    if (failed) out._failed = true;
    return out;
  }

  // ---------------- API ----------------
  const GAMES = new Map();
  const uuid = () => (root.crypto && root.crypto.randomUUID ? root.crypto.randomUUID().replace(/-/g, '') : Math.random().toString(16).slice(2) + Date.now().toString(16));
  function getGame(id) {
    const g = GAMES.get(id);
    if (!g) throw new (HttpError())(404, 'Partie introuvable (la page a été rechargée ?) — lancez une nouvelle partie.');
    return g;
  }
  const finish = g => { g.over = true; return { title: g.title, url: 'https://fr.wikipedia.org/wiki/' + g.title.replace(/ /g, '_'), words: g.words }; };

  async function newGame() {
    await loadCore();
    const [title, text] = await randomArticle();
    const g = new Game(title, text), id = uuid();
    GAMES.set(id, g);
    while (GAMES.size > 300) GAMES.delete(GAMES.keys().next().value);
    loadVectors();   // normally already loaded by the warm-up; the first guess waits for it otherwise
    return { id, tokens: g.tokens, n_words: g.words.length, th: SIM_THRESHOLD };
  }
  async function guess(body) {
    const g = getGame(body.id), raw = (body.word || '').trim();
    if (!raw) throw new (HttpError())(400, 'Mot vide');
    const parts = wordsOf(raw);
    if (!parts.length) throw new (HttpError())(400, 'Mot invalide');
    await loadVectors();
    g.buildMatrices();
    const results = (parts.length > 1 && parts.map(norm).join(' ') === g.titleNorm ? parts : parts.slice(0, 6)).map(p => g.guessOne(p));
    const out = { results, won: g.won() };
    if (out.won) out.end = finish(g);
    return out;
  }
  async function mediaRoute(gid) {
    const g = getGame(gid);
    if (!g.over) throw new (HttpError())(409, 'Disponible à la fin de la partie');
    if (g.media === null) {
      const m = await media(g.title);
      if (m._failed) { delete m._failed; return m; }
      g.media = m;
    }
    return g.media;
  }

  if (root.API) {
    root.API.route('POST', 'api/new', () => newGame());
    root.API.route('POST', 'api/guess', ({ body }) => guess(body || {}));
    root.API.route('POST', 'api/giveup/:gid', ({ params }) => finish(getGame(params.gid)));
    root.API.route('GET', 'api/media/:gid', ({ params }) => mediaRoute(params.gid));
    // warm-up: start the prefetch and the vector download when the page opens on the Articles mode
    if (!IN_NODE) {
      loadStock();
      const h = location.hash.slice(1);
      if (!h || h === 'articles') loadCore().then(() => { refill(); loadVectors(); }).catch(() => {});
    }
  }

  const api = { norm, key, keys, Game, loadCore, loadVectors, newGame, guess, finish, personOk, accept, clean, takeMin, badTitle,
    setRoot(p) { nodeRoot = p; }, setRandom(f) { rng = f; }, _L: L, RateLimited };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.WikiguessrArticles = api;
})(typeof window !== 'undefined' ? window : globalThis);
