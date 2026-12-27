#!/usr/bin/env node
// KWIGZ site server + first-party lead collector + admin API.
// Zero dependencies.
//
//   node server/leads-server.js                 # http://localhost:8000
//   PORT=3000 ADMIN_PASSWORD=secret node server/leads-server.js
//
// Env:
//   PORT            port to listen on (Render sets this automatically)
//   DATA_DIR        where leads/campaigns/uploads are stored (default server/data;
//                   on Render point this at a persistent disk, e.g. /data)
//   ADMIN_PASSWORD  password for /admin and the admin API. If unset, admin
//                   routes only work from localhost.
//   STRIPE_SECRET_KEY      sk_test_… or sk_live_…  (enables payment links + recurring billing)
//   STRIPE_WEBHOOK_SECRET  whsec_… from the webhook endpoint for POST /api/stripe/webhook
//   SITE_URL               public origin used for post-payment redirects (default https://kwigz.com)
//   CLAY_API_KEY           Clay Public API key (enables the admin "Generate leads" prospecting tools)
//   OPENAI_API_KEY         OpenAI API key (enables paid AI banner art for mockups)
//   OPENAI_IMAGE_MODEL     optional model override (default gpt-image-2.6-sunburst)
//
// Public:  POST /api/leads   GET /api/availability   GET /healthz   POST /api/stripe/webhook
//          GET /preview/<token>   GET /api/preview/<token>[/logo|/art]   (advertiser mockup pages)
// Admin:   GET /admin        GET/PATCH /api/leads     GET /api/leads.csv
//          GET/POST/PATCH/DELETE /api/campaigns       GET /api/uploads/<file>
//          POST /api/campaigns/:id/payment-link       POST /api/campaigns/:id/stop-billing
//          GET /api/prospecting/status|credits        GET/POST /api/prospecting/runs[/:id]
//          GET /api/prospects   POST /api/prospects/generate   PATCH/DELETE /api/prospects/:id
//          POST /api/prospects/:id/outreach|find-mobile        GET /api/prospects/:id/logo
//          POST /api/prospects/:id/art   GET/DELETE /api/prospects/:id/art/:variantId
//          GET/POST /api/prospecting/imports   GET /api/prospecting/imports/:id/file   DELETE /api/prospecting/imports/:id
//          DELETE /api/prospects/:id/outreach?channel=   (undo a logged touch)

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const QRCode = require('qrcode');
const { createQrStore } = require('./qr-tracking');
const { createClayClient } = require('./clay');
const { createOpenAIImageClient } = require('./openai-image');
const { createProspecting, readCoordinates, normalizeAltEmails, normalizeAltPhones } = require('./prospecting');
const { lookupWebsite } = require('./website-lookup');
const prospectingConfig = require('./prospecting-config');

const PORT = process.env.PORT === undefined ? 8000 : Number(process.env.PORT);
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const JSONL_FILE = path.join(DATA_DIR, 'leads.jsonl');
const CSV_FILE = path.join(DATA_DIR, 'leads.csv');
const LEAD_META_FILE = path.join(DATA_DIR, 'lead-meta.json');
const CAMPAIGNS_FILE = path.join(DATA_DIR, 'campaigns.json');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const MACHINES_FILE = path.join(DATA_DIR, 'machines.json');
const SCRIPTS_FILE = path.join(DATA_DIR, 'scripts.json');
const SCRIPT_CHANNELS = ['any', 'email', 'sms', 'linkedin', 'instagram', 'facebook', 'tiktok', 'call', 'visit'];
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || process.env.LEADS_TOKEN || '';
const PRODUCTION = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
if (PRODUCTION && ADMIN_PASSWORD.length < 24) {
  throw new Error('Set ADMIN_PASSWORD to a unique password of at least 24 characters before deploying.');
}
if (PRODUCTION && !process.env.DATA_DIR) {
  throw new Error('Set DATA_DIR to the persistent disk mount before deploying.');
}
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_MODE = /^(sk|rk)_live_/.test(STRIPE_SECRET_KEY) ? 'live' : 'test';
const STRIPE_API_BASE = process.env.STRIPE_API_BASE || 'https://api.stripe.com/v1'; // overridable for tests only
const SITE_URL = (process.env.SITE_URL || 'https://kwigz.com').replace(/\/+$/, '');
if (STRIPE_SECRET_KEY && !/^(sk|rk)_(test|live)_/.test(STRIPE_SECRET_KEY)) {
  throw new Error('STRIPE_SECRET_KEY must be a Stripe secret or restricted key (sk_test_…, sk_live_…, rk_test_…, or rk_live_…).');
}
if (PRODUCTION && STRIPE_SECRET_KEY && !STRIPE_WEBHOOK_SECRET) {
  throw new Error('Set STRIPE_WEBHOOK_SECRET so payments can be confirmed automatically.');
}
const configContext = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'ads-config.js'), 'utf8'), configContext);
const ADS = configContext.window.KWIGZ_ADS;
const CLAY_API_KEY = process.env.CLAY_API_KEY || '';
const clay = CLAY_API_KEY ? createClayClient({ apiKey: CLAY_API_KEY, base: process.env.CLAY_API_BASE || undefined, log: (m) => console.log(`[clay] ${m}`) }) : null; // CLAY_API_BASE overridable for tests only
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const imageClient = OPENAI_API_KEY ? createOpenAIImageClient({ apiKey: OPENAI_API_KEY, base: process.env.OPENAI_API_BASE || undefined, model: process.env.OPENAI_IMAGE_MODEL || undefined }) : null;
const PUBLIC_FILES = new Set([
  'index.html', 'about.html', 'revenue.html', 'compliance.html', 'contact.html', 'payment-complete.html',
  'styles.css', 'script.js', 'ads-config.js', 'icons.css', 'icons.svg', 'mockup.js',
  'hero-bg.jpg', 'kwigz-logo-nobg.png', 'kwigz-logo.png',
  'slimwall-installed-web.jpg', 'slimwall-inside-web.jpg', 'yucca-installed-web.jpg', 'IMG_2898.jpeg',
  'IMG_1200.jpeg', 'Pool Hall Vending Machines and Cue Ball.png', 'Purple Ad Banner on Vape Vending Machine.png',
  'ad-examples/tattoo-banner.jpg', 'ad-examples/tattoo-machine.jpg', 'ad-examples/alcock-law.jpg',
  'ad-examples/rideout-law.png', 'ad-examples/doran-justice.jpg',
]);
const loginAttempts = new Map();
const MAX_BODY = 8 * 1024 * 1024;          // room for a base64 banner
const MAX_BANNER_BYTES = 5 * 1024 * 1024;

const CSV_COLUMNS = [
  'id', 'receivedAt', 'type', 'email', 'phone', 'name', 'contactName', 'businessName', 'website', 'venue',
  'age21', 'wallSpace', 'machineSize',
  'category', 'machine', 'budget', 'units', 'estPlays', 'campaignStart', 'campaignEnd', 'bannerFile',
  'path', 'page', 'ip',
];

