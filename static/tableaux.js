// Tableaux mode: guess the artist's country (map, 5 tries) and the period (timeline, 3 tries) of a painting.
// The round lives on the server (/api/tableaux/*): the browser only sends the round id and its guesses. The state of the
// round is kept in memory (the section is just hidden when another mode is shown), the next round is prepared in the background.
const Tableaux = (() => {
  const W = 960, H = 500;
  const ALIAS = { 'Somaliland': '706', 'N. Cyprus': '196', 'Kosovo': 'XKX' };
  const numOf = f => f.id ?? ALIAS[f.properties.name] ?? null;
  const HEAT = ['#3d6fb6', '#6fa8dc', '#f2c94c', '#f08a24', '#d33a2c'];
  const P = 'api/tableaux/';
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const sTries = n => n === 0 ? 'plus d’essai' : n + (n > 1 ? ' essais restants' : ' essai restant');

  let T = null;              // current round: {id, image, blocks, country, block, finished, reveal, busy, hints}
  let NEXT = null;           // promise of the prepared next round (data with its image already loaded)
  let started = false, mapReady = null, failures = 0;
  let geo = null, feats = [], paths = null, projection = null, zoom = null, svg = null, gz = null, curK = 1;
  let tlBuilt = false;

  // ---- rounds: preparation in the background ------------------------------------------------
  function preload(url) {
    return new Promise((ok, ko) => {
      const im = new Image(); im.referrerPolicy = 'no-referrer';
      const t = setTimeout(() => ko(new Error('délai')), 20000);
      im.onload = () => { clearTimeout(t); ok(url); };
      im.onerror = () => { clearTimeout(t); ko(new Error('image')); };
      im.src = url;
    });
  }
  // a painting whose image does not load is silently replaced by another one
  async function fetchRound() {
    let last;
    for (let i = 0; i < 5; i++) {
      try { const d = await api(P + 'new'); await preload(d.image); return d; } catch (e) { last = e; }
    }
    throw last;
  }
  const prefetch = () => { NEXT = fetchRound(); NEXT.catch(() => {}); };

  async function nextRound() {
    $('#tload').textContent = 'Chargement du tableau…'; $('#tload').hidden = false; $('#tnext').disabled = true; $('#trev').disabled = true;
    try {
      let d;
      try { d = await (NEXT || fetchRound()); } catch { d = await fetchRound(); }
      NEXT = null;
      T = { id: d.id, title: d.title, image: d.image, blocks: d.blocks, country: { left: d.tries.country, solved: false, done: false },
            block: { left: d.tries.block, solved: false, done: false }, finished: false, reveal: null, busy: false, hints: {} };
      resetMap(); buildTimeline();
      $('#tcmsg').replaceChildren(); $('#tbmsg').replaceChildren(); T.tc = []; T.tb = []; T.rightBlocks = null; drawTries();
      $('#timg').src = d.image; $('#tload').hidden = true; fillCard(null);
      render();
      prefetch();
    } catch (e) {
      $('#tload').textContent = 'Impossible de charger un tableau (réseau ?). Réessayez avec « Nouveau ».'; $('#tnext').disabled = false; $('#tnext').hidden = true;
    }
  }

  // ---- timeline ---------------------------------------------------------------------------
  function buildTimeline() {
    const box = $('#tlblocks'); box.replaceChildren();
    T.blocks.forEach((b, i) => {
      const x = el('button', 'tlb'); x.type = 'button'; x.dataset.i = i; x.title = `${b[0]}–${b[1]}`; x.setAttribute('aria-label', `${b[0]} à ${b[1]}`);
      x.onclick = () => guessBlock(i); box.append(x);
    });
    if (!tlBuilt) {
      tlBuilt = true;
      const ticks = $('#tlticks'); ticks.replaceChildren();
      T.blocks.forEach((b, i) => { const t = el('span', 'tlt' + (i % 2 ? ' odd' : '') + (i % 4 ? ' q' : ''), b[0]); t.style.left = (i / T.blocks.length * 100) + '%'; ticks.append(t); });
      const e = el('span', 'tlt', T.blocks[T.blocks.length - 1][1]); e.style.left = '100%'; ticks.append(e);
    }
  }
  async function guessBlock(i) {
    if (!T || T.finished || T.block.done || T.busyB) return;
    T.busyB = true;
    try {
      const r = await api(P + 'block', { id: T.id, block: i });
      absorb(r);
      if (!r.ok) {
        T.hints[i] = r.hint; addBlockTry(i, r);
        const m = $('#tbmsg'); m.className = 'notice hint'; m.replaceChildren();
        const head = el('span', 'chip'); head.append(el('b', null, `${T.blocks[i][0]}–${T.blocks[i][1]}`)); m.append(head);
        const ans = el('span', 'chip'); ans.append(document.createTextNode('la réponse est '), el('b', null, r.hint)); m.append(ans);
        if (r.dup) m.append(el('span', 'chip dupe', 'déjà essayé'));
      } else { T.rightBlocks = r.blocks; $('#tbmsg').replaceChildren(); }   // right period: the highlight only, no wording
    } catch (err) { setNote('#tbmsg', err.message); }
    T.busyB = false; render();
  }

  // ---- map --------------------------------------------------------------------------------
  const loadScript = src => new Promise((ok, ko) => {
    const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => ko(new Error('chargement de ' + src)); document.head.append(s);
  });
  async function initMap() {
    if (!window.d3) await loadScript('static/vendor/d3.min.js');
    if (!window.topojson) await loadScript('static/vendor/topojson-client.min.js');
    const topo = await (await fetch('static/vendor/countries-50m.json')).json();
    feats = topojson.feature(topo, topo.objects.countries).features.filter(f => f.id !== '010');
    projection = d3.geoNaturalEarth1().fitExtent([[4, 4], [W - 4, H - 4]], { type: 'Sphere' });
    geo = d3.geoPath(projection);
    svg = d3.select('#tmap'); gz = d3.select('#tgz');
    paths = gz.selectAll('path.fc').data(feats).join('path').attr('class', 'fc').attr('d', geo);
    zoom = d3.zoom().scaleExtent([1, 400]).extent([[0, 0], [W, H]]).translateExtent([[0, 0], [W, H]]).clickDistance(4)
      .on('zoom', e => { curK = e.transform.k; gz.attr('transform', e.transform); gz.selectAll('.hdot').attr('r', 6 / curK); });
    svg.call(zoom).on('dblclick.zoom', null);
    $('#tzin').onclick = () => svg.transition().duration(250).call(zoom.scaleBy, 1.8);
    $('#tzout').onclick = () => svg.transition().duration(250).call(zoom.scaleBy, 1 / 1.8);
    $('#tzreset').onclick = () => svg.transition().duration(300).call(zoom.transform, home());
    let down = null;
    svg.on('pointerdown.chk', e => { down = [e.clientX, e.clientY]; });
    svg.on('click', e => {
      if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return;   // it was a drag
      onMapClick(e);
    });
    svg.call(zoom.transform, home());
  }
  function home() {
    if (innerWidth >= 600) return d3.zoomIdentity;
    const [px, py] = projection([15, 15]), k = 1.9;
    return d3.zoomIdentity.translate(W / 2 - k * px, H / 2 - k * py).scale(k);
  }
  function resetMap() {
    if (!svg) return;
    paths.classed('ok', false).classed('heat', false).style('fill', null);
    gz.selectAll('.hdot').remove();
    svg.call(zoom.transform, home());
  }
  async function onMapClick(e) {
    if (!T || T.finished || T.country.done || T.busyC) return;
    const [x, y] = d3.pointer(e, gz.node());
    const ll = projection.invert([x, y]);
    const f = e.target.classList && e.target.classList.contains('fc') ? e.target.__data__ : null;
    const body = { id: T.id, num: f ? numOf(f) : null, land: !!f };
    if (ll && isFinite(ll[0]) && isFinite(ll[1])) { body.lon = ll[0]; body.lat = ll[1]; }
    T.busyC = true;
    try {
      const r = await api(P + 'locate', body);
      absorb(r);
      if (r.ok) { const m = $('#tcmsg'); m.className = 'notice good'; m.textContent = '✓ Bon pays !'; if (f) d3.select(e.target).classed('heat', false).classed('ok', true).style('fill', null); }
      else {
        showClickHint(r); addCountryTry(r);
        const col = HEAT[r.heat.level];
        if (f) d3.select(e.target).classed('heat', true).style('fill', col);
        else if (ll) gz.append('circle').attr('class', 'hdot').attr('cx', x).attr('cy', y).attr('r', 6 / curK).style('fill', col);
      }
    } catch (err) { setNote('#tcmsg', err.message); }
    T.busyC = false; render();
  }
  function showClickHint(r) {
    const m = $('#tcmsg'); m.className = 'notice hint'; m.replaceChildren(); m.setAttribute('aria-label', r.text);
    const dot = el('i', 'hd'); dot.style.background = HEAT[r.heat.level];
    const head = el('span', 'chip'); head.append(dot, document.createTextNode(' Clic : '), el('b', null, r.clicked || 'en pleine mer')); m.append(head);
    m.append(el('span', 'chip', r.km_label));
    const ar = el('span', 'ar', r.arrow); ar.title = r.dir_label;
    const ans = el('span', 'chip'); ans.append(document.createTextNode('la réponse est '), ar, document.createTextNode(' ' + r.dir_label)); m.append(ans);
    if (r.dup) m.append(el('span', 'chip dupe', 'déjà essayé'));
    const hl = el('span', 'hl', r.heat.label); hl.style.color = r.heat.level === 2 ? 'var(--ink)' : HEAT[r.heat.level]; m.append(hl);
  }
  // sidebar, like flags: one compact line per try (heat dot, name, distance, arrow), closest first; the full detail in the tooltip
  function addCountryTry(r) {
    const name = r.clicked || 'en pleine mer';
    if (r.dup || (r.clicked && T.tc.some(t => t.name === name))) return;
    T.tc.push({ name, click: !r.clicked, km: r.km, kml: r.km_label, ar: r.arrow, lv: r.heat.level, full: r.text, dl: r.dir_label });
    drawTries();
  }
  function addBlockTry(i, r) {
    if (r.dup || T.tb.some(t => t.i === i)) return;
    T.tb.push({ i, name: `${T.blocks[i][0]}–${T.blocks[i][1]}`, hint: r.hint, ar: r.hint === 'plus tard' ? '→' : '←', full: r.text });
    drawTries();
  }
  function drawTries() {
    const fill = (sel, rows) => $(sel).replaceChildren(...(rows.length ? rows : [(() => el('li', 'none', 'Aucun pour l’instant'))()]));
    const none = !T;
    fill('#tlistc', none ? [] : [...T.tc].sort((a, b) => a.km - b.km).map(t => {
      const li = el('li', t.click ? 'clk' : ''); li.title = t.full; li.tabIndex = 0; li.setAttribute('aria-label', t.full);
      const dot = el('i', 'hd'); dot.style.background = HEAT[t.lv];
      const ar = el('span', 'ar', t.ar); ar.setAttribute('aria-label', t.dl);
      li.append(dot, el('span', 'nm', t.name), el('span', 'km', t.kml.replace('≈ ', '≈\u00a0').replace(' km', '\u00a0km')), ar); return li;
    }));
    fill('#tlistb', none ? [] : [...T.tb].sort((a, b) => a.i - b.i).map(t => {
      const li = el('li'); li.title = t.full; li.tabIndex = 0; li.setAttribute('aria-label', t.full);
      li.append(el('i', 'hd'), el('span', 'nm', t.name), el('span', 'km', t.hint), el('span', 'ar', t.ar)); return li;
    }));
  }
  function setNote(sel, t) { const m = $(sel); m.className = 'notice'; m.textContent = t; }

  // ---- state from the server --------------------------------------------------------------
  function absorb(r) {
    T.country = r.country; T.block = r.block;
    if (r.finished && !T.finished) { T.finished = true; T.reveal = r.reveal; }
  }
  async function reveal() {
    if (!T || T.finished || T.busy) return;
    T.busy = true;
    try { absorb(await api(P + 'reveal', { id: T.id })); } catch (err) { setNote('#tcmsg', err.message); }
    T.busy = false; render();
  }

  // ---- rendering --------------------------------------------------------------------------
  function render() {
    if (!T) return;
    const fin = T.finished, R = T.reveal;
    $('#tbtries').textContent = T.block.solved ? 'trouvée ✓' : T.block.done ? 'plus d’essai' : sTries(T.block.left);
    $('#tctries').textContent = T.country.solved ? 'trouvé ✓' : T.country.done ? 'plus d’essai' : sTries(T.country.left);
    $('#tbtries').className = 'tries' + (T.block.left === 1 && !T.block.done ? ' last' : '');
    $('#tctries').className = 'tries' + (T.country.left === 1 && !T.country.done ? ' last' : '');
    $('#tlblocks').querySelectorAll('.tlb').forEach(b => {
      const i = +b.dataset.i, h = T.hints[i];
      b.disabled = fin || T.block.done;
      b.classList.toggle('out', h !== undefined);
      b.textContent = h === undefined ? '' : h === 'plus tard' ? '›' : '‹';
      b.classList.toggle('right', (R ? R.blocks : T.rightBlocks || []).includes(i));
    });
    $('#tmap').classList.toggle('locked', fin || T.country.done);
    $('#trev').hidden = fin; $('#trev').disabled = false;
    $('#tnext').hidden = !fin; $('#tnext').disabled = false;
    $('#treveal').hidden = !fin;
    if (fin && R) {
      fillReveal(R); fillCard(R);
      mapReady.then(() => paths && paths.classed('ok', d => numOf(d) === R.country.num));
    }
  }
  // side card: image + title from the start; the facts are filled once the round is over (grey bars until then, like flags)
  const ph = () => el('span', 'ph');
  function fillCard(R) {
    $('#tcap').textContent = T ? T.title : '…';
    const set = (id, v) => $(id).replaceChildren(R ? document.createTextNode(v || '—') : ph());
    set('#ti-artist', R && R.artwork.artist); set('#ti-date', R && R.year_text);
    set('#ti-country', R && R.country.nom); set('#ti-loc', R && R.location);
  }
  function paras(box, list) { for (const t of list || []) box.append(el('p', null, t)); }
  function more(box, s) {
    if (!s || !s.truncated || !s.more_url) return;
    const a = el('a', 'more', 'Lire la suite (en anglais)'); a.href = s.more_url; a.target = '_blank'; a.rel = 'noopener noreferrer';
    const p = el('p'); p.append(a); box.append(p);
  }
  function fillReveal(R) {
    const box = $('#treveal'); box.replaceChildren();
    if (R.movement) {
      const s = el('section', 'tmove'); s.append(el('div', 'lbl', 'Mouvement artistique'), el('h2', null, R.movement.name_fr));
      paras(s, R.movement.description_fr); more(s, R.movement); box.append(s);
    }
    const a = el('section', 'twork'); a.append(el('div', 'lbl', 'L’œuvre'), el('h3', null, R.artwork.title_fr));
    a.append(el('p', 'tsub', `${R.artwork.artist} · ${R.year_text}`));
    const dl = el('dl', 'afacts');
    for (const [k, v] of [['Pays', R.country.nom], ['Date', R.year_text], ['Lieu', R.location]]) if (v) { dl.append(el('dt', null, k), el('dd', null, v)); }
    a.append(dl); paras(a, R.artwork.text_fr); more(a, R.artwork); box.append(a);
    const p = el('section', 'tartist'); p.append(el('div', 'lbl', 'Le peintre'), el('h4', null, R.artist.name));
    paras(p, R.artist.bio_fr); more(p, R.artist); box.append(p);
  }

  // ---- image zoom (same gestures as the flag zoom view) -----------------------------------
  function initZoom() {
    const dlg = $('#tzdlg'), v = $('#tzv'), im = $('#tzimg');
    let s = 1, tx = 0, ty = 0, pinch = 0; const pts = new Map();
    const apply = () => {
      const maxX = Math.max(0, (im.offsetWidth * s - v.clientWidth) / 2), maxY = Math.max(0, (im.offsetHeight * s - v.clientHeight) / 2);
      tx = Math.max(-maxX, Math.min(maxX, tx)); ty = Math.max(-maxY, Math.min(maxY, ty));
      im.style.transform = `translate(${tx}px,${ty}px) scale(${s})`; v.classList.toggle('z', s > 1);
    };
    const zoomAt = (k, cx, cy) => {
      const r = v.getBoundingClientRect(), px = cx - r.left - r.width / 2, py = cy - r.top - r.height / 2;
      const ns = Math.max(1, Math.min(8, s * k)), f = ns / s;
      tx = px - (px - tx) * f; ty = py - (py - ty) * f; s = ns; if (s === 1) tx = ty = 0; apply();
    };
    $('#timgbtn').onclick = () => { if (!T) return; s = 1; tx = ty = 0; im.style.transform = ''; im.referrerPolicy = 'no-referrer'; im.src = T.image; dlg.showModal(); };
    $('#tzclose').onclick = () => dlg.close();
    dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener('close', () => { im.removeAttribute('src'); pts.clear(); $('#timgbtn').focus({ preventScroll: true }); });
    v.addEventListener('wheel', e => { e.preventDefault(); zoomAt(Math.exp(-e.deltaY * 0.0018), e.clientX, e.clientY); }, { passive: false });
    v.addEventListener('dblclick', e => { if (s > 1) { s = 1; tx = ty = 0; apply(); } else zoomAt(3, e.clientX, e.clientY); });
    v.addEventListener('pointerdown', e => { v.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]); if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); } });
    v.addEventListener('pointermove', e => {
      const p = pts.get(e.pointerId); if (!p) return;
      if (pts.size === 2) {
        pts.set(e.pointerId, [e.clientX, e.clientY]); const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (pinch) zoomAt(d / pinch, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2); pinch = d; return;
      }
      if (s > 1) { tx += e.clientX - p[0]; ty += e.clientY - p[1]; apply(); }
      pts.set(e.pointerId, [e.clientX, e.clientY]);
    });
    const up = e => { pts.delete(e.pointerId); pinch = 0; };
    v.addEventListener('pointerup', up); v.addEventListener('pointercancel', up);
    addEventListener('resize', () => { if (dlg.open) apply(); });
  }

  // an image that fails after being shown: silently take another painting (at most 3 times in a row)
  function wire() {
    const im = $('#timg');
    im.onerror = () => { if (T && im.getAttribute('src') && failures++ < 3) nextRound(); };
    im.onload = () => { failures = 0; };
    $('#trev').onclick = reveal;
    $('#tnext').onclick = () => { nextRound(); window.scrollTo({ top: 0 }); };
    initZoom();
  }

  function show() {
    if (started) return;
    started = true;
    wire();
    mapReady = initMap().catch(e => setNote('#tcmsg', 'Carte indisponible : ' + e.message));
    drawTries(); nextRound();
  }
  return {
    show, reveal,
    next: () => { if (T && T.finished) nextRound(); else if (T) { nextRound(); window.scrollTo({ top: 0 }); } },
    help: () => $('#rules-tableaux').showModal(),
  };
})();
