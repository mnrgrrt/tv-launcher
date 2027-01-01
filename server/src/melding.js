// Berichten naar de telefoon via een webhook in Home Assistant. Home Assistant bepaalt naar welke telefoon.
// Nooit een fout naar boven: een melding die niet aankomt, mag het klaarzetten niet tegenhouden.
import { S } from './db.js';

/** o = { soort: 'vraag', 'klaar' of 'weg', tag, titel, tekst, plaatje, ja, nee }. Geeft '' terug, of wat er misging. */
export async function stuur(o) {
  const url = S('haWebhook'); if (!/^https?:\/\//.test(url)) return 'De HA-webhook is niet ingesteld';
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o), signal: AbortSignal.timeout(10000), redirect: 'error' });
    return r.ok ? '' : 'Home Assistant gaf fout ' + r.status;
  } catch (e) { console.error('melding:', e.cause?.code || e.name); return 'Home Assistant is niet bereikbaar'; }
}