const BANNER_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const LEAD_STATUSES = ['new', 'contacted', 'won', 'lost'];
const CAMPAIGN_STATUSES = ['pending', 'active', 'ended', 'cancelled'];
const PAYMENT_STATUSES = ['unpaid', 'paid', 'past-due', 'refunded'];
const CREATIVE_STATUSES = ['pending', 'approved', 'needs-changes'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
ensureCsvHeader();
// Merge admin-managed locations into the shared machine list.
for (const m of readJson(MACHINES_FILE, [])) {
  const existing = ADS.machines.find((x) => x.id === m.id);
  if (existing) Object.assign(existing, m);
  else ADS.machines.push({ ...m, takenCategories: [], custom: true });
}
const prospecting = createProspecting({ dataDir: DATA_DIR, ads: ADS, config: prospectingConfig, clay, imageClient, siteUrl: SITE_URL, log: console.log });

// ---------- storage helpers ----------

// If the column set changes, archive the old CSV rather than misaligning rows.
// leads.jsonl always holds the full record regardless.
function ensureCsvHeader() {
  const header = CSV_COLUMNS.join(',');
  if (fs.existsSync(CSV_FILE)) {
    const firstLine = fs.readFileSync(CSV_FILE, 'utf8').split('\n')[0];
    if (firstLine === header) return;
    fs.renameSync(CSV_FILE, path.join(DATA_DIR, `leads-archived-${Date.now()}.csv`));
  }
  fs.writeFileSync(CSV_FILE, header + '\n');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    console.error(`Unable to read stored data: ${path.basename(file)}`, err);
    throw new Error('Stored data could not be read. Check the server logs.');
  }
}
function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function readScriptBody(body) {
  const channel = SCRIPT_CHANNELS.includes(body.channel) ? body.channel : 'any';
  return { name: String(body.name || '').trim().slice(0, 80), channel, subject: String(body.subject || '').trim().slice(0, 200), body: String(body.body || '').trim().slice(0, 4000) };
}

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function readLeads() {
  if (!fs.existsSync(JSONL_FILE)) return [];
  const meta = readJson(LEAD_META_FILE, {});
  return fs.readFileSync(JSONL_FILE, 'utf8').split('\n').filter(Boolean).map((line) => {
    const lead = JSON.parse(line);
    if (!lead.id) lead.id = `legacy-${lead.receivedAt}-${lead.email}`.replace(/[^a-z0-9@.-]/gi, '_');
    const m = meta[lead.id] || {};
    lead.status = m.status || 'new';
    lead.notes = m.notes || '';
    lead.altEmails = m.altEmails || [];
    lead.altPhones = m.altPhones || [];
    lead.updatedAt = m.updatedAt || lead.receivedAt;
    return lead;
  });
}

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Loads campaigns and auto-ends any active ones past their end date.
function readCampaigns() {
  const campaigns = readJson(CAMPAIGNS_FILE, []);
  const today = todayISO();
  let changed = false;
  for (const c of campaigns) {
    if (c.status === 'active' && c.end && c.end < today) {
      c.status = 'ended';
      c.updatedAt = new Date().toISOString();
      changed = true;
    }
  }
  if (changed) writeJson(CAMPAIGNS_FILE, campaigns);
  return campaigns;
}

// A category is "taken" on a machine while a pending or active campaign holds it.
function maxPerCategory(categoryId) {
  const cat = ADS.categories.find((x) => x.id === categoryId);
  const tier = ADS.tiers && cat && ADS.tiers[cat.tier];
  if (!tier) return 1;
  return tier.maxPerCategory === null ? Infinity : tier.maxPerCategory;
}

function availability() {
  const today = todayISO();
  const byMachine = {};
  for (const c of readCampaigns()) {
    if (!['pending', 'active'].includes(c.status)) continue;
    if (c.end && c.end < today) continue;
    const machine = (byMachine[c.machineId] ||= { counts: {}, usedUnits: 0 });
    machine.counts[c.categoryId] = (machine.counts[c.categoryId] || 0) + 1;
    machine.usedUnits += Number(c.units) || 0;
  }
  return ADS.machines.map(({ id, name, city, adHoursPerDay, takenCategories = [] }) => {
    const { counts = {}, usedUnits = 0 } = byMachine[id] || {};
    return {
      id, name, city, adHoursPerDay, counts, usedUnits,
      takenCategories: [...new Set([...takenCategories, ...Object.keys(counts).filter((cat) => counts[cat] >= maxPerCategory(cat))])],
    };
  });
}

function saveBanner(banner, email) {
  if (!banner || typeof banner.dataUrl !== 'string') return '';
  const m = banner.dataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error('Banner must be a PNG, JPG, or WebP image');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > MAX_BANNER_BYTES) throw new Error('Banner must be under 5 MB');
  const valid = m[1] === 'image/png'
    ? buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : m[1] === 'image/jpeg'
      ? buf[0] === 255 && buf[1] === 216 && buf[2] === 255
      : buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  if (!valid) throw new Error('The uploaded file is not a valid supported image.');
  const safeEmail = email.replace(/[^a-z0-9]+/gi, '-').slice(0, 40);
  const fileName = `${newId('banner')}-${safeEmail}.${BANNER_EXT[m[1]]}`;
  fs.writeFileSync(path.join(UPLOADS_DIR, fileName), buf);
  return fileName;
}

// ---------- http helpers ----------

