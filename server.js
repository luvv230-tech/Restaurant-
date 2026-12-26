const express = require('express'), QR = require('qrcode'), crypto = require('crypto'), fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const PORT = process.env.PORT || 3000;
const BASE = process.env.BASE_URL || `http://localhost:${PORT}`;
const SESSION = process.env.SESSION_SECRET || crypto.randomBytes(32);

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest('hex');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// Control plane: restaurant registry only. No menus or orders here.
fs.mkdirSync('data/tenants', { recursive: true });
const registry = new DatabaseSync('data/registry.db');
registry.exec('CREATE TABLE IF NOT EXISTS tenants(slug TEXT PRIMARY KEY, name TEXT, key_hash TEXT, qr_secret TEXT, hook_secret TEXT, rzp_key TEXT, rzp_secret TEXT)');
const findTenant = slug => registry.prepare('SELECT * FROM tenants WHERE slug=?').get(slug);

// Data plane: one database file per restaurant. Only pass slugs found in the registry.
const dbs = new Map();
function tenantDb(slug) {
  if (!dbs.has(slug)) {
    const db = new DatabaseSync(`data/tenants/${slug}.db`);
    db.exec(`CREATE TABLE IF NOT EXISTS menu(id INTEGER PRIMARY KEY, name TEXT NOT NULL, paise INTEGER NOT NULL CHECK(paise>0), available INTEGER DEFAULT 1);
      CREATE TABLE IF NOT EXISTS orders(ref TEXT PRIMARY KEY, table_no INTEGER, items TEXT, paise INTEGER, status TEXT, payment_id TEXT UNIQUE, created INTEGER)`);
    dbs.set(slug, db);
  }
  return dbs.get(slug);
}

// Live updates (Server-Sent Events)
const channels = new Map();
function subscribe(channel, req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  const set = channels.get(channel) || new Set();
  channels.set(channel, set.add(res));
  const beat = setInterval(() => res.write(':\n\n'), 25000);
  req.on('close', () => { clearInterval(beat); set.delete(res); if (!set.size) channels.delete(channel); });
}
const publish = channel => channels.get(channel)?.forEach(res => res.write('data: changed\n\n'));

// Per-order payment QR. Without gateway keys it is a harmless demo code.
async function paymentQr(t, ref, paise) {
  if (!t.rzp_key) return QR.toDataURL(`DEMO-ONLY ${t.slug} ${ref} ${paise}`);
  const r = await fetch('https://api.razorpay.com/v1/payments/qr_codes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(`${t.rzp_key}:${t.rzp_secret}`).toString('base64') },
    body: JSON.stringify({ type: 'upi_qr', name: t.name, usage: 'single_use', fixed_amount: true, payment_amount: paise, notes: { ref } })
  });
  if (!r.ok) throw new Error('Gateway error ' + r.status);
  return (await r.json()).image_url;
}

const app = express();

// Payment webhook: raw body, verified with THIS restaurant's secret.
app.post('/webhooks/:slug', express.raw({ type: '*/*' }), (req, res) => {
  const t = findTenant(req.params.slug);
  if (!t || !Buffer.isBuffer(req.body) || !same(req.get('x-razorpay-signature'), hmac(t.hook_secret, req.body))) return res.sendStatus(401);
  const e = JSON.parse(req.body);
  const p = e.payload?.payment?.entity, ref = e.payload?.qr_code?.entity?.notes?.ref;
  if (e.event === 'qr_code.credited' && p?.status === 'captured' && p.currency === 'INR' && ref) {
    // Amount must match; replayed webhooks change nothing.
    const r = tenantDb(t.slug).prepare("UPDATE orders SET status='paid', payment_id=? WHERE ref=? AND paise=? AND status='awaiting_payment'").run(p.id, ref, p.amount);
    if (r.changes) { publish(t.slug); publish(`${t.slug}/${ref}`); }
  }
  res.sendStatus(200);
});

app.get('/', (req, res) => res.sendFile(__dirname + '/public/home.html'));
const r = express.Router();
app.use(express.static(__dirname + '/public', { index: false }));
app.use('/t/:slug', express.json(), (req, res, next) => {
  req.t = findTenant(req.params.slug);
  if (!req.t) return res.sendStatus(404);
  req.db = tenantDb(req.t.slug);
  next();
}, r);

// Customer
r.get('/', (req, res) => res.sendFile(__dirname + '/public/menu.html'));
r.get('/api/menu', (req, res) => res.json({ name: req.t.name, items: req.db.prepare('SELECT * FROM menu WHERE available=1').all() }));
r.post('/api/orders', async (req, res) => {
  const { table, sig, items } = req.body || {};
  if (!same(sig, hmac(req.t.qr_secret, String(table)))) return res.status(403).json({ error: 'Scan the QR code on your table.' });
  if (!Array.isArray(items) || !items.length || items.length > 50) return res.status(400).json({ error: 'Your cart is empty or too large.' });
  const find = req.db.prepare('SELECT * FROM menu WHERE id=? AND available=1'), lines = [];
  for (const i of items) {
    const m = Number.isInteger(i?.id) && find.get(i.id);
    if (!m || !Number.isInteger(i.qty) || i.qty < 1 || i.qty > 20) return res.status(400).json({ error: 'A dish is no longer available. Reload the menu.' });
    lines.push({ name: m.name, qty: i.qty, paise: m.paise });
  }
  const paise = lines.reduce((s, l) => s + l.paise * l.qty, 0), ref = crypto.randomBytes(12).toString('hex'); // price is computed here, never by the client
  const qr = await paymentQr(req.t, ref, paise);
  req.db.prepare("INSERT INTO orders VALUES(?,?,?,?,'awaiting_payment',NULL,?)").run(ref, Number(table), JSON.stringify(lines), paise, Date.now());
  res.json({ ref, paise, qr });
});
r.get('/api/orders/:ref', (req, res) => {
  const o = req.db.prepare('SELECT status FROM orders WHERE ref=?').get(req.params.ref);
  o ? res.json(o) : res.sendStatus(404);
});
r.get('/api/orders/:ref/events', (req, res) => subscribe(`${req.t.slug}/${req.params.ref}`, req, res));

