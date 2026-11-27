const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('./db');
const { q, getSettings, setSettings, SECRET_KEYS } = db;
const SERVICES = require('./services');
const { PROBLEMS } = require('./astro/data');
const { sign, verify, optionalUser, requireUser, requireAdmin, wrap, fail, sendMail, mailReady, geocode } = require('./util');
const jobs = require('./jobs');

const app = express();
app.set('trust proxy', 1);
// Accepts "domain.com", "https://domain.com/", quoted values, comma separated
const origins = (process.env.FRONTEND_URL || '').split(',')
  .map((s) => s.trim().replace(/^["']|["']$/g, '').replace(/\/+$/, ''))
  .filter(Boolean)
  .map((s) => (/^https?:\/\//.test(s) ? s : `https://${s}`));
app.use(cors({ origin: origins.length ? origins : true }));
app.use(express.json({ limit: '1mb' }));

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'astrologymitra3@gmail.com').toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const svc = (slug) => SERVICES.find((s) => s.slug === slug);
const emailOk = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || '');
const str = (v, max = 120) => String(v ?? '').trim().slice(0, max);

// ---------- input validation ----------
async function cleanPerson(p, needBirth = true) {
  p = p || {};
  const o = { name: str(p.name, 80), gender: ['Male', 'Female', 'Other'].includes(p.gender) ? p.gender : '', dob: str(p.dob, 10) };
  if (!o.name) throw fail(400, 'Please enter the full name');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.dob) || isNaN(Date.parse(o.dob)) || +o.dob.slice(0, 4) < 1900 || Date.parse(o.dob) > Date.now()) throw fail(400, 'Please enter a valid date of birth');
  if (!needBirth) return o;
  o.tob = str(p.tob, 5);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(o.tob)) throw fail(400, 'Please enter a valid time of birth');
  o.place = str(p.place, 200);
  if (!o.place) throw fail(400, 'Please enter the place of birth');
  o.tz = Number(p.tz ?? 5.5);
  if (!(o.tz >= -12 && o.tz <= 14)) o.tz = 5.5;
  let lat = Number(p.lat), lon = Number(p.lon);
  if (!isFinite(lat) || !isFinite(lon) || (p.lat === undefined || p.lat === '' || p.lat === null)) {
    const g = await geocode(o.place).catch(() => []);
    if (!g.length) throw fail(400, `We could not locate "${o.place}". Please choose the place from the suggestions.`);
    lat = g[0].lat; lon = g[0].lon;
  }
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) throw fail(400, 'Invalid place coordinates');
  return { ...o, lat, lon };
}
async function cleanInput(s, input) {
  input = input || {};
  const ask = str(input.ask, 600);
  if (s.form === 'match') return { boy: await cleanPerson(input.boy), girl: await cleanPerson(input.girl), ...(ask && { ask }) };
  if (s.form === 'numerology') {
    const o = await cleanPerson(input, false);
    if (!/[a-z]/i.test(o.name)) throw fail(400, 'Please write the name in English letters for numerology');
    if (ask) o.ask = ask;
    return o;
  }
  if (s.form === 'tarot') return { ...(await cleanPerson(input, false)), question: str(input.question, 300) };
  const o = await cleanPerson(input);
  if (s.extra?.includes('year')) { const y = Number(input.year); if (y >= 1900 && y <= 2100) o.year = y; }
  if (s.extra?.includes('problem')) { if (!PROBLEMS[input.problem]) throw fail(400, 'Please choose your concern'); o.problem = input.problem; }
  if (ask) o.ask = ask;
  return o;
}

// customer-facing status
function publicStatus(o) {
  if (o.status === 'pending') return 'awaiting_payment';
  if (o.status === 'ready' && new Date(o.release_at) <= new Date()) return 'ready';
  return 'preparing';
}
const subjectName = (o) => o.input.name || (o.input.boy ? `${o.input.boy.name} & ${o.input.girl.name}` : '');

