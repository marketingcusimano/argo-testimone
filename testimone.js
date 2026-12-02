// testimone.js — controlla che i servizi rispondano e avvisa Argo se non rispondono.
// Nessuna dipendenza: fetch e crypto di Node 22.
//
// Variabili (segreti del repo GitHub, mai nel codice):
//   FCM_SERVICE_ACCOUNT  JSON del service account Firebase (lo stesso di Render)
//   ARGO_ARGOMENTO       lo stesso argomento di Render
//   SERVIZI              (variabile del repo, facoltativa) nome=url,nome=url
//                        default: il proxy su /healthz
// Regole:
//   - un servizio è giù dopo 2 controlli falliti di fila (circa 10 minuti);
//   - mentre resta giù, un promemoria ogni ora;
//   - quando torna su, una notifica senza suono.
'use strict';

const fs = require('fs');
const crypto = require('crypto');

const PREDEFINITI = 'Proxy=https://cusimano-ticket-proxy.onrender.com/healthz';
const FILE = 'stato.json';
const FALLITI_PER_AVVISO = 2;
const PROMEMORIA_MS = 3600e3;
const TIMEOUT_MS = 20000;            // Render gratuito può metterci a svegliarsi

function servizi(testo) {
  return String(testo || PREDEFINITI).split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const i = x.indexOf('=');
    return { nome: x.slice(0, i).trim(), url: x.slice(i + 1).trim() };
  }).filter((s) => s.nome && /^https:\/\//.test(s.url));
}

async function risponde(url) {
  for (let tentativo = 0; tentativo < 2; tentativo++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'User-Agent': 'Testimone-Argo' } });
      if (r.ok) return { ok: true, dettaglio: 'HTTP ' + r.status };
      if (tentativo) return { ok: false, dettaglio: 'HTTP ' + r.status };
    } catch (e) {
      if (tentativo) return { ok: false, dettaglio: e.name === 'TimeoutError' ? 'nessuna risposta in 20 s' : e.message };
    }
    await new Promise((f) => setTimeout(f, 5000));
  }
  return { ok: false, dettaglio: '?' };
}

/* Cosa fare con un servizio, dato lo stato di prima e l'esito di adesso. Pura (testabile). */
function decidi(prima, ok, adesso) {
  const s = { falliti: 0, avvisato: 0, giu_da: 0, ...(prima || {}) };
  if (ok) {
    const tornato = s.avvisato > 0;
    return { stato: { falliti: 0, avvisato: 0, giu_da: 0 }, azione: tornato ? 'su' : null, minuti: tornato ? Math.round((adesso - s.giu_da) / 60e3) : 0 };
  }
  s.falliti += 1;
  if (!s.giu_da) s.giu_da = adesso;
  if (s.falliti < FALLITI_PER_AVVISO) return { stato: s, azione: null };
  if (!s.avvisato) { s.avvisato = adesso; return { stato: s, azione: 'giu', minuti: Math.round((adesso - s.giu_da) / 60e3) }; }
  if (adesso - s.avvisato >= PROMEMORIA_MS) { s.avvisato = adesso; return { stato: s, azione: 'ancora', minuti: Math.round((adesso - s.giu_da) / 60e3) }; }
  return { stato: s, azione: null };
}

const b64url = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
async function tokenGoogle(sa) {
  const iat = Math.floor(Date.now() / 1000);
  const testa = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const corpo = b64url(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: sa.token_uri || 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 }));
  const firma = crypto.createSign('RSA-SHA256').update(testa + '.' + corpo).sign(sa.private_key);
  const r = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + testa + '.' + corpo + '.' + b64url(firma),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('token Google rifiutato (' + r.status + ')');
  return j.access_token;
}

async function notifica(sa, argomento, { titolo, testo, suono }) {
  const bearer = await tokenGoogle(sa);
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: {
      topic: argomento,
      notification: { title: titolo, body: testo },
      data: { tipo: 'testimone' },
      apns: { headers: { 'apns-priority': suono ? '10' : '5' }, payload: { aps: suono ? { sound: 'default' } : {} } },
      android: { priority: 'high' },
    } }),
  });
  if (!r.ok) throw new Error('FCM ' + r.status + ' ' + (await r.text()).slice(0, 200));
}

async function main() {
  let sa = null;
  try { sa = JSON.parse(process.env.FCM_SERVICE_ACCOUNT || ''); } catch (_) { /* sotto */ }
  const argomento = String(process.env.ARGO_ARGOMENTO || '').trim();
  if (!sa || !sa.private_key || !/^[A-Za-z0-9\-_.~]{24,200}$/.test(argomento)) {
    console.error('Mancano i segreti FCM_SERVICE_ACCOUNT o ARGO_ARGOMENTO (Settings › Secrets and variables › Actions).');
    process.exit(1);
  }
  if (String(process.env.PROVA) === 'true') {
    await notifica(sa, argomento, { titolo: 'Testimone', testo: 'Notifica di prova dal Testimone su GitHub: arriva.', suono: true });
    console.log('prova inviata');
  }
  let stato = {};
  try { stato = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { /* primo giro */ }
  const adesso = Date.now();
  for (const s of servizi(process.env.SERVIZI)) {
    const esito = await risponde(s.url);
    const d = decidi(stato[s.nome], esito.ok, adesso);
    stato[s.nome] = d.stato;
    console.log(`${s.nome}: ${esito.ok ? 'ok' : 'NON RISPONDE'} (${esito.dettaglio})${d.azione ? ' → ' + d.azione : ''}`);
    try {
      if (d.azione === 'giu') await notifica(sa, argomento, { titolo: `● ${s.nome} non risponde`, testo: `Dal Testimone: nessuna risposta da ${d.minuti || 5} minuti. Controlla Render.`, suono: true });
      if (d.azione === 'ancora') await notifica(sa, argomento, { titolo: `● ${s.nome} ancora giù`, testo: `Non risponde da ${d.minuti} minuti.`, suono: true });
      if (d.azione === 'su') await notifica(sa, argomento, { titolo: `${s.nome} di nuovo su`, testo: `Era giù da circa ${d.minuti} minuti.`, suono: false });
    } catch (e) { console.error('notifica non partita:', e.message); }
  }
  fs.writeFileSync(FILE, JSON.stringify(stato));
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { decidi, servizi };
