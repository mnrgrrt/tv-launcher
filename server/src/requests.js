// Klaarzetten: films en series aanvragen vanuit Sjuul TV. De server geeft ze door aan Radarr en Sonarr en houdt bij wie wat vroeg.
// Regels (afgesproken met Gerry): bijna alles gaat meteen door. Eerst akkoord bij een hele grote serie of als de schijf bijna vol is.
// Zonder antwoord gaat een verzoek na 24 uur toch door, behalve als de schijf vol zit. Lange series komen seizoen voor seizoen.
import { db } from './db.js';
import * as arr from './arr.js';
import * as tmdb from './tmdb.js';
import * as catalog from './catalog.js';
import * as profiles from './profiles.js';
import { sign, verify } from './auth.js';
import { stuur } from './melding.js';

// mode: 'film', 'stap' (seizoen voor seizoen), 'alles', 'seizoen' (losse seizoenen) of 'nieuw' (alleen nieuwe afleveringen).
// status: 'wacht' (op akkoord), 'door' (staat in Radarr of Sonarr), 'binnen' of 'nee' (afgewezen).
db.exec(`CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT, profile INTEGER, type TEXT, tmdb INTEGER, tvdb INTEGER DEFAULT 0, title TEXT, year TEXT, poster TEXT,
  mode TEXT, seasons TEXT DEFAULT '[]', status TEXT, reason TEXT DEFAULT '', added INTEGER, updated INTEGER, UNIQUE (type, tmdb))`);
// gemeld: seizoenen waarvan al gemeld is dat ze klaarstaan.
if (!db.prepare('PRAGMA table_info(requests)').all().some(c => c.name === 'gemeld')) db.exec("ALTER TABLE requests ADD COLUMN gemeld TEXT DEFAULT '[]'");

const MAX_SEIZOENEN = 3, MAX_AFL = 40, MIN_VRIJ = 200e9, DAG = 864e5;
const MODES = ['stap', 'alles', 'seizoen', 'nieuw'];
const fout = (t, status = 400) => Object.assign(new Error(t), { status });
const rijVan = (type, id) => db.prepare('SELECT * FROM requests WHERE type = ? AND tmdb = ?').get(type, +id);
const opId = id => { const r = db.prepare('SELECT * FROM requests WHERE id = ?').get(+id); if (!r) throw fout('Dit verzoek bestaat niet meer', 404); return r; };
const zet = (id, o) => { for (const [k, v] of Object.entries(o)) db.prepare(`UPDATE requests SET ${k} = ?, updated = ? WHERE id = ?`).run(v, Date.now(), id); };
const seizoenenVan = r => JSON.parse(r.seasons || '[]');
const profielOf = id => profiles.list().find(p => p.id === +id);
export const magAlles = id => !!profielOf(id)?.admin;
const arrId = r => (r.type === 'tv' ? r.tvdb : r.tmdb);

/** Titels die al gevraagd zijn, voor het label op de tegels. */
export const gevraagd = () => new Set(db.prepare("SELECT type, tmdb FROM requests WHERE status IN ('wacht', 'door')").all().map(r => r.type + r.tmdb));

const doorgeven = r => (r.type === 'movie' ? arr.filmToevoegen(r.tmdb) : arr.serieToevoegen(r.tvdb, seizoenenVan(r), r.mode === 'alles' || r.mode === 'nieuw'));
const schijfVol = async type => (await arr.keuzes(type)).vrij < MIN_VRIJ;