// ---------- Razorpay ----------
const rzpAuth = (s) => 'Basic ' + Buffer.from(`${s.razorpay_key_id}:${s.razorpay_key_secret}`).toString('base64');
async function rzpCreateOrder(s, amount, id) {
  const r = await fetch('https://api.razorpay.com/v1/orders', { method: 'POST', headers: { Authorization: rzpAuth(s), 'Content-Type': 'application/json' }, body: JSON.stringify({ amount: amount * 100, currency: 'INR', receipt: `AM-${id}`, notes: { order_id: String(id) } }) });
  const j = await r.json();
  if (!r.ok) throw fail(502, `Payment gateway error: ${j.error?.description || r.status}`);
  return j;
}
async function reconcile(o, s) {
  if (o.status !== 'pending' || !o.razorpay_order_id || !s.razorpay_key_secret) return;
  if (Date.now() - new Date(o.created_at) > 3 * 864e5) return;
  const r = await fetch(`https://api.razorpay.com/v1/orders/${o.razorpay_order_id}/payments`, { headers: { Authorization: rzpAuth(s) } }).catch(() => null);
  if (!r || !r.ok) return;
  const j = await r.json();
  const paid = (j.items || []).find((p) => p.status === 'captured' || p.status === 'authorized');
  if (paid) { await jobs.markPaid(o.id, paid.id); o.status = 'paid'; }
}

// ================= PUBLIC =================
app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.get('/api/config', wrap(async (_req, res) => {
  const s = await getSettings();
  const { rows } = await q('SELECT slug, price, active FROM services');
  res.json({
    contact: { email: s.contact_email || s.admin_email, phone: s.contact_phone, whatsapp: s.admin_whatsapp, address: s.contact_address },
    payment: { bypass: s.payment_bypass === '1', key: s.razorpay_key_id },
    services: SERVICES.map((sv) => { const r = rows.find((x) => x.slug === sv.slug) || {}; return { slug: sv.slug, name: sv.name, price: r.price ?? sv.price, active: r.active !== false }; }),
  });
}));

app.get('/api/geo', wrap(async (req, res) => {
  const qs = str(req.query.q, 120);
  if (qs.length < 3) return res.json([]);
  res.json(await geocode(qs));
}));

app.post('/api/contact', wrap(async (req, res) => {
  const { name, email, phone, message } = req.body || {};
  if (!str(name) || !emailOk(email) || str(message, 2000).length < 5) throw fail(400, 'Please fill name, a valid email and your message');
  await q('INSERT INTO messages(name,email,phone,message) VALUES($1,$2,$3,$4)', [str(name), str(email), str(phone, 20), str(message, 2000)]);
  const s = await getSettings();
  sendMail(s, { to: s.admin_email, subject: `New enquiry from ${str(name)}`, html: `<p><b>${str(name)}</b> (${str(email)}, ${str(phone, 20)})</p><p>${str(message, 2000).replace(/</g, '&lt;')}</p>` }).catch(() => {});
  res.json({ ok: true });
}));

