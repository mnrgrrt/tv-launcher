// Smaak per profiel. Uit wat er in Sjuul TV gekeken is, Mijn lijst, "Al gezien" (op Netflix, Videoland, SkyShowtime, de bioscoop...) en de
// kijkgeschiedenis van Netflix (csv, opnieuw uploaden mag). Alleen titels en genres worden bewaard, het bestand zelf niet.
// De streamingdiensten vertellen zelf niet wat je kijkt; een app als WithLove openen telt als een beetje romantisch (genre in services.json).
import { db } from './db.js';
import { pool } from './http.js';
import * as tmdb from './tmdb.js';

db.exec('CREATE TABLE IF NOT EXISTS history (profile INTEGER, title TEXT, type TEXT, tmdb INTEGER, genres TEXT, PRIMARY KEY (profile, title))');
// rang: plek in de export (0 = laatst gekeken). hand: zelf op "Al gezien" gezet, met het moment erbij.
if (!db.prepare('PRAGMA table_info(history)').all().some(c => c.name === 'rang')) db.exec(`ALTER TABLE history ADD COLUMN rang INTEGER DEFAULT 0; ALTER TABLE history ADD COLUMN hand INTEGER DEFAULT 0;
  UPDATE history SET rang = (SELECT COUNT(*) FROM history h WHERE h.profile = history.profile AND h.rowid < history.rowid)`);
db.exec('CREATE TABLE IF NOT EXISTS appdagen (profile INTEGER, app TEXT, dag INTEGER, PRIMARY KEY (profile, app, dag))');

export const count = profile => db.prepare('SELECT COUNT(*) n FROM history WHERE profile = ?').get(+profile).n;
export const forget = profile => { db.prepare('DELETE FROM history WHERE profile = ?').run(+profile); mem.clear(); };

/** Netflix-export ("Title","Date"). Een serie staat erin als "Serie: Seizoen 1: Aflevering", een film als "Film" of "Film: Ondertitel".
 *  Zonder "Seizoen" is dat niet te zien. Dan zoeken we eerst de hele naam op, en halen er steeds een stuk achteraf tot TMDB iets kent. */
export function importCsv(profile, csv) {
  profile = +profile;
  const koppen = new Map();   // stuk voor de eerste dubbele punt -> { serie, namen }
  for (const line of String(csv || '').split(/\r?\n/).slice(1)) {
    const m = /^"((?:[^"]|"")*)"/.exec(line.trim()); if (!m) continue;
    const vol = m[1].replace(/""/g, '"').trim(), serie = vol.split(/:\s+(?:Seizoen|Season|Limited Series|Miniserie)\b/i);
    const kop = (serie.length > 1 ? serie[0] : vol.split(': ')[0]).trim(); if (!kop || vol.length > 300) continue;
    const k = koppen.get(kop) || { serie: false, namen: new Set() };
    if (serie.length > 1) k.serie = true; else k.namen.add(vol);
    koppen.set(kop, k);
  }
  // Veel regels met hetzelfde begin: afleveringen van een serie zonder seizoenen.
  const werk = [...koppen].slice(0, 600).flatMap(([kop, k], plek) => (k.serie || k.namen.size > 12 ? [{ kop, vol: kop, serie: true, plek }] : [...k.namen].map(vol => ({ kop, vol, serie: false, plek }))));
  if (!werk.length) return 0;
  // Op de achtergrond opzoeken; de beheerpagina hoeft niet te wachten. Kan TMDB niet antwoorden, dan blijft de titel zoals hij was.
  const rij = db.prepare('SELECT type, tmdb, genres FROM history WHERE profile = ? AND title = ? AND tmdb > 0'), klaar = new Map(), mis = new Set();
  pool(werk, 3, async w => {
    const delen = w.vol.split(': ');
    try {
      for (let n = w.serie ? 1 : delen.length; n > 0; n--) {
        const naam = w.serie ? w.vol : delen.slice(0, n).join(': '), oud = rij.get(profile, naam);
        const goed = oud && (w.serie ? oud.type === 'tv' : n === delen.length && n > 1);
        const h = goed ? { type: oud.type, id: oud.tmdb, genres: JSON.parse(oud.genres || '[]') } : await tmdb.findAny(naam, w.serie);
        if (!h && n > 1) continue;
        const had = klaar.get(naam); if (!had || w.plek < had.plek) klaar.set(naam, { h, plek: w.plek });
        return;
      }
    } catch { mis.add(w.kop); }
  }).then(() => {
    db.exec('BEGIN');
    try {
      // De nieuwe export bepaalt de volgorde; wat er niet meer in staat, schuift naar achteren.
      const naar = db.prepare('UPDATE history SET rang = 600 WHERE profile = ? AND title = ? AND hand = 0');
      for (const r of db.prepare('SELECT title FROM history WHERE profile = ?').all(profile)) if (klaar.size && !mis.has(r.title) && !mis.has(r.title.split(': ')[0])) naar.run(profile, r.title);
      // Stond een film er eerder met een halve naam in ("Spider-Man"), dan gaat die regel weg.
      const weg = db.prepare('DELETE FROM history WHERE profile = ? AND title = ? AND hand = 0');
      for (const w of werk) if (w.vol !== w.kop && !klaar.has(w.kop) && !mis.has(w.kop)) weg.run(profile, w.kop);
      const ins = db.prepare(`INSERT INTO history (profile, title, type, tmdb, genres, rang) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (profile, title) DO UPDATE SET type = excluded.type, tmdb = excluded.tmdb, genres = excluded.genres, rang = excluded.rang WHERE hand = 0`);
      for (const [naam, { h, plek }] of klaar) ins.run(profile, naam, h ? h.type : '', h ? h.id : 0, JSON.stringify(h ? h.genres : []), plek);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    mem.clear();
    const op = [...klaar.values()], onbekend = op.filter(x => !x.h).length;
    console.log(`kijkgeschiedenis profiel #${profile}: ${op.length} titels, ${onbekend} niet bij TMDB gevonden${mis.size ? `, ${mis.size} niet opgezocht` : ''}`);
  }).catch(e => console.error('kijkgeschiedenis:', e.message));
  return koppen.size;
}