const bezig = new Map();   // zelfde titel twee keer tegelijk: maar één keer uitvoeren
/** Aanvragen. b = { type, tmdb, mode, season }. Geeft de stand van de titel terug. */
export function vraagAan(profile, b) {
  const type = b.type === 'tv' ? 'tv' : 'movie', id = Math.trunc(+b.tmdb) || 0, p = profielOf(profile);
  if (!p) throw fout('Onbekend profiel'); if (id <= 0) throw fout('Deze titel heeft geen TMDB-nummer');
  const key = type + id, eerder = bezig.get(key) || Promise.resolve();
  const nu = eerder.catch(() => {}).then(() => doe(p, type, id, b)).finally(() => { if (bezig.get(key) === nu) bezig.delete(key); });
  bezig.set(key, nu); return nu;
}
async function doe(p, type, id, b) {
  if (!arr.ingesteld(type)) throw fout((type === 'tv' ? 'Sonarr' : 'Radarr') + ' is niet ingesteld', 503);
  const d = await tmdb.details(type, id), oud = rijVan(type, id);
  let mode = 'film', seasons = [], aantal = 0;
  if (type === 'tv') {
    if (!d.tvdb) throw fout('Deze serie heeft geen TVDB-nummer, dus Sonarr kan hem niet vinden');
    mode = MODES.includes(b.mode) ? b.mode : 'stap';
    const alle = d.seasons.map(s => s.n), st = await arr.stand('tv', d.tvdb);
    const heb = new Set((st?.seasons || []).filter(s => s.code === 'binnen').map(s => s.n));
    if (mode === 'alles') seasons = alle.filter(n => !heb.has(n));
    if (mode === 'seizoen') { if (!alle.includes(+b.season)) throw fout('Dat seizoen bestaat niet'); seasons = [+b.season]; }
    if (mode === 'stap') { const n = alle.find(x => !heb.has(x)); if (n) seasons = [n]; }
    if (!seasons.length && mode !== 'nieuw') throw fout('Alle seizoenen zijn al binnen', 409);
    aantal = d.seasons.filter(s => seasons.includes(s.n)).reduce((a, s) => a + (s.episodes || 0), 0);
  }
  let reason = '';
  if (await schijfVol(type)) reason = 'schijf';   // geldt voor iedereen
  else if (!p.admin && (seasons.length > MAX_SEIZOENEN || aantal > MAX_AFL)) reason = 'groot';
  const r = { type, tmdb: id, tvdb: d.tvdb || 0, mode, seasons: JSON.stringify(seasons) };
  if (!reason) await doorgeven(r);   // lukt dit niet, dan bewaren we niets en krijgt de tv de melding
  // Liep de serie al, dan tellen de eerdere seizoenen mee en blijft "seizoen voor seizoen" of "alles" staan bij een los seizoen erbij.
  if (oud && ['door', 'binnen'].includes(oud.status)) {
    r.seasons = JSON.stringify([...new Set([...seizoenenVan(oud), ...seasons])].sort((a, z) => a - z));
    if (mode === 'seizoen' && oud.mode !== 'seizoen') r.mode = oud.mode;
  }
  const nu = Date.now(), status = reason ? 'wacht' : 'door';
  db.prepare(`INSERT INTO requests (profile, type, tmdb, tvdb, title, year, poster, mode, seasons, status, reason, added, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(type, tmdb) DO UPDATE SET profile = CASE WHEN requests.status = 'nee' THEN excluded.profile ELSE requests.profile END, tvdb = excluded.tvdb, title = excluded.title, year = excluded.year, poster = excluded.poster,
      mode = excluded.mode, seasons = excluded.seasons, status = excluded.status, reason = excluded.reason, added = excluded.added, updated = excluded.updated`)
    .run(p.id, type, id, r.tvdb, d.title, d.year, d.poster, r.mode, r.seasons, status, reason, nu, nu);
  if (reason) meldVraag(rijVan(type, id));
  return titel(type, id);
}