function csvCell(v) {
  const raw = v == null ? '' : String(v);
  const s = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sendFile(res, filePath, extraHeaders = {}) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size,
      ...extraHeaders,
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('Payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = (await readBody(req)).toString('utf8');
  let data;
  try { data = JSON.parse(raw || '{}'); } catch { throw new Error('Invalid JSON body'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a JSON object');
  return data;
}

async function handleQr(req, res, pathname) {
  const suffix = pathname.slice('/api/qr'.length);
  try {
    const store = getQrStore();
    if (suffix === '/codes' && req.method === 'GET') return sendJson(res, 200, { ok: true, baseUrl: `${SITE_URL}/go`, codes: store.list() });
    if (suffix === '/codes' && req.method === 'POST') {
      const input = await readJsonBody(req);
      const campaign = input.campaignId ? readCampaigns().find((item) => item.id === input.campaignId) : null;
      if (input.campaignId && !campaign) return sendJson(res, 400, { ok: false, error: 'Campaign not found.' });
      return sendJson(res, 201, { ok: true, id: store.create(input, campaign) });
    }
    const match = suffix.match(/^\/codes\/([a-f0-9-]+)(?:\/(stats|image))?$/);
    if (!match) return sendJson(res, 404, { ok: false, error: 'Not found' });
    const code = store.byId(match[1]);
    if (!code) return sendJson(res, 404, { ok: false, error: 'QR code not found.' });
    if (match[2] === 'stats' && req.method === 'GET') return sendJson(res, 200, { ok: true, ...store.stats(code.id) });
    if (match[2] === 'image' && req.method === 'GET') {
      const image = await QRCode.toBuffer(`${SITE_URL}/go/${code.slug}`, { type: 'png', width: 1200, margin: 4, errorCorrectionLevel: 'M' });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Disposition': `attachment; filename="${code.slug}.png"`, 'Cache-Control': 'no-store' });
      return res.end(image);
    }
    if (!match[2] && req.method === 'PATCH') {
      const input = await readJsonBody(req);
      if (input.machineId !== undefined && (typeof input.machineId !== 'string' || (input.machineId && !ADS.machines.some((machine) => machine.id === input.machineId)))) return sendJson(res, 400, { ok: false, error: 'Select a valid machine.' });
      if (input.categoryId !== undefined && (typeof input.categoryId !== 'string' || (input.categoryId && !ADS.categories.some((category) => category.id === input.categoryId)))) return sendJson(res, 400, { ok: false, error: 'Select a valid business type.' });
      if (input.advertiser !== undefined && typeof input.advertiser !== 'string') return sendJson(res, 400, { ok: false, error: 'Enter an advertiser name.' });
      store.update(code, input);
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
  } catch (error) {
    if (error.status) return sendJson(res, error.status, { ok: false, error: error.message });
    console.error('QR tracking failed:', error.message);
    return sendJson(res, 500, { ok: false, error: 'QR tracking is temporarily unavailable.' });
  }
}

let qrStore;
function getQrStore() {
  if (!qrStore) qrStore = createQrStore(path.join(DATA_DIR, 'qr-tracking.sqlite'));
  return qrStore;
}

function handleQrRedirect(req, res, slug) {
  res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end('Method not allowed'); }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 80) { res.writeHead(404); return res.end('QR link not found'); }
  let code;
  try { code = getQrStore().bySlug(slug); }
  catch (error) { console.error('QR lookup failed:', error.message); res.writeHead(503); return res.end('QR link temporarily unavailable'); }
  if (!code) { res.writeHead(404); return res.end('QR link not found'); }
  if (!code.enabled) { res.writeHead(410); return res.end('This QR link is unavailable'); }
  const agent = req.headers['user-agent'] || '';
  if (req.method === 'GET' && !/bot|crawler|spider|preview|slurp|facebookexternalhit|whatsapp|telegram|discord/i.test(agent)) {
    try { getQrStore().record(code, agent); }
    catch (error) { console.error('QR scan recording failed:', error.message); }
  }
  res.writeHead(302, { Location: code.destination, 'Referrer-Policy': 'no-referrer' });
  return res.end();
}

function isValidEmail(v) {
  return typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 254;
}

function clean(v, max = 500) {
  if (v == null) return '';
  return String(v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

function isLoopback(req) {
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function isAdmin(req) {
  if (ADMIN_PASSWORD) return safeEqual(bearer(req), ADMIN_PASSWORD);
  return !PRODUCTION && isLoopback(req);
}

// ---------- public handlers ----------

async function handleLeadPost(req, res) {
  let data;
  try { data = await readJsonBody(req); } catch (err) { return sendJson(res, 400, { ok: false, error: err.message }); }

  const email = clean(data.email, 254).toLowerCase();
  if (!isValidEmail(email)) return sendJson(res, 400, { ok: false, error: 'A valid email is required' });

  const { banner, ...fields } = data;
  const lead = { id: newId('L'), receivedAt: new Date().toISOString() };
  for (const [k, v] of Object.entries(fields)) {
    if (/^[a-zA-Z0-9_-]{1,40}$/.test(k) && ![
      'id', 'status', 'notes', 'receivedAt', 'updatedAt', 'bannerFile',
      '__proto__', 'constructor', 'prototype',
    ].includes(k) && typeof v !== 'object') lead[k] = clean(v);
  }
  lead.email = email;
  try {
    const bannerFile = saveBanner(banner, email);
    if (bannerFile) lead.bannerFile = bannerFile;
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: err.message });
  }
  lead.type = clean(data.type, 60) || 'unknown';
  lead.ip = clientIp(req);

  fs.appendFileSync(JSONL_FILE, JSON.stringify(lead) + '\n');
  fs.appendFileSync(CSV_FILE, CSV_COLUMNS.map((c) => csvCell(lead[c])).join(',') + '\n');

  console.log(`[lead] ${lead.id} ${lead.type}`);
  sendJson(res, 201, { ok: true, id: lead.id });
}

// ---------- admin handlers ----------

function handleLeadPatch(req, res, id) {
  return readJsonBody(req).then((body) => {
    const leads = readLeads();
    if (!leads.some((l) => l.id === id)) return sendJson(res, 404, { ok: false, error: 'Lead not found' });
    const meta = readJson(LEAD_META_FILE, {});
    const entry = meta[id] || {};
    if (body.status !== undefined) {
      if (!LEAD_STATUSES.includes(body.status)) return sendJson(res, 400, { ok: false, error: 'Invalid status' });
      entry.status = body.status;
    }
    if (body.notes !== undefined) entry.notes = clean(body.notes, 2000);
    if (body.altEmails !== undefined) entry.altEmails = normalizeAltEmails(body.altEmails);
    if (body.altPhones !== undefined) entry.altPhones = normalizeAltPhones(body.altPhones);
    entry.updatedAt = new Date().toISOString();
    meta[id] = entry;
    writeJson(LEAD_META_FILE, meta);
    sendJson(res, 200, { ok: true, lead: readLeads().find((l) => l.id === id) });
  }).catch((err) => sendJson(res, 400, { ok: false, error: err.message }));
}

function normalizeCampaign(input, existing = {}) {
  const c = { ...existing };
  const str = (k, max = 200) => { if (input[k] !== undefined) c[k] = clean(input[k], max); };
  ['machineId', 'categoryId', 'business', 'contactName', 'email', 'phone', 'website', 'bannerFile', 'leadId', 'prospectId'].forEach((k) => str(k));
  str('notes', 2000);
  if (input.budget !== undefined) c.budget = Number(input.budget) || 0;
  if (input.units !== undefined) c.units = Number(input.units) || 0;
  if (input.estPlays !== undefined) c.estPlays = Math.round(Number(input.estPlays) || 0);
  if (input.start !== undefined) c.start = clean(input.start, 10);
  if (input.end !== undefined) c.end = clean(input.end, 10);
  if (input.status !== undefined) {
    if (!CAMPAIGN_STATUSES.includes(input.status)) throw new Error('Invalid status');
    c.status = input.status;
  }
  if (input.paymentStatus !== undefined) {
    if (!PAYMENT_STATUSES.includes(input.paymentStatus)) throw new Error('Invalid paymentStatus');
    c.paymentStatus = input.paymentStatus;
  }
  if (input.creativeStatus !== undefined) {
    if (!CREATIVE_STATUSES.includes(input.creativeStatus)) throw new Error('Invalid creativeStatus');
    c.creativeStatus = input.creativeStatus;
  }
  if (!c.machineId || !c.categoryId) throw new Error('machineId and categoryId are required');
  if (!ADS.machines.some(m => m.id === c.machineId)) throw new Error('Unknown machine');
  if (!ADS.categories.some(category => category.id === c.categoryId)) throw new Error('Unknown category');
  if (!c.business) throw new Error('Business name is required');
  const budget = ADS.budgets.find(b => b.amount === c.budget);
  const unchangedBudget = existing.id && c.budget === existing.budget;
  if (!budget && !unchangedBudget) throw new Error('Select a supported budget');
  c.units = unchangedBudget ? existing.units : budget.units;
  if (!Number.isFinite(c.estPlays) || c.estPlays < 0) {
    const machine = ADS.machines.find(m => m.id === c.machineId);
    c.estPlays = Math.round(machine.adHoursPerDay * 3600 * ADS.campaignDays * c.units / (ADS.bannerSeconds * ADS.maxUnits));
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(c.end || '')) throw new Error('start and end must be YYYY-MM-DD');
  if ([c.start, c.end].some(date => {
    const value = new Date(`${date}T00:00:00Z`);
    return !Number.isFinite(value.getTime()) || value.toISOString().slice(0, 10) !== date;
  })) throw new Error('Choose valid calendar dates');
  if (c.end < c.start) throw new Error('end must be on or after start');
  c.status ||= 'pending';
  c.paymentStatus ||= 'unpaid';
  c.creativeStatus ||= 'pending';
  return c;
}

function validateCampaignCapacity(c, campaigns, existing) {
  if (!['pending', 'active'].includes(c.status) || c.end < todayISO()) return;
  if (existing && ['machineId', 'start', 'end', 'status', 'units'].every(key => c[key] === existing[key])) return;
  const events = [{ date: c.start, units: c.units }, { date: c.end, units: -c.units, end: true }];
  for (const other of campaigns) {
    if (other.id === c.id || other.machineId !== c.machineId || !['pending', 'active'].includes(other.status)) continue;
    if (other.end < c.start || other.start > c.end) continue;
    events.push({ date: other.start < c.start ? c.start : other.start, units: Number(other.units) || 0 });
    events.push({ date: other.end > c.end ? c.end : other.end, units: -(Number(other.units) || 0), end: true });
  }
  events.sort((a, b) => a.date.localeCompare(b.date) || Number(a.end || false) - Number(b.end || false));
  let used = 0;
  for (const event of events) {
    used += event.units;
    if (used > ADS.maxUnits) throw new Error(`This machine has only ${ADS.maxUnits} advertising slots for the selected dates.`);
  }
}

async function handleCampaignPost(req, res) {
  try {
    const body = await readJsonBody(req);
    if (body.banner) body.bannerFile = saveBanner(body.banner, String(body.business || 'campaign'));
    delete body.banner;
    const campaigns = readCampaigns();
    const c = normalizeCampaign(body);
    c.id = newId('C');
    validateCampaignCapacity(c, campaigns);
    c.createdAt = c.updatedAt = new Date().toISOString();
    campaigns.push(c);
    writeJson(CAMPAIGNS_FILE, campaigns);
    if (c.leadId) {
      const meta = readJson(LEAD_META_FILE, {});
      meta[c.leadId] = { ...(meta[c.leadId] || {}), status: 'won', updatedAt: c.createdAt };
      writeJson(LEAD_META_FILE, meta);
    }
    if (c.prospectId) prospecting.linkCampaign(c.prospectId, c.id);
    sendJson(res, 201, { ok: true, campaign: c });
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
  }
}

async function handleCampaignPatch(req, res, id) {
  try {
    const body = await readJsonBody(req);
    if (body.banner) body.bannerFile = saveBanner(body.banner, String(body.business || 'campaign'));
    delete body.banner;
    const campaigns = readCampaigns();
    const idx = campaigns.findIndex((c) => c.id === id);
    if (idx === -1) return sendJson(res, 404, { ok: false, error: 'Campaign not found' });
    const c = normalizeCampaign(body, campaigns[idx]);
    validateCampaignCapacity(c, campaigns, campaigns[idx]);
    c.updatedAt = new Date().toISOString();
    // Ending a campaign must also stop Stripe from charging for it again.
    const closing = ['ended', 'cancelled'].includes(c.status) && !['ended', 'cancelled'].includes(campaigns[idx].status);
    if (closing && STRIPE_SECRET_KEY) {
      try {
        await stopBilling(c, { immediately: c.status === 'cancelled' && c.paymentStatus !== 'paid' });
        if (c.paymentStatus !== 'paid') await deactivatePaymentLink(c);
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: `Campaign not saved — Stripe refused to stop billing: ${err.message}` });
      }
    }
    campaigns[idx] = c;
    writeJson(CAMPAIGNS_FILE, campaigns);
    // Dragged off the machine board (cancelled) → the prospect goes back to "replied" so it can be re-placed.
    if (c.prospectId && c.status === 'cancelled' && closing) prospecting.unlinkCampaign(c.prospectId, c.id);
    else if (c.prospectId && ['pending', 'active'].includes(c.status)) prospecting.linkCampaign(c.prospectId, c.id);
    sendJson(res, 200, { ok: true, campaign: c });
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
  }
}

function handleCampaignDelete(res, id) {
  const campaigns = readCampaigns();
  const gone = campaigns.find((c) => c.id === id);
  if (!gone) return sendJson(res, 404, { ok: false, error: 'Campaign not found' });
  writeJson(CAMPAIGNS_FILE, campaigns.filter((c) => c.id !== id));
  if (gone.prospectId) prospecting.unlinkCampaign(gone.prospectId, id);
  sendJson(res, 200, { ok: true });
}

// ---------- Stripe: payment links + recurring billing ----------
// Talks to Stripe's REST API directly (no SDK) so the server stays dependency-free.

function formEncode(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') formEncode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`);
  }
  return out.join('&');
}

