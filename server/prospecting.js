// Lead generation ("Generate leads") for the admin dashboard.
//
// Step 1 — POST /api/prospecting/runs: Clay company search → Clay "Enrich Company"
//          (address, lat/lng, logo, specialties) → distance filter from the machine →
//          score → Clay people search for decision-makers → Clay "Work Email" →
//          business phone scraped from the company website. Saved as prospects.
// Step 2 — POST /api/prospects/generate: writes the email / text / LinkedIn drafts and
//          creates the public mockup preview link for each prospect.
//          POST /api/prospects/:id/art (optional): Gemini paints banner background art from
//          the lead's category + logo; the real logo/phone/name are drawn on top client-side.
// Then the admin "sends" by copying the draft (mailto:/sms:/LinkedIn), logs the touch,
// and the prospect shows up again in "Needs attention" when the follow-up is due.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const templates = require('./outreach-templates');

const PROSPECT_STATUSES = ['new', 'drafted', 'contacted', 'replied', 'won', 'lost', 'skipped'];
const OUTREACH_CHANNELS = ['email', 'sms', 'linkedin', 'instagram', 'facebook', 'tiktok', 'call', 'visit', 'other'];
const LEAD_OUTCOMES = ['calledNoAnswer', 'leftVoicemail', 'leftMessage', 'dmNoAnswer', 'maybe'];
const RUN_ACTIVE = ['queued', 'searching', 'enriching', 'contacts', 'emails', 'phones'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowISO = () => new Date().toISOString();
const clean = (v, max = 500) => (v == null ? '' : String(v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max));
const q = (s) => `"${String(s).replace(/"/g, '')}"`;
const list = (arr) => `(${arr.map(q).join(', ')})`;

function haversineMiles(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 3958.8;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function readCoordinates(lat, lng) {
  const empty = (v) => v == null || (typeof v === 'string' && !v.trim());
  if (empty(lat) && empty(lng)) return { lat: null, lng: null };
  const valid = (v, limit) => (typeof v === 'number' || typeof v === 'string') && !empty(v) && Number.isFinite(Number(v)) && Math.abs(Number(v)) <= limit;
  if (!valid(lat, 90) || !valid(lng, 180)) throw new Error('Enter both a valid latitude (-90 to 90) and longitude (-180 to 180), or leave both blank');
  return { lat: Number(lat), lng: Number(lng) };
}

function normalizeDomain(v) {
  let d = clean(v, 200).toLowerCase();
  if (!d) return '';
  try { if (/^https?:\/\//.test(d)) d = new URL(d).hostname; } catch { /* keep as-is */ }
  return d.replace(/^www\./, '').replace(/\/.*$/, '');
}

const firstNameOf = (full) => clean(full, 120).split(/\s+/)[0] || '';

// ---------- phone extraction ----------

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  const d = digits.length === 11 && digits[0] === '1' ? digits.slice(1) : digits;
  if (d.length !== 10 || /^[01]/.test(d) || /^[01]/.test(d.slice(3))) return null;
  if (/^(\d)\1{9}$/.test(d)) return null;
  return { e164: `+1${d}`, display: `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` };
}

function extractPhone(html) {
  const text = String(html || '');
  const counts = new Map();
  const bump = (p, weight) => { if (p) counts.set(p.e164, { ...p, n: (counts.get(p.e164)?.n || 0) + weight }); };
  for (const m of text.matchAll(/href=["']\s*(?:tel|sms|callto):([^"']+)["']/gi)) bump(normalizePhone(decodeURIComponent(m[1])), 5);
  for (const m of text.matchAll(/"telephone"\s*:\s*"([^"]+)"/gi)) bump(normalizePhone(m[1]), 5);
  const body = text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ');
  for (const m of body.matchAll(/(?:\+?1[\s.-]?)?\(?\b([2-9]\d{2})\)?[\s.-]?([2-9]\d{2})[\s.-]?(\d{4})\b/g)) bump(normalizePhone(m[0]), 1);
  const best = [...counts.values()].sort((a, b) => b.n - a.n)[0];
  return best ? { e164: best.e164, display: best.display } : null;
}

async function fetchText(url, { timeoutMs = 7000, maxBytes = 600 * 1024, fetchImpl = fetch } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KWIGZ-Admin/1.0; +https://kwigz.com)', Accept: 'text/html,*/*' } });
    if (!res.ok) return '';
    const reader = res.body?.getReader?.();
    if (!reader) return (await res.text()).slice(0, maxBytes);
    const chunks = []; let size = 0;
    while (size < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); size += value.length;
    }
    reader.cancel().catch(() => {});
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function findWebsitePhone(website, opts) {
  if (!website) return null;
  const base = /^https?:\/\//i.test(website) ? website : `https://${website}`;
  let home;
  try { home = new URL(base); } catch { return null; }
  if (!['http:', 'https:'].includes(home.protocol)) return null;
  const pages = [home.href, new URL('/contact', home).href, new URL('/contact-us', home).href];
  for (const url of pages) {
    const phone = extractPhone(await fetchText(url, opts));
    if (phone) return { ...phone, source: url };
  }
  return null;
}

// ---------- module ----------

// Extra emails / phone numbers on a business (beyond the primary + per-contact ones): [{ value, label }].
const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function normalizeAltEmails(list, max = 12) {
  const seen = new Set(); const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const value = clean(typeof item === 'string' ? item : item?.value, 254).toLowerCase();
    if (!EMAIL_OK.test(value) || seen.has(value)) continue;
    seen.add(value); out.push({ value, label: clean(typeof item === 'string' ? '' : item?.label, 60) });
    if (out.length >= max) break;
  }
  return out;
}
function normalizeAltPhones(list, max = 12) {
  const seen = new Set(); const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const raw = clean(typeof item === 'string' ? item : item?.value, 40);
    if (!raw) continue;
    const ph = normalizePhone(raw);
    const key = ph ? ph.e164 : raw.replace(/\D/g, '');
    if (!key || seen.has(key)) continue;
    seen.add(key); out.push({ value: ph ? ph.display : raw, e164: ph ? ph.e164 : '', label: clean(typeof item === 'string' ? '' : item?.label, 60) });
    if (out.length >= max) break;
  }
  return out;
}

function createProspecting({ dataDir, ads, config, clay, gemini = null, siteUrl, log = console.log, fetchImpl = fetch }) {
  const PROSPECTS_FILE = path.join(dataDir, 'prospects.json');
  const RUNS_FILE = path.join(dataDir, 'prospect-runs.json');
  const EXCLUDED_FILE = path.join(dataDir, 'prospect-excluded.json'); // enriched once, ruled out (e.g. outside radius) — never pay for them again
  const LOGO_DIR = path.join(dataDir, 'logos');
  const ART_DIR = path.join(dataDir, 'art'); // Gemini banner backgrounds, <variantId>.png
  const IMPORTS_FILE = path.join(dataDir, 'prospect-imports.json'); // manual list imports (Google Maps etc.)
  const IMPORT_DIR = path.join(dataDir, 'imports'); // the raw files as uploaded, <importId>.<ext>
  fs.mkdirSync(LOGO_DIR, { recursive: true });
  fs.mkdirSync(ART_DIR, { recursive: true });
  fs.mkdirSync(IMPORT_DIR, { recursive: true });

  const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { if (err.code === 'ENOENT') return fallback; throw err; } };
  const writeJson = (file, data) => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2)); fs.renameSync(`${file}.tmp`, file); };
  const readProspects = () => readJson(PROSPECTS_FILE, []);
  const writeProspects = (list) => writeJson(PROSPECTS_FILE, list);
  const readRuns = () => readJson(RUNS_FILE, []);
  const readExcluded = () => readJson(EXCLUDED_FILE, {});
  const readImports = () => readJson(IMPORTS_FILE, []);
  const writeImports = (list) => writeJson(IMPORTS_FILE, list);
  const writeRuns = (runs) => writeJson(RUNS_FILE, runs.slice(-50));
  const newId = (prefix) => `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

  // A server restart kills any in-flight run; don't leave it looking alive.
  {
    const runs = readRuns();
    let changed = false;
    for (const r of runs) if (RUN_ACTIVE.includes(r.status)) { r.status = 'failed'; r.error = 'Server restarted during the run'; r.finishedAt = nowISO(); changed = true; }
    if (changed) writeRuns(runs);
  }
  let activeRunId = null;

  const machineById = (id) => ads.machines.find((m) => m.id === id);
  const categoryById = (id) => ads.categories.find((c) => c.id === id);
  const catConfig = (id) => config.categories[id];
  const metroFor = (machineId) => config.metros[machineId] || config.defaultMetro;
  const price = () => ads.slider.min;
  const playsFor = (machine, units = ads.budgets[0]?.units || 1) => Math.round(machine.adHoursPerDay * 3600 * ads.campaignDays * units / (ads.bannerSeconds * ads.maxUnits));

  function refreshMachineDistances(machine) {
    const prospects = readProspects();
    let changed = false;
    for (const p of prospects) {
      if (p.machineId !== machine.id) continue;
      p.distanceMiles = [machine.lat, machine.lng, p.lat, p.lng].every(Number.isFinite)
        ? Math.round(haversineMiles(machine.lat, machine.lng, p.lat, p.lng) * 10) / 10 : null;
      changed = true;
    }
    if (changed) writeProspects(prospects);
  }

  function status() {
    const prospects = readProspects();
    const runs = readRuns();
    return {
      clay: { configured: Boolean(clay) },
      gemini: { configured: Boolean(gemini), model: gemini ? gemini.model : '', maxVariants: config.art.maxVariants },
      defaults: { limit: config.defaults.limit, maxLimit: config.defaults.maxLimit, radiusMiles: config.defaults.radiusMiles, followUpDays: config.defaults.followUpDays, contactsPerCompany: config.defaults.contactsPerCompany },
      creditEstimates: config.creditEstimates,
      sender: config.sender,
      categories: ads.categories.map((c) => ({ id: c.id, label: c.label, configured: Boolean(catConfig(c.id)?.industries?.length || catConfig(c.id)?.keywords?.length), prospects: prospects.filter((p) => p.categoryId === c.id).length })),
      machines: ads.machines.map((m) => ({ id: m.id, name: m.name, city: m.city, geo: Number.isFinite(m.lat) && Number.isFinite(m.lng) })),
      activeRun: runs.find((r) => r.id === activeRunId) || null,
      recentRuns: runs.slice(-10).reverse(),
      imports: readImports().slice(-30).reverse(),
      importFields: IMPORT_FIELDS,
    };
  }

  // ---------- queries ----------

  function companyQuery({ categoryId, machineId, max }) {
    const cat = catConfig(categoryId) || config.categories.other;
    const metro = metroFor(machineId);
    const where = [`locations.any(is_headquarters = true and city in ${list(metro.cities)} and state_or_province = ${q(metro.state)})`];
    if (cat.industries?.length) where.push(`industry in ${list(cat.industries)}`);
    if (cat.keywords?.length) where.push(`description contains ${list(cat.keywords)}`);
    if (cat.sizes?.length) where.push(`company_size in ${list(cat.sizes)}`);
    return `select from companies where ${where.join(' and ')} limit ${max}`;
  }

  function peopleQuery(domain, categoryId, limit) {
    const titles = catConfig(categoryId)?.titles || config.defaultTitles;
    return `select from people where experiences.any(is_current = true and company.domain = ${q(domain)} and job_title is_similar_to ${list(titles)}) limit ${limit}`;
  }

  // Lower is better: position in the title priority list, with a boost when the title
  // itself mentions the category (e.g. "Managing Attorney, DUI Division").
  function rankTitle(title, categoryId) {
    const titles = catConfig(categoryId)?.titles || config.defaultTitles;
    const t = clean(title, 200).toLowerCase();
    const idx = titles.findIndex((x) => t.includes(x.toLowerCase()));
    const keywords = catConfig(categoryId)?.keywords || [];
    const boost = keywords.some((k) => t.includes(k.toLowerCase())) ? 1.5 : 0;
    return (idx === -1 ? titles.length : idx) - boost;
  }

  // ---------- normalization + scoring ----------

  function fromEnrich(result) {
    const e = result?.['Enrich Company'] || result || {};
    const loc = (e.locations || []).find((l) => l.is_primary) || (e.locations || [])[0] || {};
    const inferred = loc.inferred_location || {};
    const lat = Number(inferred.latitude), lng = Number(inferred.longitude);
    return {
      website: clean(e.website, 300),
      linkedinUrl: clean(e.url, 300),
      industry: clean(e.industry, 120),
      size: clean(e.size, 40).replace(/ employees$/, ''),
      employeeCount: Number(e.employee_count) || null,
      revenue: clean(e.annual_revenue, 40),
      founded: Number(e.founded) || null,
      description: clean(e.description, 600),
      specialties: Array.isArray(e.specialties) ? e.specialties.map((s) => clean(s, 80)).filter(Boolean).slice(0, 25) : [],
      logoUrl: /^https?:\/\//.test(e.logo_url || '') ? clean(e.logo_url, 400) : '',
      address: clean(loc.address || inferred.formatted_address, 200),
      city: clean(inferred.locality || (e.locality || '').split(',')[0], 80),
      state: clean(inferred.admin_district, 60),
      postalCode: clean(inferred.postal_code, 12),
      lat: Number.isFinite(lat) ? lat : null,
      lng: Number.isFinite(lng) ? lng : null,
    };
  }

  function score(p, categoryId, radiusMiles) {
    const cat = catConfig(categoryId) || config.categories.other;
    const notes = [];
    let s = 0;
    if (p.distanceMiles == null) { s += 10; notes.push('location unknown'); } else { const d = Math.max(0, 40 * (1 - p.distanceMiles / radiusMiles)); s += d; notes.push(`${p.distanceMiles} mi away`); }
    const sizePts = { 1: 15, '2-10': 25, '11-50': 22, '51-200': 12 }[p.size] ?? 4;
    s += sizePts; if (sizePts >= 22) notes.push('local-sized business');
    const hay = `${p.specialties.join(' ')} ${p.description}`.toLowerCase();
    const hits = (cat.keywords || []).filter((k) => hay.includes(k.toLowerCase()));
    s += Math.min(20, hits.length * 5); if (hits.length) notes.push(`mentions ${hits.slice(0, 3).join(', ')}`);
    if (p.website) s += 5;
    if (p.logoUrl) s += 3;
    s += { '0-500K': 2, '500K-1M': 7, '1M-5M': 8, '5M-10M': 7 }[p.revenue] ?? 4;
    if (cat.industries?.length && p.industry && !cat.industries.includes(p.industry)) { s -= 10; notes.push(`industry: ${p.industry}`); }
    return { score: Math.round(s), scoreNotes: notes };
  }

  function scoreLocation(p) {
    let s = 50;
    const notes = [];
    if (p.phone) { s += 15; notes.push('has phone'); }
    if (p.website) { s += 10; notes.push('has website'); }
    if (p.address) { s += 10; notes.push('has address'); }
    if (p.contacts?.length) { s += 15; notes.push('has contact'); }
    if (p.rating && p.rating >= 4.0) { s += 10; notes.push(`${p.rating}★ rating`); }
    return { score: Math.min(100, Math.round(s)), scoreNotes: notes };
  }

  function pickSpecialty(p) {
    const cat = catConfig(p.categoryId) || config.categories.other;
    const kws = (cat.keywords || []).map((k) => k.toLowerCase());
    const specialties = p.specialties || [];
    return specialties.find((s) => kws.some((k) => s.toLowerCase().includes(k))) || (p.source === 'import' ? '' : specialties[0]) || '';
  }

  // ---------- the run ----------

  function startRun(input) {
    if (!clay) throw new Error('Clay is not configured on the server (set CLAY_API_KEY).');
    const machine = machineById(clean(input.machineId, 80));
    if (!machine) throw new Error('Unknown machine');
    const category = categoryById(clean(input.categoryId, 40));
    if (!category) throw new Error('Unknown category');
    if (!catConfig(category.id)) throw new Error(`No search settings for "${category.label}" yet — add it to server/prospecting-config.js`);
    const limit = Math.max(1, Math.min(config.defaults.maxLimit, Math.round(Number(input.limit) || config.defaults.limit)));
    const radiusMiles = Math.max(1, Math.min(100, Number(input.radiusMiles) || config.defaults.radiusMiles));
    const runs = readRuns();
    if (activeRunId && runs.some((r) => r.id === activeRunId && RUN_ACTIVE.includes(r.status))) throw new Error('A lead search is already running — wait for it to finish.');
    const run = {
      id: newId('R'), categoryId: category.id, machineId: machine.id, limit, radiusMiles,
      findEmails: input.findEmails !== false, findPhones: input.findPhones !== false,
      status: 'queued', step: 'Starting…', progress: { done: 0, total: 0 },
      counts: { candidates: 0, enriched: 0, inRadius: 0, saved: 0, contacts: 0, emailsFound: 0, phonesFound: 0 },
      creditsUsed: 0, error: '', startedAt: nowISO(), finishedAt: '', prospectIds: [],
    };
    runs.push(run); writeRuns(runs);
    activeRunId = run.id;
    executeRun(run.id).catch((err) => log('[prospecting] run crashed', err));
    return run;
  }

  function updateRun(id, patch) {
    const runs = readRuns();
    const r = runs.find((x) => x.id === id);
    if (!r) return null;
    Object.assign(r, typeof patch === 'function' ? patch(r) : patch);
    writeRuns(runs);
    return r;
  }

  async function executeRun(runId) {
    let run = readRuns().find((r) => r.id === runId);
    const machine = machineById(run.machineId);
    const hasGeo = Number.isFinite(machine.lat) && Number.isFinite(machine.lng);
    const credits = (key, n) => { run = updateRun(runId, (r) => ({ creditsUsed: Math.round((r.creditsUsed + (config.creditEstimates[key] || 0) * n) * 10) / 10 })); };
    try {
      // 1. Search (free)
      run = updateRun(runId, { status: 'searching', step: 'Searching Clay for businesses…' });
      const existing = readProspects();
      const excluded = readExcluded();
      const known = new Set([...existing.map((p) => p.domain).filter(Boolean), ...Object.keys(excluded)]);
      const max = Math.min(config.defaults.maxCandidates, run.limit * config.defaults.candidateMultiplier + known.size);
      const found = await clay.searchAll(companyQuery({ categoryId: run.categoryId, machineId: run.machineId, max }), { max });
      const seen = new Set();
      const candidates = [];
      for (const c of found) {
        const domain = normalizeDomain(c.domain);
        if (!domain || known.has(domain) || seen.has(domain)) continue;
        seen.add(domain);
        candidates.push({ id: newId('P'), clayCompanyId: c.clay_company_id || null, business: clean(c.name, 160), domain, website: domain ? `https://${domain}` : '', linkedinUrl: clean(c.linkedin_url, 300), industry: clean(c.industry, 120), size: clean(c.size, 40), revenue: clean(c.annual_revenue, 40), description: clean(c.description, 600), city: clean(String(c.location || '').split(',')[0], 80), specialties: [] });
      }
      run = updateRun(runId, { counts: { ...run.counts, candidates: candidates.length }, progress: { done: 0, total: candidates.length } });
      if (!candidates.length) throw new Error(found.length ? 'Every business Clay found is already in your prospect list or was ruled out earlier (outside the radius).' : 'Clay found no businesses for this category and area. Loosen the keywords in server/prospecting-config.js.');

      // 2. Enrich (0.5 credit each) → address, coordinates, logo, specialties
      run = updateRun(runId, { status: 'enriching', step: `Pulling addresses & details for ${candidates.length} businesses…` });
      const enriched = await clay.runRoutine(config.routines.enrichCompany, candidates.slice(0, config.defaults.maxCandidates).map((c) => ({ id: c.id, inputs: { 'Company Identifier': c.domain } })));
      credits('enrichCompany', enriched.size);
      let enrichedCount = 0;
      for (const c of candidates) {
        const r = enriched.get(c.id);
        if (r?.status === 'complete' && r.result) {
          enrichedCount++;
          const e = fromEnrich(r.result);
          for (const [k, v] of Object.entries(e)) if (v !== '' && v !== null && !(Array.isArray(v) && !v.length)) c[k] = v;
        }
        c.distanceMiles = hasGeo && c.lat != null ? Math.round(haversineMiles(machine.lat, machine.lng, c.lat, c.lng) * 10) / 10 : null;
      }

      // 3. Distance filter + score
      const inRadius = candidates.filter((c) => c.distanceMiles == null || c.distanceMiles <= run.radiusMiles);
      for (const c of candidates) if (!inRadius.includes(c)) excluded[c.domain] = { business: c.business, reason: `${c.distanceMiles} mi from ${machine.name}`, at: nowISO() };
      writeJson(EXCLUDED_FILE, excluded);
      for (const c of inRadius) Object.assign(c, score(c, run.categoryId, run.radiusMiles));
      inRadius.sort((a, b) => b.score - a.score || (a.distanceMiles ?? 999) - (b.distanceMiles ?? 999));
      const chosen = inRadius.slice(0, run.limit);
      run = updateRun(runId, { counts: { ...run.counts, enriched: enrichedCount, inRadius: inRadius.length }, progress: { done: 0, total: chosen.length } });
      if (!chosen.length) throw new Error(`Found ${candidates.length} businesses but none within ${run.radiusMiles} miles of ${machine.name}. Try a larger radius.`);

      // 4. Decision-makers (free searches, one per company)
      run = updateRun(runId, { status: 'contacts', step: 'Finding owners & decision-makers…' });
      let contactCount = 0;
      for (const [i, c] of chosen.entries()) {
        c.contacts = [];
        try {
          const people = await clay.searchAll(peopleQuery(c.domain, run.categoryId, 8), { max: 8 });
          c.contacts = people.map((p) => {
            const exp = (p.matched_experiences || [])[0] || {};
            return { name: clean(p.name || `${p.first_name || ''} ${p.last_name || ''}`, 120), firstName: clean(p.first_name, 60) || firstNameOf(p.name), title: clean(exp.title, 120), linkedinUrl: clean(p.linkedin_url, 300), city: clean(p.location?.city, 80), email: '', emailSource: '', mobile: '', rank: rankTitle(exp.title, run.categoryId) };
          }).filter((p) => p.name).sort((a, b) => a.rank - b.rank).slice(0, config.defaults.contactsPerCompany).map(({ rank, ...p }) => p);
        } catch (err) { log(`[prospecting] people search failed for ${c.domain}: ${err.message}`); }
        contactCount += c.contacts.length;
        run = updateRun(runId, { progress: { done: i + 1, total: chosen.length } });
        await sleep(150);
      }

      // 5. Work emails (1.1 credits each) for the primary contact
      let emailsFound = 0;
      if (run.findEmails) {
        run = updateRun(runId, { status: 'emails', step: 'Looking up work emails…' });
        const items = chosen.filter((c) => c.contacts[0]).map((c) => ({ id: c.id, inputs: { 'Full Name': c.contacts[0].name, 'Company Domain': c.domain, 'Company Name': c.business, ...(c.contacts[0].linkedinUrl ? { 'Social Profile URL': c.contacts[0].linkedinUrl } : {}) } }));
        if (items.length) {
          const results = await clay.runRoutine(config.routines.workEmail, items);
          credits('workEmail', results.size);
          for (const c of chosen) {
            const r = results.get(c.id);
            const email = r?.status === 'complete' ? Object.values(r.result || {}).find((v) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) : '';
            if (email) { c.contacts[0].email = email.toLowerCase(); c.contacts[0].emailSource = 'clay'; emailsFound++; }
          }
        }
      }

      // 6. Business phone from the website (free)
      let phonesFound = 0;
      if (run.findPhones) {
        run = updateRun(runId, { status: 'phones', step: 'Reading phone numbers off their websites…', progress: { done: 0, total: chosen.length } });
        let done = 0;
        const queue = [...chosen];
        await Promise.all(Array.from({ length: 4 }, async () => {
          while (queue.length) {
            const c = queue.shift();
            const phone = await findWebsitePhone(c.website, { timeoutMs: config.defaults.websitePhoneTimeoutMs, fetchImpl });
            if (phone) { c.phone = phone.display; c.phoneE164 = phone.e164; c.phoneSource = phone.source; phonesFound++; }
            run = updateRun(runId, { progress: { done: ++done, total: chosen.length } });
          }
        }));
      }

      // 7. Save
      const ts = nowISO();
      const prospects = readProspects();
      for (const c of chosen) {
        prospects.push({ ...c, runId, categoryId: run.categoryId, machineId: run.machineId, phone: c.phone || '', phoneE164: c.phoneE164 || '', phoneSource: c.phoneSource || '', status: 'new', drafts: null, previewToken: '', outreach: [], nextFollowUpAt: '', notes: '', createdAt: ts, updatedAt: ts });
      }
      writeProspects(prospects);
      run = updateRun(runId, { status: 'done', step: `Done — ${chosen.length} leads saved`, finishedAt: ts, prospectIds: chosen.map((c) => c.id), counts: { ...run.counts, saved: chosen.length, contacts: contactCount, emailsFound, phonesFound } });
      log(`[prospecting] run ${runId}: ${chosen.length} ${run.categoryId} leads (${run.creditsUsed} credits)`);
    } catch (err) {
      log(`[prospecting] run ${runId} failed: ${err.message}`);
      updateRun(runId, { status: 'failed', step: 'Failed', error: err.message, finishedAt: nowISO() });
    } finally {
      if (activeRunId === runId) activeRunId = null;
    }
  }

  // ---------- manual imports (Google Maps lists, spreadsheets) ----------

  // Free alternative to Clay: the admin pastes/uploads a list; rows become prospects with
  // source:'import' and flow through the same drafts → mockup → AI art → outreach pipeline.
  const IMPORT_FIELDS = ['business', 'phone', 'website', 'email', 'address', 'city', 'state', 'contactName', 'contactTitle', 'linkedinUrl', 'companyLinkedin', 'lat', 'lng', 'rating', 'reviews', 'category', 'venueType', 'notes', 'logoUrl', 'mapsUrl'];
  const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  const URL_RE = /https?:\/\/[^\s"'<>)]+|(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s"'<>)]*)?/i;
  // A field may come from several columns (Clay exports "Find Work Email", "Find Work Email (2)"…).
  // Pull the first usable value out of whatever text is there — "❌ No email found", "✅ a@b.com (status: accept_all)" etc.
  function pickField(field, raw) {
    const values = (Array.isArray(raw) ? raw : [raw]).map((v) => clean(v, field === 'notes' ? 1000 : 400)).filter(Boolean);
    if (!values.length) return '';
    const negative = (v) => /\bno\b.*\b(e-?mail|phone|number|result|match)\b|not found|n\/a|none|null|undefined/i.test(v) && !EMAIL_RE.test(v);
    if (field === 'email') { for (const v of values) { const m = v.match(EMAIL_RE); if (m && !/example\.com|placeholder@/i.test(m[0])) return m[0].toLowerCase(); } return ''; }
    if (field === 'phone') { for (const v of values) { if (negative(v)) continue; const digits = v.replace(/\D/g, ''); if (digits.length >= 10 && digits.length <= 11) return v.replace(/^[^\d+(]+/, ''); } return ''; }
    if (['website', 'linkedinUrl', 'companyLinkedin', 'mapsUrl', 'logoUrl'].includes(field)) {
      for (const v of values) { const m = v.match(URL_RE); if (m) return field === 'website' ? m[0].split('?')[0] : m[0]; }
      return '';
    }
    if (['lat', 'lng', 'rating', 'reviews'].includes(field)) { for (const v of values) { const m = v.replace(/,/g, '').match(/-?\d+(\.\d+)?/); if (m) return m[0]; } return ''; }
    if (field === 'notes') return [...new Set(values.filter((v) => !negative(v)))].join(' · ').slice(0, 1000);
    for (const v of values) if (!negative(v)) return v.replace(/^[✅❌⚠️✔️✓×\s]+/, '').trim();
    return '';
  }
  const faviconFor = (domain) => `https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https://${domain}&size=256`;
  const importHasCoordinates = (row) => row.lat !== '' && row.lng !== '' && Number.isFinite(Number(row.lat)) && Number.isFinite(Number(row.lng)) && Math.abs(Number(row.lat)) <= 90 && Math.abs(Number(row.lng)) <= 180;


  // Auto-sort: decide advertiser vs machine location, category/venue type and machine from the row itself.
  const VENUE_RULES = [
    ['Sports Bar & Grill', /sports (bar|grill|pub)/i], ['Brewery / Taproom', /brewery|brewing|taproom|taphouse|tap house/i],
    ['Bowling Alley / Billiards', /bowling|billiard|pool hall/i], ['Arcade / Family Fun', /arcade|family fun|entertainment center|trampoline|escape room/i],
    ['Nightclub / Lounge', /night ?club|lounge|dance club/i], ['Hotel / Resort Lounge', /hotel|resort|motel|inn\b/i],
    ['Laundromat', /laundromat|laundry|coin wash/i], ['Barber / Salon', /barber|salon|hair studio/i],
    ['Restaurant / Diner', /diner|restaurant|cafe|grill|pizzeria|eatery|kitchen/i], ['Bar / Pub', /\b(bar|pub|tavern|saloon|cantina|alehouse)\b/i],
  ];
  const ADVERTISER_RULES = [
    ['dui', /\b(dui|criminal (defense|law)|defense (attorney|lawyer))/i], ['injury', /personal injury|accident (attorney|lawyer)|injury (law|attorney)/i],
    ['bail', /bail bond/i], ['family', /divorce|family law|custody/i], ['insurance', /insurance|\bagent\b/i],
    ['roofing', /roof|storm damage/i], ['hvac', /hvac|heating|air condition|a\/c\b/i], ['plumbing', /plumb|drain|water heater/i],
    ['medspa', /med ?spa|medical spa|botox|aesthetic|skin care/i], ['dentist', /dentist|dental|orthodont/i], ['debt', /debt|credit repair/i],
    ['motorcycle', /motorcycle|harley|powersports/i], ['autobody', /auto ?body|collision|body shop/i],
    ['tattoo', /tattoo|piercing/i], ['barber', /barber/i], ['restaurant', /restaurant|diner|pizza|cafe|grill/i],
    ['localservices', /landscap|pest|cleaning|electric|locksmith|towing|moving|handyman|pool service|garage door|plumber|contractor|remodel|real estate|realty/i],
  ];
  function autoSortRow(row) {
    const text = `${row.venueType} ${row.category} ${row.business}`;
    const hint = `${row.venueType} ${row.category}`;
    let venueType = '', categoryId = '';
    // The explicit type column wins; the business name is only a fallback.
    const wantsVenue = /venue|host|machine location/i.test(hint);
    for (const t of [hint, text]) {
      if (!t.trim()) continue;
      const a = ADVERTISER_RULES.find(([, re]) => re.test(t));
      const v = VENUE_RULES.find(([, re]) => re.test(t));
      if (v && (wantsVenue || !a)) { venueType = v[0]; break; }
      if (a) { categoryId = a[0]; break; }
    }
    const isLocation = Boolean(venueType);
    let machine = null;
    const lat = Number(row.lat), lng = Number(row.lng);
    const geoMachines = ads.machines.filter((m) => Number.isFinite(m.lat) && Number.isFinite(m.lng));
    if (importHasCoordinates(row) && geoMachines.length) {
      machine = geoMachines.map((m) => [m, haversineMiles(m.lat, m.lng, lat, lng)]).sort((x, y) => x[1] - y[1])[0][0];
    } else {
      const place = `${row.city} ${row.address}`.toLowerCase();
      const matches = ads.machines.filter((m) => m.city && place.includes(`${m.city}`.split(',')[0].trim().toLowerCase()));
      if (matches.length === 1) machine = matches[0];
    }
    return { isLocation, venueType, category: categoryId ? categoryById(categoryId) : null, machine, matched: Boolean(categoryId || venueType) };
  }

  function importProspects({ categoryId, machineId, rows, filename = '', raw = '', findPhones = true, targetType = 'advertiser', leadType, autoSort = false } = {}) {
    const isLocation = targetType === 'location' || leadType === 'location';
    let machine = null;
    let category = null;

    if (autoSort) {
      machine = { id: '', name: 'Unassigned', city: '', adHoursPerDay: 16 };
      category = isLocation ? { id: 'venue', label: 'Host Venue', icon: 'store' } : categoryById('other');
    } else if (isLocation) {
      machine = (machineId ? machineById(clean(machineId, 80)) : null) || { id: clean(machineId, 80) || '', name: clean(machineId, 80) || 'Target Area', city: '', adHoursPerDay: 16 };
      category = (categoryId ? categoryById(clean(categoryId, 40)) : null) || { id: clean(categoryId, 40) || 'venue', label: clean(categoryId, 40) || 'Host Venue', icon: 'store' };
    } else {
      machine = machineById(clean(machineId, 80));
      if (!machine) throw new Error('Unknown machine');
      category = categoryById(clean(categoryId, 40));
      if (!category) throw new Error('Unknown category');
    }
    if (!Array.isArray(rows) || !rows.length) throw new Error('No rows to import');
    if (rows.length > 500) throw new Error('Import at most 500 businesses at a time');
    const hasGeo = Number.isFinite(machine.lat) && Number.isFinite(machine.lng);
    const prospects = readProspects();
    const nameKeyOf = (name) => `${name}`.toLowerCase().replace(/\b(the|llc|inc|pllc|pc|llp|ltd|co|corp|law firm|law office|law offices|attorneys? at law)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
    // Franchise agents (State Farm, Farm Bureau, Leavitt…) share one domain but are separate advertisers,
    // so a domain match only merges when the names line up or the street address is the same.
    // (Two agents sharing one office are still two leads — so no address-based merging.)
    // Token containment: "rinehart insurance" ⊂ "rinehart insurance agency" (yes), "smith law" vs "smith lawn care" (no).
    const nameContains = (a, b) => { const ta = a.split(' '), tb = new Set(b.split(' ')); const [short, long] = ta.length <= tb.size ? [ta, tb] : [[...tb], new Set(ta)]; return short.length >= 2 && short.every((t) => long.has(t)); };
    // Agent-style names ("Judson Mayfield – Farm Bureau") only merge on an exact match, never by containment.
    const sameBusiness = (e, nameKey, rowHasPerson) => { const ek = nameKeyOf(e.business); return ek === nameKey || (!rowHasPerson && !personInBusinessName(e.business) && nameContains(ek, nameKey)); };
    const byDomain = new Map(); for (const p of prospects) if (p.domain) (byDomain.get(p.domain) || byDomain.set(p.domain, []).get(p.domain)).push(p);
    const byName = new Map(prospects.map((p) => [nameKeyOf(p.business), p]));
    const allNames = () => [...byName.values()];
    const ts = nowISO();
    const importId = newId('I');
    const sortedCounts = { advertiser: 0, location: 0, unsorted: 0, review: 0 };
    const added = [];
    const mergedIds = [];
    const mergedFields = {};
    let skipped = 0, duplicates = 0;
    for (const r of rows) {
      const row = {}; for (const k of IMPORT_FIELDS) row[k] = pickField(k, r?.[k]);
      if (!row.business) { skipped++; continue; }
      const domain = normalizeDomain(row.website);
      const nameKey = nameKeyOf(row.business);
      // "Chrissy Davault – Missouri Farm Bureau Insurance" / "Shelter Insurance - Kevin Moore": lift the person out as the contact.
      const person = personInBusinessName(row.business);
      if (!row.contactName && person) row.contactName = person;
      let rIsLocation = isLocation, rCategory = category, rMachine = machine, rVenueType = '';
      let autoSortReview = [];
      if (autoSort) {
        const sorted = autoSortRow(row);
        rIsLocation = sorted.matched ? sorted.isLocation : isLocation;
        rVenueType = sorted.venueType;
        rCategory = rIsLocation ? { id: 'venue', label: sorted.venueType || 'Host Venue', icon: 'store' } : (sorted.category || categoryById('other'));
        if (sorted.machine) rMachine = sorted.machine;
        if (!sorted.matched) autoSortReview.push('type and category');
        if (!sorted.machine) autoSortReview.push('machine');
        sortedCounts[sorted.matched ? (rIsLocation ? 'location' : 'advertiser') : 'unsorted']++;
      }
      const rHasGeo = Number.isFinite(rMachine.lat) && Number.isFinite(rMachine.lng);
      const existing = byName.get(nameKey) || (domain ? (byDomain.get(domain) || []).find((e) => sameBusiness(e, nameKey, Boolean(person))) : undefined) || allNames().find((e) => (!domain || !e.domain) && sameBusiness(e, nameKey, Boolean(person)));
      if (existing) {
        // Already in the list (from Clay or an earlier import): fill in whatever this row adds — never overwrite.
        const assignedMachine = machineById(existing.machineId);
        const filled = mergeIntoProspect(existing, row, { domain, machine: assignedMachine, hasGeo: Boolean(assignedMachine && [assignedMachine.lat, assignedMachine.lng].every(Number.isFinite)) });
        if (filled.length) { mergedIds.push(existing.id); for (const f of filled) mergedFields[f] = (mergedFields[f] || 0) + 1; existing.updatedAt = ts; } else duplicates++;
        continue;
      }
      if (autoSortReview.length) sortedCounts.review++;
      const ph = normalizePhone(row.phone);
      const lat = Number(row.lat), lng = Number(row.lng);
      const geo = importHasCoordinates(row);
      const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email) ? row.email.toLowerCase() : '';
      const contactName = row.contactName || '';
      const contacts = contactName || email || row.linkedinUrl ? [{ name: contactName || row.business, firstName: contactName ? firstNameOf(contactName) : '', title: row.contactTitle || (contactName ? '' : 'Business'), linkedinUrl: /linkedin\.com\/in\//.test(row.linkedinUrl) ? row.linkedinUrl : '', city: row.city, email, emailSource: email ? 'import' : '', mobile: '' }] : [];
      const city = row.city || (row.address.match(/,\s*([A-Za-z .'-]+),\s*[A-Z]{2}\b/) || [])[1] || '';
      const venueType = clean(row.venueType || rVenueType || (rIsLocation ? (row.category || rCategory.label) : ''), 60);
      const p = {
        id: newId('P'), source: 'import', importId, clayCompanyId: null,
        leadType: rIsLocation ? 'location' : 'advertiser',
        venueType,
        business: row.business, domain, website: domain ? (/^https?:\/\//.test(row.website) ? row.website : `https://${domain}`) : '',
        linkedinUrl: /linkedin\.com\/company\//.test(row.companyLinkedin) ? row.companyLinkedin : '',
        industry: row.category, size: '', revenue: '', description: row.notes, city: clean(city, 80), state: clean(row.state, 40), postalCode: '', address: row.address,
        lat: geo ? lat : null, lng: geo ? lng : null, specialties: row.category ? [row.category] : [],
        logoUrl: /^https?:\/\//.test(row.logoUrl) ? row.logoUrl : (domain ? faviconFor(domain) : ''),
        rating: Number(row.rating) || null, reviews: Number(String(row.reviews).replace(/[^\d]/g, '')) || null, mapsUrl: /^https?:\/\//.test(row.mapsUrl) ? row.mapsUrl : '',
        contacts, phone: ph ? ph.display : row.phone, phoneE164: ph ? ph.e164 : '', phoneSource: row.phone ? 'import' : '',
        runId: '', categoryId: rCategory.id, machineId: rMachine.id, autoSortReview, status: 'new', drafts: null, previewToken: '', outreach: [], nextFollowUpAt: '', notes: '', createdAt: ts, updatedAt: ts,
      };
      p.distanceMiles = rHasGeo && geo ? Math.round(haversineMiles(rMachine.lat, rMachine.lng, lat, lng) * 10) / 10 : null;
      const sc = rIsLocation ? scoreLocation(p) : score(p, rCategory.id, config.defaults.radiusMiles);
      if (p.rating) { sc.score += Math.round(Math.min(10, (p.rating - 3.5) * 8)); sc.scoreNotes.push(`${p.rating}★${p.reviews ? ` (${p.reviews})` : ''}`); }
      p.score = sc.score; p.scoreNotes = sc.scoreNotes;
      added.push(p);
      if (domain) (byDomain.get(domain) || byDomain.set(domain, []).get(domain)).push(p); byName.set(nameKey, p);
    }
    if (!added.length && !mergedIds.length) throw new Error(duplicates ? `All ${duplicates} businesses are already in your prospect list with nothing new to add.` : 'No usable rows — each row needs at least a business name.');
    prospects.push(...added);
    writeProspects(prospects);
    const safeName = clean(filename, 120).replace(/[^\w.\- ()]+/g, '_') || `paste-${ts.slice(0, 10)}.csv`;
    let file = '';
    if (typeof raw === 'string' && raw.length && raw.length <= 4 * 1024 * 1024) {
      const ext = (safeName.match(/\.(csv|tsv|txt|json)$/i) || [, 'csv'])[1].toLowerCase();
      file = `${importId}.${ext}`;
      fs.writeFileSync(path.join(IMPORT_DIR, file), raw);
    }
    const uniqueMerged = [...new Set(mergedIds)];
    const record = { id: importId, filename: safeName, file, importedAt: ts, targetType: isLocation ? 'location' : 'advertiser', categoryId: category.id, machineId: machine.id, autoSort: autoSort ? sortedCounts : undefined, rows: rows.length, imported: added.length, merged: uniqueMerged.length, mergedFields, duplicates, skipped, prospectIds: added.map((p) => p.id), mergedIds: uniqueMerged, phonesLookedUp: 0 };
    const imports = readImports(); imports.push(record); writeImports(imports.slice(-100));
    log(`[prospecting] import ${importId}: ${added.length} new ${isLocation ? 'machine locations' : category.id + ' leads'}, ${uniqueMerged.length} merged from ${safeName} (${duplicates} dup, ${skipped} skipped)`);
    // Fill in missing phones from their websites in the background — free, but slow.
    if (findPhones) fillImportedPhones(importId, [...added, ...prospects.filter((p) => uniqueMerged.includes(p.id))].filter((p) => !p.phone && p.website).map((p) => p.id)).catch((err) => log(`[prospecting] import phone lookup failed: ${err.message}`));
    return { import: record, prospects: added, merged: prospects.filter((p) => uniqueMerged.includes(p.id)) };
  }

  const BIZ_WORD = /\b(insurance|agency|agent|agents|law|legal|attorney|attorneys|realty|real estate|group|llc|inc|co|company|bureau|farm|financial|services|dental|clinic|auto|motors|plumbing|hvac|roofing|bail|bonds|tattoo|bar|grill|restaurant|shop|repair|collision|body)\b/i;
  const PERSON = /^[A-Z][a-z'’.-]+(?: [A-Z]\.?)?(?: [A-Z][a-z'’.-]+){1,2}$/;
  function personInBusinessName(name) {
    const parts = `${name}`.split(/\s+[–—-]\s+|\s*[|:]\s+/).map((x) => x.trim()).filter(Boolean);
    if (parts.length !== 2) return '';
    const [a, b] = parts;
    if (PERSON.test(a) && !BIZ_WORD.test(a) && BIZ_WORD.test(b)) return a;
    if (PERSON.test(b) && !BIZ_WORD.test(b) && BIZ_WORD.test(a)) return b;
    return '';
  }

  // Fills blanks on an existing prospect from an import row. Returns the list of fields it filled.
  function mergeIntoProspect(p, row, { domain, machine, hasGeo }) {
    const filled = [];
    const set = (k, v) => { if (v && !p[k]) { p[k] = v; filled.push(k); } };
    if (domain && !p.domain) { p.domain = domain; p.website = /^https?:\/\//.test(row.website) ? row.website : `https://${domain}`; filled.push('website'); }
    else if (!p.website && row.website) set('website', /^https?:\/\//.test(row.website) ? row.website : `https://${row.website}`);
    const ph = normalizePhone(row.phone);
    if (!p.phone && (ph || row.phone)) { p.phone = ph ? ph.display : row.phone; p.phoneE164 = ph ? ph.e164 : ''; p.phoneSource = 'import'; filled.push('phone'); }
    else if (ph && ph.e164 !== p.phoneE164 && !(p.contacts || []).some((c) => c.mobileE164 === ph.e164)) {
      const next = normalizeAltPhones([...(p.altPhones || []), { value: ph.display, label: 'import' }]);
      if (next.length > (p.altPhones || []).length) { p.altPhones = next; filled.push('extraPhone'); }
    }
    set('address', row.address);
    set('city', row.city || (row.address.match(/,\s*([A-Za-z .'-]+),\s*[A-Z]{2}\b/) || [])[1]);
    set('state', row.state);
    if (/linkedin\.com\/company\//.test(row.companyLinkedin) && !p.linkedinUrl) { p.linkedinUrl = row.companyLinkedin; filled.push('companyLinkedin'); }
    if (/^https?:\/\//.test(row.mapsUrl)) set('mapsUrl', row.mapsUrl);
    if (Number(row.rating) && !p.rating) { p.rating = Number(row.rating); filled.push('rating'); }
    if (Number(String(row.reviews).replace(/[^\d]/g, '')) && !p.reviews) { p.reviews = Number(String(row.reviews).replace(/[^\d]/g, '')); filled.push('reviews'); }
    if (/^https?:\/\//.test(row.logoUrl) && (!p.logoUrl || /faviconV2/.test(p.logoUrl))) { p.logoUrl = row.logoUrl; filled.push('logo'); }
    else if (!p.logoUrl && p.domain) { p.logoUrl = faviconFor(p.domain); filled.push('logo'); }
    const lat = Number(row.lat), lng = Number(row.lng);
    if (importHasCoordinates(row) && p.lat == null) {
      p.lat = lat; p.lng = lng; filled.push('location');
      if (hasGeo) p.distanceMiles = Math.round(haversineMiles(machine.lat, machine.lng, lat, lng) * 10) / 10;
    }
    if (row.category && !(p.specialties || []).length) { p.specialties = [row.category]; filled.push('category'); }
    if (row.venueType && !p.venueType) { p.venueType = row.venueType; filled.push('venueType'); }
    if (row.notes && !p.description) { p.description = row.notes; filled.push('notes'); }
    // Contacts: match by name or email, fill their blanks; otherwise add the person.
    const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email) ? row.email.toLowerCase() : '';
    const li = /linkedin\.com\/in\//.test(row.linkedinUrl) ? row.linkedinUrl : '';
    if (row.contactName || email || li) {
      p.contacts = p.contacts || [];
      const nk = (n) => `${n || ''}`.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
      if (email && (p.altEmails || []).some((a) => a.value === email) && !row.contactName && !li) return filled; // already recorded as an extra email
      let c = p.contacts.find((x) => (row.contactName && nk(x.name) === nk(row.contactName)) || (email && x.email === email) || (li && x.linkedinUrl === li));
      if (!c && !row.contactName && p.contacts[0] && (!p.contacts[0].email || !p.contacts[0].linkedinUrl)) c = p.contacts[0]; // bare email/LinkedIn → primary
      if (c) {
        if (email && !c.email) { c.email = email; c.emailSource = 'import'; filled.push('email'); }
        else if (email && c.email !== email && !(p.contacts || []).some((x) => x.email === email)) { const next = normalizeAltEmails([...(p.altEmails || []), { value: email, label: c.name || 'import' }]); if (next.length > (p.altEmails || []).length) { p.altEmails = next; filled.push('extraEmail'); } }
        if (li && !c.linkedinUrl) { c.linkedinUrl = li; filled.push('linkedin'); }
        if (row.contactTitle && !c.title) { c.title = row.contactTitle; filled.push('title'); }
        if (row.contactName && (!c.name || c.name === p.business)) { c.name = row.contactName; c.firstName = firstNameOf(row.contactName); filled.push('contact'); }
      } else if (p.contacts.length < 6) {
        p.contacts.push({ name: row.contactName || p.business, firstName: row.contactName ? firstNameOf(row.contactName) : '', title: row.contactTitle || (row.contactName ? '' : 'Business'), linkedinUrl: li, city: row.city || p.city || '', email, emailSource: email ? 'import' : '', mobile: '' });
        filled.push('contact'); if (email) filled.push('email'); if (li) filled.push('linkedin');
      }
    }
    return filled;
  }

  async function fillImportedPhones(importId, ids) {
    if (!ids.length) return;
    const queue = [...ids];
    let found = 0;
    await Promise.all(Array.from({ length: 3 }, async () => {
      while (queue.length) {
        const id = queue.shift();
        const p = readProspects().find((x) => x.id === id);
        if (!p || p.phone) continue;
        const phone = await findWebsitePhone(p.website, { timeoutMs: config.defaults.websitePhoneTimeoutMs, fetchImpl });
        if (!phone) continue;
        const prospects = readProspects();
        const cur = prospects.find((x) => x.id === id);
        if (cur && !cur.phone) { cur.phone = phone.display; cur.phoneE164 = phone.e164; cur.phoneSource = phone.source; cur.updatedAt = nowISO(); writeProspects(prospects); found++; }
      }
    }));
    const imports = readImports();
    const rec = imports.find((i) => i.id === importId);
    if (rec) { rec.phonesLookedUp = found; writeImports(imports); }
  }

  function importFile(id) {
    const rec = readImports().find((i) => i.id === id);
    if (!rec?.file) return null;
    const file = path.join(IMPORT_DIR, rec.file);
    return fs.existsSync(file) ? { file, filename: rec.filename, type: /\.json$/i.test(rec.file) ? 'application/json' : 'text/plain; charset=utf-8' } : null;
  }

  // Removes the import record + raw file; the prospects stay (delete them individually).
  function deleteImport(id) {
    const imports = readImports();
    const rec = imports.find((i) => i.id === id);
    if (!rec) return false;
    if (rec.file) fs.rmSync(path.join(IMPORT_DIR, rec.file), { force: true });
    writeImports(imports.filter((i) => i.id !== id));
    return true;
  }

  // ---------- drafts / mockup ----------

  function previewUrl(p) { return `${siteUrl}/preview/${p.previewToken}`; }

  function mockupSpec(p) {
    const machine = machineById(p.machineId) || { name: p.machineId || 'KWIGZ Machine', city: p.city || '', address: '', adHoursPerDay: 16 };
    const category = categoryById(p.categoryId) || { id: p.categoryId || 'venue', label: p.venueType || p.categoryId || 'Host Venue', icon: 'store' };
    const pitch = (catConfig(p.categoryId) || config.categories.other).pitch;
    return {
      business: p.business, tagline: pickSpecialty(p) || pitch.tagline, cta: pitch.cta, phone: p.phone || '', city: p.city || '', website: p.domain || '',
      categoryId: category.id, categoryLabel: category.label, categoryIcon: category.icon, hasLogo: Boolean(p.logoUrl), art: Boolean(selectedArt(p)),
      machine: { name: machine.name, city: machine.city, address: machine.address || '', venueType: machine.venueType || '' },
      price: price(p.categoryId), plays: playsFor(machine), bannerSeconds: ads.bannerSeconds, bannerSize: ads.bannerSize, siteUrl,
    };
  }

  function draftContext(p) {
    const spec = mockupSpec(p);
    const contact = p.contacts?.[0] || {};
    return {
      firstName: contact.firstName || firstNameOf(contact.name), contactName: contact.name || '', title: contact.title || '',
      business: p.business, category: spec.categoryLabel, pitch: (catConfig(p.categoryId) || config.categories.other).pitch,
      specialty: pickSpecialty(p), machine: spec.machine, price: spec.price, plays: spec.plays, bannerSeconds: spec.bannerSeconds,
      previewUrl: previewUrl(p), siteUrl, sender: config.sender, distanceMiles: p.distanceMiles,
    };
  }

  function generateDrafts({ ids, categoryId, status: onlyStatus = 'new' } = {}) {
    const prospects = readProspects();
    const targets = prospects.filter((p) => (ids ? ids.includes(p.id) : (!categoryId || p.categoryId === categoryId) && (!onlyStatus || p.status === onlyStatus)));
    const ts = nowISO();
    for (const p of targets) {
      if (!p.previewToken) p.previewToken = crypto.randomBytes(12).toString('hex');
      const ctx = draftContext(p);
      if (p.leadType === 'location') {
        p.drafts = {
          email: templates.locationEmail(ctx),
          followUpEmail: templates.locationFollowUpEmail(ctx),
          sms: templates.locationSms(ctx),
          followUpSms: templates.locationFollowUpSms(ctx),
          linkedin: templates.linkedin(ctx),
          callScript: templates.locationCallScript(ctx),
          generatedAt: ts,
        };
      } else {
        p.drafts = { email: templates.email(ctx), followUpEmail: templates.followUpEmail(ctx), sms: templates.sms(ctx), followUpSms: templates.followUpSms(ctx), linkedin: templates.linkedin(ctx), generatedAt: ts };
      }
      if (p.status === 'new') p.status = 'drafted';
      p.updatedAt = ts;
    }
    writeProspects(prospects);
    return targets;
  }

  // ---------- prospect edits ----------

  function patchProspect(id, body) {
    const prospects = readProspects();
    const p = prospects.find((x) => x.id === id);
    if (!p) return null;
    if (body.autoSortReviewed !== undefined) {
      if (body.autoSortReviewed !== true) throw new Error('Invalid review confirmation');
      p.autoSortReview = [];
    }
    if (body.status !== undefined) { if (!PROSPECT_STATUSES.includes(body.status)) throw new Error('Invalid status'); p.status = body.status; if (['won', 'lost', 'skipped', 'replied'].includes(p.status)) p.nextFollowUpAt = ''; }
    if (body.leadType !== undefined) p.leadType = clean(body.leadType, 30);
    if (body.venueType !== undefined) p.venueType = clean(body.venueType, 60);
    if (body.wallSpace !== undefined) p.wallSpace = clean(body.wallSpace, 60);
    if (body.age21 !== undefined) p.age21 = clean(body.age21, 20);
    if (body.machineSize !== undefined) p.machineSize = clean(body.machineSize, 40);
    if (body.starred !== undefined) p.starred = Boolean(body.starred);
    if (body.notes !== undefined) p.notes = clean(body.notes, 4000);
    if (body.overallScript !== undefined) p.overallScript = String(body.overallScript).slice(0, 6000);
    if (body.contactedChannels !== undefined) {
      if (!body.contactedChannels || typeof body.contactedChannels !== 'object' || Array.isArray(body.contactedChannels)) throw new Error('Invalid contacted channels');
      for (const [channel, checked] of Object.entries(body.contactedChannels)) {
        if (!OUTREACH_CHANNELS.includes(channel) || typeof checked !== 'boolean') throw new Error('Invalid contacted channel');
      }
      p.contactedChannels = { ...(p.contactedChannels || {}), ...body.contactedChannels };
    }
    if (body.reviewedFields !== undefined) {
      if (!body.reviewedFields || typeof body.reviewedFields !== 'object' || Array.isArray(body.reviewedFields)) throw new Error('Invalid reviewed fields');
      for (const [field, checked] of Object.entries(body.reviewedFields)) {
        if (!['business', 'website', 'address', 'city', 'state', 'mapsUrl', 'industry'].includes(field) || typeof checked !== 'boolean') throw new Error('Invalid reviewed field');
      }
      p.reviewedFields = { ...(p.reviewedFields || {}), ...body.reviewedFields };
    }
    if (body.outcomeLabels !== undefined) {
      if (!body.outcomeLabels || typeof body.outcomeLabels !== 'object' || Array.isArray(body.outcomeLabels)) throw new Error('Invalid outcome labels');
      for (const [outcome, checked] of Object.entries(body.outcomeLabels)) {
        if (!LEAD_OUTCOMES.includes(outcome) || typeof checked !== 'boolean') throw new Error('Invalid outcome label');
      }
      p.outcomeLabels = { ...(p.outcomeLabels || {}), ...body.outcomeLabels };
    }
    if (body.nextFollowUpAt !== undefined) { const v = clean(body.nextFollowUpAt, 10); if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('nextFollowUpAt must be YYYY-MM-DD'); p.nextFollowUpAt = v; }
    if (body.phone !== undefined) { const ph = normalizePhone(body.phone); p.phone = ph ? ph.display : clean(body.phone, 40); p.phoneE164 = ph ? ph.e164 : ''; p.phoneSource = p.phone ? 'manual' : ''; }
    if (body.business !== undefined) { const b = clean(body.business, 160); if (!b) throw new Error('Business name is required'); p.business = b; }
    if (body.website !== undefined) { const w = clean(body.website, 300); const d = normalizeDomain(w); p.website = w && d && !/^https?:\/\//.test(w) ? `https://${w}` : w; p.domain = d || ''; if (!p.logoUrl && d) p.logoUrl = faviconFor(d); }
    if (body.address !== undefined) {
      const address = clean(body.address, 200);
      if (address !== p.address) { p.lat = null; p.lng = null; p.distanceMiles = null; }
      p.address = address;
    }
    if (body.industry !== undefined) p.industry = clean(body.industry, 100);
    if (Array.isArray(body.socials)) p.socials = body.socials.slice(0, 12).map((x) => ({ platform: clean(x.platform, 30), url: clean(x.url, 300) })).filter((x) => x.platform && /^https?:\/\//i.test(x.url));
    if (body.city !== undefined) {
      const city = clean(body.city, 80);
      if (city !== p.city) { p.lat = null; p.lng = null; p.distanceMiles = null; }
      p.city = city;
    }
    if (body.state !== undefined) {
      const state = clean(body.state, 40);
      if (state !== p.state) { p.lat = null; p.lng = null; p.distanceMiles = null; }
      p.state = state;
    }
    if (body.lat !== undefined || body.lng !== undefined) {
      if (body.lat === undefined || body.lng === undefined) throw new Error('Enter both latitude and longitude');
      Object.assign(p, readCoordinates(body.lat, body.lng));
    }
    if (body.machineId !== undefined) {
      const machineId = clean(body.machineId, 80);
      if (machineId !== 'all' && !machineById(machineId)) throw new Error('Unknown machine');
      p.machineId = machineId;
    }
    if (body.machineId !== undefined || body.lat !== undefined || body.lng !== undefined) {
      const machine = machineById(p.machineId);
      p.distanceMiles = machine && [machine.lat, machine.lng, p.lat, p.lng].every(Number.isFinite)
        ? Math.round(haversineMiles(machine.lat, machine.lng, p.lat, p.lng) * 10) / 10 : null;
    }
    if (body.categoryId !== undefined) {
      const categoryId = clean(body.categoryId, 40);
      if (!categoryById(categoryId)) throw new Error('Unknown category');
      p.categoryId = categoryId;
    }
    if (body.linkedinUrl !== undefined) p.linkedinUrl = clean(body.linkedinUrl, 300);
    if (body.mapsUrl !== undefined) p.mapsUrl = clean(body.mapsUrl, 400);
    if (body.altEmails !== undefined) p.altEmails = normalizeAltEmails(body.altEmails);
    if (body.altPhones !== undefined) p.altPhones = normalizeAltPhones(body.altPhones);
    if (body.preferredEmail !== undefined) p.preferredEmail = clean(body.preferredEmail, 254).toLowerCase();
    if (body.preferredPhone !== undefined) p.preferredPhone = clean(body.preferredPhone, 40);
    if (body.artSelected !== undefined) {
      const id = clean(body.artSelected, 60);
      if (id && !(p.art?.variants || []).some((v) => v.id === id)) throw new Error('Unknown art variant');
      p.art = { ...(p.art || { variants: [] }), selected: id };
    }
    if (Array.isArray(body.contacts)) {
      p.contacts = body.contacts.slice(0, 8).map((c) => { const m = normalizePhone(clean(c.mobile, 40)); return { name: clean(c.name, 120), firstName: clean(c.firstName, 60) || firstNameOf(c.name), title: clean(c.title, 120), linkedinUrl: clean(c.linkedinUrl, 300), instagram: clean(c.instagram, 200), city: clean(c.city, 80), email: clean(c.email, 254).toLowerCase(), emailSource: clean(c.emailSource, 20) || (c.email ? 'manual' : ''), mobile: m ? m.display : clean(c.mobile, 40), mobileE164: m ? m.e164 : '' }; }).filter((c) => c.name);
    }
    if (body.drafts && typeof body.drafts === 'object' && p.drafts) {
      const d = body.drafts;
      if (d.email) p.drafts.email = { subject: clean(d.email.subject, 200), body: String(d.email.body || '').slice(0, 6000) };
      if (d.followUpEmail) p.drafts.followUpEmail = { subject: clean(d.followUpEmail.subject, 200), body: String(d.followUpEmail.body || '').slice(0, 6000) };
      if (d.sms !== undefined) p.drafts.sms = String(d.sms).slice(0, 1000);
      if (d.followUpSms !== undefined) p.drafts.followUpSms = String(d.followUpSms).slice(0, 1000);
      if (d.linkedin) p.drafts.linkedin = { note: String(d.linkedin.note || '').slice(0, 300), message: String(d.linkedin.message || '').slice(0, 4000) };
      if (d.callScript !== undefined) p.drafts.callScript = String(d.callScript).slice(0, 3000);
    }
    p.updatedAt = nowISO();
    writeProspects(prospects);
    return p;
  }

  function addProspect(body) {
    if (!body || !clean(body.business, 160)) throw new Error('Business name is required');
    const ts = nowISO();
    const id = newId('P');
    const isLocation = body.leadType === 'location' || body.targetType === 'location';
    const domain = normalizeDomain(body.website);
    const ph = normalizePhone(body.phone);
    const contactName = clean(body.contactName, 120);
    const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email) ? body.email.toLowerCase() : '';
    const contacts = contactName || email ? [{
      name: contactName || clean(body.business, 160),
      firstName: contactName ? firstNameOf(contactName) : '',
      title: clean(body.contactTitle, 120) || (isLocation ? 'Owner / Manager' : 'Business'),
      email, emailSource: 'manual', mobile: '',
      linkedinUrl: clean(body.linkedinUrl, 300),
    }] : [];
    const p = {
      id, source: 'manual', importId: '', clayCompanyId: null,
      leadType: isLocation ? 'location' : 'advertiser',
      venueType: clean(body.venueType || (isLocation ? (body.category || 'Venue') : ''), 60),
      business: clean(body.business, 160),
      domain,
      website: domain ? (/^https?:\/\//.test(body.website) ? body.website : `https://${domain}`) : '',
      linkedinUrl: clean(body.linkedinUrl, 300),
      industry: clean(body.industry || body.venueType || '', 120),
      size: '', revenue: '', description: clean(body.notes, 1000),
      city: clean(body.city, 80), state: clean(body.state, 40), postalCode: '',
      address: clean(body.address, 200),
      lat: null, lng: null, specialties: [],
      logoUrl: domain ? faviconFor(domain) : '',
      rating: Number(body.rating) || null, reviews: Number(body.reviews) || null, mapsUrl: clean(body.mapsUrl, 400),
      contacts, phone: ph ? ph.display : clean(body.phone, 40), phoneE164: ph ? ph.e164 : '', phoneSource: 'manual',
      runId: '', categoryId: clean(body.categoryId, 40) || (isLocation ? 'venue' : 'other'),
      machineId: clean(body.machineId, 80) || '',
      status: clean(body.status, 30) || 'new',
      drafts: null, previewToken: '', outreach: [], nextFollowUpAt: clean(body.nextFollowUpAt, 10) || '',
      notes: clean(body.notes, 2000), createdAt: ts, updatedAt: ts,
      score: 75, scoreNotes: ['manually added'],
    };
    const prospects = readProspects();
    prospects.push(p);
    writeProspects(prospects);
    return p;
  }

  // "Send" = the admin copied/opened the draft; we record the touch and schedule the follow-up.
  function logOutreach(id, body) {
    const channel = clean(body.channel, 20);
    if (!OUTREACH_CHANNELS.includes(channel)) throw new Error('Invalid channel');
    const prospects = readProspects();
    const p = prospects.find((x) => x.id === id);
    if (!p) return null;
    const ts = nowISO();
    p.outreach.push({ channel, at: ts, note: clean(body.note, 500), followUp: body.followUp === true || p.outreach.length > 0 });
    p.contactedChannels = { ...(p.contactedChannels || {}), [channel]: true };
    if (['new', 'drafted', 'contacted'].includes(p.status)) p.status = 'contacted';
    const days = Math.max(1, Math.min(30, Math.round(Number(body.followUpDays) || config.defaults.followUpDays)));
    const due = new Date(); due.setDate(due.getDate() + days);
    p.nextFollowUpAt = due.toISOString().slice(0, 10);
    p.updatedAt = ts;
    writeProspects(prospects);
    return p;
  }

  // Undo a touch (the admin unticked a box in the Outreach tab). Removes the most recent entry
  // for that channel — or the most recent follow-up when channel is 'follow-up'.
  function unlogOutreach(id, channel) {
    const prospects = readProspects();
    const p = prospects.find((x) => x.id === id);
    if (!p) return null;
    let idx = -1;
    for (let i = p.outreach.length - 1; i >= 0; i--) {
      const o = p.outreach[i];
      if (channel === 'follow-up' ? o.followUp : o.channel === channel) { idx = i; break; }
    }
    if (idx === -1) return p;
    const [removed] = p.outreach.splice(idx, 1);
    p.contactedChannels = { ...(p.contactedChannels || {}), [removed.channel]: p.outreach.some(o => o.channel === removed.channel) };
    if (p.outreach.length === 0 && p.status === 'contacted') { p.status = p.drafts ? 'drafted' : 'new'; p.nextFollowUpAt = ''; }
    else if (p.status === 'contacted') { const last = new Date(p.outreach.at(-1).at); last.setDate(last.getDate() + config.defaults.followUpDays); p.nextFollowUpAt = last.toISOString().slice(0, 10); }
    p.updatedAt = nowISO();
    writeProspects(prospects);
    return p;
  }

  function deleteProspect(id) {
    const prospects = readProspects();
    const gone = prospects.find((p) => p.id === id);
    if (!gone) return false;
    for (const v of gone.art?.variants || []) fs.rmSync(artPath(v.id), { force: true });
    writeProspects(prospects.filter((p) => p.id !== id));
    return true;
  }

  async function findMobile(id, contactIndex = 0) {
    if (!clay) throw new Error('Clay is not configured on the server (set CLAY_API_KEY).');
    const prospects = readProspects();
    const p = prospects.find((x) => x.id === id);
    if (!p) return null;
    const c = p.contacts[Number(contactIndex) || 0];
    if (!c) throw new Error('No contact to look up');
    if (!c.linkedinUrl) throw new Error('Clay needs the contact\'s LinkedIn URL to find a mobile number');
    const results = await clay.runRoutine(config.routines.mobilePhone, [{ id: p.id, inputs: { 'Social Profile URL': c.linkedinUrl, 'Full Name': c.name, 'Company Name': p.business, 'Company Domain': p.domain, ...(c.email ? { 'Work Email': c.email } : {}) } }]);
    const r = results.get(p.id);
    const raw = r?.status === 'complete' ? Object.values(r.result || {}).find((v) => typeof v === 'string' && v.replace(/\D/g, '').length >= 10) : '';
    const ph = normalizePhone(raw);
    c.mobile = ph ? ph.display : clean(raw, 40);
    c.mobileE164 = ph ? ph.e164 : '';
    p.updatedAt = nowISO();
    writeProspects(prospects);
    return { prospect: p, found: Boolean(c.mobile), creditsUsed: config.creditEstimates.mobilePhone };
  }

  // ---------- campaign link (machine board drag & drop) ----------

  function linkCampaign(id, campaignId) {
    const prospects = readProspects();
    const p = prospects.find((x) => x.id === id);
    if (!p) return null;
    p.campaignId = campaignId; p.status = 'won'; p.nextFollowUpAt = ''; p.updatedAt = nowISO();
    writeProspects(prospects);
    return p;
  }
  function unlinkCampaign(id, campaignId) {
    const prospects = readProspects();
    const p = prospects.find((x) => x.id === id);
    if (!p || (campaignId && p.campaignId && p.campaignId !== campaignId)) return null;
    p.campaignId = ''; if (p.status === 'won') p.status = 'replied'; p.updatedAt = nowISO();
    writeProspects(prospects);
    return p;
  }

  // ---------- public preview ----------

  function previewByToken(token) {
    if (!/^[a-f0-9]{24}$/.test(token || '')) return null;
    const p = readProspects().find((x) => x.previewToken === token);
    return p ? { prospect: p, spec: mockupSpec(p) } : null;
  }

  // ---------- AI banner art (Gemini) ----------

  const selectedArt = (p) => (p?.art?.variants || []).find((v) => v.id === p.art.selected) || null;
  const artPath = (variantId) => path.join(ART_DIR, `${variantId}.png`);

  function artPrompt(p, direction = '') {
    const cat = catConfig(p.categoryId) || config.categories.other;
    const category = categoryById(p.categoryId)?.label || p.categoryId;
    const machine = machineById(p.machineId) || { city: '' };
    const machineCity = machine.city.split(',')[0].trim();
    const state = p.state || (p.city && p.city.trim().toLowerCase() === machineCity.toLowerCase() ? (machine.city.split(',')[1] || '').trim() : '');
    const place = p.city ? `${p.city}${state && !p.city.includes(',') ? `, ${state}` : ''}` : machine.city;
    const fill = { business: p.business, category, city: place, scene: cat.art || config.categories.other.art || '', direction: direction ? `Art direction from the advertiser: ${direction}` : '' };
    return config.art.prompt.replace(/\{\{(\w+)\}\}/g, (_, k) => fill[k] ?? '').replace(/\n{2,}/g, '\n').trim();
  }

  // Generates `count` background variants sequentially to limit provider requests.
  async function generateArt(id, { count = 1, direction = '', prompt: customPrompt, select = true } = {}) {
    if (!gemini) throw new Error('AI art is not configured on the server (set GEMINI_API_KEY).');
    const n = Math.max(1, Math.min(3, Math.round(Number(count) || 1)));
    const p = readProspects().find((x) => x.id === id);
    if (!p) return null;
    if (customPrompt !== undefined && (typeof customPrompt !== 'string' || !customPrompt.trim() || customPrompt.length > 6000)) throw new Error('Prompt must be between 1 and 6000 characters');
    if (typeof select !== 'boolean') throw new Error('Invalid art selection');
    if ((p.art?.variants?.length || 0) + n > config.art.maxVariants) throw new Error(`This lead has reached the ${config.art.maxVariants}-version limit. Delete a version before generating another.`);
    const prompt = customPrompt === undefined ? artPrompt(p, clean(direction, 300)) : customPrompt.trim();
    const logo = await logoFor(p);
    const refs = logo && logo.type !== 'image/svg+xml' ? [{ mimeType: logo.type, data: fs.readFileSync(logo.file) }] : [];
    const made = [];
    let lastErr = null;
    for (let i = 0; i < n; i++) {
      try {
        const { buffer, model } = await gemini.generateImage({ prompt, images: refs, aspectRatio: config.art.aspectRatio, imageSize: config.art.imageSize });
        const variant = { id: newId('art'), createdAt: nowISO(), model, direction: clean(direction, 300), prompt, bytes: buffer.length };
        fs.writeFileSync(artPath(variant.id), buffer);
        made.push(variant);
      } catch (err) {
        lastErr = err;
        log(`[gemini] art for ${p.business} failed: ${err.message}`);
        break;
      }
    }
    if (!made.length) throw lastErr || new Error('Gemini returned no image');
    // Re-read: generation took a while and the admin may have edited the prospect meanwhile.
    const prospects = readProspects();
    const cur = prospects.find((x) => x.id === id);
    if (!cur) { made.forEach((v) => fs.rmSync(artPath(v.id), { force: true })); return null; }
    cur.art = cur.art || { variants: [], selected: '' };
    if (cur.art.variants.length + made.length > config.art.maxVariants) {
      made.forEach((v) => fs.rmSync(artPath(v.id), { force: true }));
      throw new Error(`This lead has reached the ${config.art.maxVariants}-version limit. Delete a version before generating another.`);
    }
    cur.art.variants.push(...made);
    if (select && (!cur.art.selected || !cur.art.variants.some((v) => v.id === cur.art.selected))) cur.art.selected = made[0].id;
    cur.art.prompt = prompt;
    cur.updatedAt = nowISO();
    writeProspects(prospects);
    return { prospect: cur, made: made.map((v) => v.id), failed: lastErr ? lastErr.message : '' };
  }

  function deleteArt(id, variantId) {
    const prospects = readProspects();
    const p = prospects.find((x) => x.id === id);
    if (!p?.art?.variants?.some((v) => v.id === variantId)) return null;
    fs.rmSync(artPath(variantId), { force: true });
    p.art.variants = p.art.variants.filter((v) => v.id !== variantId);
    if (p.art.selected === variantId) p.art.selected = p.art.variants.at(-1)?.id || '';
    p.updatedAt = nowISO();
    writeProspects(prospects);
    return p;
  }

  // variantId omitted → the selected variant (what the preview page shows).
  function artFile(p, variantId) {
    const v = variantId ? (p?.art?.variants || []).find((x) => x.id === variantId) : selectedArt(p);
    if (!v) return null;
    const file = artPath(v.id);
    return fs.existsSync(file) ? { file, type: 'image/png', variant: v } : null;
  }

  // Logos come from Clay's CDN; proxy + cache them so the canvas stays same-origin (exportable).
  async function logoFor(p) {
    if (!p?.logoUrl) return null;
    const cached = fs.readdirSync(LOGO_DIR).find((f) => f.startsWith(`${p.id}.`));
    if (cached) return { file: path.join(LOGO_DIR, cached), type: { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml', gif: 'image/gif' }[cached.split('.').pop()] || 'application/octet-stream' };
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const res = await fetchImpl(p.logoUrl, { signal: ctrl.signal, redirect: 'follow' });
      clearTimeout(timer);
      if (!res.ok) return null;
      const type = (res.headers.get('content-type') || '').split(';')[0].trim();
      const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/gif': 'gif' }[type];
      if (!ext) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > 3 * 1024 * 1024) return null;
      const file = path.join(LOGO_DIR, `${p.id}.${ext}`);
      fs.writeFileSync(file, buf);
      return { file, type };
    } catch {
      return null;
    }
  }

  return {
    status, startRun, readRuns, readProspects, patchProspect, refreshMachineDistances, deleteProspect, addProspect, generateDrafts, logOutreach, unlogOutreach, findMobile, mockupSpec, previewByToken, logoFor, previewUrl,
    generateArt, deleteArt, artFile, artPrompt,
    importProspects, readImports, importFile, deleteImport, IMPORT_FIELDS, linkCampaign, unlinkCampaign,
    PROSPECT_STATUSES, OUTREACH_CHANNELS,
  };
}

module.exports = { createProspecting, haversineMiles, readCoordinates, extractPhone, normalizePhone, normalizeDomain, findWebsitePhone, normalizeAltEmails, normalizeAltPhones };
