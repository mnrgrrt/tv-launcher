/* Sjuul TV: gedeelde kern voor tv en telefoon. Praat met tv-serverr (via de app), speelt af en houdt de kijkstand bij.
   Het scherm zelf (tv: thuis.js, telefoon: telefoon.js) geeft via Kern.ui door hoe het meldingen en vragen toont. */
(function () {
  'use strict';
  var N = window.Native || null;               // Android-brug; null in de webversie (iPad, iPhone, browser)
  // Wat het scherm zelf invult: meldingen, "wie kijkt er" bij afspelen, en wat er gebeurt als de koppeling weg is.
  var ui = { toast: function () {}, sheet: function () {}, askWho: function () { return Promise.resolve(); }, unpaired: function () {} };

  // ---------- hulpjes ----------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function h(tag, attrs, html) {
    var e = document.createElement(tag);
    if (attrs) for (var k in attrs) { if (k === 'class') e.className = attrs[k]; else if (k === 'style') e.style.cssText = attrs[k]; else e.setAttribute(k, attrs[k]); }
    if (html != null) e.innerHTML = html;
    return e;
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function clock(t) { var d = new Date(t); return d.getHours() + ':' + pad(d.getMinutes()); }
  function dayName(t) {
    var d = new Date(t), today = new Date(); today.setHours(0, 0, 0, 0);
    var diff = Math.round((new Date(d).setHours(0, 0, 0, 0) - today) / 864e5);
    if (diff === 0) return 'Vandaag'; if (diff === 1) return 'Morgen'; if (diff === -1) return 'Gisteren';
    return d.toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'short' });
  }
  // ---------- server ----------
  var cbs = {}, cbId = 0;
  window.__nativeCb = function (id, ok, data) { var c = cbs[id]; delete cbs[id]; if (!c) return; if (ok) c.res(data); else c.rej(new Error(data)); };
  function native(fn) { var args = [].slice.call(arguments, 1); return new Promise(function (res, rej) { var id = ++cbId; cbs[id] = { res: res, rej: rej }; N[fn].apply(N, [id].concat(args)); }); }
  // Webversie: de server zet de sleutel in een cookie die deze pagina niet kan lezen; X-Thuis bewijst dat wij het zijn.
  function web(method, path, body) {
    return fetch(path, { method: method, credentials: 'same-origin', headers: { 'X-Thuis': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { if (r.status === 401) throw new Error('NIET_GEKOPPELD'); return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || r.status); return j; }); });
  }
  function api(method, path, body) {
    var p = N ? native('srv', method, path, body ? JSON.stringify(body) : '').then(function (t) { return t ? JSON.parse(t) : {}; }) : web(method, path, body);
    return p.catch(onApiError);
  }
  function onApiError(e) { if (e.message === 'NIET_GEKOPPELD') { if (N) N.srvUnpair(); forget(); ui.unpaired(); } throw e; }
  // Koppelen, ontkoppelen en wat we van dit apparaat weten: via de app, of in de webversie via de server en localStorage.
  var WEBPROF = 'sjuul-profiel';
  function info() {
    if (N) return JSON.parse(N.srvInfo());
    var p = 0; try { p = +localStorage.getItem(WEBPROF) || 0; } catch (e) {}
    return { paired: true, profile: p, url: location.origin, web: true };   // of het echt gekoppeld is, blijkt bij de eerste vraag aan de server
  }
  function pair(url, code, name) { return N ? native('srvPair', url, code, name) : web('POST', '/api/web/pair', { code: code, name: name }); }
  function unpair() { forget(); if (N) { N.srvUnpair(); return Promise.resolve(); } return web('POST', '/api/web/unpair').catch(function () {}); }
  var get = function (p) { return api('GET', p); };
  // Plaatjes en streams: serverpaden (met /) via de basis die de app opgeeft; http zo nodig via de app (Android blokkeert het anders).
  var BASE = N ? N.base() : '', HTTPPROXY = N && N.httpProxy ? N.httpProxy() : '';
  function img(u) {
    if (!u) return '';
    if (u.charAt(0) === '/') return BASE + u;
    if (u.indexOf('http://') === 0 && HTTPPROXY) return HTTPPROXY + encodeURIComponent(u);
    return u;
  }
  // Wat dit apparaat kan (apps, HDMI-ingangen, schermbeveiliging, systeeminstellingen, inspreken, zelf bijwerken).
  var can = N && N.features ? JSON.parse(N.features()) : {};
  function bg(u) { return u ? "background-image:url('" + img(u).replace(/'/g, '%27') + "')" : ''; }

  // ---------- snel opstarten ----------
  // Wat de server de vorige keer gaf, bewaren we op het apparaat. Bij het aanzetten tekenen we daar meteen mee,
  // en de verse gegevens komen er stil overheen. Links naar streams en plaatjes verlopen na 12 uur: houd maxAge daaronder.
  var KEEP = 'sjuul-bewaard:';
  function keep(key, v) { try { localStorage.setItem(KEEP + key, JSON.stringify({ at: Date.now(), v: v })); } catch (e) {} }
  function kept(key, maxAge) {
    try { var o = JSON.parse(localStorage.getItem(KEEP + key) || 'null'); if (o && Date.now() - o.at < maxAge) return o.v; } catch (e) {}
    return null;
  }
  function forget() { try { Object.keys(localStorage).forEach(function (k) { if (k.indexOf(KEEP) === 0) localStorage.removeItem(k); }); } catch (e) {} }
  // Wie dit apparaat is en welke profielen er zijn: kept = de vorige keer (of null), fresh = van de server.
  function startInfo() {
    var fresh = Promise.all([get('/api/whoami'), get('/api/profiles')]).then(function (r) { var d = { device: r[0], profiles: r[1] }; keep('start', d); return d; });
    return { kept: kept('start', 7 * 864e5), fresh: fresh };
  }
  // Tijdmeting in het logboek (Android: tag ThuisWeb), in ms sinds de pagina begon te laden.
  function mark(what) { console.warn('Sjuul start: ' + what + ' na ' + Math.round(window.performance ? performance.now() : 0) + ' ms'); }

  // ---------- toestand ----------
  var S = { profile: 0, profiles: [], device: null, svcList: [], apps: null, cats: null, ov: {}, art: {}, reminders: {} };

  try { S.reminders = JSON.parse(localStorage.getItem('thuis-herinneringen') || '{}'); } catch (e) {}
  // Lagere kwaliteit (720p) om data te sparen; de speler vraagt het de server bij het omzetten.
  try { S.low = localStorage.getItem('sjuul-laag') === '1'; } catch (e) {}
  if (N && N.metered && N.metered()) S.low = true;   // Android weet zelf of je op mobiel internet zit
  function me() { for (var i = 0; i < S.profiles.length; i++) if (S.profiles[i].id === S.profile) return S.profiles[i]; return S.profiles[0] || { id: 1, name: 'Samen', avatarUrl: '' }; }
  function setProfile(id) { S.profile = id; if (N) N.srvSetProfile(id); else try { localStorage.setItem(WEBPROF, String(id)); } catch (e) {} }


  // ---------- afspelen ----------
  // Waar was je? Ook als je dezelfde titel via de andere bron (Plex of IPTV) aan het kijken was.
  function position(key, tmdb, season, episode) {
    if (S.fromStart) { S.fromStart = false; return Promise.resolve({ pos: 0, via: '', fresh: true }); }
    return get('/api/position?profile=' + S.profile + '&key=' + encodeURIComponent(key) + '&tmdb=' + (tmdb || 0) + '&s=' + (season || 0) + '&e=' + (episode || 0))
      .then(function (r) { return { pos: r.pos || 0, via: r.via || '' }; }, function () { return { pos: 0, via: '' }; });
  }
  // ---------- afspelen op een tv ----------
  // Telefoon en webversie: kies je een tv, dan speelt alles daar af in plaats van hier. De keuze geldt 3 uur.
  // Welke tv's je ziet, bepaalt de server: alleen tv's die aan staan en op dezelfde plek (beheerpagina) staan.
  var TV = 'sjuul-tv';
  S.tv = null; S.tvs = [];
  try { var tvKept = JSON.parse(localStorage.getItem(TV) || 'null'); if (tvKept && Date.now() - tvKept.at < 3 * 3600e3) S.tv = tvKept; } catch (e) {}
  function setTv(t) {
    S.tv = t ? { id: t.id, name: t.name, at: Date.now() } : null;
    try { if (S.tv) localStorage.setItem(TV, JSON.stringify(S.tv)); else localStorage.removeItem(TV); } catch (e) {}
  }
  function tvs() { return get('/api/cast/tvs').then(function (l) { S.tvs = l || []; return S.tvs; }, function () { return S.tvs; }); }
  function toTv(what) {
    var tv = S.tv;
    return api('POST', '/api/cast/send', Object.assign({ to: tv.id, profile: S.profile }, what)).then(function (r) {
      setTv(tv); ui.toast('Speelt af op ' + r.name);
    }, function (e) { setTv(null); ui.toast(e.message + '. Nog een keer tikken speelt hier af.', 5000); });
  }
  // Tv: wachten op wat een telefoon hier wil afspelen. De server antwoordt binnen 25 s; daarna meteen opnieuw vragen.
  var listening = false;
  function listen(onMsg) {
    if (listening) return; listening = true;
    (function loop() {
      get('/api/cast/wait').then(function (m) { if (m && (m.item || m.live)) { try { onMsg(m); } catch (e) {} } loop(); },
        function (e) { if (e.message === 'NIET_GEKOPPELD') { listening = false; return; } setTimeout(loop, 15000); });   // ontkoppeld: na opnieuw koppelen start boot() het weer
    })();
  }

  function start(item) {
    if (S.tv) return toTv({ item: item });
    item.server = true; item.profile = S.profile;
    // Android (JBL, telefoon): voorlopig weer de eigen Android-spelers; die werkten goed. De gedeelde speler eronder (ExoPlayer)
    // was nog niet klaar. Webversie en Samsung (geen playItem) gebruiken de gedeelde speler.
    if (N && N.playItem) N.playItem(JSON.stringify(item)); else window.Speler.vod(item);
  }
  function playPlex(key, meta) {
    var k = 'plex:' + key;
    return ui.askWho(k).then(function () { return get('/api/plex/play/' + key + '?profile=' + S.profile); }).then(function (it) {
      return position(k, it.tmdb, it.season, it.episode).then(function (p) {
        if (p.fresh) it.offsetMs = 0; else if (p.pos > 0) it.offsetMs = p.pos;
        it.resumeVia = p.via;
        it.meta = Object.assign({ title: it.title, sub: it.sub, img: it.img, plexKey: key }, meta || {});
        start(it);
      });
    }).catch(function (e) { ui.toast('Afspelen lukt niet: ' + e.message); });
  }
  function playMovie(m) {   // IPTV-film uit de catalogus
    var k = 'movie:' + m.id;
    return ui.askWho(k).then(function () { return Promise.all([m.url ? Promise.resolve({ url: m.url }) : get('/api/vod/movie/url/' + m.id + '?ext=' + (m.ext || 'mp4')), position(k, m.tmdb)]); }).then(function (r) {
      start({ kind: 'movie', key: k, url: r[0].url, title: m.name || m.title, sub: m.year || '', tmdb: m.tmdb || 0, offsetMs: r[1].pos, resumeVia: r[1].via,
        meta: { title: m.name || m.title, sub: 'Film', img: m.backdrop || m.icon || m.img || '', id: m.id, ext: m.ext, tmdb: m.tmdb || 0 } });
    }).catch(function (e) { ui.toast('Afspelen lukt niet: ' + e.message); });
  }
  function playEpisode(series, season, ep) {   // IPTV-aflevering
    var k = 'series:' + ep.id, sk = 'series:' + series.id;
    return ui.askWho(sk).then(function () { return position(k, series.tmdb, season, ep.num); }).then(function (p) {
      start({ kind: 'series', key: k, seriesKey: sk, url: ep.url, title: series.name, sub: 'S' + season + ' · afl. ' + ep.num + (ep.title ? ' · ' + ep.title : ''),
        season: +season, episode: ep.num, tmdb: series.tmdb || 0, offsetMs: p.pos, resumeVia: p.via,
        meta: { title: series.name, sub: 'S' + season + ' · afl. ' + ep.num, img: ep.img || series.backdrop || series.icon || '', id: ep.id, ext: ep.ext, seriesId: series.id, tmdb: series.tmdb || 0 } });
    }).catch(function (e) { ui.toast('Afspelen lukt niet: ' + e.message); });
  }
  function resume(c) {      // tegel uit Verder kijken
    var key = String(c.key || '');
    if (key.indexOf('plex:') === 0) return playPlex(key.slice(5), c);
    if (key.indexOf('movie:') === 0) return playMovie({ id: c.id || key.slice(6), ext: c.ext, name: c.title, img: c.img, tmdb: c.tmdb });
    if (key.indexOf('series:') === 0) {
      var id = c.id || key.slice(7);
      return Promise.all([get('/api/vod/series/url/' + id + '?ext=' + (c.ext || 'mkv')), position(key, c.tmdb, c.season, c.episode)]).then(function (r) {
        start({ kind: 'series', key: key, seriesKey: 'series:' + c.seriesId, url: r[0].url, title: c.title, sub: c.sub, season: c.season, episode: c.episode, tmdb: c.tmdb || 0, offsetMs: r[1].pos, resumeVia: r[1].via, meta: c });
      });
    }
  }
  // Live en terugkijken gaan allebei naar de live-speler (daar kun je ook spoelen, pauzeren en zappen).
  function playLive(catId, ch) {
    if (S.tv) return toTv({ live: { cat: catId || 'alle', ch: ch.id } });
    if (N && N.playLive) N.playLive(catId || 'alle', ch.id, 0, 0, ''); else window.Speler.live(catId || 'alle', ch.id, 0, 0, '');
  }
  function playCatchup(ch, p, catId) {
    if (S.tv) return toTv({ live: { cat: catId || 'alle', ch: ch.id, start: p.start, end: p.end, title: p.title || '' } });
    if (N && N.playLive) N.playLive(catId || 'alle', ch.id, p.start, p.end, p.title || ''); else window.Speler.live(catId || 'alle', ch.id, p.start, p.end, p.title || '');
  }
  // Gezien of niet gezien, ook in de andere bron (Plex of IPTV).
  function setWatched(items, on) {
    return api('POST', '/api/watched', { profile: S.profile, items: items, on: on }).then(function () { S.ov = {}; }, function (e) { ui.toast(e.message); throw e; });
  }
  // "Al gezien": ergens anders gekeken (Netflix, WithLove, bioscoop). zet(aan) werkt de knop bij; geeft terug wat er bij een druk gebeurt.
  function alGezien(type, tmdb, zet) {
    var aan = false, zetAan = function (r) { aan = r.on; zet(aan); };
    get('/api/seen?profile=' + S.profile + '&type=' + type + '&tmdb=' + tmdb).then(zetAan, function () {});
    return function () { api('POST', '/api/seen', { profile: S.profile, type: type, tmdb: tmdb, on: !aan }).then(function (r) { zetAan(r); ui.toast(aan ? 'Telt mee voor je tips' : 'Telt niet meer mee'); }, function (e) { ui.toast(e.message, 5000); }); };
  }
  function rating(o) { var r = o.imdbRating || o.vote || 0; return r ? '★ ' + r.toFixed(1).replace('.', ',') : ''; }
  function whereFrom(o) { return (o.sources || []).map(function (s) { return s === 'plex' ? 'Plex' : 'IPTV'; }).join(', '); }

  // Wat er nu aan de beurt is: een aflevering die half gekeken is, anders de eerste na de laatst geziene.
  function nextUp(show) {
    var all = []; show.seasons.forEach(function (s) { s.episodes.forEach(function (e) { all.push({ s: s, e: e }); }); });
    if (!all.length) return null;
    var busy = all.filter(function (x) { return !x.e.watched && x.e.progress > 0.03; })[0];
    if (busy) return { s: busy.s, e: busy.e, label: 'Verder' };
    var last = -1; all.forEach(function (x, i) { if (x.e.watched) last = i; });
    if (last < 0) return { s: all[0].s, e: all[0].e, label: 'Begin' };
    if (last + 1 < all.length) return { s: all[last + 1].s, e: all[last + 1].e, label: 'Volgende' };
    return { s: all[0].s, e: all[0].e, label: 'Opnieuw' };
  }
  // Gids, omhoog of omlaag naar een andere zender: welk programma krijgt de focus?
  // at = null: wat nu loopt (zo opent de gids). at = {s, e}: het tijdvak van het programma waar je met links/rechts naartoe ging.
  // Dan het programma dat het meest met dat tijdvak overlapt; bij een gat het dichtstbijzijnde.
  function gidsKies(list, at, now) {
    if (!list.length) return -1;
    if (!at) { for (var i = 0; i < list.length; i++) if (list[i].end > now) return i; return list.length - 1; }
    var best = 0, score = -1e15;
    list.forEach(function (p, k) {
      var o = Math.min(p.end, at.e) - Math.max(p.start, at.s);   // overlap, negatief = afstand tot het tijdvak
      if (o > score) { score = o; best = k; }
    });
    return best;
  }
  // ---------- klaarzetten (Radarr en Sonarr, via tv-serverr) ----------
  // o = { type ('movie' of 'tv'), tmdb, title, inPlex, seasons: [{ n, episodes }], ended }.
  // toon(label) krijgt de tekst voor de knop, of '' als er geen knop hoort. Geeft terug wat er moet gebeuren als je erop drukt.
  // leeft() zegt of de knop nog in beeld is: zolang er iets onderweg is, kijken we elke 15 s hoe ver het is.
  function klaarzetten(o, toon, leeft) {
    var nu = null, t = 0;
    function zet(r) {
      nu = r; var s = r && r.state, code = s ? s.code : '';
      if (!r || !r.can || (o.type === 'movie' && o.inPlex)) toon('');
      else if (o.type === 'movie' && code === 'binnen') toon('Binnen, staat zo in Plex');
      else if (s && s.text && code !== 'binnen') toon(s.text);
      else toon(o.inPlex || code === 'binnen' ? 'Seizoen klaarzetten' : 'Klaarzetten');
      clearTimeout(t); if (['laadt', 'zoekt', 'hapert'].indexOf(code) >= 0) t = setTimeout(function () { if (leeft()) haal(); }, 15000);
    }
    function haal() { return get('/api/requests/title?type=' + o.type + '&tmdb=' + o.tmdb).then(zet, function () { if (!nu) toon(''); }); }
    function vraag(mode, season) {
      ui.toast('Even geduld…', 20000);
      return api('POST', '/api/requests', { profile: S.profile, type: o.type, tmdb: o.tmdb, mode: mode, season: season || 0 }).then(function (r) {
        zet(r); ui.toast(r.request && r.request.status === 'wacht' ? 'Gevraagd. Dit wacht nog op akkoord.' : o.title + ' wordt klaargezet', 4000);
      }, function (e) { ui.toast('Klaarzetten lukt niet: ' + e.message, 6000); });
    }
    function besluit(wat, klaar) { return api('POST', '/api/requests/' + nu.request.id, { profile: S.profile, 'do': wat }).then(function () { ui.toast(klaar); return haal(); }, function (e) { ui.toast(e.message, 5000); }); }
    function eenSeizoen() {
      var st = {}; ((nu.state || {}).seasons || []).forEach(function (s) { st[s.n] = s; });
      ui.sheet('Welk seizoen?', o.seasons.map(function (s) {
        var x = st[s.n]; return ['Seizoen ' + s.n + (x && x.text ? ' (' + x.text.toLowerCase() + ')' : ''), function () { if (x && x.code === 'binnen') ui.toast('Seizoen ' + s.n + ' is al binnen'); else vraag('seizoen', s.n); }];
      }));
    }
    haal();
    return function () {
      if (!nu || !nu.can) return;
      var rq = nu.request, items = [], heb = ((nu.state || {}).seasons || []).filter(function (s) { return s.code === 'binnen'; }).length;
      if (rq && rq.status === 'wacht') {
        if (me().admin) items.push(['Akkoord', function () { besluit('akkoord', o.title + ' wordt klaargezet'); }], ['Afwijzen', function () { besluit('nee', 'Afgewezen'); }]);
        if (rq.profile === S.profile) items.push(['Intrekken', function () { besluit('intrekken', 'Ingetrokken'); }]);
        items.push(['Sluiten', function () {}]);
        return ui.sheet('Gevraagd door ' + rq.who, items);
      }
      if (o.type === 'movie') {
        if (!nu.state) return vraag('film');
        if (nu.state.code === 'binnen') return;
        return ui.sheet(nu.state.text, [['Opnieuw zoeken', function () { vraag('film'); }], ['Sluiten', function () {}]]);
      }
      if (heb < o.seasons.length) {
        if (o.seasons.length === 1) items.push(['Seizoen 1', function () { vraag('stap'); }]);
        else {
          if (!rq || rq.mode !== 'stap') items.push([heb ? 'Volgende seizoen, en zo verder' : 'Seizoen voor seizoen', function () { vraag('stap'); }]);
          items.push(['Eén seizoen', eenSeizoen], [heb ? 'Alle andere seizoenen' : 'Hele serie (' + o.seasons.length + ' seizoenen)', function () { vraag('alles'); }]);
        }
      }
      if (!o.ended && (!rq || rq.mode !== 'nieuw')) items.push(['Alleen nieuwe afleveringen', function () { vraag('nieuw'); }]);
      if (rq && rq.mode === 'stap') items.push(['Geen volgende seizoenen meer', function () { besluit('stop', 'Er komen geen seizoenen meer bij'); }]);
      if (!items.length) return ui.toast('Alle seizoenen zijn al binnen');
      ui.sheet('Klaarzetten', items);
    };
  }

  // ---------- MTV: clips van YouTube per kanaal (tv, telefoon en webversie) ----------
  // De schermen staan in thuis.js (screens.clips) en telefoon.js (screens.mtv); de speler zelf is clips.html, in een venster.
  // Adres van die speler. web = het webadres met een naam (van tv-serverr): op een kaal IP-adres weigert YouTube veel clips (fout 150).
  // Android en de schermen uit het pakket van de Samsung hebben zelf geen echt webadres; dan de gewone plek op tv-serverr.
  function clipsAdres(web) {
    var u = new URL('clips.html', document.baseURI), echt = /^https?:$/.test(u.protocol);
    if (web) return web + (echt && u.hostname !== 'appassets.androidplatform.net' ? u.pathname : '/app/clips.html');
    return echt ? u.href : BASE + '/app/clips.html';
  }
  // "Artiest - Nummer (Official Video)" wordt { w: artiest, t: nummer }.
  function clipNaam(titel, kanaal) {
    var kaal = function (x) { return x.replace(/^["'\u201c\u2018]+|["'\u201d\u2019]+$/g, '').trim(); };
    var s = titel.replace(/\s*[([][^)\]]*\b(official|officiel|video|videoclip|audio|lyrics?|remaster(ed)?|hd|hq|4k|uhd|\d{3,4}p|mtv|vevo|clip|promo|upgrade)\b[^)\]]*[)\]]/gi, '')
      .replace(/\s*[|/~]*\s*\b(official (music |hd |4k )*video|music video|hd|hq|4k)\s*$/i, '').replace(/\s+/g, ' ').trim() || titel;
    var m = s.match(/^(.{1,80}?)\s+[-\u2013\u2014|]+\s+(.+)$/) || s.match(/^([^:]{1,60}):\s+(.+)$/) || s.match(/^(.{1,60}?)\s+["\u201c](.+?)["\u201d]/);
    if (m) return { w: kaal(m[1]), t: kaal(m[2]) };
    var eigen = /(VEVO| - Topic)$/i;   // dit YouTube-kanaal is van de artiest zelf
    return { w: eigen.test(kanaal) ? kanaal.replace(eigen, '').replace(/([a-z])([A-Z])/g, '$1 $2').trim() : '', t: kaal(s) };
  }
  // Vaste kanalen uit clips.json, met de eigen kanalen van de beheerpagina ervoor (of erbij, als de kolom al bestaat).
  function clipsLaad() {
    return Promise.all([fetch('clips.json').then(function (r) { return r.json(); }), get('/api/clips/channels').catch(function () { return []; })]).then(function (r) {
      var j = r[0], extra = [];
      r[1].forEach(function (k) {
        var zelfde = function (g) { return g.naam === k.group; }, g = j.groepen.filter(zelfde)[0] || extra.filter(zelfde)[0];
        if (!g) extra.push(g = { naam: k.group, kanalen: [] });
        g.kanalen.push([k.name, k.slug]); if (k.fixed) j.opVolgorde.push(k.slug);
      });
      j.groepen = extra.concat(j.groepen); j.alle = []; j.namen = {};
      j.groepen.forEach(function (g) { j.alle = j.alle.concat(g.kanalen); });
      return j;
    });
  }
  // De clips van een kanaal: [{ id, w: artiest, t: nummer, s: seconden }]. De namen komen van tv-serverr (/api/clips/names),
  // bij vaste lijsten (concerten, 2 Meter Sessies) staan ze in clips.json. k = [naam, slug].
  function clipsVan(doos, k) {
    if (doos.eigen[k[1]]) return Promise.resolve(doos.eigen[k[1]].map(function (x) { return { id: x[0], w: x[1], t: [x[3], x[2]].filter(Boolean).join(', '), s: 0 }; }));
    if (doos.namen[k[1]]) return Promise.resolve(doos.namen[k[1]]);
    return get('/api/clips/names?slug=' + encodeURIComponent(k[1])).then(function (r) {
      return (doos.namen[k[1]] = r.clips.map(function (x) { var n = clipNaam(x[1], x[2] || ''); return { id: x[0], w: n.w || n.t, t: n.w ? n.t : '', s: x[3] }; }));
    });
  }
  function clipBekend(doos, k, id) {
    var e = (doos.eigen[k[1]] || []).filter(function (x) { return x[0] === id; })[0];
    if (e) return { w: e[1], t: e[3] || k[0], j: e[2] };
    var n = (doos.namen[k[1]] || []).filter(function (x) { return x.id === id; })[0];
    return n ? { w: n.w, t: n.t } : null;
  }
  // Op artiest, geeft [{ x: clip, k: sorteernaam }]. Kanalen die op volgorde spelen (Live Aid) houden hun volgorde.
  function clipsSorteer(doos, k, l) {
    var kaal = function (x) { return x.w.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/^(the|de|het) /, '').replace(/^[^a-z0-9]+/, ''); };
    l = l.map(function (x) { return { x: x, k: kaal(x) }; });
    return doos.opVolgorde.indexOf(k[1]) >= 0 ? l : l.sort(function (a, b) { return a.k < b.k ? -1 : a.k > b.k ? 1 : a.x.t < b.x.t ? -1 : 1; });
  }
  var clips = { adres: clipsAdres, naam: clipNaam, laad: clipsLaad, van: clipsVan, bekend: clipBekend, sorteer: clipsSorteer };

  // Uit Verder kijken halen (zonder op bekeken te zetten).
  function hideCont(c) { return api('POST', '/api/continue/hide', { profile: S.profile, key: c.key }).then(function () { ui.toast('Weggehaald uit Verder kijken'); }, function (e) { ui.toast(e.message); }); }

  window.Kern = { N: N, can: can, ui: ui, info: info, pair: pair, unpair: unpair, S: S, esc: esc, h: h, pad: pad, clock: clock, dayName: dayName, native: native, api: api, get: get, img: img, bg: bg,
    keep: keep, kept: kept, startInfo: startInfo, mark: mark, gidsKies: gidsKies,
    me: me, setProfile: setProfile, position: position, start: start, playPlex: playPlex, playMovie: playMovie, playEpisode: playEpisode, resume: resume,
    playLive: playLive, playCatchup: playCatchup, tvs: tvs, setTv: setTv, listen: listen, setWatched: setWatched, rating: rating, whereFrom: whereFrom, nextUp: nextUp, hideCont: hideCont, klaarzetten: klaarzetten, alGezien: alGezien, clips: clips };
})();