async function stripe(method, endpoint, params) {
  if (!STRIPE_SECRET_KEY) throw new Error('Stripe is not configured on the server (set STRIPE_SECRET_KEY).');
  const res = await fetch(`${STRIPE_API_BASE}${endpoint}`, {
    method,
    headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params ? formEncode(params) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `Stripe request failed (${res.status})`);
  return data;
}

function addDaysISO(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const unixToISODate = (secs) => (secs ? new Date(secs * 1000).toISOString().slice(0, 10) : '');
const fmtLongDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
// Newer Stripe API versions moved these fields; accept both shapes.
const invoiceSubscriptionId = (inv) => (typeof inv.subscription === 'string' ? inv.subscription : inv.subscription?.id) || inv.parent?.subscription_details?.subscription || '';
const invoiceMetadata = (inv) => inv.subscription_details?.metadata || inv.parent?.subscription_details?.metadata || {};
const subscriptionPeriodEnd = (sub) => sub.current_period_end || sub.items?.data?.[0]?.current_period_end || 0;

function campaignLabels(c) {
  return {
    machine: ADS.machines.find((m) => m.id === c.machineId) || { name: c.machineId, city: '' },
    category: ADS.categories.find((x) => x.id === c.categoryId) || { label: c.categoryId },
  };
}

function paymentUrlFor(c) {
  const u = new URL(c.paymentUrl);
  u.searchParams.set('client_reference_id', c.id);
  if (c.email) u.searchParams.set('prefilled_email', c.email);
  return u.toString();
}

function paymentEmail(c, url) {
  const { machine, category } = campaignLabels(c);
  return {
    subject: `Your KWIGZ ad slot — ${category.label} at ${machine.name}`,
    body: [
      `Hi ${c.contactName || 'there'},`,
      '',
      `Your ${category.label} slot at ${machine.name}${machine.city ? ` (${machine.city})` : ''} is reserved. To lock it in, set up your monthly billing here:`,
      '',
      url,
      '',
      `- $${c.budget}/month, ${c.units} ${ADS.bannerSeconds}-second banner slot${c.units === 1 ? '' : 's'}, about ${Math.round(c.estPlays).toLocaleString('en-US')} scheduled plays per month`,
      `- First run ${fmtLongDate(c.start)} to ${fmtLongDate(c.end)}, then renews automatically each month. Cancel anytime by replying to this email.`,
      '- Your banner goes live ASAP once payment and creative approval are in.',
      '',
      'Thanks,',
      'KWIGZ',
    ].join('\n'),
  };
}

// One recurring Price + one single-use Payment Link per campaign. Payment Links don't
// expire (Checkout Sessions do after 24h), so the emailed link keeps working.
async function createPaymentLink(c) {
  const { machine, category } = campaignLabels(c);
  const price = await stripe('POST', '/prices', {
    currency: 'usd',
    unit_amount: Math.round(c.budget * 100),
    recurring: { interval: 'month' },
    product_data: { name: `KWIGZ ad slot — ${category.label} at ${machine.name}`, metadata: { campaignId: c.id } },
    metadata: { campaignId: c.id },
  });
  const link = await stripe('POST', '/payment_links', {
    managed_payments: { enabled: false },
    line_items: [{ price: price.id, quantity: 1 }],
    metadata: { campaignId: c.id, business: c.business },
    subscription_data: {
      description: `${ADS.bannerSeconds}s banner · ${machine.name}${machine.city ? `, ${machine.city}` : ''}`,
      metadata: { campaignId: c.id, business: c.business },
    },
    restrictions: { completed_sessions: { limit: 1 } },
    after_completion: { type: 'redirect', redirect: { url: `${SITE_URL}/payment-complete.html?session_id={CHECKOUT_SESSION_ID}` } },
  });
  return { price, link };
}

async function deactivatePaymentLink(c) {
  if (!c.stripePaymentLinkId) return;
  try { await stripe('POST', `/payment_links/${c.stripePaymentLinkId}`, { active: false }); } catch (err) { console.error('Unable to deactivate payment link', err.message); }
}

async function handlePaymentLink(res, id) {
  if (!STRIPE_SECRET_KEY) return sendJson(res, 503, { ok: false, error: 'Stripe is not configured on the server (set STRIPE_SECRET_KEY).' });
  const campaigns = readCampaigns();
  const c = campaigns.find((x) => x.id === id);
  if (!c) return sendJson(res, 404, { ok: false, error: 'Campaign not found' });
  if (!isValidEmail(c.email)) return sendJson(res, 400, { ok: false, error: "Add the advertiser's email to the campaign first." });
  if (c.paymentStatus === 'paid' && c.stripeSubscriptionId) return sendJson(res, 400, { ok: false, error: 'This campaign is already paid and billing is active.' });
  try {
    const stale = !c.paymentUrl || c.stripeMode !== STRIPE_MODE || c.paymentLinkBudget !== c.budget;
    if (stale) {
      if (c.paymentUrl) await deactivatePaymentLink(c);
      const { price, link } = await createPaymentLink(c);
      Object.assign(c, { stripePriceId: price.id, stripePaymentLinkId: link.id, paymentUrl: link.url, paymentLinkBudget: c.budget, stripeMode: STRIPE_MODE, updatedAt: new Date().toISOString() });
      writeJson(CAMPAIGNS_FILE, campaigns);
    }
    const url = paymentUrlFor(c);
    sendJson(res, 200, { ok: true, url, mode: STRIPE_MODE, email: paymentEmail(c, url), campaign: c });
  } catch (err) {
    sendJson(res, 502, { ok: false, error: err.message });
  }
}

async function stopBilling(c, { immediately = false } = {}) {
  if (!c.stripeSubscriptionId || ['canceled', 'incomplete_expired'].includes(c.subscriptionStatus)) return;
  if (!immediately && c.billingEndsAt) return;
  const sub = immediately
    ? await stripe('DELETE', `/subscriptions/${c.stripeSubscriptionId}`)
    : await stripe('POST', `/subscriptions/${c.stripeSubscriptionId}`, { cancel_at_period_end: true });
  c.subscriptionStatus = sub.status;
  c.billingEndsAt = sub.status === 'canceled' ? todayISO() : unixToISODate(subscriptionPeriodEnd(sub));
}

async function handleStopBilling(req, res, id) {
  try {
    const body = await readJsonBody(req).catch(() => ({}));
    const campaigns = readCampaigns();
    const c = campaigns.find((x) => x.id === id);
    if (!c) return sendJson(res, 404, { ok: false, error: 'Campaign not found' });
    if (!c.stripeSubscriptionId) return sendJson(res, 400, { ok: false, error: 'No Stripe subscription is attached to this campaign.' });
    await stopBilling(c, { immediately: body.immediately === true });
    c.updatedAt = new Date().toISOString();
    writeJson(CAMPAIGNS_FILE, campaigns);
    sendJson(res, 200, { ok: true, campaign: c });
  } catch (err) {
    sendJson(res, 502, { ok: false, error: err.message });
  }
}

function verifyStripeSignature(rawBody, header) {
  if (!STRIPE_WEBHOOK_SECRET) throw new Error('STRIPE_WEBHOOK_SECRET is not set');
  let timestamp = '';
  const signatures = [];
  for (const part of String(header || '').split(',')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't') timestamp = v; else if (k === 'v1') signatures.push(v);
  }
  if (!timestamp || !signatures.length) throw new Error('Malformed Stripe-Signature header');
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) throw new Error('Stripe signature timestamp is outside the 5-minute tolerance');
  const expected = crypto.createHmac('sha256', STRIPE_WEBHOOK_SECRET).update(`${timestamp}.`).update(rawBody).digest('hex');
  if (!signatures.some((s) => safeEqual(s, expected))) throw new Error('Stripe signature mismatch');
}

