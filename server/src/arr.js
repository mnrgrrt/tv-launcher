// Radarr en Sonarr: binnenkort, en titels klaarzetten (zie requests.js).
import { S } from './db.js';
import { json } from './http.js';

const img = (imgs, type) => (imgs || []).find(x => x.coverType === type)?.remoteUrl || '';
const day = ms => new Date(ms).toISOString().slice(0, 10);
const label = t => new Date(t).toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/Amsterdam' });

export async function upcoming(kind) {
  const series = kind === 'series', base = S(series ? 'sonarrUrl' : 'radarrUrl'), key = S(series ? 'sonarrKey' : 'radarrKey');
  if (!base || !key) return [];
  const now = Date.now(), range = `start=${day(now - 864e5)}&end=${day(now + (series ? 21 : 60) * 864e5)}`;
  const a = await json(`${base}/api/v3/calendar?${range}${series ? '&includeSeries=true' : ''}&unmonitored=false`, { headers: { 'X-Api-Key': key }, what: series ? 'Sonarr' : 'Radarr' });
  const out = [], seen = new Set();
  for (const e of a || []) {
    if (series) {
      const s = e.series; if (!s) continue; const t = Date.parse(e.airDateUtc), k = s.title + day(t);
      if (seen.has(k)) continue; seen.add(k);
      out.push({ title: s.title, sub: `S${e.seasonNumber} · afl. ${e.episodeNumber} · ${e.title || ''}`, when: t, date: label(t), hasFile: !!e.hasFile,
        thumb: img(s.images, 'poster'), art: img(s.images, 'fanart'), summary: e.overview || s.overview || '', tmdb: s.tmdbId || 0 });
    } else {
      const pick = [['digitalRelease', 'digitaal'], ['physicalRelease', 'dvd/blu-ray'], ['inCinemas', 'bioscoop']].find(x => e[x[0]]);
      if (!pick) continue; const t = Date.parse(e[pick[0]]);
      out.push({ title: e.title, sub: pick[1], when: t, date: label(t), hasFile: !!e.hasFile, year: String(e.year || ''),
        thumb: img(e.images, 'poster'), art: img(e.images, 'fanart'), summary: e.overview || '', tmdb: e.tmdbId || 0 });
    }
  }
  return out.sort((x, y) => x.when - y.when).slice(0, 40);
}

