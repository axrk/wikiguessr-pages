// Wikiguessr art modes (Artefacts, currently hidden from the interface; the country-click variant of the old Chefs-d’œuvre mode is dormant). Uses the page's `$` and `api` lazily.
const Art = (() => {
  const W = 960, H = 500;
  const MODE_INFO = {
    artefacts: { name: 'Artefacts', tick: [-3000, -2000, -1000, 1, 1000, 2000], home: null },
  };
  let mode = null, G = null, TL = null, loading = false, mapReady = null, NAMES = null;
  let feats = [], geo = null, projection = null, zoom = null, svg = null, gz = null, curK = 1;
  let pin = null, layerAns = null, paths = null;
  const ALIAS = { Somaliland: '706', 'N. Cyprus': '196', Kosovo: 'XKX' };
  const numOf = f => f.id || ALIAS[f.properties.name] || null;
  const sid = (() => { try { let s = sessionStorage.getItem('art-sid'); if (!s) { s = Math.random().toString(36).slice(2, 12); sessionStorage.setItem('art-sid', s); } return s; } catch { return Math.random().toString(36).slice(2, 12); } })();
  const stats = { artefacts: { n: 0, sum: 0, best: 0, recent: [] } };

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const fmt = n => Math.round(n).toLocaleString('fr-FR');
  const year = y => y < 0 ? `${-y} av. J.-C.` : y === 0 ? '1 av. J.-C.' : `${y}`;
  const range = (a, b) => a === b ? year(a) : (a < 0 && b < 0) ? `${-a}–${-b} av. J.-C.` : `${year(a)} – ${year(b)}`;
  const say = (t, good) => { const m = $('#amsg'); m.className = 'notice' + (good ? ' good' : ''); m.textContent = t || ''; };
  const loadScript = src => new Promise((ok, ko) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => ko(new Error('chargement de ' + src)); document.head.append(s); });

  // ---------- map ----------
  async function initMap() {
    if (!window.d3) await loadScript('static/vendor/d3.min.js');
    if (!window.topojson) await loadScript('static/vendor/topojson-client.min.js');
    const topo = await (await fetch('static/vendor/countries-50m.json')).json();
    feats = topojson.feature(topo, topo.objects.countries).features.filter(f => f.id !== '010');
    fetch('api/flags/names').then(r => r.json()).then(n => { NAMES = n; }).catch(() => {});
    projection = d3.geoNaturalEarth1().fitExtent([[4, 4], [W - 4, H - 4]], { type: 'Sphere' });
    geo = d3.geoPath(projection);
    svg = d3.select('#amap'); gz = d3.select('#agz');
    paths = gz.selectAll('path.fc').data(feats).join('path').attr('class', 'fc').attr('d', geo);
    layerAns = gz.append('g'); pin = gz.append('g').attr('class', 'apin').style('display', 'none');
    pin.append('circle').attr('r', 7); pin.append('circle').attr('r', 2.2).attr('class', 'dot');
    zoom = d3.zoom().scaleExtent([1, 400]).extent([[0, 0], [W, H]]).translateExtent([[0, 0], [W, H]]).clickDistance(4)
      .on('zoom', e => { curK = e.transform.k; gz.attr('transform', e.transform); pin.selectAll('circle').attr('transform', `scale(${1 / curK})`); layerAns.selectAll('.apt').attr('transform', function () { return `translate(${this.dataset.x},${this.dataset.y}) scale(${1 / curK})`; }); });
    svg.call(zoom).on('dblclick.zoom', null);
    $('#azin').onclick = () => svg.transition().duration(250).call(zoom.scaleBy, 1.8);
    $('#azout').onclick = () => svg.transition().duration(250).call(zoom.scaleBy, 1 / 1.8);
    $('#azreset').onclick = () => svg.transition().duration(300).call(zoom.transform, home());
    let down = null;
    svg.on('pointerdown.chk', e => { down = [e.clientX, e.clientY]; });
    svg.on('click', e => { if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return; onMapClick(e); });
    svg.call(zoom.transform, home());
  }
  function home() {
    const h = MODE_INFO[mode] && MODE_INFO[mode].home;
    if (h) { const [px, py] = projection([h.lon, h.lat]), k = innerWidth < 600 ? h.k * 1.6 : h.k; return d3.zoomIdentity.translate(W / 2 - k * px, H / 2 - k * py).scale(k); }
    if (innerWidth >= 600) return d3.zoomIdentity;
    const [px, py] = projection([15, 15]), k = 1.9;
    return d3.zoomIdentity.translate(W / 2 - k * px, H / 2 - k * py).scale(k);
  }
  function setPin(lon, lat) {
    const [x, y] = projection([lon, lat]);
    pin.style('display', null).attr('transform', `translate(${x},${y})`).selectAll('circle').attr('transform', `scale(${1 / curK})`);
  }
  function onMapClick(e) {
    if (!G || G.over || G.busy) return;
    const [x, y] = d3.pointer(e, gz.node()), ll = projection.invert([x, y]);
    if (!ll || !isFinite(ll[0]) || !isFinite(ll[1])) return;
    if (MODE_INFO[mode].country) {   // Peinture: the answer is a country, not a point
      const f = e.target.classList && e.target.classList.contains('fc') ? e.target.__data__ : null;
      if (!f || !numOf(f)) { say('Cliquez sur un pays (pas sur la mer).'); return; }
      say(''); G.pin = { lon: ll[0], lat: ll[1] }; G.country = { num: numOf(f), name: NAMES && NAMES[f.id] || f.properties.name };
      paths.classed('asel', d => d === f); refresh(); return;
    }
    G.pin = { lon: ll[0], lat: ll[1] }; setPin(ll[0], ll[1]); refresh();
  }
  const circle = (lon, lat, km) => d3.geoCircle().center([lon, lat]).radius(km / 111.19).precision(2)();
  function fitTo(points, extraKm) {
    const fc = { type: 'FeatureCollection', features: points.map(p => ({ type: 'Feature', geometry: circle(p.lon, p.lat, p.km || 5) })) };
    const [[x0, y0], [x1, y1]] = geo.bounds(fc), dx = Math.max(x1 - x0, 30), dy = Math.max(y1 - y0, 20);
    const k = Math.max(1, Math.min(60, 0.7 * Math.min(W / dx, H / dy)));
    svg.transition().duration(700).call(zoom.transform, d3.zoomIdentity.translate(W / 2 - k * (x0 + x1) / 2, H / 2 - k * (y0 + y1) / 2).scale(k));
  }
  function resetMap() {
    if (!svg) return;
    layerAns.selectAll('*').remove(); pin.style('display', 'none');
    if (paths) paths.classed('asel', false).classed('ok', false).classed('bad', false);
    svg.call(zoom.transform, home());
  }

  // ---------- timeline ----------
  function buildTimeline(tl) {
    TL = tl;
    const box = $('#atl'); box.replaceChildren();
    const wrap = el('div', 'tlwrap'), truth = el('div', 'tltruth'), blocks = el('div', 'tlblocks'), ticks = el('div', 'tlticks');
    truth.hidden = true; truth.id = 'atruth';
    for (let i = 0; i < tl.n; i++) {
      const a = tl.t0 + i * tl.step, b = a + tl.step - 1, bt = el('button', 'tlb'); bt.type = 'button'; bt.dataset.i = i;
      bt.title = range(a, b); bt.setAttribute('aria-label', range(a, b)); bt.onclick = () => pickBlock(i); blocks.append(bt);
    }
    const pos = y => ((y - tl.t0) / (tl.t1 - tl.t0) * 100) + '%';
    for (const y of MODE_INFO[mode].tick) { const t = el('span', 'tlt', y === 1 ? '1' : y < 0 ? `${-y} av.` : String(y)); t.style.left = pos(y); ticks.append(t); }
    wrap.append(truth, blocks, ticks); box.append(wrap, el('p', 'mhint', ''));
    box.lastChild.id = 'atlsel';
    $('#atlsel').textContent = 'Cliquez sur la période (' + TL.step + ' ans par bloc).';
  }
  function pickBlock(i) {
    if (!G || G.over || G.busy) return;
    G.block = i;
    document.querySelectorAll('#atl .tlb').forEach(b => b.classList.toggle('sel', +b.dataset.i === i));
    const a = TL.t0 + i * TL.step; $('#atlsel').textContent = 'Période choisie : ' + range(a, a + TL.step - 1);
    refresh();
  }
  function refresh() {
    const ok = G && !G.over && G.pin && G.block != null && (!MODE_INFO[mode].country || G.country);
    $('#asubmit').disabled = !ok || G.busy;
    $('#astate').textContent = G && !G.over ? (MODE_INFO[mode].country ? `Pays : ${G.country ? G.country.name : '—'}` : `Épingle ${G.pin ? '✓' : '—'}`) + ` · Période ${G.block != null ? '✓' : '—'}` : '';
  }

  // ---------- round ----------
  function clear() {
    G = null; say(''); $('#areveal').hidden = true; $('#anext').hidden = true;
    $('#aimg').removeAttribute('src'); $('#athumbs').replaceChildren(); $('#aclues').replaceChildren();
    $('#atitle').textContent = 'Œuvre à situer'; $('#aactions').hidden = false; $('#asubmit').disabled = true; $('#apass').disabled = true;
  }
  async function newRound() {
    if (loading) return; loading = true; clear(); resetMap();
    $('#astep').textContent = 'Recherche d’une œuvre dans les collections des musées…';
    try {
      const d = await api('api/art/new', { mode, sid });
      await mapReady;
      G = { mode, id: d.id, pin: null, block: null, over: false, busy: false, country: null };
      buildTimeline(d.timeline);
      const im = $('#aimg'); im.onerror = () => say('L’image n’a pas pu être chargée (réseau ? droits du musée ?). Passez à l’œuvre suivante.');
      im.referrerPolicy = 'no-referrer'; im.src = d.image;
      for (const u of d.thumbs) { const t = el('img'); t.referrerPolicy = 'no-referrer'; t.loading = 'lazy'; t.src = u; t.alt = 'Autre vue'; t.onclick = () => openZoom(u); t.onerror = () => t.remove(); $('#athumbs').append(t); }
      const c = d.clues;
      for (const [k, v] of [['Musée', c.museum], ['Type', c.kind], ['Matière', c.medium]]) if (v) { const li = el('li'); li.append(el('b', null, k + ' : '), document.createTextNode(v)); $('#aclues').append(li); }
      $('#astep').innerHTML = '<span class="dots"><i class="on"></i></span>' + (mode === 'artefacts' ? 'Artefacts · où et quand a-t-il été fait ?' : 'Chefs-d’œuvre · dans quel pays et à quelle époque ?');
      $('#amapcap').textContent = MODE_INFO[mode].country ? '1. Dans quel pays a-t-elle été faite ? Cliquez sur un pays (frontières actuelles).' : '1. Où a-t-elle été faite ? Cliquez pour poser l’épingle (recliquez pour la déplacer).';
      $('#apass').disabled = false;
      if (d.debug) { const dd = $('#adebug'); dd.hidden = false; $('#adbg').textContent = JSON.stringify(d.debug, null, 1); }
      refresh();
    } catch (e) { say('Erreur : ' + e.message); $('#astep').textContent = ''; }
    loading = false;
  }
  async function submit() {
    if (!G || G.over || G.busy || !G.pin || G.block == null || (MODE_INFO[mode].country && !G.country)) return;
    G.busy = true; refresh();
    try { await end(await api('api/art/guess', { id: G.id, lat: G.pin.lat, lon: G.pin.lon, block: G.block, num: G.country ? G.country.num : null }), false); }
    catch (e) { say(e.message); G.busy = false; refresh(); }
  }
  async function pass() {
    if (!G || G.over || G.busy) return;
    G.busy = true;
    try { await end(await api('api/art/giveup', { id: G.id }), true); } catch (e) { say(e.message); G.busy = false; }
  }
  const BASIS = {
    made: 'Lieu de fabrication indiqué par le musée.',
    birthplace: 'Le musée ne donne pas le lieu de fabrication : on retient l’origine de l’artiste.',
    school: 'Le musée ne donne pas le lieu de fabrication : on retient l’école de l’artiste.',
    found: 'Attention : c’est le lieu de découverte, pas forcément celui de fabrication.',
    dept: 'Approximation d’après le département du musée qui conserve l’objet.',
  };
  async function end(r, gaveUp) {
    G.over = true; G.busy = false; refresh();
    const s = r.score, st = stats[mode];
    if (!gaveUp) { st.n++; st.sum += s.total; st.best = Math.max(st.best, s.total); }
    st.recent.unshift({ t: r.title || '—', s: gaveUp ? null : s.total }); st.recent = st.recent.slice(0, 8); drawStats();
    $('#aactions').hidden = true; $('#atitle').textContent = r.title || 'Sans titre';
    $('#astep').innerHTML = '<span class="dots"><i class="done"></i></span>Manche terminée';
    // truth on the timeline
    const tr = $('#atruth'), span = TL.t1 - TL.t0, a = Math.max(TL.t0, r.begin), b = Math.min(TL.t1, r.end + 1);
    tr.hidden = false; tr.style.left = ((a - TL.t0) / span * 100) + '%'; tr.style.width = Math.max(0.6, (b - a) / span * 100) + '%'; tr.title = 'Datation : ' + range(r.begin, r.end);
    $('#atlsel').textContent = 'Datation de l’œuvre : ' + range(r.begin, r.end) + (r.date_text ? ` (« ${r.date_text} »)` : '') + '.';
    // truth on the map
    const p = r.place; const [x, y] = projection([p.lon, p.lat]);
    if (r.by_country) {
      paths.classed('asel', false).classed('ok', d => numOf(d) === r.country_num).classed('bad', d => !r.right_country && !!G.country && numOf(d) === G.country.num);
      const tf = feats.filter(f => numOf(f) === r.country_num);
      if (tf.length) {   // frame the right country (its mainland: the largest polygon), plus the click when it is a near miss
        const big = tf[0].geometry.type === 'MultiPolygon' ? { type: 'Polygon', coordinates: tf[0].geometry.coordinates.reduce((a, c) => (d3.geoArea({ type: 'Polygon', coordinates: c }) > d3.geoArea({ type: 'Polygon', coordinates: a }) ? c : a)) } : tf[0];
        const [[x0, y0], [x1, y1]] = geo.bounds(big), dx = Math.max(x1 - x0, 14), dy = Math.max(y1 - y0, 10), k = Math.max(1, Math.min(14, 0.6 * Math.min(W / dx, H / dy)));
        svg.transition().duration(700).call(zoom.transform, d3.zoomIdentity.translate(W / 2 - k * (x0 + x1) / 2, H / 2 - k * (y0 + y1) / 2).scale(k));
      }
    } else {
    layerAns.append('path').attr('class', 'acirc').attr('d', geo(circle(p.lon, p.lat, p.r)));
    if (r.km != null) layerAns.append('path').attr('class', 'aline').attr('d', geo({ type: 'LineString', coordinates: [[G.pin.lon, G.pin.lat], [p.lon, p.lat]] }));
    layerAns.append('g').attr('class', 'apt').attr('data-x', x).attr('data-y', y).attr('transform', `translate(${x},${y}) scale(${1 / curK})`).append('circle').attr('r', 6);
    fitTo(G.pin ? [{ lon: p.lon, lat: p.lat, km: Math.max(p.r, 30) }, { lon: G.pin.lon, lat: G.pin.lat, km: 20 }] : [{ lon: p.lon, lat: p.lat, km: Math.max(p.r, 30) * 1.5 }]);
    }
    if (!NAMES) { try { NAMES = await (await fetch('api/flags/names')).json(); } catch { NAMES = {}; } }
    let pinName = '';
    if (G.country) pinName = G.country.name; else if (G.pin) { const f = feats.find(f => d3.geoContains(f, [G.pin.lon, G.pin.lat])); pinName = f ? (NAMES[f.id] || f.properties.name) : 'en mer'; }
    fillReveal(r, gaveUp, pinName);
    $('#anext').hidden = false; $('#anext').focus({ preventScroll: true });
    $('#areveal').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  function fillReveal(r, gaveUp, pinName) {
    const box = $('#areveal'); box.replaceChildren(); box.hidden = false;
    const s = r.score, sc = el('div', 'ascore');
    if (gaveUp) sc.append(el('p', 'big', 'Manche passée'));
    else {
      sc.append(el('p', 'big', `${fmt(s.total)} / 10 000`));
      const when = s.gap === 0 ? 'votre bloc touche la datation' : `à ${fmt(s.gap)} ans de la datation`;
      if (r.by_country) {
        const where = r.right_country ? `bon pays : ${r.country}` : `mauvais pays (${pinName}) : la réponse est ${r.country}, à ${r.km_label_country} de votre clic`;
        sc.append(el('p', null, `Pays : ${fmt(s.place)} / 5 000 — ${where}`));
      } else {
        const where = r.inside ? 'dans la zone d’incertitude du musée' : `à ${r.km_label} du point retenu, la réponse était ${r.dir_label} ${r.arrow}`;
        sc.append(el('p', null, `Lieu : ${fmt(s.place)} / 5 000 — ${where}${pinName ? ` (votre épingle : ${pinName})` : ''}`));
      }
      sc.append(el('p', null, `Date : ${fmt(s.time)} / 5 000 — ${when}`));
    }
    box.append(sc);
    const dl = el('dl', 'afacts');
    const row = (k, v) => { if (!v) return; dl.append(el('dt', null, k), el('dd', null, v)); };
    row('Artiste', r.artist); row('Lieu retenu', r.by_country ? `${r.place.label} (frontières actuelles)` : `${r.place.label} (zone de ± ${fmt(r.place.r)} km, frontières actuelles)`);
    row('Texte du musée', r.origin.join(' · ')); row('Datation', range(r.begin, r.end) + (r.date_text ? ` — ${r.date_text}` : ''));
    row('Matière', r.medium); row('Type', r.kind); row('Musée', r.museum ? `${r.museum}${r.number ? ' · ' + r.number : ''}` : '');
    box.append(dl);
    if (r.movement) { const mv = el('div', 'amove'); mv.append(el('b', null, 'Mouvement : ' + r.movement.name), el('p', null, r.movement.text)); box.append(mv); }
    box.append(el('p', 'mhint', (BASIS[r.place.basis] || (r.by_country ? 'Le pays est celui où l’œuvre a été réalisée, en frontières actuelles.' : '')) + (r.by_country ? '' : ' Les lieux sont exprimés en pays actuels, même pour des empires ou des cultures disparus.')));
    const links = el('p', 'alinks');
    for (const [t, u] of [[r.by_country ? 'Voir sur Wikipédia ↗' : 'Voir la notice du musée ↗', r.url], ...(r.by_country ? [] : [['Chercher sur Wikipédia ↗', r.wiki]])]) if (u) { const a = el('a', null, t); a.href = u; a.target = '_blank'; a.rel = 'noopener noreferrer'; links.append(a); }
    box.append(links);
    if (r.thumbs.length) { const row = el('div', 'athumbs'); for (const u of r.thumbs) { const t = el('img'); t.referrerPolicy = 'no-referrer'; t.src = u; t.alt = 'Autre vue'; t.onclick = () => openZoom(u); t.onerror = () => t.remove(); row.append(t); } box.append(row); }
  }
  function drawStats() {
    const st = stats[mode]; if (!st) return;
    $('#an').textContent = st.n; $('#asum').textContent = fmt(st.sum); $('#aavg').textContent = st.n ? fmt(st.sum / st.n) : 0; $('#abest').textContent = fmt(st.best);
    const ul = $('#arecent'); ul.replaceChildren();
    for (const x of st.recent) { const li = el('li'); li.append(el('span', 'nm', x.t), el('span', 'km', x.s == null ? 'passée' : fmt(x.s))); ul.append(li); }
  }
  function openZoom(u) { const d = $('#azdlg'); $('#azimg').referrerPolicy = 'no-referrer'; $('#azimg').src = u; d.showModal(); }
  function wire() {   // `$` is defined by the page's main script, which loads after this file: wire on first use
    $('#aimgbtn').onclick = () => { const s = $('#aimg').src; if (s) openZoom(s); };
    $('#azdlg').addEventListener('click', () => $('#azdlg').close());
    $('#asubmit').onclick = submit; $('#apass').onclick = pass; $('#anext').onclick = () => { newRound(); window.scrollTo({ top: 0 }); };
  }

  let started = false;
  function show(m) {
    if (mode === m && started) return;
    if (!started) wire();
    mode = m; started = true; $('#aname').textContent = MODE_INFO[m].name; document.body.classList.toggle('m-country', !!MODE_INFO[m].country);
    drawStats();
    if (!mapReady) mapReady = initMap().catch(e => say('Erreur de chargement de la carte : ' + e.message));
    mapReady.then(() => { if (svg) svg.call(zoom.transform, home()); });
    if (!G || G.over || G.mode !== m) { G = null; newRound(); }
  }
  return {
    show, help: () => $('#rules-' + mode).showModal(),
    pass: () => (G && G.over ? newRound() : pass()), next: () => (G && G.over ? newRound() : pass().then(newRound)),
    mode: () => mode,
  };
})();