async function handleStripeWebhook(req, res) {
  let event;
  try {
    const raw = await readBody(req);
    verifyStripeSignature(raw, req.headers['stripe-signature']);
    event = JSON.parse(raw.toString('utf8'));
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: err.message });
  }
  const obj = event.data?.object || {};
  const campaigns = readCampaigns();
  const now = new Date().toISOString();
  const byId = (id) => (id ? campaigns.find((c) => c.id === id) : undefined);
  const bySubscription = (subId) => (subId ? campaigns.find((c) => c.stripeSubscriptionId === subId) : undefined);
  let c;

  switch (event.type) {
    case 'checkout.session.completed': {
      c = byId(obj.client_reference_id) || byId(obj.metadata?.campaignId) || (obj.payment_link && campaigns.find((x) => x.stripePaymentLinkId === obj.payment_link));
      if (!c) break;
      c.paymentStatus = 'paid';
      c.paidAt = c.paidAt || now;
      c.subscriptionStatus = 'active';
      if (obj.customer) c.stripeCustomerId = typeof obj.customer === 'string' ? obj.customer : obj.customer.id;
      if (obj.subscription) c.stripeSubscriptionId = typeof obj.subscription === 'string' ? obj.subscription : obj.subscription.id;
      if (!c.email && isValidEmail(obj.customer_details?.email)) c.email = obj.customer_details.email.toLowerCase();
      break;
    }
    case 'invoice.paid': {
      const subId = invoiceSubscriptionId(obj);
      c = bySubscription(subId) || byId(invoiceMetadata(obj).campaignId);
      if (!c || c.lastInvoiceId === obj.id) break;
      c.lastInvoiceId = obj.id;
      c.lastInvoiceAt = now;
      c.paymentStatus = 'paid';
      c.subscriptionStatus = 'active';
      if (subId) c.stripeSubscriptionId = subId;
      if (obj.billing_reason === 'subscription_cycle') {
        // Monthly renewal: keep the slot for another campaign period.
        const from = c.end >= todayISO() ? c.end : todayISO();
        c.end = addDaysISO(from, ADS.campaignDays);
        if (c.status === 'ended') c.status = 'active';
      }
      break;
    }
    case 'invoice.payment_failed': {
      c = bySubscription(invoiceSubscriptionId(obj)) || byId(invoiceMetadata(obj).campaignId);
      if (!c || c.paymentStatus === 'refunded') break;
      c.paymentStatus = 'past-due';
      c.subscriptionStatus = 'past_due';
      break;
    }
    case 'customer.subscription.updated': {
      c = bySubscription(obj.id) || byId(obj.metadata?.campaignId);
      if (!c) break;
      c.stripeSubscriptionId = obj.id;
      c.subscriptionStatus = obj.status;
      c.billingEndsAt = obj.cancel_at_period_end ? unixToISODate(subscriptionPeriodEnd(obj)) : (obj.cancel_at ? unixToISODate(obj.cancel_at) : '');
      break;
    }
    case 'customer.subscription.deleted': {
      c = bySubscription(obj.id) || byId(obj.metadata?.campaignId);
      if (!c) break;
      c.subscriptionStatus = 'canceled';
      c.billingEndsAt = '';
      if (c.paymentStatus !== 'paid' && ['pending', 'active'].includes(c.status)) c.status = 'cancelled';
      break;
    }
    default:
      break;
  }

  if (c) {
    c.updatedAt = now;
    writeJson(CAMPAIGNS_FILE, campaigns);
    console.log(`[stripe] ${event.type} → ${c.id} (${c.paymentStatus}, ${c.subscriptionStatus || 'no subscription'})`);
  } else {
    console.log(`[stripe] ${event.type} — no matching campaign`);
  }
  sendJson(res, 200, { received: true, campaign: c ? c.id : null });
}

