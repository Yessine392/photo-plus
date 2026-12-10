import { handler, send, readJson } from '../lib/http.js';
import { del } from '../lib/r2.js';
import { abortMultipart } from '../lib/multipart.js';
import { checkIntegrity, saveReport, lastReport } from '../lib/integrity.js';

/**
 * Contrôle d'intégrité de mon espace (lib/integrity.js).
 *  GET            → lance le contrôle et renvoie le compte rendu (gardé dans state/integrity.json)
 *  GET ?last=1    → dernier compte rendu, sans relancer
 *  POST { action: 'orphans' } → efface les fichiers orphelins (vignettes, aperçus… dont l'original n'existe plus)
 *  POST { action: 'uploads' } → abandonne les envois en morceaux jamais terminés
 * Les originaux ne sont JAMAIS effacés ici.
 */
export default handler(async (req, res, role, { px }) => {
  if (req.method === 'GET') {
    if (new URL(req.url, 'http://x').searchParams.has('last')) return send(res, 200, { report: await lastReport(px) });
    const report = await checkIntegrity(px);
    await saveReport(px, report);
    return send(res, 200, { report });
  }
  const { action } = await readJson(req);
  if (action !== 'orphans' && action !== 'uploads') return send(res, 400, { error: 'Action inconnue' });
  const report = await checkIntegrity(px);
  let n = 0;
  if (action === 'orphans') {
    const keys = report.problems.orphans.items.map((o) => o.key).filter((k) => !/^o\//.test(k)); // garde-fou : jamais un original
    for (let i = 0; i < keys.length; i += 20) await Promise.all(keys.slice(i, i + 20).map((k) => del(px + k)));
    n = keys.length;
  } else {
    for (const u of report.problems.uploads.items) { await abortMultipart(px + u.key, u.uploadId); n++; }
  }
  const after = await checkIntegrity(px);
  await saveReport(px, after);
  send(res, 200, { done: n, report: after });
}, { need: 'admin', methods: ['GET', 'POST'] });