// ---------- customer auth (passwordless: email only, optional email OTP) ----------
const userOut = (u) => ({ id: u.id, name: u.name, email: u.email, phone: u.phone });
const normEmail = (e) => str(e, 120).toLowerCase();
// Find the account for this email, or create it. Fills in name/phone if they were missing.
async function upsertUser({ name, email, phone }) {
  email = normEmail(email);
  if (!emailOk(email)) throw fail(400, 'Please enter a valid email');
  const ph = str(phone, 20).replace(/[\s-]/g, '');
  if (ph && !/^\+?\d{10,13}$/.test(ph)) throw fail(400, 'Please enter a valid mobile number');
  const { rows: [ex] } = await q('SELECT * FROM users WHERE email=$1', [email]);
  if (ex) {
    if ((!ex.name && str(name)) || (!ex.phone && ph)) {
      const { rows: [u] } = await q('UPDATE users SET name=COALESCE(NULLIF(name,\'\'),$2), phone=COALESCE(NULLIF(phone,\'\'),$3) WHERE id=$1 RETURNING *', [ex.id, str(name, 80), ph]);
      return u;
    }
    return ex;
  }
  const { rows: [u] } = await q('INSERT INTO users(name,email,phone,password_hash) VALUES($1,$2,$3,$4) RETURNING *', [str(name, 80), email, ph, '-']);
  return u;
}
const otps = new Map(); // email -> { code, exp, tries }
app.post('/api/auth/login', wrap(async (req, res) => {
  const email = normEmail(req.body?.email);
  if (!emailOk(email)) throw fail(400, 'Please enter a valid email');
  const { rows: [u] } = await q('SELECT * FROM users WHERE email=$1', [email]);
  if (!u) throw fail(404, 'No reports found for this email. Please use the email you used while ordering.');
  const s = await getSettings();
  if (s.login_otp === '1') {
    const code = str(req.body?.code, 6);
    if (!code) {
      const c = String(crypto.randomInt(100000, 1000000));
      otps.set(email, { code: c, exp: Date.now() + 10 * 60000, tries: 0 });
      const sent = await sendMail(s, { to: email, subject: `${c} is your AstrologyMitra login code`, html: `<p>Your login code is <b style="font-size:20px">${c}</b>. It is valid for 10 minutes.</p>` }).catch(() => false);
      if (!sent) throw fail(503, 'Could not send the login code right now. Please try again later.');
      return res.json({ otp: true });
    }
    const o = otps.get(email);
    if (!o || o.exp < Date.now() || ++o.tries > 5) { otps.delete(email); throw fail(400, 'The code has expired. Please request a new one.'); }
    if (o.code !== code) throw fail(400, 'Incorrect code. Please check your email.');
    otps.delete(email);
  }
  res.json({ token: sign({ uid: u.id }), user: userOut(u) });
}));
app.get('/api/auth/me', requireUser, wrap(async (req, res) => {
  const { rows: [u] } = await q('SELECT * FROM users WHERE id=$1', [req.user.uid]);
  if (!u) throw fail(401, 'Please login again');
  res.json({ user: userOut(u) });
}));

// ---------- orders ----------
app.post('/api/orders', optionalUser, wrap(async (req, res) => {
  const { service, language, input, account } = req.body || {};
  const s = svc(service);
  if (!s) throw fail(400, 'Unknown service');
  const { rows: [sr] } = await q('SELECT price, active FROM services WHERE slug=$1', [s.slug]);
  if (sr && sr.active === false) throw fail(400, 'This service is currently unavailable');
  const clean = await cleanInput(s, input);
  let uid = req.user?.uid, token = null;
  if (!uid) {
    if (!account?.email) throw fail(400, 'Please enter your email');
    if (!str(account.phone)) throw fail(400, 'Please enter your mobile number');
    const u = await upsertUser(account);
    uid = u.id; token = sign({ uid });
  }
  const amount = sr?.price ?? s.price;
  const { rows: [o] } = await q('INSERT INTO orders(user_id,service,language,input,amount) VALUES($1,$2,$3,$4,$5) RETURNING id', [uid, s.slug, language === 'hi' ? 'hi' : 'en', clean, amount]);
  const st = await getSettings();
  if (st.payment_bypass === '1' || amount <= 0) {
    await jobs.markPaid(o.id, 'TEST-BYPASS');
    return res.json({ orderId: o.id, token, paid: true });
  }
  if (!st.razorpay_key_id || !st.razorpay_key_secret) throw fail(503, 'Online payment is not configured yet. Please contact us.');
  const rz = await rzpCreateOrder(st, amount, o.id);
  await q('UPDATE orders SET razorpay_order_id=$2 WHERE id=$1', [o.id, rz.id]);
  res.json({ orderId: o.id, token, paid: false, razorpay: { key: st.razorpay_key_id, orderId: rz.id, amount: rz.amount, currency: rz.currency } });
}));