/** "Al gezien": ergens anders gekeken (Netflix, Videoland, WithLove, SkyShowtime, bioscoop). Telt mee voor de tips, en de titel zelf komt niet meer als tip. */
export const alGezien = (profile, type, id) => !!db.prepare('SELECT 1 FROM history WHERE profile = ? AND type = ? AND tmdb = ?').get(+profile, type, +id);
export async function zetGezien(profile, type, id, aan) {
  db.prepare('DELETE FROM history WHERE profile = ? AND type = ? AND tmdb = ?').run(+profile, type, +id);
  if (aan) {
    const d = await tmdb.info(type, +id), naam = (await tmdb.details(type, +id)).title;
    db.prepare('INSERT OR REPLACE INTO history (profile, title, type, tmdb, genres, hand) VALUES (?, ?, ?, ?, ?, ?)').run(+profile, naam || String(id), type, +id, JSON.stringify(d.genres), Date.now());
  }
  mem.delete(+profile); mem.delete(SAMEN);
}
/** Een app geopend die over één genre gaat (WithLove). Hooguit één keer per dag geteld. */
const appGenre = app => tmdb.services().find(s => s.key === app)?.genre || '';
export function appOpen(profile, app) {
  if (!appGenre(app)) return;
  db.prepare('INSERT OR IGNORE INTO appdagen VALUES (?, ?, ?)').run(+profile, app, Math.floor(Date.now() / 86400e3));
}

// ---------- wat past bij dit profiel ----------
// Twee dingen samen. 1: titels die lijken op wat iemand keek (aanbevelingen van TMDB per gekeken titel).
// 2: genres waar dit profiel méér van kijkt dan de rest van het gezin. Alleen "kijkt veel drama" zegt niets: dat doet iedereen.
const DAG = 86400e3, ZAADJES = 40, SAMEN = 1;
/** Wat dit profiel keek of op Mijn lijst zette, met een gewicht: "movie:123" -> { type, id, title, w, genres, gezien }. Alleen op Mijn lijst = niet gezien. */
function gekeken(profile) {
  const m = new Map(), nu = Date.now();
  const zet = (type, id, title, w, genres, gezien = true) => {
    if (!(id > 0) || (type !== 'movie' && type !== 'tv')) return;
    const k = type + ':' + id, h = m.get(k) || { type, id, title: '', w: 0, genres: [], gezien: false };
    h.gezien = h.gezien || gezien;
    h.w = Math.max(h.w, w) + Math.min(h.w, w) * 0.3; h.title = h.title || title || ''; if (!h.genres.length) h.genres = genres || []; m.set(k, h);
  };
  // Gekeken in Sjuul TV: recent telt het zwaarst. Even geopend of uit Verder kijken gehaald telt niet.
  for (const r of db.prepare('SELECT kind, tmdb, meta, updated, season FROM progress WHERE profile = ? AND tmdb > 0 AND hidden = 0 AND (watched = 1 OR pos > 600000) AND updated > ?').all(profile, nu - 400 * DAG)) {
    const type = r.season > 0 || r.kind === 'series' ? 'tv' : 'movie';
    zet(type, r.tmdb, type === 'movie' ? JSON.parse(r.meta || '{}').title : '', 1 + 3 * Math.pow(0.5, (nu - r.updated) / (60 * DAG)), lookup(type, r.tmdb));
  }
  for (const r of db.prepare('SELECT meta FROM mylist WHERE profile = ?').all(profile)) {
    const x = JSON.parse(r.meta || '{}'), type = x.type === 'tv' ? 'tv' : 'movie'; zet(type, +x.tmdb, x.title, 3, lookup(type, +x.tmdb), false);
  }
  // Netflix-export: laatst gekeken telt het meest. Zelf op "Al gezien" gezet: net zo zwaar als gekeken in Sjuul TV.
  for (const r of db.prepare('SELECT title, type, tmdb, genres, rang, hand FROM history WHERE profile = ?').all(profile))
    zet(r.type, r.tmdb, r.title, r.hand ? 1 + 3 * Math.pow(0.5, (nu - r.hand) / (60 * DAG)) : 0.5 + 1.5 * Math.max(0, 1 - r.rang / 600), JSON.parse(r.genres || '[]'));
  return m;
}
/** Genres van een titel uit wat we al weten (TMDB-gegevens van de catalogus). */
const lookup = (type, id) => JSON.parse(db.prepare('SELECT genres FROM tmdbinfo WHERE type = ? AND id = ?').get(type, id)?.genres || '[]');
const verdeling = l => { const w = {}; let t = 0; for (const x of l) for (const g of x.genres) { w[g] = (w[g] || 0) + x.w / x.genres.length; t += x.w / x.genres.length; } for (const g in w) w[g] /= t; return w; };

