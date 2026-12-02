// Afspelen op een tv vanaf de telefoon of de webversie.
// De tv wacht op een opdracht: hij vraagt /api/cast/wait en krijgt binnen 25 s antwoord (leeg, of een opdracht), en vraagt dan opnieuw.
// Een telefoon ziet alleen tv's die nu wachten en op dezelfde plek staan (beheerpagina, kolom place; leeg = thuis).
// Zo kan Jip in Leiden alleen naar zijn eigen tv sturen, en speelt thuis niemand per ongeluk iets af in Leiden.
import * as auth from './auth.js';
import * as profiles from './profiles.js';

const WAIT = 25e3;    // zo lang houdt de server de vraag van de tv vast
const ALIVE = 40e3;   // zo lang na de laatste vraag geldt een tv nog als aan
const KEEP = 60e3;    // een opdracht die binnenkomt tussen twee vragen door, zo lang bewaren
const tvs = new Map();   // apparaat-id -> { done: functie of null, timer, at, msg, msgAt }
const err = (m, status) => Object.assign(new Error(m), { status });
const placeOf = d => String(d.place || '').trim().toLowerCase() || 'thuis';

function answer(t, v) {
  const done = t.done; if (!done) return;
  clearTimeout(t.timer); t.done = null; t.at = Date.now(); done(v);
}

/** De tv wacht op een opdracht. */
export function wait(dev, res) {
  let t = tvs.get(dev.id); if (!t) tvs.set(dev.id, t = { done: null, at: 0, msg: null, msgAt: 0 });
  answer(t, {});   // een oude vraag van dezelfde tv afsluiten
  t.at = Date.now();
  if (t.msg) { const m = t.msg, fresh = Date.now() - t.msgAt < KEEP; t.msg = null; if (fresh) return m; }
  return new Promise(resolve => {
    t.done = resolve; t.timer = setTimeout(() => answer(t, {}), WAIT);
    res.on('close', () => { if (t.done === resolve) answer(t, {}); });   // tv weg (uit, ander netwerk): niet blijven wachten
  });
}

const listening = id => { const t = tvs.get(id); return !!t && (!!t.done || Date.now() - t.at < ALIVE); };

/** Tv's waar dit apparaat naar mag sturen: aan, op dezelfde plek, niet zichzelf. */
export function targets(dev) {
  const here = placeOf(dev);
  return auth.devices().filter(d => d.id !== dev.id && placeOf(d) === here && listening(d.id))
    .map(d => ({ id: d.id, name: d.name, profile: d.locked ? d.profile : 0 }));
}

// Alleen ondertekende links van deze server (dezelfde als op de telefoon); niets van buiten.
const signed = u => typeof u === 'string' && u.startsWith('/stream/') && auth.verify(u);
const text = (v, n) => String(v == null ? '' : v).slice(0, n);

/** Wat de telefoon stuurt, nagekeken: een titel ({item}) of een zender ({live}). */
function clean(b) {
  if (b.item && typeof b.item === 'object') {
    const it = b.item;
    if (JSON.stringify(it).length > 30000) throw err('Te groot', 413);
    if (!signed(it.url)) throw err('Deze titel kan niet naar de tv', 400);
    if (Array.isArray(it.subs)) it.subs = it.subs.filter(s => s && signed(s.url));
    return { item: it };
  }
  if (b.live && typeof b.live === 'object') {
    const l = b.live, ch = +l.ch;
    if (!Number.isInteger(ch) || ch <= 0) throw err('Onbekende zender', 400);
    return { live: { cat: text(l.cat || 'alle', 40), ch, start: +l.start || 0, end: +l.end || 0, title: text(l.title, 200) } };
  }
  throw err('Niets om af te spelen', 400);
}

/** De telefoon stuurt iets naar een tv. */
export function send(dev, b) {
  const to = targets(dev).find(d => d.id === +b.to);
  if (!to) throw err('Deze tv is nu niet bereikbaar', 404);
  const profile = +b.profile || 0;
  if (!profiles.list().some(p => p.id === profile)) throw err('Onbekend profiel', 400);
  if (dev.locked && profile !== dev.profile) throw err('Dit apparaat is vastgezet op een profiel', 403);
  if (to.profile && to.profile !== profile) throw err(to.name + ' staat vast op een ander profiel', 403);
  const msg = { from: dev.name, profile, ...clean(b) };
  const t = tvs.get(to.id);
  if (t.done) answer(t, msg); else { t.msg = msg; t.msgAt = Date.now(); }
  return { ok: true, name: to.name };
}