app.post('/api/orders/:id/verify', requireUser, wrap(async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
  const { rows: [o] } = await q('SELECT * FROM orders WHERE id=$1 AND user_id=$2', [req.params.id, req.user.uid]);
  if (!o) throw fail(404, 'Order not found');
  if (o.status !== 'pending') return res.json({ ok: true });
  const s = await getSettings();
  const expected = crypto.createHmac('sha256', s.razorpay_key_secret).update(`${o.razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
  if (razorpay_order_id !== o.razorpay_order_id || !razorpay_signature || expected.length !== String(razorpay_signature).length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(razorpay_signature)))) throw fail(400, 'Payment verification failed');
  await jobs.markPaid(o.id, razorpay_payment_id);
  res.json({ ok: true });
}));

// retry payment for a pending order
app.post('/api/orders/:id/pay', requireUser, wrap(async (req, res) => {
  const { rows: [o] } = await q("SELECT * FROM orders WHERE id=$1 AND user_id=$2 AND status='pending'", [req.params.id, req.user.uid]);
  if (!o) throw fail(404, 'Order not found');
  const st = await getSettings();
  if (st.payment_bypass === '1') { await jobs.markPaid(o.id, 'TEST-BYPASS'); return res.json({ paid: true }); }
  const rz = await rzpCreateOrder(st, o.amount, o.id);
  await q('UPDATE orders SET razorpay_order_id=$2 WHERE id=$1', [o.id, rz.id]);
  res.json({ paid: false, razorpay: { key: st.razorpay_key_id, orderId: rz.id, amount: rz.amount, currency: rz.currency } });
}));

app.get('/api/my/orders', requireUser, wrap(async (req, res) => {
  const { rows } = await q('SELECT id, service, language, input, amount, status, release_at, paid_at, created_at, razorpay_order_id FROM orders WHERE user_id=$1 ORDER BY id DESC', [req.user.uid]);
  const s = await getSettings();
  for (const o of rows) await reconcile(o, s).catch(() => {});
  res.json(rows.map((o) => ({ id: o.id, service: o.service, name: svc(o.service)?.name, language: o.language, for: subjectName(o), amount: o.amount, status: publicStatus(o), release_at: o.release_at, created_at: o.created_at })));
}));

async function sendPdf(res, o) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="AstrologyMitra-${o.service}-AM${o.id}.pdf"`);
  res.send(o.pdf);
}
app.get('/api/my/orders/:id/pdf', requireUser, wrap(async (req, res) => {
  const { rows: [o] } = await q('SELECT * FROM orders WHERE id=$1 AND user_id=$2', [req.params.id, req.user.uid]);
  if (!o) throw fail(404, 'Report not found');
  if (publicStatus(o) !== 'ready' || !o.pdf) throw fail(425, 'Pandit ji is still preparing your report');
  sendPdf(res, o);
}));
app.get('/api/dl/:token', wrap(async (req, res) => {
  const p = verify(req.params.token);
  if (!p || !p.dl) throw fail(403, 'This download link is invalid or has expired');
  const { rows: [o] } = await q('SELECT * FROM orders WHERE id=$1', [p.oid]);
  if (!o || publicStatus(o) !== 'ready' || !o.pdf) throw fail(425, 'The report is not available yet');
  sendPdf(res, o);
}));

// ================= ADMIN =================
// Admin password: the one set from the admin panel (stored hashed) wins; otherwise ADMIN_PASSWORD from the server env.
// Setting ADMIN_PASSWORD_RESET=1 on the server clears the panel password at startup (emergency recovery).
const adminHash = async () => (await q("SELECT value FROM settings WHERE key='admin_password_hash'")).rows[0]?.value || '';
const envPassOk = (p) => !!ADMIN_PASSWORD && p.length === ADMIN_PASSWORD.length && crypto.timingSafeEqual(Buffer.from(p), Buffer.from(ADMIN_PASSWORD));
async function adminPassOk(p) {
  const h = await adminHash();
  return h ? bcrypt.compare(p, h) : envPassOk(p);
}
// Admin forgot password: emails a one-time reset link to ADMIN_EMAIL
app.post('/api/admin/forgot', wrap(async (req, res) => {
  const s = await getSettings();
  if (str(req.body?.email).toLowerCase() === ADMIN_EMAIL && mailReady(s)) {
    const t = sign({ purpose: 'admin-reset', h: (await adminHash()).slice(-12) }, '30m');
    const link = `${(process.env.SITE_URL || (process.env.FRONTEND_URL || '').split(',')[0] || 'https://astrologymitra.com').trim().replace(/\/+$/, '')}/admin?reset=${t}`;
    await sendMail(s, { to: ADMIN_EMAIL, subject: 'Reset your AstrologyMitra admin password', html: `<p>Click the link below to set a new admin password. It is valid for 30 minutes.</p><p><a href="${link}">${link}</a></p><p>If you did not ask for this, ignore this email.</p>` }).catch(() => {});
  }
  if (!mailReady(s)) throw fail(503, 'Email is not set up yet. Reset the password from Railway (ADMIN_PASSWORD_RESET=1).');
  res.json({ ok: true });
}));
app.post('/api/admin/reset', wrap(async (req, res) => {
  const p = verify(String(req.body?.token || ''));
  if (!p || p.purpose !== 'admin-reset' || p.h !== (await adminHash()).slice(-12)) throw fail(400, 'This reset link is invalid or has already been used');
  const n = String(req.body?.next || '');
  if (n.length < 8) throw fail(400, 'New password must be at least 8 characters');
  await q("INSERT INTO settings(key,value) VALUES('admin_password_hash',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [await bcrypt.hash(n, 10)]);
  res.json({ ok: true });
}));
app.post('/api/admin/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  if (!ADMIN_PASSWORD && !(await adminHash())) throw fail(503, 'ADMIN_PASSWORD is not set on the server');
  const ok = str(email).toLowerCase() === ADMIN_EMAIL && (await adminPassOk(String(password || '')));
  if (!ok) throw fail(401, 'Invalid admin credentials');
  res.json({ token: sign({ role: 'admin' }, '7d') });
}));
const admin = express.Router();
admin.use(requireAdmin);

