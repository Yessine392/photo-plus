// Une seule fonction Vercel pour toute l'API (le plan gratuit en autorise 12) : /api/<nom> → routes/<nom>.js
const ROUTES = {
  'account': () => import('../routes/account.js'),
  'backup': () => import('../routes/backup.js'),
  'check': () => import('../routes/check.js'),
  'checkout': () => import('../routes/checkout.js'),
  'comments': () => import('../routes/comments.js'),
  'daily': () => import('../routes/daily.js'),
  'delete': () => import('../routes/delete.js'),
  'errors': () => import('../routes/errors.js'),
  'export': () => import('../routes/export.js'),
  'friends': () => import('../routes/friends.js'),
  'file': () => import('../routes/file.js'),
  'integrity': () => import('../routes/integrity.js'),
  'list': () => import('../routes/list.js'),
  'meta': () => import('../routes/meta.js'),
  'move': () => import('../routes/move.js'),
  'share': () => import('../routes/share.js'),
  'multipart': () => import('../routes/multipart.js'),
  'push': () => import('../routes/push.js'),
  'shortcut': () => import('../routes/shortcut.js'),
  'state': () => import('../routes/state.js'),
  'signup': () => import('../routes/signup.js'),
  'storage': () => import('../routes/storage.js'),
  'stripe-webhook': () => import('../routes/stripe-webhook.js'),
  't': () => import('../routes/t.js'),
  'upload': () => import('../routes/upload.js'),
  'usage': () => import('../routes/usage.js'),
  'edit': () => import('../routes/edit.js'),
  'welcome': () => import('../routes/welcome.js'),
};

export default async function api(req, res) {
  const name = (req.query && req.query.name) || new URL(req.url, 'http://x').pathname.split('/').filter(Boolean).pop();
  const load = Object.hasOwn(ROUTES, name) && ROUTES[name];
  if (!load) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ error: 'Introuvable' }));
  }
  const mod = await load();
  return mod.default(req, res);
}