const datum = t => (t && !isNaN(Date.parse(t)) ? new Date(t).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', timeZone: 'Europe/Amsterdam' }) : '');
const REDEN = { schijf: 'schijf bijna vol', groot: 'grote serie' };
function tekst(s) {
  const p = Math.round((s.progress || 0) * 100);
  return { binnen: 'Binnen', laadt: `Downloaden ${p}%`, hapert: 'Download hapert', zoekt: 'Wordt gezocht', nogniet: 'Nog niet uit' + (datum(s.date) ? `, ${datum(s.date)}` : ''), uit: '' }[s.code] || '';
}
/** Eén stand voor een serie: wat er nu gebeurt met de gevraagde seizoenen. */
function samen(seasons) {
  const l = seasons.filter(s => s.code !== 'uit'); if (!l.length) return null;
  const s = ['hapert', 'laadt', 'zoekt', 'nogniet', 'binnen'].map(c => l.find(x => x.code === c)).find(Boolean);
  return { code: s.code, progress: s.progress || 0, text: `Seizoen ${s.n}: ` + tekst(s).replace(/^./, c => c.toLowerCase()) };
}
async function standVan(type, r, tvdb) {
  if (r?.status === 'wacht') return { code: 'wacht', text: 'Wacht op akkoord' + (REDEN[r.reason] ? ` (${REDEN[r.reason]})` : '') };
  const st = await arr.stand(type, type === 'tv' ? r?.tvdb || tvdb : r?.tmdb || tvdb); if (!st) return null;
  if (type === 'movie') return st.code === 'uit' ? null : { ...st, text: tekst(st) };
  const wil = r ? seizoenenVan(r) : [], som = samen(wil.length ? st.seasons.filter(s => wil.includes(s.n)) : st.seasons);
  return { ...(som || { code: r?.mode === 'nieuw' ? 'nogniet' : 'uit', text: r?.mode === 'nieuw' ? 'Nieuwe afleveringen komen vanzelf' : '' }), seasons: st.seasons.map(s => ({ ...s, text: tekst(s) })) };
}

/** Alles voor de knop op de infopagina. */
export async function titel(type, id) {
  if (!arr.ingesteld(type)) return { can: false };
  const r = rijVan(type, id), tvdb = type === 'tv' ? r?.tvdb || (await tmdb.details('tv', id)).tvdb : +id;
  if (type === 'tv' && !tvdb) return { can: false };
  return { can: true, request: r && r.status !== 'nee' ? { id: r.id, title: r.title, profile: r.profile, who: profielOf(r.profile)?.name || '', mode: r.mode, status: r.status } : null, state: await standVan(type, r, tvdb) };
}

/** De lijst Klaargezet: alles wat onderweg is, en wat de laatste 30 dagen binnenkwam. */
export async function lijst() {
  const rows = db.prepare("SELECT * FROM requests WHERE status IN ('wacht', 'door') OR (status = 'binnen' AND updated > ?) ORDER BY status = 'wacht' DESC, status = 'binnen', added DESC LIMIT 100").all(Date.now() - 30 * DAG);
  const namen = new Map(profiles.list().map(p => [p.id, p.name]));
  const l = await Promise.all(rows.map(async r => {
    let s = { code: 'binnen', text: 'Binnen' };
    if (r.status !== 'binnen') s = await standVan(r.type, r).catch(e => ({ code: 'fout', text: e.message })) || { code: 'weg', text: `Staat niet meer in ${r.type === 'tv' ? 'Sonarr' : 'Radarr'}` };
    return { id: r.id, type: r.type, tmdb: r.tmdb, title: r.title, year: r.year, poster: r.poster, mode: r.mode, profile: r.profile, who: namen.get(r.profile) || '', added: r.added, updated: r.updated, code: s.code, text: s.text, progress: s.progress || 0 };
  }));
  return l.filter(x => x.code !== 'binnen' || x.updated > Date.now() - 30 * DAG);   // seizoen voor seizoen loopt door, maar staat niet eeuwig in beeld
}

/** Akkoord of afwijzen (alleen een profiel dat alles mag), of je eigen wachtende verzoek intrekken. */
export async function besluit(profile, id, wat) {
  const r = opId(id), baas = magAlles(profile), eigen = r.profile === +profile;
  if (wat === 'stop') {   // geen volgende seizoenen meer
    if (!baas && !eigen) throw fout('Alleen wie dit vroeg kan dit stoppen', 403);
    if (r.mode === 'stap') zet(r.id, { mode: 'seizoen' }); return r.title;
  }
  if (r.status !== 'wacht') throw fout('Dit verzoek wacht niet meer', 409);
  if (wat === 'intrekken') { if (!baas && !eigen) throw fout('Alleen wie dit vroeg kan het intrekken', 403); db.prepare('DELETE FROM requests WHERE id = ?').run(r.id); stuur({ soort: 'weg', tag: tagVan(r) }); return r.title; }
  if (!['akkoord', 'nee'].includes(wat)) throw fout('Onbekende keuze');
  if (!baas) throw fout('Dit profiel mag niet goedkeuren', 403);
  await beslis(r, wat); stuur({ soort: 'weg', tag: tagVan(r) }); return r.title;
}
async function beslis(r, wat) {
  if (wat === 'nee') return zet(r.id, { status: 'nee' });
  await doorgeven(r); zet(r.id, { status: 'door', reason: '' });
}

// ---------- meldingen op de telefoon (via Home Assistant) ----------
// Akkoord en Afwijzen in de melding: elke knop heeft een ondertekende code voor dit ene verzoek en deze ene keuze, 14 dagen geldig.
// 'added' zit erin, zodat een oude melding niets doet als dezelfde titel later opnieuw gevraagd wordt.
const tagVan = r => 'sjuul_klaarzetten_' + r.id;
const code = (r, wat) => sign(`klaarzetten/${r.id}/${wat}/${r.added}`, 14 * 24);
function meldVraag(r) {
  const s = seizoenenVan(r), wat = r.type === 'movie' ? 'de film' : r.mode === 'nieuw' ? 'nieuwe afleveringen van' : s.length === 1 ? `seizoen ${s[0]} van` : `${s.length} seizoenen van`;
  const waarom = r.reason === 'schijf' ? 'De schijf is bijna vol, dus dit wacht tot je akkoord geeft of er weer ruimte is.' : 'Zonder antwoord gaat het na 24 uur vanzelf door.';
  return stuur({ soort: 'vraag', tag: tagVan(r), titel: 'Klaarzetten?', tekst: `${profielOf(r.profile)?.name || 'Iemand'} vraagt ${wat} ${r.title}. ${waarom}`, plaatje: r.poster || '', ja: code(r, 'akkoord'), nee: code(r, 'nee') });
}
const meldKlaar = (r, n) => stuur({ soort: 'klaar', tag: tagVan(r) + (n ? '_' + n : ''), titel: 'Staat klaar', tekst: n ? `${r.title}, seizoen ${n}` : r.title, plaatje: r.poster || '' });
/** Antwoord vanaf de telefoon. De code is het bewijs; er is geen gekoppeld apparaat bij nodig. */
export async function antwoord(c) {
  c = String(c || '').slice(0, 300); const m = /^klaarzetten\/(\d+)\/(akkoord|nee)\/(\d+)\?/.exec(c);
  if (!m || !verify(c)) throw fout('Deze knop is verlopen of klopt niet', 403);
  const r = opId(m[1]); if (r.status !== 'wacht' || r.added !== +m[3]) throw fout(`${r.title}: dit verzoek wacht niet meer`, 409);
  await beslis(r, m[2]);
  return { titel: r.title, tekst: m[2] === 'nee' ? `${r.title} is afgewezen` : `${r.title} wordt klaargezet` };
}

/** Elke 10 minuten: wat 24 uur wacht alsnog doorgeven, zien wat er binnen is, en het volgende seizoen klaarzetten. */
let loopt = false;
export async function ronde() {
  if (loopt) return; loopt = true;
  try {
    for (const r of db.prepare("SELECT * FROM requests WHERE status IN ('wacht', 'door')").all()) {
      try {
        if (r.status === 'wacht') {
          const tijd = r.reason === 'schijf' || Date.now() - r.added > DAG;
          if (tijd && !(await schijfVol(r.type))) { await beslis(r, 'akkoord'); stuur({ soort: 'weg', tag: tagVan(r) }); }
          continue;
        }
        const st = await arr.stand(r.type, arrId(r)); if (!st) continue;
        const wil = seizoenenVan(r), mijn = (st.seasons || []).filter(s => wil.includes(s.n));
        if (r.type === 'movie' ? st.code === 'binnen' : ['seizoen', 'alles'].includes(r.mode) && mijn.length && mijn.every(s => s.code === 'binnen')) {
          zet(r.id, { status: 'binnen' }); if (r.type === 'movie') meldKlaar(r); else meldSeizoenen(r, mijn); setTimeout(() => catalog.rebuild(r.type === 'tv' ? 'series' : 'movie').catch(() => {}), 60e3).unref(); continue;
        }
        meldSeizoenen(r, mijn);
        if (r.mode === 'stap') await volgende(r, st.seasons, wil);
      } catch (e) { console.error('klaarzetten:', r.title, e.message); }
    }
  } finally { loopt = false; }
}
/** Elk gevraagd seizoen dat compleet is, één keer melden. */
function meldSeizoenen(r, mijn) {
  const al = JSON.parse(r.gemeld || '[]'), nieuw = mijn.filter(s => s.code === 'binnen' && !al.includes(s.n)).map(s => s.n); if (!nieuw.length) return;
  db.prepare('UPDATE requests SET gemeld = ? WHERE id = ?').run(JSON.stringify([...al, ...nieuw]), r.id);
  for (const n of nieuw) meldKlaar(r, n);
}
/** Zit iemand in de laatste twee afleveringen van het nieuwste gevraagde seizoen? Dan het volgende seizoen. */
async function volgende(r, seasons, wil) {
  const nu = Math.max(...wil), s = seasons.find(x => x.n === nu), na = seasons.find(x => x.n > nu);
  if (!s || !s.episodes || !na) return;
  const ver = db.prepare('SELECT MAX(episode) e FROM progress WHERE tmdb = ? AND season = ? AND (watched = 1 OR pos > 60000)').get(r.tmdb, nu)?.e || 0;
  if (ver < s.episodes - 1 || await schijfVol('tv')) return;
  if (na.code !== 'binnen') await arr.serieToevoegen(r.tvdb, [na.n], false);
  zet(r.id, { seasons: JSON.stringify([...wil, na.n]) });
  console.log(`klaarzetten: ${r.title}, seizoen ${na.n} (iemand is bijna klaar met seizoen ${nu})`);
}