// ---------- prospecting (Clay lead generation) ----------

const prospectingError = (res, err) => sendJson(res, err.status && err.status >= 400 && err.status < 600 ? 502 : 400, { ok: false, error: err.message });

async function handleProspectingRoute(req, res, p) {
  if (p === '/api/prospecting/status' && req.method === 'GET') return sendJson(res, 200, { ok: true, ...prospecting.status() });
  if (p === '/api/prospecting/credits' && req.method === 'GET') {
    if (!clay) return sendJson(res, 200, { ok: true, configured: false });
    try { const c = await clay.credits(); return sendJson(res, 200, { ok: true, configured: true, balance: c.balance, actionExecutionBalance: c.actionExecutionBalance }); } catch (err) { return prospectingError(res, err); }
  }
  if (p === '/api/prospecting/runs' && req.method === 'GET') return sendJson(res, 200, { ok: true, runs: prospecting.readRuns().slice().reverse() });
  if (p === '/api/prospecting/runs' && req.method === 'POST') {
    try { const run = prospecting.startRun(await readJsonBody(req)); return sendJson(res, 202, { ok: true, run }); } catch (err) { return prospectingError(res, err); }
  }
  if (p === '/api/prospecting/imports' && req.method === 'GET') return sendJson(res, 200, { ok: true, imports: prospecting.readImports().slice().reverse() });
  if (p === '/api/prospecting/imports' && req.method === 'POST') {
    try { const result = prospecting.importProspects(await readJsonBody(req)); return sendJson(res, 200, { ok: true, ...result }); } catch (err) { return prospectingError(res, err); }
  }
  const importMatch = p.match(/^\/api\/prospecting\/imports\/([^/]+)(?:\/(file))?$/);
  if (importMatch) {
    const id = decodeURIComponent(importMatch[1]);
    if (importMatch[2] === 'file' && req.method === 'GET') {
      const f = prospecting.importFile(id);
      if (!f) { res.writeHead(404); return res.end('No file'); }
      return sendFile(res, f.file, { 'Cache-Control': 'private, no-store', 'Content-Type': f.type, 'Content-Disposition': `inline; filename="${f.filename.replace(/"/g, '')}"` });
    }
    if (!importMatch[2] && req.method === 'DELETE') return prospecting.deleteImport(id) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { ok: false, error: 'Import not found' });
  }
  const runMatch = p.match(/^\/api\/prospecting\/runs\/([^/]+)$/);
  if (runMatch && req.method === 'GET') {
    const run = prospecting.readRuns().find((r) => r.id === runMatch[1]);
    return run ? sendJson(res, 200, { ok: true, run }) : sendJson(res, 404, { ok: false, error: 'Run not found' });
  }
  if (p === '/api/prospects' && req.method === 'GET') {
    const prospects = prospecting.readProspects().map((x) => ({ ...x, previewUrl: x.previewToken ? prospecting.previewUrl(x) : '', mockup: prospecting.mockupSpec(x) }));
    return sendJson(res, 200, { ok: true, count: prospects.length, prospects });
  }
  if (p === '/api/prospects' && req.method === 'POST') {
    try {
      const prospect = prospecting.addProspect(await readJsonBody(req));
      return sendJson(res, 201, { ok: true, prospect: { ...prospect, previewUrl: prospect.previewToken ? prospecting.previewUrl(prospect) : '', mockup: prospecting.mockupSpec(prospect) } });
    } catch (err) { return prospectingError(res, err); }
  }
  if (p === '/api/prospects/generate' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map((id) => clean(id, 60)) : undefined;
      const generated = prospecting.generateDrafts({ ids, categoryId: body.categoryId ? clean(body.categoryId, 40) : undefined, status: body.status === undefined ? 'new' : (body.status || '') });
      return sendJson(res, 200, { ok: true, count: generated.length, ids: generated.map((x) => x.id) });
    } catch (err) { return prospectingError(res, err); }
  }
  const prospectMatch = p.match(/^\/api\/prospects\/([^/]+)(?:\/(outreach|find-mobile|website-lookup|logo|art)(?:\/([a-z0-9-]+))?)?$/);
  if (!prospectMatch) return false;
  const id = decodeURIComponent(prospectMatch[1]);
  const action = prospectMatch[2];
  const variantId = prospectMatch[3];
  try {
    if (action === 'website-lookup' && req.method === 'POST') {
      const prospect = prospecting.readProspects().find((item) => item.id === id);
      if (!prospect) return sendJson(res, 404, { ok: false, error: 'Prospect not found' });
      const { field } = await readJsonBody(req);
      const result = await lookupWebsite(prospect.website, field);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (!action && req.method === 'PATCH') {
      const updated = prospecting.patchProspect(id, await readJsonBody(req));
      return updated ? sendJson(res, 200, { ok: true, prospect: { ...updated, mockup: prospecting.mockupSpec(updated) } }) : sendJson(res, 404, { ok: false, error: 'Prospect not found' });
    }
    if (!action && req.method === 'DELETE') return prospecting.deleteProspect(id) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { ok: false, error: 'Prospect not found' });
    if (action === 'outreach' && req.method === 'POST') {
      const updated = prospecting.logOutreach(id, await readJsonBody(req));
      return updated ? sendJson(res, 200, { ok: true, prospect: updated }) : sendJson(res, 404, { ok: false, error: 'Prospect not found' });
    }
    if (action === 'outreach' && req.method === 'DELETE') {
      const channel = clean(new URL(req.url, 'http://localhost').searchParams.get('channel'), 20);
      const updated = prospecting.unlogOutreach(id, channel);
      return updated ? sendJson(res, 200, { ok: true, prospect: updated }) : sendJson(res, 404, { ok: false, error: 'Prospect not found' });
    }
    if (action === 'find-mobile' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await prospecting.findMobile(id, body.contact);
      return result ? sendJson(res, 200, { ok: true, ...result }) : sendJson(res, 404, { ok: false, error: 'Prospect not found' });
    }
    if (action === 'logo' && req.method === 'GET') {
      const logo = await prospecting.logoFor(prospecting.readProspects().find((x) => x.id === id));
      if (!logo) { res.writeHead(404); return res.end('No logo'); }
      return sendFile(res, logo.file, { 'Cache-Control': 'private, max-age=86400' });
    }
    if (action === 'art' && !variantId && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await prospecting.generateArt(id, { count: body.count, direction: body.direction, prompt: body.prompt, select: body.select });
      return result ? sendJson(res, 200, { ok: true, ...result }) : sendJson(res, 404, { ok: false, error: 'Prospect not found' });
    }
    if (action === 'art' && variantId === 'prompt' && req.method === 'GET') {
      const prospect = prospecting.readProspects().find((x) => x.id === id);
      return prospect ? sendJson(res, 200, { ok: true, prompt: prospecting.artPrompt(prospect) }) : sendJson(res, 404, { ok: false, error: 'Prospect not found' });
    }
    if (action === 'art' && variantId && req.method === 'GET') {
      const art = prospecting.artFile(prospecting.readProspects().find((x) => x.id === id), variantId);
      if (!art) { res.writeHead(404); return res.end('No art'); }
      return sendFile(res, art.file, { 'Cache-Control': 'private, max-age=86400' });
    }
    if (action === 'art' && variantId && req.method === 'DELETE') {
      const updated = prospecting.deleteArt(id, variantId);
      return updated ? sendJson(res, 200, { ok: true, prospect: updated }) : sendJson(res, 404, { ok: false, error: 'Art not found' });
    }
  } catch (err) { return prospectingError(res, err); }
  return false;
}