admin.get('/stats', wrap(async (_req, res) => {
  const { rows: [r] } = await q(`SELECT
    COUNT(*) FILTER (WHERE status<>'pending')::int AS paid_orders,
    COUNT(*) FILTER (WHERE status='pending')::int AS unpaid_forms,
    COALESCE(SUM(amount) FILTER (WHERE status<>'pending' AND razorpay_payment_id IS DISTINCT FROM 'TEST-BYPASS'),0)::int AS revenue,
    COUNT(*) FILTER (WHERE status='ready')::int AS delivered,
    COUNT(*) FILTER (WHERE status IN ('paid','generating'))::int AS in_progress,
    COUNT(*) FILTER (WHERE status='failed')::int AS failed,
    COUNT(*) FILTER (WHERE created_at > now() - interval '1 day')::int AS today
    FROM orders`);
  const { rows: [u] } = await q('SELECT COUNT(*)::int AS users FROM users');
  const { rows: m } = await q('SELECT COUNT(*)::int AS messages FROM messages');
  const { rows: bySvc } = await q("SELECT service, COUNT(*)::int AS n FROM orders WHERE status<>'pending' GROUP BY service ORDER BY n DESC");
  res.json({ ...r, users: u.users, messages: m[0].messages, byService: bySvc });
}));

admin.get('/orders', wrap(async (req, res) => {
  const where = [], params = [];
  if (req.query.status) { params.push(req.query.status); where.push(`o.status=$${params.length}`); }
  if (req.query.q) { params.push(`%${str(req.query.q)}%`); where.push(`(u.email ILIKE $${params.length} OR u.name ILIKE $${params.length} OR u.phone ILIKE $${params.length} OR o.input::text ILIKE $${params.length} OR ('AM-' || o.id::text) ILIKE $${params.length})`); }
  const { rows } = await q(`SELECT o.id, o.service, o.language, o.input, o.amount, o.status, o.paid_at, o.release_at, o.generated_at, o.emailed, o.error, o.pdf_pages, o.pdf_source, o.created_at, o.razorpay_payment_id,
    u.name AS user_name, u.email AS user_email, u.phone AS user_phone FROM orders o LEFT JOIN users u ON u.id=o.user_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY o.id DESC LIMIT 500`, params);
  res.json(rows.map((o) => ({ ...o, service_name: svc(o.service)?.name, for: subjectName(o), customer_status: publicStatus(o) })));
}));

