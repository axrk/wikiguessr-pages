// Tableaux mode, ported from tableaux.py. Reuses the geometry helpers of flags.js (window.FlagsCore).
// The painting is shown straight from WikiArt (no referrer sent); the page markup already sets referrerpolicy=no-referrer.
(function () {
  const { HttpError, loadJSON } = API;
  const COUNTRY_TRIES = 5, BLOCK_TRIES = 3;
  const FIRST_YEAR = 1250, LAST_YEAR = 2026, BLOCK_SIZE = 50;
  const BLOCKS = Array.from({ length: Math.floor((LAST_YEAR - FIRST_YEAR) / BLOCK_SIZE) + 1 },
    (_, i) => [FIRST_YEAR + BLOCK_SIZE * i, Math.min(FIRST_YEAR + BLOCK_SIZE * i + BLOCK_SIZE - 1, LAST_YEAR)]);

  let DB = null;
  async function load() {
    if (DB) return DB;
    const [d, fr] = await Promise.all([loadJSON('data/tableaux.json'), loadJSON('data/tableaux_fr.json'), FlagsCore.init()]);
    const works = d.works.filter(w => !w.excluded && FlagsCore.BY_NUM[w.country] && w.blocks && w.blocks.length);
    return (DB = { works, artists: d.artists, movements: d.movements, fr });
  }

  const GAMES = new Map();
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('');
  const partDone = p => p.solved || p.left <= 0;
  function getGame(id) {
    const g = GAMES.get(id);
    if (!g) throw new HttpError(404, 'Manche inconnue');
    return g;
  }
  function section(moreUrl, frFlag, fields) {
    const truncated = !!(frFlag && frFlag.truncated);
    return { ...fields, truncated, more_url: truncated ? moreUrl : null };
  }
  function revealPayload(w, g) {
    const fr = DB.fr, a = DB.artists[w.artist];
    const fw = fr.works[w.id] || {}, fa = fr.artists[w.artist] || {};
    const mov = w.movement ? DB.movements[w.movement] : null;
    const fm = mov ? (fr.movements[w.movement] || {}) : {};
    const country = FlagsCore.BY_NUM[w.country];
    return {
      country: { num: w.country, nom: country.nom },
      blocks: w.blocks, year_text: w.year_text, location: w.location || '',
      movement: mov ? section(mov.more_url, fm, { name_fr: fm.name_fr || mov.name, description_fr: fm.description_fr || [] }) : null,
      artwork: section(w.more_url, fw, { title_fr: fw.title_fr || w.title, title: w.title, year_text: w.year_text, artist: a.name, text_fr: fw.text_fr || [] }),
      artist: section(a.more_url, fa, { name: a.name, bio_fr: fa.bio_fr || [] }),
      country_solved: g.country.solved, block_solved: g.block.solved,
    };
  }
  function status(g) {
    const out = { finished: g.finished,
      country: { left: g.country.left, solved: g.country.solved, done: partDone(g.country) },
      block: { left: g.block.left, solved: g.block.solved, done: partDone(g.block) } };
    if (g.finished) out.reveal = revealPayload(g.work, g);
    return out;
  }
  const endIfDone = g => { if (partDone(g.country) && partDone(g.block)) g.finished = true; };

  API.route('POST', 'api/tableaux/new', async () => {
    await load();
    const w = DB.works[Math.floor(Math.random() * DB.works.length)];
    const id = newId();
    GAMES.set(id, { work: w, finished: false,
      country: { left: COUNTRY_TRIES, solved: false, tried: new Set() }, block: { left: BLOCK_TRIES, solved: false, tried: new Set() } });
    while (GAMES.size > 500) GAMES.delete(GAMES.keys().next().value);
    const title = (DB.fr.works[w.id] || {}).title_fr || w.title;
    return { id, title, image: w.image, width: w.width, height: w.height, tries: { country: COUNTRY_TRIES, block: BLOCK_TRIES }, blocks: BLOCKS };
  });

  API.route('POST', 'api/tableaux/locate', async ({ body }) => {
    await load();
    const g = getGame(body.id);
    if (g.finished) throw new HttpError(409, 'Manche terminée');
    const p = g.country;
    if (partDone(p)) throw new HttpError(409, 'Plus d’essais pour le pays');
    const w = g.work, c = FlagsCore.BY_NUM[w.country];
    const num = body.num || null, hasXY = body.lat != null && body.lon != null;
    const other = num ? FlagsCore.BY_NUM[num] : null;
    const clicked = other ? other.nom : (FlagsCore.TERR[num] || ((body.land || num) ? 'Territoire non listé' : null));
    let ok = num !== null && num === w.country;
    if (!ok && c.micro && hasXY) ok = FlagsCore.haversine(body.lat, body.lon, c.lat, c.lon) <= FlagsCore.MICRO_RADIUS_KM;
    if (ok) { p.solved = true; endIfDone(g); return { ok: true, ...status(g) }; }
    const dup = num !== null && p.tried.has(num);
    if (!dup) { if (num !== null) p.tried.add(num); p.left -= 1; endIfDone(g); }
    const out = { ok: false, dup, clicked };
    if (hasXY) {
      const [km, brg] = await FlagsCore.distanceToCountry(body.lat, body.lon, c);
      Object.assign(out, FlagsCore.clickHint(km, brg, clicked));
    }
    return { ...out, ...status(g) };
  });

  API.route('POST', 'api/tableaux/block', async ({ body }) => {
    await load();
    const g = getGame(body.id);
    if (g.finished) throw new HttpError(409, 'Manche terminée');
    const p = g.block;
    if (partDone(p)) throw new HttpError(409, 'Plus d’essais pour la période');
    if (!(body.block >= 0 && body.block < BLOCKS.length)) throw new HttpError(422, 'Période inconnue');
    const answer = g.work.blocks, b = body.block;
    if (answer.includes(b)) { p.solved = true; endIfDone(g); return { ok: true, blocks: answer, ...status(g) }; }
    const dup = p.tried.has(b);
    if (!dup) { p.tried.add(b); p.left -= 1; endIfDone(g); }
    // nearest right block decides the direction (between two right blocks: ties go to 'plus tard')
    const near = answer.reduce((best, a) => {
      const k = [Math.abs(a - b), -a], kb = [Math.abs(best - b), -best];
      return k[0] < kb[0] || (k[0] === kb[0] && k[1] < kb[1]) ? a : best;
    });
    const hint = near > b ? 'plus tard' : 'plus tôt';
    return { ok: false, dup, hint, text: `${BLOCKS[b][0]}–${BLOCKS[b][1]} : ${hint}`, ...status(g) };
  });

  API.route('POST', 'api/tableaux/reveal', async ({ body }) => {
    await load();
    const g = getGame(body.id);
    g.finished = true;
    return { ok: false, ...status(g) };
  });
})();