// Public mockup page linked from outreach emails: shows the business's ad on the machine.
async function handlePreview(req, res, token, sub) {
  if (sub === undefined) return sendFile(res, path.join(__dirname, 'preview.html'), { 'Cache-Control': 'no-store' });
  const found = prospecting.previewByToken(token);
  if (!found) return sendJson(res, 404, { ok: false, error: 'This preview link is no longer available.' });
  if (sub === 'json') return sendJson(res, 200, { ok: true, mockup: found.spec, logoUrl: found.prospect.logoUrl ? `/api/preview/${token}/logo` : '', artUrl: found.spec.art ? `/api/preview/${token}/art` : '' });
  if (sub === 'logo') {
    const logo = await prospecting.logoFor(found.prospect);
    if (!logo) { res.writeHead(404); return res.end('No logo'); }
    return sendFile(res, logo.file, { 'Cache-Control': 'public, max-age=86400' });
  }
  if (sub === 'art') {
    const art = prospecting.artFile(found.prospect);
    if (!art) { res.writeHead(404); return res.end('No art'); }
    return sendFile(res, art.file, { 'Cache-Control': 'public, max-age=3600' });
  }
  return sendJson(res, 404, { ok: false, error: 'Not found' });
}

function serveStatic(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let pathname = decodeURIComponent(url.pathname);
  if (pathname.endsWith('/')) pathname += 'index.html';
  if (/^\/(advertiser|business)(\.html)?$/.test(pathname)) pathname = '/index.html';

  const filename = pathname.slice(1);
  if (!PUBLIC_FILES.has(filename)) {
    res.writeHead(404); return res.end('Not found');
  }
  sendFile(res, path.join(ROOT, filename));
}