async function bereken(profile) {
  const ids = db.prepare('SELECT id FROM profiles').all().map(r => r.id), alle = new Map(ids.map(id => [id, gekeken(id)]));
  const bij = new Map(); for (const m of alle.values()) for (const k of m.keys()) bij.set(k, (bij.get(k) || 0) + 1);   // hoeveel profielen keken dit?
  const zelf = alle.get(profile) || new Map(); let mijn = zelf;
  // Nog bijna niets gekeken (zoals Samen): uitgaan van het hele gezin, en dan juist van wat meer mensen keken.
  const gezin = zelf.size < 8;
  if (gezin) { mijn = new Map(); for (const m of alle.values()) for (const [k, x] of m) { const h = mijn.get(k); mijn.set(k, h ? { ...h, w: h.w + x.w } : { ...x }); } for (const [k, x] of mijn) if (bij.get(k) > 1) x.w *= 1.5; }
  // Wat bijna iedereen keek, zegt weinig over één persoon.
  else mijn = new Map([...zelf].map(([k, x]) => [k, { ...x, w: x.w / Math.sqrt(bij.get(k)) }]));
  const top = [...mijn.values()].sort((a, b) => b.w - a.w).slice(0, ZAADJES);
  const lijkt = new Map();
  await pool(top, 6, async z => {
    (await tmdb.similarTo(z.type, z.id)).forEach((t, n) => {
      const k = z.type + ':' + t.tmdb, p = z.w * (1 - n / 40), h = lijkt.get(k) || { item: t, type: z.type, s: 0, best: 0, van: '' };
      h.s += p; if (p > h.best && z.title) { h.best = p; h.van = z.title; } lijkt.set(k, h);
    });
  });
  const max = Math.max(1e-9, ...[...lijkt.values()].map(x => x.s)); for (const x of lijkt.values()) x.s = Math.sqrt(x.s / max);
  // Genres: vergeleken met de andere profielen. 1 = zo gewoon als bij de rest, 2 = twee keer zo veel.
  const ik = verdeling([...mijn.values()]), rest = ids.filter(id => id !== profile && alle.get(id).size >= 8).map(id => verdeling([...alle.get(id).values()]));
  // Dagen dat iemand een app over één genre opende (laatste 90 dagen), hooguit een kwart van het geheel.
  const vandaag = Math.floor(Date.now() / DAG);
  for (const r of db.prepare('SELECT app, COUNT(*) n FROM appdagen WHERE profile = ? AND dag > ? GROUP BY app').all(profile, vandaag - 90)) { const g = appGenre(r.app); if (g) ik[g] = (ik[g] || 0) + Math.min(0.25, r.n * 0.02); }
  const gem = g => (rest.length ? rest.reduce((a, r) => a + (r[g] || 0), 0) / rest.length : 0), lift = {};
  // Het hele gezin samen, of niemand om mee te vergelijken: dan doen genres niet mee.
  if (!gezin && rest.length) for (const g of new Set([...Object.keys(ik), ...rest.flatMap(Object.keys)])) lift[g] = Math.max(-1, Math.min(1, Math.log2(((ik[g] || 0) + 0.02) / (gem(g) + 0.02))));
  // Samen kijken: wat iemand van het gezin al zag, valt ook weg. Wat bij iemand op Mijn lijst staat juist niet.
  const weg = new Set(zelf.keys());
  if (profile === SAMEN) for (const m of alle.values()) for (const [k, x] of m) if (x.gezien) weg.add(k);
  return { lijkt, gezien: weg, genre: l => (l?.length && mijn.size ? l.reduce((a, g) => a + (lift[g] ?? 0), 0) / l.length : 0) };
}
// Per profiel bewaard en na drie uur op de achtergrond opnieuw: Home hoeft er niet op te wachten.
const mem = new Map();
export function voor(profile) {
  profile = +profile; const c = mem.get(profile), nu = Date.now();
  if (c && nu - c.at < 3 * 3600e3) return c.p;
  const p = bereken(profile); mem.set(profile, { at: nu, p });
  p.catch(e => { console.error('kijktips:', e.message); mem.delete(profile); });
  return c ? c.p : p;
}
/** Bij het opstarten alvast voor iedereen. */
export async function warm() { for (const r of db.prepare('SELECT id FROM profiles').all()) await voor(r.id).catch(() => {}); }