// Staff
r.get('/staff', (req, res) => res.sendFile(__dirname + '/public/staff.html'));
r.post('/api/login', (req, res) => {
  if (!same(sha(String(req.body?.key)), req.t.key_hash)) return res.sendStatus(401);
  const exp = Date.now() + 12 * 3600e3;
  res.cookie('s', `${exp}.${hmac(SESSION, `${req.t.slug}.${exp}`)}`, { path: `/t/${req.t.slug}`, httpOnly: true, sameSite: 'strict', secure: BASE.startsWith('https') });
  res.sendStatus(204);
});
const staff = (req, res, next) => {
  const [exp, mac] = (req.headers.cookie?.match(/(?:^|; )s=([^;]+)/)?.[1] || '').split('.');
  if (exp > Date.now() && same(mac, hmac(SESSION, `${req.t.slug}.${exp}`))) return next();
  res.sendStatus(401);
};
r.get('/api/stream', staff, (req, res) => subscribe(req.t.slug, req, res));
r.get('/api/kitchen', staff, (req, res) => res.json(req.db.prepare("SELECT * FROM orders WHERE status IN ('paid','preparing','ready') ORDER BY created").all()));
r.post('/api/kitchen/:ref', staff, (req, res) => {
  // "from" stops two screens from advancing the same order twice
  req.db.prepare("UPDATE orders SET status=CASE status WHEN 'paid' THEN 'preparing' WHEN 'preparing' THEN 'ready' WHEN 'ready' THEN 'served' ELSE status END WHERE ref=? AND status=?").run(req.params.ref, String(req.body?.from));
  publish(req.t.slug); publish(`${req.t.slug}/${req.params.ref}`);
  res.sendStatus(204);
});
r.get('/api/staff/menu', staff, (req, res) => res.json(req.db.prepare('SELECT * FROM menu').all()));
r.post('/api/staff/menu', staff, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80), paise = Math.round(req.body?.price * 100);
  if (!name || !(paise > 0)) return res.sendStatus(400);
  req.db.prepare('INSERT INTO menu(name,paise) VALUES(?,?)').run(name, paise);
  res.sendStatus(201);
});
r.post('/api/staff/menu/:id', staff, (req, res) => {
  req.db.prepare('UPDATE menu SET available=1-available WHERE id=?').run(Number(req.params.id));
  res.sendStatus(204);
});
r.get('/api/staff/qr', staff, async (req, res) => {
  const table = Number(req.query.table);
  if (!Number.isInteger(table) || table < 1) return res.sendStatus(400);
  const url = `${BASE}/t/${req.t.slug}/?table=${table}&sig=${hmac(req.t.qr_secret, String(table))}`;
  res.json({ url, qr: await QR.toDataURL(url, { width: 600 }) });
});

// CLI: add <slug> "<name>" | pay <slug> <orderRef> | (no args) start
async function demoPay(slug, ref) {
  const t = findTenant(slug), o = t && tenantDb(slug).prepare('SELECT paise FROM orders WHERE ref=?').get(ref || '');
  if (!o) return console.error('Unknown restaurant or order');
  const body = JSON.stringify({ event: 'qr_code.credited', payload: {
    payment: { entity: { id: 'pay_demo_' + ref, amount: o.paise, currency: 'INR', status: 'captured' } },
    qr_code: { entity: { notes: { ref } } } } });
  const res = await fetch(`${BASE}/webhooks/${slug}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': hmac(t.hook_secret, body) }, body });
  console.log('Webhook response:', res.status);
}
const [cmd, slug, arg] = process.argv.slice(2);
if (cmd === 'add') {
  if (!/^[a-z0-9-]{3,30}$/.test(slug || '') || findTenant(slug)) { console.error('Use a new slug: 3-30 of a-z, 0-9, -'); process.exit(1); }
  const rnd = () => crypto.randomBytes(24).toString('hex'), key = rnd(), hook = rnd();
  registry.prepare('INSERT INTO tenants VALUES(?,?,?,?,?,?,?)').run(slug, arg || slug, sha(key), rnd(), hook, process.env.RZP_KEY || null, process.env.RZP_SECRET || null);
  console.log(`Staff key: ${key}\nWebhook secret: ${hook}`);
} else if (cmd === 'pay') demoPay(slug, arg);
else app.listen(PORT, () => console.log('Running at ' + BASE));