const getOrder = async (id) => { const { rows: [o] } = await q('SELECT o.*, u.email, u.name AS user_name, u.phone AS user_phone FROM orders o LEFT JOIN users u ON u.id=o.user_id WHERE o.id=$1', [id]); if (!o) throw fail(404, 'Order not found'); return o; };
admin.post('/orders/:id/regenerate', wrap(async (req, res) => {
  const o = await getOrder(req.params.id);
  if (o.status === 'pending') throw fail(400, 'Order is not paid yet');
  await q("UPDATE orders SET status='paid', updated_at=now() WHERE id=$1", [o.id]);
  jobs.enqueue(o.id);
  res.json({ ok: true });
}));
admin.post('/orders/:id/mark-paid', wrap(async (req, res) => { await getOrder(req.params.id); res.json({ ok: await jobs.markPaid(Number(req.params.id), 'MANUAL') }); }));
admin.post('/orders/:id/release', wrap(async (req, res) => { await q('UPDATE orders SET release_at=now() WHERE id=$1', [req.params.id]); jobs.deliverDue().catch(() => {}); res.json({ ok: true }); }));
admin.post('/orders/:id/email', wrap(async (req, res) => {
  const o = await getOrder(req.params.id);
  if (!o.pdf) throw fail(400, 'Report is not generated yet');
  const s = await getSettings();
  if (!(await jobs.sendReportEmail(o, s).catch((e) => { throw fail(400, `Email failed: ${e.message}`); }))) throw fail(400, 'Email is not configured in Settings');
  await q('UPDATE orders SET emailed=true WHERE id=$1', [o.id]);
  res.json({ ok: true });
}));
// Admin uploads their own PDF to replace (or stand in for) the generated report
admin.put('/orders/:id/pdf', express.raw({ type: 'application/pdf', limit: '25mb' }), wrap(async (req, res) => {
  const o = await getOrder(req.params.id);
  if (o.status === 'pending') throw fail(400, 'Mark the order as paid first');
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 100 || buf.subarray(0, 5).toString() !== '%PDF-') throw fail(400, 'Please upload a valid PDF file');
  const pages = (buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length || null;
  await q("UPDATE orders SET pdf=$2, pdf_pages=$3, pdf_source='admin', status='ready', error=NULL, generated_at=now(), emailed=false, updated_at=now() WHERE id=$1", [o.id, buf, pages]);
  jobs.deliverDue().catch(() => {});
  res.json({ ok: true, pages });
}));
admin.get('/orders/:id/pdf', wrap(async (req, res) => { const o = await getOrder(req.params.id); if (!o.pdf) throw fail(404, 'Report is not generated yet'); sendPdf(res, o); }));
admin.get('/orders/:id/share', wrap(async (req, res) => {
  const o = await getOrder(req.params.id);
  res.json({ url: `${process.env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`}/api/dl/${jobs.downloadToken(o.id)}`, released: new Date(o.release_at) <= new Date() });
}));
admin.delete('/orders/:id', wrap(async (req, res) => { await q('DELETE FROM orders WHERE id=$1', [req.params.id]); res.json({ ok: true }); }));

admin.get('/users', wrap(async (_req, res) => {
  const { rows } = await q("SELECT u.id, u.name, u.email, u.phone, u.created_at, COUNT(o.id) FILTER (WHERE o.status<>'pending')::int AS orders, COALESCE(SUM(o.amount) FILTER (WHERE o.status<>'pending'),0)::int AS spent FROM users u LEFT JOIN orders o ON o.user_id=u.id GROUP BY u.id ORDER BY u.id DESC LIMIT 1000");
  res.json(rows);
}));
admin.get('/messages', wrap(async (_req, res) => res.json((await q('SELECT * FROM messages ORDER BY id DESC LIMIT 500')).rows)));
admin.delete('/messages/:id', wrap(async (req, res) => { await q('DELETE FROM messages WHERE id=$1', [req.params.id]); res.json({ ok: true }); }));

admin.get('/settings', wrap(async (_req, res) => {
  const s = await getSettings();
  for (const k of SECRET_KEYS) s[k] = s[k] ? `••••••${s[k].slice(-4)}` : '';
  delete s.admin_password_hash;
  res.json(s);
}));
admin.put('/settings', wrap(async (req, res) => { await setSettings(req.body || {}); res.json({ ok: true }); }));
admin.post('/password', wrap(async (req, res) => {
  const { current, next } = req.body || {};
  if (!(await adminPassOk(String(current || '')))) throw fail(400, 'Current password is incorrect');
  const n = String(next || '');
  if (n.length < 8) throw fail(400, 'New password must be at least 8 characters');
  await q("INSERT INTO settings(key,value) VALUES('admin_password_hash',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [await bcrypt.hash(n, 10)]);
  res.json({ ok: true });
}));
admin.get('/services', wrap(async (_req, res) => {
  const { rows } = await q('SELECT * FROM services');
  res.json(SERVICES.map((s) => ({ ...s, ...(rows.find((r) => r.slug === s.slug) || {}) })));
}));
admin.put('/services/:slug', wrap(async (req, res) => {
  if (!svc(req.params.slug)) throw fail(404, 'Unknown service');
  const price = Math.max(0, Math.round(Number(req.body.price) || 0));
  await q('INSERT INTO services(slug,price,active) VALUES($1,$2,$3) ON CONFLICT(slug) DO UPDATE SET price=EXCLUDED.price, active=EXCLUDED.active', [req.params.slug, price, req.body.active !== false]);
  res.json({ ok: true });
}));
admin.post('/test/openai', wrap(async (_req, res) => {
  const s = await getSettings();
  if (!s.openai_key) throw fail(400, 'OpenAI key is empty');
  const r = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${s.openai_key}` } });
  if (!r.ok) throw fail(400, `OpenAI rejected the key (${r.status})`);
  res.json({ ok: true, message: 'OpenAI key is working' });
}));
admin.post('/test/smtp', wrap(async (_req, res) => {
  const s = await getSettings();
  try {
    if (!(await sendMail(s, { to: s.admin_email, subject: 'AstrologyMitra email test', html: '<p>Email is configured correctly.</p>' }))) throw new Error(s.mail_provider && s.mail_provider !== 'smtp' ? 'API key and From email are required' : 'SMTP host, username and app password are required');
  } catch (e) {
    const blocked = /ETIMEDOUT|ECONNREFUSED|timeout|Greeting never received|Connection timeout/i.test(e.message) && (s.mail_provider || 'smtp') === 'smtp';
    throw fail(400, blocked ? 'Could not connect to the SMTP server. On Railway Free/Hobby plans SMTP ports are blocked: switch Email provider to Brevo or Resend, or upgrade Railway to Pro.' : `Email failed: ${e.message}`);
  }
  res.json({ ok: true, message: `Test email sent to ${s.admin_email}` });
}));
admin.post('/test/razorpay', wrap(async (_req, res) => {
  const s = await getSettings();
  const r = await fetch('https://api.razorpay.com/v1/orders?count=1', { headers: { Authorization: rzpAuth(s) } });
  if (!r.ok) throw fail(400, `Razorpay rejected the keys (${r.status})`);
  res.json({ ok: true, message: 'Razorpay keys are working' });
}));
app.use('/api/admin', admin);

app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

const PORT = process.env.PORT || 8080;
db.migrate().then(async () => {
  if (process.env.ADMIN_PASSWORD_RESET === '1') { await q("DELETE FROM settings WHERE key='admin_password_hash'"); console.log('[admin] panel password cleared; ADMIN_PASSWORD from env is active'); }
  app.listen(PORT, () => console.log(`AstrologyMitra API on :${PORT}`));
  jobs.start();
}).catch((e) => { console.error('Database init failed:', e.message); process.exit(1); });