// ---------- klaarzetten ----------
// Radarr werkt met TMDB-nummers, Sonarr met TVDB-nummers. Alleen toevoegen, volgen en laten zoeken; niets verwijderen.
const isTv = type => type === 'tv';
const NAAM = type => (isTv(type) ? 'Sonarr' : 'Radarr');
export const ingesteld = type => !!(isTv(type) ? S('sonarrUrl') && S('sonarrKey') : S('radarrUrl') && S('radarrKey'));
function vraag(type, path, method = 'GET', body) {
  if (!ingesteld(type)) return Promise.reject(Object.assign(new Error(NAAM(type) + ' is niet ingesteld'), { status: 503 }));
  return json(`${S(isTv(type) ? 'sonarrUrl' : 'radarrUrl')}/api/v3/${path}`, { method, what: NAAM(type), timeout: method === 'GET' ? 15000 : 40000,
    headers: { 'X-Api-Key': S(isTv(type) ? 'sonarrKey' : 'radarrKey'), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
}
const kort = new Map();   // even bewaren: meerdere tv's vragen vaak hetzelfde
function even(key, ms, fn) {
  const c = kort.get(key); if (c && Date.now() - c.at < ms) return c.p;
  const p = fn(); kort.set(key, { at: Date.now(), p }); p.catch(() => kort.delete(key)); return p;
}

/** Kwaliteitsprofielen en mappen van Radarr of Sonarr, en welke daarvan gebruikt worden.
 *  Niets gekozen op de beheerpagina: het profiel en de map die de meeste titels nu al hebben. */
export async function keuzes(type) {
  const [profielen, mappen, alles] = await Promise.all([vraag(type, 'qualityprofile'), vraag(type, 'rootfolder'),
    even('alles:' + type, 3600e3, () => vraag(type, isTv(type) ? 'series' : 'movie').then(l => l.map(x => ({ q: x.qualityProfileId, p: String(x.path || '') }))))]);
  if (!profielen?.length || !mappen?.length) throw new Error(`${NAAM(type)} heeft nog geen profiel of map`);
  const meest = (l, tel) => l.map(x => [x, alles.filter(a => tel(a, x)).length]).sort((a, b) => b[1] - a[1])[0][0];
  const autoProfiel = meest(profielen, (a, x) => a.q === x.id), autoMap = meest(mappen, (a, x) => a.p.startsWith(x.path));
  const profiel = profielen.find(x => String(x.id) === S(isTv(type) ? 'sonarrProfile' : 'radarrProfile')), map = mappen.find(x => x.path === S(isTv(type) ? 'sonarrRoot' : 'radarrRoot'));
  return { profielen: profielen.map(x => ({ id: x.id, name: x.name })), mappen: mappen.map(x => ({ path: x.path, free: x.freeSpace || 0 })),
    autoProfiel: autoProfiel.name, autoMap: autoMap.path, profiel: (profiel || autoProfiel).id, map: (map || autoMap).path, vrij: (map || autoMap).freeSpace || 0 };
}

/** De titel zoals Radarr of Sonarr hem kent, of null. id = TMDB (film) of TVDB (serie). */
export const titel = async (type, id) => (id ? (await vraag(type, isTv(type) ? 'series?tvdbId=' + +id : 'movie?tmdbId=' + +id))?.[0] || null : null);
/** Wat er nu binnenkomt. */
const wachtrij = type => even('rij:' + type, 8000, () => vraag(type, 'queue?page=1&pageSize=500').then(r => r?.records || []));

export async function filmToevoegen(tmdb) {
  const m = await titel('movie', tmdb);
  if (m) {
    if (m.hasFile) return;
    if (!m.monitored) await vraag('movie', 'movie/' + m.id, 'PUT', { ...m, monitored: true });
    return void await vraag('movie', 'command', 'POST', { name: 'MoviesSearch', movieIds: [m.id] });
  }
  const [k, film] = await Promise.all([keuzes('movie'), vraag('movie', 'movie/lookup/tmdb?tmdbId=' + +tmdb)]);
  await vraag('movie', 'movie', 'POST', { ...film, id: 0, qualityProfileId: k.profiel, rootFolderPath: k.map, monitored: true, minimumAvailability: 'released', addOptions: { searchForMovie: true } });
}

/** Seizoenen volgen en laten zoeken. blijf = ook alles wat er later bij komt; zonder seizoenen alleen nieuwe afleveringen. */
export async function serieToevoegen(tvdb, seizoenen, blijf) {
  const s = await titel('tv', tvdb);
  if (s) {
    const wil = new Set(seizoenen), echt = s.seasons.filter(x => x.seasonNumber > 0);
    if (!wil.size && echt.length) wil.add(Math.max(...echt.map(x => x.seasonNumber)));   // alleen nieuw: het laatste seizoen volgen
    await vraag('tv', 'series/' + s.id, 'PUT', { ...s, monitored: true, monitorNewItems: blijf ? 'all' : s.monitorNewItems,
      seasons: s.seasons.map(x => (wil.has(x.seasonNumber) ? { ...x, monitored: true } : x)) });
    for (const n of seizoenen) await vraag('tv', 'command', 'POST', { name: 'SeasonSearch', seriesId: s.id, seasonNumber: n });
    return;
  }
  const [k, l] = await Promise.all([keuzes('tv'), vraag('tv', 'series/lookup?term=tvdb:' + +tvdb)]);
  const serie = (l || []).find(x => x.tvdbId === +tvdb); if (!serie) throw new Error('Sonarr kent deze serie niet');
  // Zonder "monitor" houdt Sonarr zich aan de seizoenen die hier aan staan (zo doet Overseerr het ook).
  await vraag('tv', 'series', 'POST', { ...serie, id: 0, qualityProfileId: k.profiel, languageProfileId: 1, rootFolderPath: k.map, seasonFolder: true, monitored: true, monitorNewItems: blijf ? 'all' : 'none',
    seasons: serie.seasons.map(x => ({ seasonNumber: x.seasonNumber, monitored: seizoenen.includes(x.seasonNumber) })),
    addOptions: seizoenen.length ? { ignoreEpisodesWithFiles: true, searchForMissingEpisodes: true } : { monitor: 'future', searchForMissingEpisodes: false } });
}

const pct = l => { const t = l.reduce((a, r) => a + (+r.size || 0), 0), o = l.reduce((a, r) => a + (+r.sizeleft || 0), 0); return t > 0 ? Math.max(0, Math.min(1, 1 - o / t)) : 0; };
/** Hoe staat het ervoor? null = niet bekend bij Radarr of Sonarr.
 *  Film: { code, progress, date }. Serie: hetzelfde per seizoen: { seasons: [{ n, code, progress, files, episodes }] }.
 *  code: 'binnen', 'laadt', 'hapert', 'nogniet' (nog niet uit), 'zoekt' of 'uit' (wordt niet gevolgd). */
export async function stand(type, id) {
  const t = await titel(type, id); if (!t) return null;
  const rij = (await wachtrij(type).catch(() => [])).filter(r => (isTv(type) ? r.seriesId : r.movieId) === t.id);
  const bezig = l => ({ code: l.some(r => ['warning', 'error'].includes(r.trackedDownloadStatus)) ? 'hapert' : 'laadt', progress: pct(l) });
  if (!isTv(type)) {
    if (t.hasFile) return { code: 'binnen' };
    if (rij.length) return bezig(rij);
    if (!t.monitored) return { code: 'uit' };
    return t.isAvailable === false ? { code: 'nogniet', date: t.digitalRelease || t.physicalRelease || '' } : { code: 'zoekt' };
  }
  return { seasons: (t.seasons || []).filter(x => x.seasonNumber > 0).map(x => {
    const st = x.statistics || {}, l = rij.filter(r => r.seasonNumber === x.seasonNumber), files = st.episodeFileCount || 0, total = st.totalEpisodeCount || 0;
    // episodeCount telt alleen wat gevolgd wordt en al is uitgezonden (of al binnen is).
    const klaar = files > 0 && files >= (st.episodeCount || 0);
    const code = l.length ? bezig(l) : klaar ? { code: 'binnen' } : !x.monitored || !t.monitored ? { code: 'uit' } : !st.episodeCount ? { code: 'nogniet', date: st.nextAiring || '' } : { code: 'zoekt' };
    return { n: x.seasonNumber, files, episodes: total, ...code };
  }) };
}