// ---------- router ----------

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (p.startsWith('/api/')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  }

  // --- public ---
  if (p === '/healthz') return sendJson(res, 200, { ok: true, uptime: process.uptime() });
  if (p.startsWith('/go/')) return handleQrRedirect(req, res, p.slice(4));
  if (p === '/api/leads' && req.method === 'POST') return handleLeadPost(req, res).catch((e) => sendJson(res, 500, { ok: false, error: e.message }));
  if (p === '/api/availability' && req.method === 'GET') return sendJson(res, 200, { ok: true, machines: availability() });
  if (p === '/api/stripe/webhook' && req.method === 'POST') return handleStripeWebhook(req, res);
  const previewMatch = p.match(/^\/preview\/([a-f0-9]{24})\/?$/);
  if (previewMatch && req.method === 'GET') return handlePreview(req, res, previewMatch[1]);
  const previewApiMatch = p.match(/^\/api\/preview\/([a-f0-9]{24})(?:\/(logo|art))?$/);
  if (previewApiMatch && req.method === 'GET') return handlePreview(req, res, previewApiMatch[1], previewApiMatch[2] || 'json');

  // --- admin ---
  if (p === '/admin' || p === '/admin/' || p === '/admin.html') {
    return sendFile(res, path.join(__dirname, 'admin.html'), { 'Cache-Control': 'no-store' });
  }
  if (p === '/api/admin/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const now = Date.now();
    for (const [key, attempt] of loginAttempts) {
      if (now - attempt.since > 15 * 60 * 1000) loginAttempts.delete(key);
    }
    const attempt = loginAttempts.get(ip) || { since: now, count: 0 };
    if (attempt.count >= 10) {
      res.setHeader('Retry-After', '900');
      return sendJson(res, 429, { ok: false, error: 'Too many login attempts. Try again in 15 minutes.' });
    }
    if (!ADMIN_PASSWORD) return sendJson(res, 200, { ok: isLoopback(req), mode: 'localhost' });
    try {
      const { password } = await readJsonBody(req);
      const ok = safeEqual(password || '', ADMIN_PASSWORD);
      if (ok) loginAttempts.delete(ip);
      else {
        attempt.count++;
        loginAttempts.set(ip, attempt);
      }
      return sendJson(res, ok ? 200 : 401, { ok });
    } catch (err) { return sendJson(res, 400, { ok: false, error: err.message }); }
  }

  if (p.startsWith('/api/') || p.startsWith('/api/uploads/')) {
    if (!isAdmin(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' });

    if (p.startsWith('/api/qr/')) return handleQr(req, res, p);

    if (p === '/api/leads' && req.method === 'GET') {
      const leads = readLeads();
      return sendJson(res, 200, { ok: true, count: leads.length, leads });
    }
    if (p === '/api/leads.csv' && req.method === 'GET') {
      return sendFile(res, CSV_FILE, { 'Content-Disposition': `attachment; filename="kwigz-leads-${todayISO()}.csv"`, 'Cache-Control': 'no-store' });
    }
    if (p === '/api/locations.csv' && req.method === 'GET') {
      const all = prospecting.readProspects().filter((x) => x.leadType === 'location');
      const cols = ['Business', 'Venue Type', 'Address', 'City', 'State', 'Phone', 'Website', 'Contact Name', 'Contact Title', 'Contact Email', 'Contact Mobile', 'Status', 'Score', 'Next Follow-up', 'Last Touch Date', 'Last Touch Channel', 'Touches Count', 'Rating', 'Reviews', 'Notes'];
      const csv = [cols, ...all.map((loc) => {
        const c = loc.contacts?.[0] || {};
        const lastTouch = loc.outreach?.length ? loc.outreach[loc.outreach.length - 1] : null;
        return [
          loc.business, loc.venueType || loc.categoryId || '', loc.address || '', loc.city || '', loc.state || '',
          loc.phone || '', loc.website || '', c.name || '', c.title || '', c.email || '', c.mobile || '',
          loc.status || 'new', loc.score ?? '', loc.nextFollowUpAt || '', lastTouch?.at || '', lastTouch?.channel || '', (loc.outreach || []).length,
          loc.rating ?? '', loc.reviews ?? '', loc.notes || loc.description || '',
        ];
      })].map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="kwigz-machine-locations-${todayISO()}.csv"`,
        'Cache-Control': 'no-store',
      });
      return res.end(csv);
    }
    const leadMatch = p.match(/^\/api\/leads\/([^/]+)$/);
    if (leadMatch && req.method === 'PATCH') return handleLeadPatch(req, res, decodeURIComponent(leadMatch[1]));

    if (p === '/api/campaigns' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, campaigns: readCampaigns(), stripe: { enabled: Boolean(STRIPE_SECRET_KEY), mode: STRIPE_MODE, webhook: Boolean(STRIPE_WEBHOOK_SECRET) } });
    }
    if (p === '/api/campaigns' && req.method === 'POST') return handleCampaignPost(req, res);
    if (p === '/api/machines' && req.method === 'GET') return sendJson(res, 200, { ok: true, machines: readJson(MACHINES_FILE, []) });
    if (p === '/api/machines' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim().slice(0, 80);
      if (!name) return sendJson(res, 400, { ok: false, error: 'Machine name is required' });
      const hours = Math.min(24, Math.max(1, Number(body.adHoursPerDay) || 14));
      let id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'machine';
      while (ADS.machines.some((x) => x.id === id)) id += '-2';
      let coordinates;
      try { coordinates = readCoordinates(body.lat, body.lng); } catch (err) { return sendJson(res, 400, { ok: false, error: err.message }); }
      const machine = { id, name, city: String(body.city || '').trim().slice(0, 80), venueType: String(body.venueType || '').trim().slice(0, 60), address: String(body.address || '').trim().slice(0, 160), ...coordinates, adHoursPerDay: hours };
      writeJson(MACHINES_FILE, [...readJson(MACHINES_FILE, []), machine]);
      ADS.machines.push({ ...machine, takenCategories: [], custom: true });
      return sendJson(res, 200, { ok: true, machine });
    }
    const machineMatch = p.match(/^\/api\/machines\/([^/]+)$/);
    if (machineMatch && req.method === 'PATCH') {
      const machine = ADS.machines.find((m) => m.id === decodeURIComponent(machineMatch[1]));
      if (!machine) return sendJson(res, 404, { ok: false, error: 'Machine not found' });
      const body = await readJsonBody(req);
      if (typeof body.address !== 'string') return sendJson(res, 400, { ok: false, error: 'Machine address is required (or use an empty string)' });
      if (body.lat === undefined || body.lng === undefined) return sendJson(res, 400, { ok: false, error: 'Enter both latitude and longitude' });
      let coordinates;
      try { coordinates = readCoordinates(body.lat, body.lng); } catch (err) { return sendJson(res, 400, { ok: false, error: err.message }); }
      const updated = { ...machine, address: body.address.trim().slice(0, 160), ...coordinates };
      const records = readJson(MACHINES_FILE, []);
      const index = records.findIndex((m) => m.id === machine.id);
      if (index < 0) records.push(updated); else records[index] = updated;
      writeJson(MACHINES_FILE, records);
      Object.assign(machine, updated);
      prospecting.refreshMachineDistances(machine);
      return sendJson(res, 200, { ok: true, machine });
    }
    if (p === '/api/scripts' && req.method === 'GET') return sendJson(res, 200, { ok: true, scripts: readJson(SCRIPTS_FILE, []) });
    if (p === '/api/scripts' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const script = readScriptBody(body);
      if (!script.name || !script.body) return sendJson(res, 400, { ok: false, error: 'A script needs a name and text' });
      const scripts = readJson(SCRIPTS_FILE, []);
      if (scripts.length >= 200) return sendJson(res, 400, { ok: false, error: 'Script limit reached' });
      const saved = { id: newId('S'), ...script, createdAt: new Date().toISOString() };
      writeJson(SCRIPTS_FILE, [...scripts, saved]);
      return sendJson(res, 200, { ok: true, script: saved });
    }
    const scriptMatch = p.match(/^\/api\/scripts\/([^/]+)$/);
    if (scriptMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const scripts = readJson(SCRIPTS_FILE, []);
      const i = scripts.findIndex((x) => x.id === decodeURIComponent(scriptMatch[1]));
      if (i === -1) return sendJson(res, 404, { ok: false, error: 'Script not found' });
      if (req.method === 'DELETE') { scripts.splice(i, 1); writeJson(SCRIPTS_FILE, scripts); return sendJson(res, 200, { ok: true }); }
      const script = readScriptBody(await readJsonBody(req));
      if (!script.name || !script.body) return sendJson(res, 400, { ok: false, error: 'A script needs a name and text' });
      scripts[i] = { ...scripts[i], ...script, updatedAt: new Date().toISOString() };
      writeJson(SCRIPTS_FILE, scripts);
      return sendJson(res, 200, { ok: true, script: scripts[i] });
    }
    const campMatch = p.match(/^\/api\/campaigns\/([^/]+)$/);
    if (campMatch && req.method === 'PATCH') return handleCampaignPatch(req, res, campMatch[1]);
    if (campMatch && req.method === 'DELETE') return handleCampaignDelete(res, campMatch[1]);
    const campActionMatch = p.match(/^\/api\/campaigns\/([^/]+)\/(payment-link|stop-billing)$/);
    if (campActionMatch && req.method === 'POST') {
      return campActionMatch[2] === 'payment-link' ? handlePaymentLink(res, campActionMatch[1]) : handleStopBilling(req, res, campActionMatch[1]);
    }

    if (p.startsWith('/api/uploads/')) return sendFile(res, path.join(UPLOADS_DIR, path.basename(p)), { 'Cache-Control': 'no-store' });

    if (p.startsWith('/api/prospect')) {
      const handled = await handleProspectingRoute(req, res, p);
      if (handled !== false) return handled;
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end('Method not allowed'); }
  serveStatic(req, res);
}

const server = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  route(req, res).catch(err => {
    console.error('Request failed', err);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Unable to complete the request. Please try again.' });
    else res.destroy();
  });
});

server.listen(PORT, () => {
  const port = server.address().port;
  console.log(`KWIGZ site + lead collector running at http://localhost:${port}`);
  console.log(`Admin dashboard: http://localhost:${port}/admin ${ADMIN_PASSWORD ? '(password protected)' : '(no ADMIN_PASSWORD set — localhost only)'}`);
  console.log(`Data directory: ${DATA_DIR}`);
  console.log(`Stripe: ${STRIPE_SECRET_KEY ? `${STRIPE_MODE} mode${STRIPE_WEBHOOK_SECRET ? '' : ' (no STRIPE_WEBHOOK_SECRET — payments will not auto-confirm)'}` : 'not configured'}`);
  console.log(`Clay lead generation: ${clay ? 'enabled' : 'not configured (set CLAY_API_KEY)'}`);
  console.log(`OpenAI banner art: ${imageClient ? `enabled (${imageClient.model})` : 'not configured (set OPENAI_API_KEY)'}`);
});
