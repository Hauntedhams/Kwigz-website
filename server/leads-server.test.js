const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { extractResults, isPublicAddress, lookupWebsite, pinnedLookup } = require('./website-lookup');
const { createOpenAIImageClient } = require('./openai-image');

const password = 'integration-test-password-only-123456';
const serverFile = path.join(__dirname, 'leads-server.js');

test('OpenAI image client generates wide PNGs and includes logo references when available', async () => {
  const calls = [];
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  const client = createOpenAIImageClient({ apiKey: 'test-key', fetchImpl: async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }), { status: 200 });
  } });
  const image = await client.generateImage({ prompt: 'A wide background' });
  assert.deepEqual(image.buffer, png);
  assert.equal(image.model, 'gpt-image-2.6-sunburst');
  assert.equal(calls[0].url, 'https://api.openai.com/v1/images/generations');
  assert.equal(calls[0].body.size, '1440x592');
  assert.equal(calls[0].body.quality, 'medium');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-key');
  await client.generateImage({ prompt: 'Match the logo colors', images: [{ mimeType: 'image/png', data: png }] });
  assert.equal(calls[1].url, 'https://api.openai.com/v1/images/edits');
  assert.equal(calls[1].body.images[0].image_url, `data:image/png;base64,${png.toString('base64')}`);
  assert.equal(calls[1].body.store, false);
  assert.throws(() => createOpenAIImageClient({ apiKey: '' }), /OPENAI_API_KEY/);
  const limited = createOpenAIImageClient({ apiKey: 'test', fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'quota' } }), { status: 429 }) });
  await assert.rejects(limited.generateImage({ prompt: 'test' }), /billing and usage limits/);
  const empty = createOpenAIImageClient({ apiKey: 'test', fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }) });
  await assert.rejects(empty.generateImage({ prompt: 'test' }), /no valid PNG/);
});

test('website lookup extracts published contact candidates without inventing addresses', () => {
  const html = `<html><body>
    <a href="mailto:hello%40example.com?subject=Hi">Email</a> Contact other@example.com
    <a href="tel:+15735550101">Call</a>
    <a href="https://www.instagram.com/localshop/?utm_source=site">Instagram</a>
    <a href="https://www.facebook.com/sharer/sharer.php">Share</a>
    <a href="https://www.linkedin.com/company/localshop/">LinkedIn</a>
    <script>const ignored = 'fake@example.com';</script>
    <script type="application/ld+json">{"@type":"LocalBusiness","address":{"@type":"PostalAddress","streetAddress":"1 Main St","addressLocality":"Poplar Bluff","addressRegion":"MO","postalCode":"63901"}}</script>
  </body></html>`;
  assert.deepEqual(extractResults(html, 'email'), ['hello@example.com', 'other@example.com']);
  assert.deepEqual(extractResults(html, 'phone'), ['(573) 555-0101']);
  assert.deepEqual(extractResults(html, 'address'), ['1 Main St, Poplar Bluff, MO, 63901']);
  assert.deepEqual(extractResults(html, 'city'), ['Poplar Bluff']);
  assert.deepEqual(extractResults(html, 'state'), ['MO']);
  assert.deepEqual(extractResults(html, 'instagram'), ['https://www.instagram.com/localshop/']);
  assert.deepEqual(extractResults(html, 'facebook'), []);
  assert.deepEqual(extractResults(html, 'linkedin'), ['https://www.linkedin.com/company/localshop/']);
  assert.deepEqual(extractResults('<p>Visit us at 1 Main St</p>', 'address'), []);
});

test('website lookup rejects private addresses and reports missing or unsupported inputs', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '100.64.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(isPublicAddress(address), false, address);
  assert.equal(isPublicAddress('8.8.8.8'), true);
  const lookup = pinnedLookup('8.8.8.8', 4);
  lookup('example.test', { all: true }, (error, addresses) => { assert.equal(error, null); assert.deepEqual(addresses, [{ address: '8.8.8.8', family: 4 }]); });
  lookup('example.test', {}, (error, address, family) => { assert.equal(error, null); assert.equal(address, '8.8.8.8'); assert.equal(family, 4); });
  await assert.rejects(lookupWebsite('', 'email'), /Add the business website/);
  await assert.rejects(lookupWebsite('https://example.com', 'website'), /Unsupported lookup field/);
  await assert.rejects(lookupWebsite('http://127.0.0.1', 'email'), /public address/);
});

test('website lookup gathers distinct results and identifies their source without hiding partial failures', async () => {
  const seen = [];
  const result = await lookupWebsite('https://shop.example', 'email', { loadPage: async (url, host) => {
    seen.push([url.pathname, host]);
    if (url.pathname === '/contact-us') throw new Error('HTTP 404');
    return { html: `<a href="mailto:${url.pathname === '/' ? 'info' : 'sales'}@shop.example">Email</a>`, source: url.href };
  } });
  assert.deepEqual(seen, [['/', 'shop.example'], ['/contact', 'shop.example'], ['/contact-us', 'shop.example']]);
  assert.deepEqual(result.results, [
    { value: 'info@shop.example', source: 'https://shop.example/' },
    { value: 'sales@shop.example', source: 'https://shop.example/contact' },
  ]);
  assert.match(result.warning, /Some website pages/);
});

test('website lookup endpoint requires authentication and does not change the lead', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-website-lookup-'));
  let instance;
  try {
    const prospect = { id: 'test-lookup', business: 'Test Lead', city: 'Phoenix', website: '', categoryId: 'tattoo', machineId: 'chopper-johns-phoenix', contacts: [], outreach: [], status: 'new', createdAt: '2026-01-01' };
    writeFileSync(path.join(dataDir, 'prospects.json'), JSON.stringify([prospect]));
    instance = await start(dataDir);
    const url = `${instance.base}/api/prospects/test-lookup/website-lookup`;
    const request = (headers) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ field: 'email' }) });
    assert.equal((await request({})).status, 401);
    const response = await request({ Authorization: `Bearer ${password}` });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Add the business website/);
    assert.deepEqual(JSON.parse(readFileSync(path.join(dataDir, 'prospects.json'), 'utf8')), [prospect]);
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('mobile admin uses an icon for the leaderboard and readable form control sizes', () => {
  const html = readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
  assert.match(html, /data-m-tab="leaders"><svg class="site-icon" aria-hidden="true"><use href="\/icons\.svg#award"/);
  assert.match(html, /function mLeaders\(\)[\s\S]*?\$\{icon\('award'\)\}/);
  assert.doesNotMatch(html, /🏆/);
  assert.match(html, /input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\), select, textarea \{ font-size: 16px !important; \}/);
  assert.match(html, /name="viewport" content="width=device-width, initial-scale=1\.0"/);
});

test('campaign modal clears hidden identity for add, booking, applications, and renewals', () => {
  const html = readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
  const start = html.indexOf('  function openCampaignModal(');
  const end = html.indexOf("  $('#campaignCancel').addEventListener", start);
  assert.ok(start >= 0 && end > start);
  const fields = {};
  for (const name of ['id', 'leadId', 'business', 'budget', 'units', 'start', 'end', 'estPlays']) {
    let value = '';
    let defaultValue = '';
    const hidden = ['id', 'leadId'].includes(name);
    fields[name] = {
      dataset: {},
      get value() { return value; },
      set value(next) {
        value = String(next);
        // Hidden inputs use the default value mode: setting value changes the reset value.
        if (hidden) defaultValue = value;
      },
      reset() { value = defaultValue; },
    };
  }
  const elements = { ...fields, namedItem: (name) => fields[name] };
  const nodes = {};
  const context = {
    form: {
      ...fields, elements,
      reset: () => Object.values(fields).forEach((field) => field.reset()),
    },
    $: (selector) => (nodes[selector] ||= {}),
    ADS: { machines: [{ id: 'machine' }], categories: [{ id: 'category' }], budgets: [{ amount: 100, units: 1 }, { amount: 200, units: 2 }], approvalDays: 3, campaignDays: 30 },
    budgetByAmount: (amount) => [{ amount: 100, units: 1 }, { amount: 200, units: 2 }].find((budget) => budget.amount === Number(amount)),
    todayISO: '2099-01-01',
    addDays: (date) => date,
    recalcModal: () => {},
    modal: { showModal: () => {} },
  };
  vm.createContext(context);
  vm.runInContext(html.slice(start, end), context);
  const open = context.openCampaignModal;
  const existing = { id: 'C-existing', leadId: 'L-existing', business: 'Existing' };
  open(existing, { isEdit: true });
  assert.equal(fields.id.value, 'C-existing');
  assert.equal(fields.leadId.value, 'L-existing');
  for (const data of [{}, { categoryId: 'category' }, { leadId: 'L-new' }, { ...existing, id: undefined }]) {
    open(existing, { isEdit: true });
    open(data);
    assert.equal(fields.id.value, '', 'new campaign must POST, never PATCH the previously edited campaign');
    assert.equal(fields.leadId.value, data.leadId || '', 'lead identity must come from the new campaign');
  }
  open(existing, { isEdit: true });
  open(existing);
  assert.equal(fields.id.value, '', 'only explicit edit mode may retain a campaign ID');
  open({ ...existing, budget: 500, units: 1 }, { isEdit: true });
  assert.equal(fields.budget.value, '500', 'editing preserves the existing price');
  open({ ...existing, budget: 500, units: 1 });
  assert.equal(fields.budget.value, '100', 'a new renewal uses the current price for the original slot count');
  open({ budget: 150, units: 2 });
  assert.equal(fields.budget.value, '200', 'an old application uses the current price for its slot count');
});

test('outcome filters match independently of outreach history', () => {
  const html = readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
  const start = html.indexOf("  function matchesFilters(p, skip = '') {");
  const end = html.indexOf('  const SORTS =', start);
  assert.ok(start >= 0 && end > start);
  const context = { lf: { outcome: 'calledNoAnswer' } };
  vm.createContext(context);
  vm.runInContext(html.slice(start, end), context);
  assert.equal(context.matchesFilters({ outcomeLabels: { calledNoAnswer: true }, outreach: [] }), true);
  assert.equal(context.matchesFilters({ outcomeLabels: { calledNoAnswer: false }, outreach: [{ channel: 'call' }] }), false);
  assert.equal(context.matchesFilters({}), false);
  context.lf.outcome = 'maybe';
  assert.equal(context.matchesFilters({ outcomeLabels: { calledNoAnswer: true, maybe: true } }), true);
  context.lf.outcome = '';
  assert.equal(context.matchesFilters({}), true);
});

test('top rated sorts by Google stars, then reviews, with unrated leads last', () => {
  const html = readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
  const start = html.indexOf('  function googleRating(');
  const end = html.indexOf('  const SORTS =', start);
  assert.ok(start >= 0 && end > start);
  const context = {};
  vm.createContext(context);
  vm.runInContext(html.slice(start, end), context);
  const leads = [
    { business: 'Missing', rating: null, reviews: 500 },
    { business: 'Low', rating: 4.7, reviews: 1000 },
    { business: 'Few', rating: 5, reviews: 2 },
    { business: 'Many', rating: '5', reviews: 30 },
    { business: 'Invalid', rating: 6, reviews: 1000 },
    { business: 'Empty', rating: '', reviews: 0 },
    { business: 'Tie', rating: 5, reviews: 30 },
  ];
  assert.deepEqual(leads.sort(context.compareTopRated).map((p) => p.business), ['Many', 'Tie', 'Few', 'Low', 'Empty', 'Invalid', 'Missing']);
  assert.match(html, /<option value="top-rated">Top rated \(Google\)<\/option>/);
  assert.match(html, /'top-rated': compareTopRated/);
});

test('advertiser company fields prioritize contacts and keep extra editors expandable', () => {
  const html = readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
  const start = html.indexOf('    const rawLink =', html.indexOf('  function prospectDetail('));
  const end = html.indexOf('    const cLink =', start);
  assert.ok(start >= 0 && end > start);
  const context = {
    p: { id: 'lead', business: 'Test', contacts: [], outreach: [], altPhones: [{ value: '555', label: '' }], altEmails: [], socials: [] },
    loc: false, contactExtrasOpen: new Set(), esc: (v) => String(v ?? ''), icon: () => '',
    channelChecked: () => false, pickEmail: () => null, socialProfile: () => '', socialSearchUrl: () => 'https://example.com',
    searchLocation: () => 'Phoenix, AZ', approximateAddress: () => false,
    CHANNEL_LABEL: { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok' },
    altEditor: (owner, id, kind) => `<editor kind="${kind}">`, linkBtn: () => '',
  };
  vm.createContext(context);
  const render = () => vm.runInContext(`(() => { ${html.slice(start, end)} return { info, socialsHtml }; })()`, context);
  let result = render();
  const positions = ['Business</a>', 'Phone</a>', 'Email</a>', 'Website</a>', 'Address</a>'].map((label) => result.info.indexOf(label));
  assert.ok(positions.every((n) => n >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.match(result.info, /aria-label="Manage extra phone numbers"/);
  assert.match(result.info, /aria-label="Manage extra emails"/);
  assert.doesNotMatch(result.info, /<editor/);
  assert.match(result.socialsHtml, /aria-label="Manage social media profiles"/);
  assert.doesNotMatch(result.socialsHtml, /social-add/);
  context.contactExtrasOpen.add('lead:phone');
  context.contactExtrasOpen.add('lead:email');
  context.contactExtrasOpen.add('lead:social');
  result = render();
  assert.match(result.info, /<editor kind="phone">/);
  assert.match(result.info, /<editor kind="email">/);
  assert.match(result.socialsHtml, /social-add/);
});

async function start(dataDir, extraEnv = {}) {
  const child = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: '0', DATA_DIR: dataDir, ADMIN_PASSWORD: password, NODE_ENV: 'production', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('Server startup timed out')), 10000);
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/http:\/\/localhost:(\d+)/);
      if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); }
    });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('exit', () => { clearTimeout(timer); reject(new Error(output)); });
  });
  return { base, child };
}

async function stop(child) {
  if (child.exitCode !== null) return;
  await new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
}

test('business revenue scenarios calculate vape payouts and additional drink sales', () => {
  const source = readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
  const start = source.indexOf('const BUSINESS_ACTIVITY_LEVELS =');
  const end = source.indexOf('// === Qualifier wizard', start);
  assert.ok(start >= 0 && end > start);
  const context = {};
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  const slow = context.businessRevenueScenario(0);
  assert.deepEqual({ sales: slow.sales, payout: slow.payout, drinksMin: slow.drinksMin, drinksMax: slow.drinksMax, revenueMin: slow.revenueMin, revenueMax: slow.revenueMax }, { sales: 80 / 6, payout: 80, drinksMin: (80 / 6) * 2, drinksMax: (80 / 6) * 3, revenueMin: (80 / 6) * 2 * 7, revenueMax: (80 / 6) * 3 * 7 });
  const packed = context.businessRevenueScenario(6);
  assert.deepEqual({ sales: packed.sales, payout: packed.payout, drinksMin: packed.drinksMin, drinksMax: packed.drinksMax, revenueMin: packed.revenueMin, revenueMax: packed.revenueMax }, { sales: 1200 / 6, payout: 1200, drinksMin: (1200 / 6) * 2, drinksMax: (1200 / 6) * 3, revenueMin: (1200 / 6) * 2 * 7, revenueMax: (1200 / 6) * 3 * 7 });
  const twentyDollarDrinks = context.businessRevenueScenario(2, 20);
  assert.equal(twentyDollarDrinks.averageDrinkPrice, 20);
  assert.equal(twentyDollarDrinks.revenueMin, (200 / 6) * 2 * 20);
  assert.equal(twentyDollarDrinks.revenueMax, (200 / 6) * 3 * 20);
});

test('advertiser revenue scenarios use an explicit customer value and conversion assumption', () => {
  const source = readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
  const start = source.indexOf('function advertiserRevenueScenario(');
  const end = source.indexOf('// === Qualifier wizard', start);
  assert.ok(start >= 0 && end > start);
  const context = {};
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  assert.deepEqual(Array.from(context.advertiserRevenueScenario([5, 10], 20, 200)), [200, 400]);
  assert.deepEqual(Array.from(context.advertiserRevenueScenario([5, 10], 20, 2500)), [2500, 5000]);
  for (const [conversion, value] of [['', 200], [20, ''], [101, 200], [-1, 200], [20, -1], [20, 'bad']]) {
    assert.equal(context.advertiserRevenueScenario([5, 10], conversion, value), null);
  }
});

test('homepage shows machine benefits before the qualification section', () => {
  const html = readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const styles = readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');
  const benefits = html.indexOf('<section class="funnel-hero"');
  const qualifier = html.indexOf('<section class="section qualify-section" id="qualify">');
  assert.ok(benefits >= 0 && qualifier > benefits);
  assert.match(html.slice(benefits, qualifier), /href="#qualify"/);
  assert.match(html.slice(benefits, html.indexOf('</section>', benefits)), /<ul class="benefit-list">/);
  assert.match(styles, /\.benefit-list\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/);
  assert.match(styles, /\.funnel-hero\s*\{\s*padding:\s*120px 0 90px;\s*align-items:\s*flex-end;/);
});

test('advertiser plan labels revenue and leads as estimates and explains its assumptions', () => {
  const html = readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(html, /Estimated monthly revenue/);
  assert.match(html, /estimated leads \/ month/);
  assert.doesNotMatch(html, /Scenario only, not a forecast or guaranteed result/);
  assert.match(html, /starting conversion is hypothetical, not measured Kwigz performance/);
  assert.match(html, /Results may be zero and revenue is not profit/);
  const examplesEnd = html.indexOf('</section>', html.indexOf('<section class="ad-examples"'));
  assert.ok(examplesEnd > 0);
  for (const text of ['Revenue is estimated leads', 'id="planSourceNote"', 'id="planSourceLink"', 'id="budgetNote"']) {
    assert.ok(html.indexOf(text) > examplesEnd, `${text} must follow the ad examples`);
  }
});

test('advertiser plan slider scales leads and price with the selected slots', () => {
  const config = { window: {} };
  vm.runInNewContext(readFileSync(path.join(__dirname, '..', 'ads-config.js'), 'utf8'), config);
  const source = readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
  const start = source.indexOf('    // Step 3: sliding-scale plan');
  const end = source.indexOf('    // Step 4: summary', start);
  assert.ok(start >= 0 && end > start);
  const elements = {};
  const getElement = (id) => (elements[id] ||= {
    textContent: '', value: '', handlers: {}, style: { setProperty() {} }, setAttribute() {}, removeAttribute() {},
    addEventListener(type, handler) { this.handlers[type] = handler; },
  });
  const answers = { categoryId: 'tattoo' };
  let summary;
  const context = {
    document: { getElementById: getElement }, ADS: config.window.KWIGZ_ADS, answers,
    money: (amount) => `$${amount}`, fmt: (value) => String(Math.round(value)),
    estimateMonthlyPlays: (machine, units) => units * 3000,
    advertiserRevenueScenario: (leads, conversion, value) => conversion === '' || value === '' ? null : leads.map((count) => count * Number(conversion) / 100 * Number(value)),
    renderSummary: (machine, budget) => { summary = budget; }, showStep() {},
  };
  getElement('planConversion').value = '20';
  vm.runInNewContext(`${source.slice(start, end)}\nrenderBudgets({ id: 'test', name: 'Test', city: 'Phoenix, AZ', adHoursPerDay: 14 });`, context);
  const slider = getElement('planRange');
  for (const [slots, leads, price] of [[1, '5–10', '$100'], [3, '15–30', '$300'], [5, '25–50', '$500']]) {
    slider.value = String(slots);
    slider.handlers.input();
    assert.equal(getElement('planLeads').textContent, leads);
    assert.equal(getElement('planAmount').textContent, price);
    assert.equal(getElement('planRevenue').textContent, `$${slots * 200}–$${slots * 400}`);
    assert.equal(getElement('planUnits').textContent, `${slots} advertising slot${slots === 1 ? '' : 's'}`);
    getElement('planContinue').handlers.click();
    assert.equal(summary.amount, slots * 100);
    assert.equal(answers.units, slots);
  }
  answers.categoryId = 'dui';
  vm.runInContext("renderBudgets({ id: 'arizona', city: 'Phoenix, AZ', name: 'Test', adHoursPerDay: 14 })", context);
  assert.equal(getElement('planCustomerValue').value, '2500');
  assert.equal(getElement('planSourceLink').hidden, false);
  vm.runInContext("renderBudgets({ id: 'missouri', city: 'Wappapello, MO', name: 'Test', adHoursPerDay: 14 })", context);
  assert.equal(getElement('planCustomerValue').value, '');
  assert.equal(getElement('planSourceLink').hidden, true);
  assert.equal(getElement('planRevenue').textContent, 'Enter valid assumptions');
  getElement('planCustomerValue').value = '500';
  getElement('planCustomerValue').handlers.input();
  assert.notEqual(getElement('planRevenue').textContent, 'Enter valid assumptions');
  for (const [category, expected] of [['barber', 40], ['hvac', 350], ['plumbing', 341], ['roofing', 1177], ['medspa', 435], ['dentist', 449]]) {
    answers.categoryId = category;
    vm.runInContext("renderBudgets({ id: 'arizona', city: 'Phoenix, AZ', name: 'Test', adHoursPerDay: 14 })", context);
    assert.equal(getElement('planCustomerValue').value, String(expected), category);
    assert.equal(getElement('planSourceLink').hidden, false, category);
    assert.equal(getElement('planSourceLink').href, config.window.KWIGZ_ADS.revenueExamples[category].sourceUrl, category);
    assert.notEqual(getElement('planRevenue').textContent, 'Enter valid assumptions', category);
  }
  answers.categoryId = 'insurance';
  vm.runInContext("renderBudgets({ id: 'arizona', city: 'Phoenix, AZ', name: 'Test', adHoursPerDay: 14 })", context);
  assert.equal(getElement('planCustomerValue').value, '', 'unresearched categories must not inherit another category\'s value');
});

test('campaign pricing assigns 1–5 slots and estimates a 33-slot rotation', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-pricing-'));
  let instance;
  try {
    instance = await start(dataDir);
    const config = { window: {} };
    vm.runInNewContext(readFileSync(path.join(__dirname, '..', 'ads-config.js'), 'utf8'), config);
    assert.deepEqual(Array.from(config.window.KWIGZ_ADS.budgets, (b) => b.amount), [100, 200, 300, 400, 500]);
    assert.equal(config.window.KWIGZ_ADS.maxUnits, 33);
    assert.deepEqual(Array.from(config.window.KWIGZ_ADS.estimatedLeadsPerSlot), [5, 10]);
    assert.equal(config.window.KWIGZ_ADS.potentialImpressionsPerSlot, 10000);
    for (const [budget, units, estPlays, categoryId] of [
      [100, 1, 3055, 'tattoo'], [200, 2, 6109, 'hvac'], [300, 3, 9164, 'bail'], [400, 4, 12218, 'dui'], [500, 5, 15273, 'dui'],
    ]) {
      const response = await fetch(`${instance.base}/api/campaigns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` },
        body: JSON.stringify({
          machineId: 'chopper-johns-phoenix', categoryId, business: 'Pricing test',
          budget, units: 999, start: '2099-01-01', end: '2099-01-30',
        }),
      });
      assert.equal(response.status, 201);
      const { campaign } = await response.json();
      assert.equal(campaign.budget, budget);
      assert.equal(campaign.units, units);
      assert.equal(campaign.estPlays, estPlays);
    }
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('slot capacity accounts for overlapping dates and preserves existing plans', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-slots-'));
  let instance;
  try {
    const legacy = { id: 'legacy', machineId: 'cousins-wappapello', categoryId: 'tattoo', business: 'Legacy', budget: 300, units: 1, estPlays: 5000, start: '2099-01-01', end: '2099-01-30', status: 'pending' };
    const oldPrice = { ...legacy, id: 'legacy-old-price', machineId: 'chopper-johns-phoenix', budget: 75 };
    const oldExclusive = { ...legacy, id: 'legacy-exclusive', machineId: 'chopper-johns-phoenix', budget: 500 };
    writeFileSync(path.join(dataDir, 'campaigns.json'), JSON.stringify([legacy, oldPrice, oldExclusive]));
    instance = await start(dataDir);
    const request = (url, method, data) => fetch(instance.base + url, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` },
      body: JSON.stringify(data),
    });
    const updated = await request('/api/campaigns/legacy', 'PATCH', { notes: 'Keep existing allocation' });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).campaign.units, 1);
    for (const [id, price] of [['legacy-old-price', 75], ['legacy-exclusive', 500]]) {
      const response = await request(`/api/campaigns/${id}`, 'PATCH', { notes: 'Keep existing plan' });
      assert.equal(response.status, 200);
      const campaign = (await response.json()).campaign;
      assert.equal(campaign.budget, price);
      assert.equal(campaign.units, 1);
    }
    const base = { machineId: legacy.machineId, categoryId: 'tattoo', business: 'Test', budget: 400, start: legacy.start, end: legacy.end };
    for (let i = 0; i < 8; i++) {
      assert.equal((await request('/api/campaigns', 'POST', base)).status, 201);
    }
    const availability = await (await fetch(`${instance.base}/api/availability`)).json();
    const machine = availability.machines.find(m => m.id === legacy.machineId);
    assert.equal(machine.usedUnits, 33);
    assert.equal(machine.counts.tattoo, 9);
    assert.equal((await request('/api/campaigns', 'POST', { ...base, budget: 75 })).status, 400);
    assert.equal((await request('/api/campaigns/legacy', 'PATCH', { budget: 500 })).status, 400);
    assert.equal((await request('/api/campaigns', 'POST', { ...base, start: '2099-01-31', end: '2099-02-28' })).status, 201);
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('public availability includes admin-added machines before and after restart', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-machines-'));
  let instance;
  try {
    instance = await start(dataDir);
    const response = await fetch(`${instance.base}/api/machines`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` },
      body: JSON.stringify({ name: 'Test Venue', city: 'Phoenix, AZ', address: 'Private address', adHoursPerDay: 12 }),
    });
    assert.equal(response.status, 200);
    const created = (await response.json()).machine;
    const check = async () => {
      const { machines } = await (await fetch(`${instance.base}/api/availability`)).json();
      const machine = machines.find(m => m.id === created.id);
      assert.deepEqual(machine, {
        id: created.id, name: 'Test Venue', city: 'Phoenix, AZ', adHoursPerDay: 12,
        counts: {}, usedUnits: 0, takenCategories: [],
      });
      assert.equal(machines.length, 3);
    };
    await check();
    await stop(instance.child);
    instance = await start(dataDir);
    await check();
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('nearest machine compares unrounded straight-line distances and ignores missing coordinates', () => {
  const html = readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
  const start = html.indexOf('  function closestMachine(');
  const end = html.indexOf('  function prospectDetail(', start);
  assert.ok(start >= 0 && end > start);
  const context = {};
  vm.createContext(context);
  vm.runInContext(html.slice(start, end), context);
  const machines = [
    { id: 'far', lat: 36.9, lng: -90.3 },
    { id: 'near', lat: 36.76, lng: -90.39 },
    { id: 'missing', lat: null, lng: null },
  ];
  assert.equal(context.closestMachine({ lat: 36.75, lng: -90.39 }, machines).machine.id, 'near');
  assert.equal(context.closestMachine({ lat: null, lng: null }, machines), null);
  assert.equal(context.closestMachine({ lat: 36.75, lng: -90.39 }, [machines[2]]), null);
  assert.deepEqual(Array.from(context.rankedMachines({ lat: 36.75, lng: -90.39 }, machines), entry => entry.machine.id), ['near', 'far', 'missing']);
  assert.deepEqual(Array.from(context.rankedMachines({ lat: null, lng: null }, machines), entry => entry.machine.id), ['far', 'near', 'missing']);
  const locations = [
    { id: 'missouri', name: 'Missouri machine', city: 'Wappapello, MO', address: 'Missouri address', lat: 36.9, lng: -90.3 },
    { id: 'phoenix', name: 'Phoenix machine', city: 'Phoenix, AZ', address: 'Phoenix address', lat: 33.495, lng: -112.0285 },
  ];
  const lead = { business: 'Phoenix Business', city: 'Phoenix', state: 'AZ', machineId: 'missouri', lat: 33.49, lng: -112.02 };
  const nearest = context.closestMachine(lead, locations);
  const route = context.machineDirections(lead, locations, nearest);
  assert.equal(route.machine.id, 'phoenix');
  assert.equal(route.nearest, true);
  assert.equal(new URL(route.url).searchParams.get('origin'), '33.49,-112.02');
  assert.equal(new URL(route.url).searchParams.get('destination'), 'Phoenix address');
  const fallback = context.machineDirections({ ...lead, lat: null, lng: null }, locations, null);
  assert.equal(fallback.machine.id, 'phoenix');
  assert.equal(fallback.nearest, false);
  assert.equal(fallback.reason, 'same city and state');
  assert.equal(new URL(fallback.url).searchParams.get('origin'), 'Phoenix Business, Phoenix, AZ');
  assert.equal(new URL(fallback.url).searchParams.get('destination'), 'Phoenix address');
  assert.equal(context.machineDirections({ ...lead, machineId: 'unknown', city: '', state: '' }, locations, null), null);
});

test('location searches and unlocated directions use the lead location, not a conflicting assignment', () => {
  const html = readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
  const start = html.indexOf('  function closestMachine(');
  const end = html.indexOf('  function prospectDetail(', start);
  const context = {};
  vm.createContext(context);
  vm.runInContext(html.slice(start, end), context);
  const machines = [
    { id: 'az', name: 'Phoenix machine', city: 'Phoenix, AZ', address: '1 Main St, Phoenix, AZ 85001' },
    { id: 'mo', name: 'Missouri machine', city: 'Wappapello, MO', address: '2 Main St, Wappapello, MO 63966' },
  ];
  const lead = { business: 'Local Business', city: 'Phoenix', state: 'AZ', address: '~3097 S Westwood Blvd area, Poplar Bluff, MO', machineId: 'az' };
  assert.equal(context.searchLocation(lead), 'Poplar Bluff, MO');
  let route = context.machineDirections(lead, machines, null);
  assert.equal(route.machine.id, 'mo');
  assert.equal(route.reason, 'only machine in the same state');
  assert.equal(route.approximate, true);
  assert.equal(new URL(route.url).searchParams.get('origin'), 'Local Business, Poplar Bluff, MO');
  assert.equal(context.machineDirections(lead, [machines[0]], null), null);
  const selectedRoute = context.machineDirections(lead, machines, null, machines[0]);
  assert.equal(selectedRoute.machine.id, 'az');
  assert.equal(new URL(selectedRoute.url).searchParams.get('destination'), machines[0].address);
  const sameCity = { id: 'poplar', name: 'Poplar machine', city: 'Poplar Bluff, Missouri', address: '3 Main St, Poplar Bluff, MO' };
  route = context.machineDirections(lead, [...machines, sameCity], null);
  assert.equal(route.machine.id, 'poplar');
  assert.equal(route.reason, 'same city and state');
  const ambiguous = { ...sameCity, id: 'poplar2' };
  assert.equal(context.machineDirections(lead, [...machines, sameCity, ambiguous], null), null);
  const sameStateAssigned = context.machineDirections({ ...lead, machineId: 'mo' }, [...machines, sameCity, ambiguous], null);
  assert.equal(sameStateAssigned.machine.id, 'mo');
  assert.equal(sameStateAssigned.reason, '');
  const noState = context.machineDirections({ business: 'Unknown', city: 'Unknown', machineId: 'az' }, machines, null);
  assert.equal(noState.machine.id, 'az');
  assert.equal(noState.reason, '');
  assert.equal(context.searchLocation({ city: 'Phoenix, Arizona' }), 'Phoenix, AZ');
  route = context.machineDirections({ business: 'Local', address: '123 Main St', city: 'Phoenix', state: 'AZ' }, machines, null);
  assert.equal(new URL(route.url).searchParams.get('origin'), '123 Main St, Phoenix, AZ');
});

test('machine and advertiser coordinates persist, validate, and update assigned distances', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-location-'));
  let instance;
  try {
    writeFileSync(path.join(dataDir, 'machines.json'), JSON.stringify([{ id: 'local', name: 'Local', city: 'Poplar Bluff', address: '', adHoursPerDay: 14 }]));
    writeFileSync(path.join(dataDir, 'prospects.json'), JSON.stringify([{ id: 'local-lead', business: 'Local lead', address: '1 Main St', city: 'Poplar Bluff', machineId: 'local', categoryId: 'tattoo', specialties: [], lat: 36.75, lng: -90.39, distanceMiles: null, contacts: [], outreach: [], status: 'new', createdAt: '2026-01-01' }]));
    instance = await start(dataDir);
    const request = (route, method, data) => fetch(instance.base + route, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` }, body: JSON.stringify(data),
    });
    const location = { address: '2 Main St, Poplar Bluff, MO', lat: '36.76', lng: '-90.39' };
    assert.equal((await request('/api/machines/local', 'PATCH', location)).status, 200);
    let leads = (await (await fetch(`${instance.base}/api/prospects`, { headers: { Authorization: `Bearer ${password}` } })).json()).prospects;
    assert.ok(leads[0].distanceMiles > 0 && leads[0].distanceMiles < 1);
    assert.equal((await request('/api/machines/local', 'PATCH', { ...location, lat: '91' })).status, 400);
    assert.equal((await request('/api/machines/local', 'PATCH', { ...location, lng: '' })).status, 400);
    assert.equal((await request('/api/machines/unknown', 'PATCH', location)).status, 404);
    assert.equal((await request('/api/prospects/local-lead', 'PATCH', { lat: 36.76, lng: -90.39 })).status, 200);
    assert.equal((await request('/api/prospects/local-lead', 'PATCH', { lat: 0 })).status, 400);
    assert.equal((await request('/api/prospects/local-lead', 'PATCH', { lat: 0, lng: 181 })).status, 400);
    assert.equal((await request('/api/machines/chopper-johns-phoenix', 'PATCH', { address: 'New address', lat: '', lng: '' })).status, 200);
    await stop(instance.child);
    instance = await start(dataDir);
    const auth = { headers: { Authorization: `Bearer ${password}` } };
    const machines = (await (await fetch(`${instance.base}/api/machines`, auth)).json()).machines;
    assert.equal(machines.find((m) => m.id === 'local').address, location.address);
    assert.equal(machines.find((m) => m.id === 'chopper-johns-phoenix').lat, null);
    leads = (await (await fetch(`${instance.base}/api/prospects`, auth)).json()).prospects;
    assert.equal(leads[0].distanceMiles, 0);
    assert.equal((await request('/api/machines/local', 'PATCH', { address: '3 Main St', lat: '', lng: '' })).status, 200);
    leads = (await (await fetch(`${instance.base}/api/prospects`, auth)).json()).prospects;
    assert.equal(leads[0].distanceMiles, null);
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('lead script and machine selection persist and invalidate stale distances', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-lead-detail-'));
  let instance;
  try {
    const lead = { id: 'test-lead', business: 'Test Lead', city: 'Phoenix', address: '1 Main St', lat: 33.49, lng: -112.02, machineId: 'chopper-johns-phoenix', categoryId: 'tattoo', distanceMiles: 1, contacts: [], outreach: [], status: 'new' };
    writeFileSync(path.join(dataDir, 'prospects.json'), JSON.stringify([lead]));
    instance = await start(dataDir);
    const patch = (data) => fetch(`${instance.base}/api/prospects/test-lead`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` },
      body: JSON.stringify(data),
    });
    const edited = await patch({ overallScript: 'Hello\nthere', machineId: 'cousins-wappapello', categoryId: 'dui' });
    assert.equal(edited.status, 200);
    const saved = (await edited.json()).prospect;
    assert.equal(saved.overallScript, 'Hello\nthere');
    assert.equal(saved.machineId, 'cousins-wappapello');
    assert.equal(saved.categoryId, 'dui');
    assert.ok(saved.distanceMiles > 1000);
    const changedAddress = (await (await patch({ address: '2 Main St' })).json()).prospect;
    assert.equal(changedAddress.lat, null);
    assert.equal(changedAddress.lng, null);
    assert.equal(changedAddress.distanceMiles, null);
    assert.equal((await patch({ machineId: 'unknown' })).status, 400);
    const logged = await fetch(`${instance.base}/api/prospects/test-lead/outreach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` },
      body: JSON.stringify({ channel: 'call', note: 'Called' }),
    });
    assert.equal((await logged.json()).prospect.contactedChannels.call, true);
    const cleared = (await (await patch({ contactedChannels: { call: false } })).json()).prospect;
    assert.equal(cleared.contactedChannels.call, false);
    assert.equal(cleared.outreach.length, 1);
    assert.equal((await patch({ contactedChannels: { call: 'false' } })).status, 400);
    const reviewed = (await (await patch({ reviewedFields: { business: true, website: true } })).json()).prospect;
    assert.deepEqual(reviewed.reviewedFields, { business: true, website: true });
    assert.equal(reviewed.outreach.length, 1);
    const unchecked = (await (await patch({ reviewedFields: { business: false } })).json()).prospect;
    assert.deepEqual(unchecked.reviewedFields, { business: false, website: true });
    assert.equal(unchecked.contactedChannels.call, false);
    assert.equal((await patch({ reviewedFields: { business: 'true' } })).status, 400);
    assert.equal((await patch({ reviewedFields: { bogus: true } })).status, 400);
    const outcomeValues = { calledNoAnswer: true, leftVoicemail: true, leftMessage: true, dmNoAnswer: true, maybe: true };
    const labeled = (await (await patch({ outcomeLabels: outcomeValues })).json()).prospect;
    assert.deepEqual(labeled.outcomeLabels, outcomeValues);
    assert.deepEqual(labeled.outreach, cleared.outreach);
    assert.equal(labeled.nextFollowUpAt, cleared.nextFollowUpAt);
    assert.equal(labeled.status, cleared.status);
    const outcomeCleared = (await (await patch({ outcomeLabels: { leftVoicemail: false } })).json()).prospect;
    assert.deepEqual(outcomeCleared.outcomeLabels, { ...outcomeValues, leftVoicemail: false });
    assert.equal((await patch({ outcomeLabels: { maybe: 'true' } })).status, 400);
    assert.equal((await patch({ outcomeLabels: { unknown: true } })).status, 400);
    assert.equal((await patch({ outcomeLabels: null })).status, 400);
    await stop(instance.child);
    instance = await start(dataDir);
    const persisted = JSON.parse(readFileSync(path.join(dataDir, 'prospects.json'), 'utf8'));
    assert.equal(persisted[0].overallScript, 'Hello\nthere');
    assert.equal(persisted[0].distanceMiles, null);
    assert.deepEqual(persisted[0].reviewedFields, { business: false, website: true });
    assert.deepEqual(persisted[0].outcomeLabels, { ...outcomeValues, leftVoicemail: false });
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Stripe mode recognizes standard and restricted live and test keys', async () => {
  for (const [key, mode] of [
    ['sk_live_mock', 'live'], ['rk_live_mock', 'live'],
    ['sk_test_mock', 'test'], ['rk_test_mock', 'test'],
  ]) {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-mode-'));
    let instance;
    try {
      instance = await start(dataDir, { STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: 'whsec_mock' });
      const response = await fetch(`${instance.base}/api/campaigns`, {
        headers: { Authorization: `Bearer ${password}` },
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).stripe.mode, mode);
    } finally {
      if (instance) await stop(instance.child);
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

test('production API protects private files and persists valid leads and campaigns', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-test-'));
  let instance;
  try {
    instance = await start(dataDir);
    const request = (url, { method = 'GET', data, auth = false } = {}) => fetch(instance.base + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${password}` } : {}) },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    assert.equal((await request('/healthz')).status, 200);
    for (const file of ['/', '/about.html', '/icons.svg', '/admin', '/Pool%20Hall%20Vending%20Machines%20and%20Cue%20Ball.png', '/IMG_1200.jpeg', '/Purple%20Ad%20Banner%20on%20Vape%20Vending%20Machine.png', '/ad-examples/tattoo-banner.jpg', '/ad-examples/tattoo-machine.jpg', '/ad-examples/alcock-law.jpg', '/ad-examples/rideout-law.png', '/ad-examples/doran-justice.jpg']) assert.equal((await request(file)).status, 200);
    for (const file of ['/.git/config', '/.env', '/server/leads-server.js', '/server/data/leads.jsonl', '/package.json']) {
      assert.equal((await request(file)).status, 404, file);
    }
    for (const route of ['/api/leads', '/api/campaigns', '/api/leads.csv', '/api/uploads/test.png']) {
      assert.equal((await request(route)).status, 401, route);
    }
    assert.equal((await request('/api/admin/login', { method: 'POST', data: { password: 'incorrect' } })).status, 401);
    assert.equal((await request('/api/admin/login', { method: 'POST', data: { password } })).status, 200);
    assert.equal((await request('/api/leads', { method: 'POST', data: null })).status, 400);
    assert.equal((await request('/api/leads', { method: 'POST', data: { email: 'invalid' } })).status, 400);
    assert.equal((await request('/api/leads', {
      method: 'POST', data: { email: 'test@example.com', banner: { dataUrl: 'data:image/png;base64,dGVzdA==' } },
    })).status, 400);
    const submitted = await request('/api/leads', {
      method: 'POST', data: { email: 'test@example.com', phone: '(602) 555-0100', type: 'business', venue: '=formula', id: 'spoof', receivedAt: 'spoof' },
    });
    assert.equal(submitted.status, 201);
    const leadId = (await submitted.json()).id;
    assert.notEqual(leadId, 'spoof');
    const list = await (await request('/api/leads', { auth: true })).json();
    assert.equal(list.leads.length, 1);
    assert.equal(list.leads[0].phone, '(602) 555-0100');
    assert.notEqual(list.leads[0].receivedAt, 'spoof');
    const csv = await (await request('/api/leads.csv', { auth: true })).text();
    assert.ok(csv.includes('(602) 555-0100'));
    assert.ok(csv.includes("'=formula"));
    assert.equal((await request(`/api/leads/${leadId}`, { auth: true, method: 'PATCH', data: { status: 'contacted', notes: 'Follow up' } })).status, 200);
    const campaign = {
      machineId: 'chopper-johns-phoenix', categoryId: 'dui', business: 'Test business',
      budget: 100, units: 999, start: '2099-01-01', end: '2099-01-30',
      status: 'pending', paymentStatus: 'unpaid', creativeStatus: 'pending',
    };
    for (const changes of [{ start: '2099-02-30' }, { budget: 1 }, { budget: 180 }, { budget: 600 }, { machineId: 'unknown' }, { categoryId: 'unknown' }]) {
      assert.equal((await request('/api/campaigns', { method: 'POST', auth: true, data: { ...campaign, ...changes } })).status, 400);
    }
    const created = await request('/api/campaigns', { method: 'POST', auth: true, data: campaign });
    assert.equal(created.status, 201);
    const saved = (await created.json()).campaign;
    assert.equal(saved.units, 1);
    assert.equal(saved.estPlays, 3055);
    const availability = await (await request('/api/availability')).json();
    assert.deepEqual(availability.machines[0].takenCategories, ['dui']);
    await stop(instance.child);
    instance = await start(dataDir);
    const persisted = await (await request('/api/leads', { auth: true })).json();
    assert.equal(persisted.leads[0].notes, 'Follow up');
    assert.equal((await (await request('/api/campaigns', { auth: true })).json()).campaigns.length, 1);
    assert.ok(readFileSync(path.join(dataDir, 'leads.jsonl'), 'utf8').includes(leadId));
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// Minimal stand-in for api.stripe.com: records requests, returns Stripe-shaped objects.
function startMockStripe() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const params = Object.fromEntries(new URLSearchParams(body));
      calls.push({ method: req.method, path: req.url, auth: req.headers.authorization, params });
      const reply = (obj) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/prices') return reply({ id: 'price_mock', unit_amount: Number(params.unit_amount) });
      if (req.url === '/payment_links') {
        if (params['managed_payments[enabled]'] !== 'false') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          const message = Object.keys(params).some((key) => key.startsWith('custom_text['))
            ? 'custom_text cannot be used with Managed Payments'
            : 'Invalid line_items[0]: the product tax code is missing. Product tax code is required for Managed Payments.';
          return res.end(JSON.stringify({ error: { message } }));
        }
        return reply({ id: 'plink_mock', url: 'https://buy.stripe.com/test_mock', active: true });
      }
      if (req.url.startsWith('/payment_links/')) return reply({ id: req.url.split('/')[2], active: false });
      if (req.url.startsWith('/subscriptions/')) {
        return reply(req.method === 'DELETE'
          ? { id: 'sub_mock', status: 'canceled' }
          : { id: 'sub_mock', status: 'active', cancel_at_period_end: true, current_period_end: Math.floor(Date.parse('2099-02-01T00:00:00Z') / 1000) });
      }
      res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: `mock: unknown ${req.url}` } }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, base: `http://127.0.0.1:${server.address().port}` })));
}

test('stripe payment links, signed webhooks, and billing shutdown', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-stripe-'));
  const webhookSecret = 'whsec_test_secret';
  const mock = await startMockStripe();
  let instance;
  try {
    instance = await start(dataDir, { STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_WEBHOOK_SECRET: webhookSecret, STRIPE_API_BASE: mock.base, SITE_URL: 'https://example.test/' });
    const request = (url, { method = 'GET', data, auth = false, headers = {}, raw } = {}) => fetch(instance.base + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${password}` } : {}), ...headers },
      body: raw !== undefined ? raw : data === undefined ? undefined : JSON.stringify(data),
    });
    const signed = (event) => {
      const payload = JSON.stringify(event);
      const t = Math.floor(Date.now() / 1000);
      const v1 = crypto.createHmac('sha256', webhookSecret).update(`${t}.${payload}`).digest('hex');
      return request('/api/stripe/webhook', { method: 'POST', raw: payload, headers: { 'Stripe-Signature': `t=${t},v1=${v1}` } });
    };
    const getCampaign = async (id) => (await (await request('/api/campaigns', { auth: true })).json()).campaigns.find((c) => c.id === id);

    assert.equal((await request('/payment-complete.html')).status, 200);
    const info = await (await request('/api/campaigns', { auth: true })).json();
    assert.deepEqual(info.stripe, { enabled: true, mode: 'test', webhook: true });

    const base = { machineId: 'chopper-johns-phoenix', business: 'Desert Ink', contactName: 'Sam', budget: 400, start: '2099-01-01', end: '2099-01-30' };
    const noEmail = (await (await request('/api/campaigns', { method: 'POST', auth: true, data: { ...base, categoryId: 'tattoo' } })).json()).campaign;
    assert.equal((await request(`/api/campaigns/${noEmail.id}/payment-link`, { method: 'POST', auth: true })).status, 400);
    assert.equal((await request(`/api/campaigns/${noEmail.id}/payment-link`, { method: 'POST' })).status, 401);

    const c = (await (await request('/api/campaigns', { method: 'POST', auth: true, data: { ...base, categoryId: 'hvac', email: 'sam@example.com' } })).json()).campaign;
    const linkRes = await request(`/api/campaigns/${c.id}/payment-link`, { method: 'POST', auth: true });
    assert.equal(linkRes.status, 200);
    const link = await linkRes.json();
    assert.equal(link.mode, 'test');
    assert.equal(link.url, `https://buy.stripe.com/test_mock?client_reference_id=${c.id}&prefilled_email=sam%40example.com`);
    assert.match(link.email.subject, /HVAC at Chopper John's/);
    assert.ok(link.email.body.includes(link.url) && link.email.body.includes('$400/month') && link.email.body.includes('Hi Sam'));
    assert.ok(link.email.body.includes('ASAP') && !/business days/.test(link.email.body));
    assert.equal(c.units, 4);
    assert.equal(c.estPlays, 12218);
    assert.ok(link.email.body.includes('4 15-second banner slots') && link.email.body.includes('12,218'));
    const priceCall = mock.calls.find((x) => x.path === '/prices');
    assert.equal(priceCall.auth, 'Bearer sk_test_mock');
    assert.equal(priceCall.params.unit_amount, '40000');
    assert.equal(priceCall.params['recurring[interval]'], 'month');
    const linkCall = mock.calls.find((x) => x.path === '/payment_links');
    assert.equal(linkCall.params['managed_payments[enabled]'], 'false');
    assert.ok(!Object.keys(linkCall.params).some((key) => key.startsWith('custom_text[')));
    assert.equal(linkCall.params['line_items[0][price]'], 'price_mock');
    assert.equal(linkCall.params['restrictions[completed_sessions][limit]'], '1');
    assert.equal(linkCall.params['subscription_data[metadata][campaignId]'], c.id);
    assert.equal(linkCall.params['after_completion[redirect][url]'], 'https://example.test/payment-complete.html?session_id={CHECKOUT_SESSION_ID}');
    // Re-sending reuses the stored link instead of creating another one.
    const before = mock.calls.length;
    assert.equal((await (await request(`/api/campaigns/${c.id}/payment-link`, { method: 'POST', auth: true })).json()).url, link.url);
    assert.equal(mock.calls.length, before);

    // Webhook security.
    assert.equal((await request('/api/stripe/webhook', { method: 'POST', raw: '{}' })).status, 400);
    assert.equal((await request('/api/stripe/webhook', { method: 'POST', raw: '{}', headers: { 'Stripe-Signature': `t=${Math.floor(Date.now() / 1000)},v1=deadbeef` } })).status, 400);
    const stale = Math.floor(Date.now() / 1000) - 3600;
    const staleSig = crypto.createHmac('sha256', webhookSecret).update(`${stale}.{}`).digest('hex');
    assert.equal((await request('/api/stripe/webhook', { method: 'POST', raw: '{}', headers: { 'Stripe-Signature': `t=${stale},v1=${staleSig}` } })).status, 400);
    assert.equal((await getCampaign(c.id)).paymentStatus, 'unpaid');

    // Customer pays → campaign flips to paid with the subscription attached.
    assert.equal((await signed({ type: 'checkout.session.completed', data: { object: { client_reference_id: c.id, customer: 'cus_mock', subscription: 'sub_mock', payment_link: 'plink_mock', customer_details: { email: 'sam@example.com' } } } })).status, 200);
    let saved = await getCampaign(c.id);
    assert.equal(saved.paymentStatus, 'paid');
    assert.equal(saved.stripeSubscriptionId, 'sub_mock');
    assert.equal(saved.stripeCustomerId, 'cus_mock');
    assert.equal(saved.subscriptionStatus, 'active');
    assert.equal((await request(`/api/campaigns/${c.id}/payment-link`, { method: 'POST', auth: true })).status, 400);

    // Monthly renewal extends the slot by one campaign period; retries of the same invoice don't double-extend.
    const renewal = { type: 'invoice.paid', data: { object: { id: 'in_2', billing_reason: 'subscription_cycle', subscription: 'sub_mock' } } };
    assert.equal((await signed(renewal)).status, 200);
    assert.equal((await getCampaign(c.id)).end, '2099-03-01');
    assert.equal((await signed(renewal)).status, 200);
    assert.equal((await getCampaign(c.id)).end, '2099-03-01');
    // Newer API shape (parent.subscription_details) is understood too.
    assert.equal((await signed({ type: 'invoice.paid', data: { object: { id: 'in_3', billing_reason: 'subscription_cycle', parent: { subscription_details: { subscription: 'sub_mock' } } } } })).status, 200);
    assert.equal((await getCampaign(c.id)).end, '2099-03-31');

    assert.equal((await signed({ type: 'invoice.payment_failed', data: { object: { id: 'in_4', subscription: 'sub_mock' } } })).status, 200);
    assert.equal((await getCampaign(c.id)).paymentStatus, 'past-due');
    assert.equal((await signed({ type: 'invoice.paid', data: { object: { id: 'in_4', billing_reason: 'subscription_cycle', subscription: 'sub_mock' } } })).status, 200);
    assert.equal((await getCampaign(c.id)).paymentStatus, 'paid');

    // Unknown events and unmatched campaigns are acknowledged without changes.
    assert.equal((await signed({ type: 'charge.refunded', data: { object: { id: 'ch_1' } } })).status, 200);
    assert.equal((await signed({ type: 'checkout.session.completed', data: { object: { client_reference_id: 'C-nope' } } })).status, 200);

    // Admin stops billing → Stripe asked to cancel at period end.
    assert.equal((await request(`/api/campaigns/${c.id}/stop-billing`, { method: 'POST', auth: true, data: {} })).status, 200);
    saved = await getCampaign(c.id);
    assert.equal(saved.billingEndsAt, '2099-02-01');
    assert.equal(mock.calls.at(-1).params.cancel_at_period_end, 'true');
    assert.equal((await signed({ type: 'customer.subscription.deleted', data: { object: { id: 'sub_mock' } } })).status, 200);
    saved = await getCampaign(c.id);
    assert.equal(saved.subscriptionStatus, 'canceled');
    assert.equal(saved.status, 'pending', 'paid campaigns are not cancelled when billing stops — they run out their end date');

    // Cancelling an unpaid campaign with a link deactivates the link so nobody pays for a dead slot.
    const other = (await (await request('/api/campaigns', { method: 'POST', auth: true, data: { ...base, categoryId: 'plumbing', email: 'pat@example.com' } })).json()).campaign;
    assert.equal((await request(`/api/campaigns/${other.id}/payment-link`, { method: 'POST', auth: true })).status, 200);
    assert.equal((await request(`/api/campaigns/${other.id}`, { method: 'PATCH', auth: true, data: { status: 'cancelled' } })).status, 200);
    assert.ok(mock.calls.some((x) => x.path === '/payment_links/plink_mock' && x.params.active === 'false'));
    assert.equal((await request(`/api/campaigns/${other.id}/stop-billing`, { method: 'POST', auth: true, data: {} })).status, 400);
  } finally {
    if (instance) await stop(instance.child);
    await new Promise((resolve) => mock.server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('production with a Stripe key requires the webhook secret', async () => {
  const child = spawn(process.execPath, [serverFile], {
    env: { ...process.env, NODE_ENV: 'production', DATA_DIR: tmpdir(), ADMIN_PASSWORD: password, STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let output = '';
  child.stderr.on('data', chunk => { output += chunk; });
  const code = await new Promise(resolve => child.once('exit', resolve));
  assert.notEqual(code, 0);
  assert.match(output, /STRIPE_WEBHOOK_SECRET/);
});

test('production refuses missing or weak admin passwords', async () => {
  const child = spawn(process.execPath, [serverFile], {
    env: { ...process.env, NODE_ENV: 'production', ADMIN_PASSWORD: '', LEADS_TOKEN: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let output = '';
  child.stderr.on('data', chunk => { output += chunk; });
  const code = await new Promise(resolve => child.once('exit', resolve));
  assert.notEqual(code, 0);
  assert.match(output, /at least 24 characters/);
});

// ---------- prospecting (Clay lead generation) ----------

const prospectingLib = require('./prospecting');
const { startFakeClay } = require('./fake-clay');

test('phone extraction prefers tel: links and rejects non-NANP numbers', () => {
  assert.deepEqual(prospectingLib.normalizePhone('602-955-0055'), { e164: '+16029550055', display: '(602) 955-0055' });
  assert.deepEqual(prospectingLib.normalizePhone('1 (480) 555-1234'), { e164: '+14805551234', display: '(480) 555-1234' });
  assert.equal(prospectingLib.normalizePhone('123-456-7890'), null);
  assert.equal(prospectingLib.normalizePhone('555-555-5555'), null);
  const html = '<a href="tel:+16029550055">Call</a> <p>Office: 480.555.0199</p> <p>Zip 85016 · est. 2024 · 2547 E Indian School</p>';
  assert.equal(prospectingLib.extractPhone(html).display, '(602) 955-0055');
  assert.equal(prospectingLib.extractPhone('<p>no numbers here</p>'), null);
  assert.ok(Math.abs(prospectingLib.haversineMiles(33.495, -112.0285, 33.508479, -111.98475) - 2.69) < 0.05);
});

test('website phone lookup reads the homepage, then the contact page', async () => {
  const site = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/') return res.end('<html><body>Welcome. No phone on the home page.</body></html>');
    if (req.url === '/contact') return res.end('<html><body><a href="tel:(602) 555-0142">Call us</a></body></html>');
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  try {
    const phone = await prospectingLib.findWebsitePhone(`http://127.0.0.1:${site.address().port}`, { timeoutMs: 2000 });
    assert.equal(phone.display, '(602) 555-0142');
    assert.match(phone.source, /\/contact$/);
    assert.equal(await prospectingLib.findWebsitePhone('ftp://example.com'), null);
  } finally {
    await new Promise((resolve) => site.close(resolve));
  }
});

test('lead generation: Clay search → enrich → radius → contacts → emails → drafts → outreach → follow-up', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-prospecting-'));
  const clay = await startFakeClay();
  let instance;
  try {
    instance = await start(dataDir, { CLAY_API_KEY: 'test-clay-key', CLAY_API_BASE: clay.base, OPENAI_API_KEY: 'test-openai-key', OPENAI_API_BASE: `${clay.base}/v1`, SITE_URL: 'https://kwigz.test' });
    const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` };
    const call = async (method, p, body) => {
      const res = await fetch(`${instance.base}${p}`, { method, headers: auth, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, data: await res.json() };
    };

    // Admin-only.
    assert.equal((await fetch(`${instance.base}/api/prospects`)).status, 401);
    assert.equal((await fetch(`${instance.base}/api/prospecting/status`)).status, 401);

    const status = await call('GET', '/api/prospecting/status');
    assert.equal(status.data.clay.configured, true);
    assert.equal(status.data.openai.configured, true);
    assert.equal(status.data.categories.find((c) => c.id === 'dui').configured, true);
    assert.equal(status.data.machines[0].geo, true);
    const credits = await call('GET', '/api/prospecting/credits');
    assert.equal(credits.data.balance, 500);

    assert.equal((await call('POST', '/api/prospecting/runs', { categoryId: 'nope', machineId: 'chopper-johns-phoenix' })).status, 400);

    // Step 1 — generate leads (phones off: no outbound web requests in tests).
    const started = await call('POST', '/api/prospecting/runs', { categoryId: 'dui', machineId: 'chopper-johns-phoenix', limit: 5, radiusMiles: 20, findPhones: false });
    assert.equal(started.status, 202);
    assert.equal(started.data.run.status, 'queued');
    assert.equal((await call('POST', '/api/prospecting/runs', { categoryId: 'dui', machineId: 'chopper-johns-phoenix' })).status, 400, 'one run at a time');
    let run;
    for (let i = 0; i < 100; i++) {
      run = (await call('GET', `/api/prospecting/runs/${started.data.run.id}`)).data.run;
      if (['done', 'failed'].includes(run.status)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(run.status, 'done', run.error);
    assert.deepEqual({ candidates: run.counts.candidates, inRadius: run.counts.inRadius, saved: run.counts.saved, emailsFound: run.counts.emailsFound }, { candidates: 5, inRadius: 4, saved: 4, emailsFound: 2 });
    assert.equal(run.creditsUsed, 5.8, '5 enrich × 0.5 + 3 emails × 1.1');
    const searchQuery = clay.calls.find((c) => c.path === '/search/query-mode').body.query;
    assert.match(searchQuery, /industry in \("Law Practice", "Legal Services"\)/);
    assert.match(searchQuery, /city in \("Phoenix", .*"Scottsdale"/);
    assert.match(searchQuery, /description contains \("DUI"/);

    let { prospects } = (await call('GET', '/api/prospects')).data;
    assert.equal(prospects.length, 4);
    assert.ok(!prospects.some((p) => p.domain === 'faraway.example'), 'Tucson is outside the 20 mile radius');
    const nova = prospects.find((p) => p.domain === 'novalawaz.com');
    assert.equal(nova.distanceMiles, 2.7);
    assert.equal(nova.contacts[0].name, 'Ryan Tait', 'founding partner outranks associate');
    assert.equal(nova.contacts[0].email, 'ryan@novalawaz.com');
    assert.equal(nova.address, '4455 E Camelback Rd, Phoenix, AZ 85018');
    assert.ok(nova.score > prospects.find((p) => p.domain === 'bigfirm.example').score, 'small local firm outscores a 500-person firm');
    assert.equal(nova.status, 'new');
    assert.equal(nova.mockup.tagline, 'DUI Defense');
    assert.equal(nova.mockup.plays, 3055);

    // Re-running skips businesses already saved.
    const again = await call('POST', '/api/prospecting/runs', { categoryId: 'dui', machineId: 'chopper-johns-phoenix', limit: 5, findPhones: false });
    for (let i = 0; i < 100; i++) {
      run = (await call('GET', `/api/prospecting/runs/${again.data.run.id}`)).data.run;
      if (['done', 'failed'].includes(run.status)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(run.status, 'failed');
    assert.match(run.error, /already in your prospect list or was ruled out/);
    assert.equal(clay.calls.filter((c) => /\/routines\/.*\/run$/.test(c.path)).length, 2, "second run enriches nothing — ruled-out businesses are remembered");

    // Step 2 — drafts + preview link.
    const generated = await call('POST', '/api/prospects/generate', { categoryId: 'dui' });
    assert.equal(generated.data.count, 4);
    ({ prospects } = (await call('GET', '/api/prospects')).data);
    const drafted = prospects.find((p) => p.id === nova.id);
    assert.equal(drafted.status, 'drafted');
    assert.match(drafted.previewUrl, /^https:\/\/kwigz\.test\/preview\/[a-f0-9]{24}$/);
    assert.match(drafted.drafts.email.subject, /Nova Law Group on the screen at Chopper John's/);
    assert.match(drafted.drafts.email.body, /^Hi Ryan,/);
    assert.ok(drafted.drafts.email.body.includes(drafted.previewUrl));
    assert.ok(drafted.drafts.email.body.includes('"DUI Defense"'));
    assert.ok(drafted.drafts.sms.includes('$100/mo'));
    assert.ok(drafted.drafts.linkedin.note.length <= 300);

    // Public preview page + JSON + logo proxy need no auth and expose no contact data.
    const token = drafted.previewUrl.split('/').pop();
    const page = await fetch(`${instance.base}/preview/${token}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /mockup\.js/);
    const pub = await fetch(`${instance.base}/api/preview/${token}`);
    assert.equal(pub.status, 200);
    const pubData = await pub.json();
    assert.equal(pubData.mockup.business, 'Nova Law Group');
    assert.equal(pubData.mockup.machine.name, "Chopper John's");
    assert.equal(JSON.stringify(pubData).includes('ryan@'), false);
    const logo = await fetch(`${instance.base}${pubData.logoUrl}`);
    assert.equal(logo.status, 200);
    assert.equal(logo.headers.get('content-type'), 'image/png');
    assert.equal((await fetch(`${instance.base}/api/preview/${'0'.repeat(24)}`)).status, 404);
    assert.equal(pubData.artUrl, '', 'no AI art yet → classic banner');

    // AI banner art: OpenAI paints the background (logo sent as a reference), real text stays client-side.
    assert.equal((await fetch(`${instance.base}/api/prospects/${nova.id}/art`, { method: 'POST' })).status, 401);
    const art = await call('POST', `/api/prospects/${nova.id}/art`, { count: 1, direction: 'gold accents' });
    assert.equal(art.status, 200, JSON.stringify(art.data));
    assert.equal(art.data.made.length, 1);
    assert.equal(art.data.prospect.art.selected, art.data.made[0]);
    assert.equal(art.data.prospect.art.variants[0].model, 'gpt-image-2.6-sunburst');
    assert.match(art.data.prospect.art.prompt, /for a DUI \/ Criminal Defense business called "Nova Law Group" in Phoenix/);
    assert.match(art.data.prospect.art.prompt, /in Phoenix, Arizona\.\nScene: a dim city street/);
    assert.match(art.data.prospect.art.prompt, /gold accents/);
    const imageCall = clay.calls.find((c) => c.path === '/v1/images/edits');
    assert.equal(imageCall.body.size, '1440x592');
    assert.equal(imageCall.body.images.length, 1, 'logo attached as a color reference');
    assert.equal(imageCall.body.store, false);
    const vid = art.data.made[0];
    const artImg = await fetch(`${instance.base}/api/prospects/${nova.id}/art/${vid}`, { headers: auth });
    assert.equal(artImg.status, 200);
    assert.equal(artImg.headers.get('content-type'), 'image/png');
    const pubArt = await (await fetch(`${instance.base}/api/preview/${token}`)).json();
    assert.equal(pubArt.mockup.art, true);
    assert.equal(pubArt.artUrl, `/api/preview/${token}/art`);
    assert.equal((await fetch(`${instance.base}${pubArt.artUrl}`)).status, 200, 'public preview serves the selected art');
    assert.equal((await call('PATCH', `/api/prospects/${nova.id}`, { artSelected: 'art-nope' })).status, 400);
    const classic = await call('PATCH', `/api/prospects/${nova.id}`, { artSelected: '' });
    assert.equal(classic.data.prospect.art.selected, '');
    assert.equal((await fetch(`${instance.base}/api/preview/${token}/art`)).status, 404, 'deselected → no public art');
    assert.equal((await call('DELETE', `/api/prospects/${nova.id}/art/${vid}`)).data.prospect.art.variants.length, 0);
    assert.equal(existsSync(path.join(dataDir, 'art', `${vid}.png`)), false, 'file removed with the variant');

    // "Send" logs the touch and schedules the follow-up.
    const sent = await call('POST', `/api/prospects/${nova.id}/outreach`, { channel: 'email' });
    assert.equal(sent.data.prospect.status, 'contacted');
    const expected = new Date(); expected.setDate(expected.getDate() + 2);
    assert.equal(sent.data.prospect.nextFollowUpAt, expected.toISOString().slice(0, 10));
    assert.equal(sent.data.prospect.outreach[0].channel, 'email');
    assert.equal((await call('POST', `/api/prospects/${nova.id}/outreach`, { channel: 'fax' })).status, 400);

    // Edits: phone, contact email, drafts, status, follow-up date.
    const patched = await call('PATCH', `/api/prospects/${nova.id}`, { phone: '602 555 0100', nextFollowUpAt: '2099-01-02', drafts: { sms: 'custom text' }, contacts: [{ ...nova.contacts[0], email: 'new@novalawaz.com' }] });
    assert.equal(patched.data.prospect.phone, '(602) 555-0100');
    assert.equal(patched.data.prospect.phoneE164, '+16025550100');
    assert.equal(patched.data.prospect.nextFollowUpAt, '2099-01-02');
    assert.equal(patched.data.prospect.drafts.sms, 'custom text');
    assert.equal(patched.data.prospect.contacts[0].email, 'new@novalawaz.com');
    assert.equal((await call('PATCH', `/api/prospects/${nova.id}`, { status: 'bogus' })).status, 400);
    const won = await call('PATCH', `/api/prospects/${nova.id}`, { status: 'won' });
    assert.equal(won.data.prospect.nextFollowUpAt, '', 'closing a prospect clears the reminder');

    // Mobile lookup goes through Clay.
    const mobile = await call('POST', `/api/prospects/${nova.id}/find-mobile`, { contact: 0 });
    assert.equal(mobile.data.found, true);
    assert.equal(mobile.data.prospect.contacts[0].mobile, '(602) 555-0199');

    assert.equal((await call('DELETE', `/api/prospects/${nova.id}`)).status, 200);
    assert.equal((await call('DELETE', `/api/prospects/${nova.id}`)).status, 404);
    assert.equal(JSON.parse(readFileSync(path.join(dataDir, 'prospects.json'), 'utf8')).length, 3);
  } finally {
    if (instance) await stop(instance.child);
    await clay.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('without CLAY_API_KEY the prospecting tools report as not configured', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-noclay-'));
  let instance;
  try {
    instance = await start(dataDir, { CLAY_API_KEY: '' });
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` };
    const status = await (await fetch(`${instance.base}/api/prospecting/status`, { headers })).json();
    assert.equal(status.clay.configured, false);
    const run = await fetch(`${instance.base}/api/prospecting/runs`, { method: 'POST', headers, body: JSON.stringify({ categoryId: 'dui', machineId: 'chopper-johns-phoenix' }) });
    assert.equal(run.status, 400);
    assert.match((await run.json()).error, /CLAY_API_KEY/);
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('gemini client: model fallback, blocked prompts, and daily quota are reported clearly', async () => {
  const { createGeminiClient } = require('./gemini');
  const fake = await startFakeClay({ geminiQuota: 2 });
  try {
    const g = createGeminiClient({ apiKey: 'test-gemini-key', base: `${fake.base}/v1beta`, model: 'gemini-missing-model', maxRetries: 0 });
    const img = await g.generateImage({ prompt: 'desert at dusk' });
    assert.equal(img.mimeType, 'image/png');
    assert.ok(img.buffer.length > 50 && img.buffer.subarray(1, 4).toString() === 'PNG');
    assert.equal(img.model, 'gemini-nano-banana-2.1');
    assert.equal(g.model, 'gemini-nano-banana-2.1', 'client remembers the working model');
    await assert.rejects(g.generateImage({ prompt: 'something blocked' }), /no image/);
    await assert.rejects(g.generateImage({ prompt: 'desert' }), /quota or rate limit reached/);
    assert.throws(() => createGeminiClient({ apiKey: '' }), /GEMINI_API_KEY/);
  } finally { await fake.close(); }
});

test('without OPENAI_API_KEY art generation reports as not configured', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-nogemini-'));
  let instance;
  try {
    instance = await start(dataDir, { CLAY_API_KEY: '', OPENAI_API_KEY: '' });
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` };
    const status = await (await fetch(`${instance.base}/api/prospecting/status`, { headers })).json();
    assert.equal(status.openai.configured, false);
    const res = await fetch(`${instance.base}/api/prospects/nope/art`, { method: 'POST', headers, body: '{}' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /OPENAI_API_KEY/);
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('lead search prompt includes criteria and existing businesses without contact information', () => {
  const html = readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
  const start = html.indexOf('  function buildLeadSearchPrompt(');
  const end = html.indexOf('  function populateLeadPromptMachines(', start);
  assert.ok(start >= 0 && end > start);
  const context = {};
  vm.createContext(context);
  vm.runInContext(html.slice(start, end), context);
  const prompt = context.buildLeadSearchPrompt({
    machine: { name: 'Test Machine', address: '1 Main St, Phoenix, AZ' },
    category: 'tattoo shops', radius: 10, count: 25,
    existing: [{ business: 'Existing Shop', city: 'Phoenix', state: 'AZ', email: 'private@example.test' }, { business: 'Second Branch', address: '2 Main St' }],
  });
  assert.match(prompt, /25 real, currently operating tattoo shops within 10 miles/);
  assert.match(prompt, /Test Machine, 1 Main St, Phoenix, AZ/);
  assert.match(prompt, /Existing Shop — Phoenix, AZ/);
  assert.match(prompt, /Second Branch — 2 Main St/);
  assert.doesNotMatch(prompt, /private@example\.test/);
  assert.match(prompt, /Name,Phone,Website,Address,City,State,Email,Category,Latitude,Longitude,Rating,Reviews,Maps URL,Notes/);
  assert.throws(() => context.buildLeadSearchPrompt({ machine: { name: 'No address' }, category: 'shops', radius: 10, count: 1, existing: [] }), /address or coordinates/);
});

test('auto-sorted imports do not use manual category or machine fallbacks', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-auto-import-'));
  let instance;
  try {
    instance = await start(dataDir);
    const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` };
    const response = await fetch(`${instance.base}/api/prospecting/imports`, { method: 'POST', headers: auth, body: JSON.stringify({
      targetType: 'advertiser', autoSort: true, categoryId: 'dui', machineId: 'cousins-wappapello', findPhones: false,
      rows: [
        { business: 'Phoenix Tattoo', city: 'Phoenix', state: 'AZ', lat: '33.49', lng: '-112.02' },
        { business: 'Mystery Company' },
        { business: 'Unknown Tattoo', city: 'Unknown City' },
        { business: 'Sunset Tavern', city: 'Phoenix' },
      ],
    }) });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    const byName = (name) => data.prospects.find((p) => p.business === name);
    assert.equal(byName('Phoenix Tattoo').categoryId, 'tattoo');
    assert.equal(byName('Phoenix Tattoo').state, 'AZ');
    assert.equal(byName('Phoenix Tattoo').machineId, 'chopper-johns-phoenix');
    assert.deepEqual(byName('Phoenix Tattoo').autoSortReview, []);
    assert.equal(byName('Mystery Company').categoryId, 'other');
    assert.equal(byName('Mystery Company').city, '');
    assert.equal(byName('Mystery Company').machineId, '');
    assert.deepEqual(byName('Mystery Company').autoSortReview, ['type and category', 'machine']);
    assert.equal(byName('Unknown Tattoo').categoryId, 'tattoo');
    assert.equal(byName('Unknown Tattoo').machineId, '');
    assert.deepEqual(byName('Unknown Tattoo').autoSortReview, ['machine']);
    assert.equal(byName('Sunset Tavern').leadType, 'location');
    assert.equal(byName('Sunset Tavern').machineId, 'chopper-johns-phoenix');
    assert.equal(data.import.autoSort.review, 2);
    const review = await fetch(`${instance.base}/api/prospects/${byName('Mystery Company').id}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ autoSortReviewed: true, machineId: 'chopper-johns-phoenix' }) });
    assert.equal(review.status, 200);
    assert.deepEqual((await review.json()).prospect.autoSortReview, []);
    const updated = await fetch(`${instance.base}/api/prospects/${byName('Phoenix Tattoo').id}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ state: 'Arizona', reviewedFields: { state: true } }) });
    assert.equal(updated.status, 200);
    const updatedLead = (await updated.json()).prospect;
    assert.equal(updatedLead.state, 'Arizona');
    assert.equal(updatedLead.lat, null);
    assert.equal(updatedLead.lng, null);
    assert.equal(updatedLead.reviewedFields.state, true);
    const saved = await (await fetch(`${instance.base}/api/prospects`, { headers: auth })).json();
    assert.equal(saved.prospects.find((p) => p.id === updatedLead.id).state, 'Arizona');
    const importRows = async (rows) => (await fetch(`${instance.base}/api/prospecting/imports`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ categoryId: 'tattoo', machineId: 'chopper-johns-phoenix', findPhones: false, rows }),
    })).json();
    const manual = await importRows([{ business: 'Location Not Provided' }]);
    assert.equal(manual.prospects[0].city, '');
    const merged = await importRows([{ business: 'Location Not Provided', state: 'MO' }]);
    assert.equal(merged.merged[0].state, 'MO');
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('manual import: Google Maps rows become prospects, dedupe, drafts/mockup/art work, outreach boxes toggle', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-import-'));
  const fake = await startFakeClay();
  let instance;
  try {
    instance = await start(dataDir, { CLAY_API_KEY: '', OPENAI_API_KEY: 'test-openai-key', OPENAI_API_BASE: `${fake.base}/v1`, SITE_URL: 'https://kwigz.test' });
    const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` };
    const call = async (method, p, body) => { const res = await fetch(`${instance.base}${p}`, { method, headers: auth, body: body ? JSON.stringify(body) : undefined }); return { status: res.status, data: await res.json() }; };

    const raw = 'Name\tPhone\tWebsite\tAddress\tRating\nSuzuki Law Offices\t(602) 682-5270\tsuzukilawoffices.com\t2929 E Camelback Rd, Phoenix, AZ 85016\t4.9\n';
    const rows = [
      { business: 'Suzuki Law Offices', phone: '(602) 682-5270', website: 'suzukilawoffices.com', address: '2929 E Camelback Rd, Phoenix, AZ 85016', rating: '4.9', reviews: '212', lat: '33.5093', lng: '-112.0127', contactName: 'Richard Suzuki', email: 'RJ@suzukilawoffices.com', linkedinUrl: 'https://www.linkedin.com/in/richard-suzuki/' },
      { business: 'Nova Law Group', website: 'https://www.novalawaz.com/', address: '4455 E Camelback Rd, Phoenix, AZ 85018' },
      { business: '' },
      { business: 'suzuki law offices', website: 'suzukilawoffices.com' },
    ];
    assert.equal((await call('POST', '/api/prospecting/imports', { categoryId: 'dui', machineId: 'nope', rows })).status, 400);
    const imp = await call('POST', '/api/prospecting/imports', { categoryId: 'dui', machineId: 'chopper-johns-phoenix', rows, raw, filename: 'maps export.tsv', findPhones: false });
    assert.equal(imp.status, 200, JSON.stringify(imp.data));
    assert.deepEqual({ imported: imp.data.import.imported, merged: imp.data.import.merged, duplicates: imp.data.import.duplicates, skipped: imp.data.import.skipped }, { imported: 2, merged: 0, duplicates: 1, skipped: 1 }, 'same-file duplicate with nothing new is counted, not re-added');
    const suzuki = imp.data.prospects.find((p) => p.domain === 'suzukilawoffices.com');
    assert.equal(suzuki.source, 'import');
    assert.equal(suzuki.phone, '(602) 682-5270');
    assert.equal(suzuki.phoneE164, '+16026825270');
    assert.equal(suzuki.city, 'Phoenix');
    assert.equal(suzuki.distanceMiles, 1.3);
    assert.equal(suzuki.contacts[0].name, 'Richard Suzuki');
    assert.equal(suzuki.contacts[0].firstName, 'Richard');
    assert.equal(suzuki.contacts[0].email, 'rj@suzukilawoffices.com');
    assert.match(suzuki.logoUrl, /faviconV2.*suzukilawoffices\.com/, 'logo falls back to the site favicon');
    assert.ok(suzuki.score > imp.data.prospects.find((p) => p.domain === 'novalawaz.com').score, 'rating + distance + phone score higher');
    const nova = imp.data.prospects.find((p) => p.domain === 'novalawaz.com');
    assert.equal(nova.website, 'https://www.novalawaz.com/');
    assert.equal(nova.contacts.length, 0);

    // Import record + file are viewable; status lists imports.
    const list = await call('GET', '/api/prospecting/imports');
    assert.equal(list.data.imports[0].filename, 'maps export.tsv');
    const file = await fetch(`${instance.base}/api/prospecting/imports/${imp.data.import.id}/file`, { headers: auth });
    assert.equal(file.status, 200);
    assert.equal(await file.text(), raw);
    assert.equal((await call('GET', '/api/prospecting/status')).data.imports[0].id, imp.data.import.id);

    // Same pipeline as Clay leads: drafts, preview, art — with Clay not configured at all.
    const gen = await call('POST', '/api/prospects/generate', { ids: [suzuki.id] });
    assert.equal(gen.data.count, 1);
    const { prospects } = (await call('GET', '/api/prospects')).data;
    const s2 = prospects.find((p) => p.id === suzuki.id);
    assert.match(s2.drafts.email.body, /^Hi Richard,/);
    assert.equal(s2.mockup.phone, '(602) 682-5270');
    assert.equal(s2.mockup.tagline, 'DUI & Criminal Defense', 'imports use the category tagline, not a Maps category string');
    const token = s2.previewUrl.split('/').pop();
    assert.equal((await fetch(`${instance.base}/api/preview/${token}`)).status, 200);
    const art = await call('POST', `/api/prospects/${suzuki.id}/art`, {});
    assert.equal(art.status, 200, JSON.stringify(art.data));
    assert.match(art.data.prospect.art.prompt, /"Suzuki Law Offices" in Phoenix/);
    const prompt = await call('GET', `/api/prospects/${suzuki.id}/art/prompt`);
    assert.equal(prompt.status, 200);
    assert.match(prompt.data.prompt, /Suzuki Law Offices/);
    assert.match(prompt.data.prompt, /Phoenix, AZ/);
    await call('PATCH', `/api/prospects/${suzuki.id}`, { city: 'Poplar Bluff' });
    const distantPrompt = await call('GET', `/api/prospects/${suzuki.id}/art/prompt`);
    assert.match(distantPrompt.data.prompt, /Poplar Bluff/);
    assert.doesNotMatch(distantPrompt.data.prompt, /Poplar Bluff, AZ/);
    await call('PATCH', `/api/prospects/${suzuki.id}`, { city: 'Phoenix' });
    assert.equal((await call('POST', `/api/prospects/${suzuki.id}/art`, { prompt: ' ' })).status, 400);
    const custom = await call('POST', `/api/prospects/${suzuki.id}/art`, { prompt: 'Custom background: bright gold, no text', select: false });
    assert.equal(custom.status, 200);
    assert.equal(custom.data.prospect.art.selected, art.data.prospect.art.selected);
    assert.equal(custom.data.prospect.art.variants[1].prompt, 'Custom background: bright gold, no text');
    assert.ok(fake.calls.some((c) => c.path.startsWith('/v1/images/') && c.body.prompt === 'Custom background: bright gold, no text'));
    assert.equal((await call('POST', `/api/prospects/${suzuki.id}/art`, { count: 3, select: false })).status, 200);
    const six = await call('POST', `/api/prospects/${suzuki.id}/art`, { select: false });
    assert.equal(six.data.prospect.art.variants.length, 6);
    const original = six.data.prospect.art.variants.map((v) => v.id);
    assert.equal((await call('POST', `/api/prospects/${suzuki.id}/art`, { select: false })).status, 400);
    assert.deepEqual((await call('GET', '/api/prospects')).data.prospects.find((p) => p.id === suzuki.id).art.variants.map((v) => v.id), original);
    assert.ok(original.every((id) => existsSync(path.join(dataDir, 'art', `${id}.png`))));
    const editedLead = await call('PATCH', `/api/prospects/${suzuki.id}`, { business: 'Updated Business', phone: '(602) 555-0199' });
    assert.equal(editedLead.data.prospect.mockup.business, 'Updated Business');
    assert.equal(editedLead.data.prospect.mockup.phone, '(602) 555-0199');
    await call('PATCH', `/api/prospects/${suzuki.id}`, { business: suzuki.business, phone: suzuki.phone });

    // Outreach tab checkboxes: tick → logged, follow-up flag explicit, untick → removed and status rolls back.
    const email = await call('POST', `/api/prospects/${suzuki.id}/outreach`, { channel: 'email', note: 'Marked done' });
    assert.equal(email.data.prospect.status, 'contacted');
    assert.equal(email.data.prospect.outreach[0].followUp, false);
    const fu = await call('POST', `/api/prospects/${suzuki.id}/outreach`, { channel: 'other', note: 'Follow-up', followUp: true });
    assert.equal(fu.data.prospect.outreach[1].followUp, true);
    const un1 = await call('DELETE', `/api/prospects/${suzuki.id}/outreach?channel=follow-up`);
    assert.equal(un1.data.prospect.outreach.length, 1);
    assert.equal(un1.data.prospect.status, 'contacted');
    const un2 = await call('DELETE', `/api/prospects/${suzuki.id}/outreach?channel=email`);
    assert.equal(un2.data.prospect.outreach.length, 0);
    assert.equal(un2.data.prospect.status, 'drafted', 'no touches left → back to drafted');
    assert.equal(un2.data.prospect.nextFollowUpAt, '');

    assert.equal((await call('DELETE', `/api/prospecting/imports/${imp.data.import.id}`)).status, 200);
    assert.equal((await fetch(`${instance.base}/api/prospecting/imports/${imp.data.import.id}/file`, { headers: auth })).status, 404);
    assert.equal((await call('GET', '/api/prospects')).data.count, 2, 'deleting the import record keeps the leads');

    // A later bulk list containing the same firms fills in blanks instead of duplicating them.
    const bulk = await call('POST', '/api/prospecting/imports', { categoryId: 'dui', machineId: 'chopper-johns-phoenix', findPhones: false, rows: [
      { business: 'Nova Law Group, PLLC', phone: '602-555-0142', contactName: 'Ryan Tait', contactTitle: 'Founding Partner', linkedinUrl: 'https://www.linkedin.com/in/r-t-10789514/', rating: '4.7', lat: '33.508479', lng: '-111.98475' },
      { business: 'SUZUKI LAW OFFICES', website: 'https://suzukilawoffices.com', phone: '(480) 000-0000', linkedinUrl: 'https://www.linkedin.com/in/richard-suzuki/', email: 'other@suzukilawoffices.com', companyLinkedin: 'https://www.linkedin.com/company/suzuki-law' },
      { business: 'Brand New Firm', website: 'brandnew.example' },
    ] });
    assert.equal(bulk.status, 200, JSON.stringify(bulk.data));
    assert.deepEqual({ imported: bulk.data.import.imported, merged: bulk.data.import.merged, duplicates: bulk.data.import.duplicates }, { imported: 1, merged: 2, duplicates: 0 });
    assert.equal((await call('GET', '/api/prospects')).data.count, 3, 'no duplicates created');

    // Clay-style exports: several "Find Work Email" columns with ✅/❌ text, franchise agents sharing a domain.
    const clayish = await call('POST', '/api/prospecting/imports', { categoryId: 'insurance', machineId: 'cousins-wappapello', findPhones: false, rows: [
      { business: 'Judson Mayfield - Missouri Farm Bureau Insurance', website: 'https://agents.mofbinsurance.com/mo-judson', phone: '+1 573-238-2654', email: ['❌ No Email Found', '✅ judson@mofbinsurance.com (status: accept_all)', '❌ No email found'], address: '151 MO-34, Marble Hill, MO 63764, USA', reviews: '12', rating: '4.9' },
      { business: 'Chrissy Davault – Missouri Farm Bureau Insurance', website: 'https://agents.mofbinsurance.com/mo-marlbe-hill-chrissy-davault', phone: ['❌ No phone', '+1 573-238-2654'], email: ['', '✅ chrissy@mofbinsurance.com (status: accept_all)'], address: '151 MO-34, Marble Hill, MO 63764, USA' },
      { business: 'Shelter Insurance - Kevin Moore', email: 'smoore@shelterinsurance.com', website: 'https://www.shelterinsurance.com/kmoore?utm_source=GMB' },
      { business: 'Stafford-Leavitt', website: 'https://www.leavitt.com/stafford?utm_source=GMBlisting' },
      { business: 'Stafford-Leavitt Insurance', website: 'https://www.leavitt.com/stafford/', email: ['❌ No Email Found', '✅ insurance@leavitt.com'] },
      { business: 'Farm Bureau Insurance', phone: '573-000-0000' },
    ] });
    assert.equal(clayish.status, 200, JSON.stringify(clayish.data));
    assert.deepEqual({ imported: clayish.data.import.imported, merged: clayish.data.import.merged }, { imported: 5, merged: 1 }, 'two agents at one office stay separate; the two Leavitt rows merge; "Farm Bureau Insurance" does not swallow its agents');
    const chrissy = clayish.data.prospects.find((p) => /Chrissy/.test(p.business));
    assert.equal(chrissy.contacts[0].email, 'chrissy@mofbinsurance.com', 'email extracted from the ✅ … (status: accept_all) cell across several columns');
    assert.equal(chrissy.contacts[0].name, 'Chrissy Davault', 'person lifted out of "Person – Brand" name');
    assert.equal(chrissy.contacts[0].firstName, 'Chrissy');
    assert.equal(chrissy.phone, '(573) 238-2654', '"No phone" skipped, real number taken');
    const kevin = clayish.data.prospects.find((p) => /Shelter/.test(p.business));
    assert.equal(kevin.contacts[0].name, 'Kevin Moore');
    assert.equal(kevin.website, 'https://www.shelterinsurance.com/kmoore', 'tracking query string stripped');
    const leavitt = clayish.data.prospects.find((p) => /Leavitt/.test(p.business));
    assert.equal(leavitt.contacts[0]?.email, 'insurance@leavitt.com', 'second Leavitt row filled the first one in');

    // Extra emails / phones: a conflicting import value lands in the extras instead of being dropped…
    const again = await call('POST', '/api/prospecting/imports', { categoryId: 'insurance', machineId: 'cousins-wappapello', findPhones: false, rows: [{ business: 'Shelter Insurance - Kevin Moore', email: 'office@shelterinsurance.com', phone: '(573) 555-0101' }] });
    assert.deepEqual(again.data.import.mergedFields, { phone: 1, extraEmail: 1 }, 'no phone yet → becomes primary; second email → extras');
    let kev = again.data.merged[0];
    assert.equal(kev.contacts[0].email, 'smoore@shelterinsurance.com', 'primary email untouched');
    assert.deepEqual(kev.altEmails.map((a) => a.value), ['office@shelterinsurance.com']);
    assert.equal(kev.phone, '(573) 555-0101');
    const third = await call('POST', '/api/prospecting/imports', { categoryId: 'insurance', machineId: 'cousins-wappapello', findPhones: false, rows: [{ business: 'Shelter Insurance - Kevin Moore', phone: '(573) 555-0177' }] });
    assert.deepEqual(third.data.import.mergedFields, { extraPhone: 1 });
    assert.deepEqual(third.data.merged[0].altPhones.map((a) => [a.value, a.e164]), [['(573) 555-0177', '+15735550177']], 'a different number lands in extras');
    // …and everything about the business is editable from the admin.
    const edited = await call('PATCH', `/api/prospects/${kev.id}`, {
      address: '123 Main St, Dexter, MO 63841', city: 'Dexter', website: 'shelterinsurance.com/kmoore', linkedinUrl: 'https://www.linkedin.com/company/shelter-insurance', mapsUrl: 'https://maps.google.com/?cid=1',
      altEmails: [{ value: 'office@shelterinsurance.com', label: 'office' }, 'billing@shelterinsurance.com', 'not-an-email', 'office@shelterinsurance.com'],
      altPhones: [{ value: '573 555 0101', label: 'front desk' }, '573-555-0102', 'nope'],
      preferredEmail: 'billing@shelterinsurance.com', preferredPhone: '(573) 555-0102',
      contacts: [{ name: 'Kevin Moore', title: 'Agent', email: 'smoore@shelterinsurance.com', mobile: '573 555 0199', linkedinUrl: 'https://www.linkedin.com/in/kevin-moore/' }, { name: 'Pat Office', title: 'Office Manager', email: 'pat@shelterinsurance.com' }],
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.data));
    kev = edited.data.prospect;
    assert.equal(kev.website, 'https://shelterinsurance.com/kmoore');
    assert.equal(kev.domain, 'shelterinsurance.com');
    assert.equal(kev.city, 'Dexter');
    assert.deepEqual(kev.altEmails.map((a) => [a.value, a.label]), [['office@shelterinsurance.com', 'office'], ['billing@shelterinsurance.com', '']], 'invalid + duplicate extras dropped');
    assert.deepEqual(kev.altPhones.map((a) => [a.value, a.label]), [['(573) 555-0101', 'front desk'], ['(573) 555-0102', '']]);
    assert.equal(kev.preferredEmail, 'billing@shelterinsurance.com');
    assert.equal(kev.contacts.length, 2);
    assert.equal(kev.contacts[0].mobile, '(573) 555-0199');
    assert.equal(kev.contacts[0].mobileE164, '+15735550199');
    assert.equal(kev.contacts[1].firstName, 'Pat');

    // Form leads get extra emails / phones too.
    const leadRes = await fetch(`${instance.base}/api/leads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'contact', name: 'Venue Owner', email: 'owner@venue.example', phone: '5735550000', message: 'Interested in a machine', website: 'https://kwigz.com/contact' }) });
    assert.equal(leadRes.status, 201, await leadRes.text());
    const leadId = (await call('GET', '/api/leads')).data.leads.find((l) => l.email === 'owner@venue.example').id;
    const lp = await call('PATCH', `/api/leads/${encodeURIComponent(leadId)}`, { altEmails: ['manager@venue.example', 'bad'], altPhones: [{ value: '573-555-0001', label: 'bar phone' }] });
    assert.equal(lp.status, 200, JSON.stringify(lp.data));
    assert.deepEqual(lp.data.lead.altEmails.map((a) => a.value), ['manager@venue.example']);
    assert.deepEqual(lp.data.lead.altPhones.map((a) => [a.value, a.label]), [['(573) 555-0001', 'bar phone']]);
    const novaMerged = bulk.data.merged.find((p) => p.domain === 'novalawaz.com');
    assert.equal(novaMerged.phone, '(602) 555-0142', 'blank phone filled');
    assert.equal(novaMerged.contacts[0].name, 'Ryan Tait');
    assert.equal(novaMerged.contacts[0].linkedinUrl, 'https://www.linkedin.com/in/r-t-10789514/');
    assert.equal(novaMerged.rating, 4.7);
    assert.equal(novaMerged.distanceMiles, 2.7, 'location filled → distance computed');
    const suzMerged = bulk.data.merged.find((p) => p.domain === 'suzukilawoffices.com');
    assert.equal(suzMerged.phone, '(602) 682-5270', 'existing phone is never overwritten');
    assert.equal(suzMerged.contacts[0].email, 'rj@suzukilawoffices.com', 'existing email kept');
    assert.equal(suzMerged.contacts[0].linkedinUrl, 'https://www.linkedin.com/in/richard-suzuki/', 'LinkedIn added to the existing contact (matched by LinkedIn URL)');
    assert.equal(suzMerged.linkedinUrl, 'https://www.linkedin.com/company/suzuki-law');
    assert.deepEqual(bulk.data.import.mergedFields, { phone: 1, rating: 1, location: 1, contact: 1, linkedin: 1, companyLinkedin: 1, extraEmail: 1 });
    assert.deepEqual(suzMerged.altEmails.map((a) => a.value), ['other@suzukilawoffices.com'], 'a second email for a known contact is kept as an extra');

    // Machines board: dropping a lead on a machine books a campaign and marks the prospect won; dragging it off un-wins it.
    const booked = await call('POST', '/api/campaigns', { machineId: 'cousins-wappapello', categoryId: 'dui', business: suzMerged.business, budget: 200, start: '2030-01-10', end: '2030-02-08', prospectId: suzMerged.id });
    assert.equal(booked.status, 201, JSON.stringify(booked.data));
    assert.equal(booked.data.campaign.prospectId, suzMerged.id);
    let s3 = (await call('GET', '/api/prospects')).data.prospects.find((p) => p.id === suzMerged.id);
    assert.equal(s3.status, 'won');
    assert.equal(s3.campaignId, booked.data.campaign.id);
    assert.equal((await call('POST', '/api/campaigns', { machineId: 'cousins-wappapello', categoryId: 'dui', business: 'Nova', budget: 200, start: '2030-01-20', end: '2030-02-01', prospectId: novaMerged.id })).status, 201, 'admin can double-book a category');
    const moved = await call('PATCH', `/api/campaigns/${booked.data.campaign.id}`, { machineId: 'chopper-johns-phoenix' });
    assert.equal(moved.status, 200);
    const off = await call('PATCH', `/api/campaigns/${booked.data.campaign.id}`, { status: 'cancelled' });
    assert.equal(off.status, 200);
    s3 = (await call('GET', '/api/prospects')).data.prospects.find((p) => p.id === suzMerged.id);
    assert.equal(s3.status, 'replied', 'dragged off the board → back to replied');
    assert.equal(s3.campaignId, '');
  } finally {
    if (instance) await stop(instance.child);
    await fake.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('machine locations: import, direct creation, placement drafts, walk-in/visit tracking, and CSV export', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-locations-'));
  let instance;
  try {
    instance = await start(dataDir, { SITE_URL: 'https://kwigz.test' });
    const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` };
    const call = async (method, p, body) => {
      const res = await fetch(`${instance.base}${p}`, { method, headers: auth, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, data: await res.json() };
    };

    // 1. Import potential host businesses (Machine Locations, not advertisers)
    const venueRows = [
      { business: 'Cobra Arcade Bar', venueType: 'Arcade / Bar', phone: '(602) 555-0188', website: 'cobraarcadebar.com', address: '801 N 2nd St, Phoenix, AZ 85004', city: 'Phoenix', rating: '4.8', reviews: '1250', contactName: 'Ariel Bracamonte', contactTitle: 'Owner / Operator', email: 'ariel@cobraarcadebar.com' },
      { business: 'Copper Blues Rock Pub', venueType: 'Bar & Grill', phone: '(602) 555-0199', website: 'copperblueslive.com', address: '50 W Jefferson St, Phoenix, AZ 85003', city: 'Phoenix', rating: '4.5', reviews: '680' },
    ];
    const imp = await call('POST', '/api/prospecting/imports', { targetType: 'location', categoryId: 'venue', machineId: 'phoenix-placement', rows: venueRows, filename: 'venues-phoenix.csv', findPhones: false });
    assert.equal(imp.status, 200, JSON.stringify(imp.data));
    assert.equal(imp.data.import.targetType, 'location');
    assert.equal(imp.data.import.imported, 2);

    const cobra = imp.data.prospects.find((p) => p.business === 'Cobra Arcade Bar');
    assert.equal(cobra.leadType, 'location');
    assert.equal(cobra.venueType, 'Arcade / Bar');
    assert.equal(cobra.contacts[0].name, 'Ariel Bracamonte');
    assert.equal(cobra.contacts[0].title, 'Owner / Operator');
    assert.ok(cobra.score >= 70, 'scored well based on contact, rating, and address');

    // 2. Add manual location directly
    const manualLoc = await call('POST', '/api/prospects', {
      leadType: 'location',
      business: 'Dueling Pianos Tavern',
      venueType: 'Bar / Music Venue',
      city: 'Tempe',
      address: '700 S Mill Ave, Tempe, AZ 85281',
      phone: '(480) 555-0211',
      website: 'duelingpianostempe.com',
      contactName: 'Sarah Jenkins',
      contactTitle: 'General Manager',
      email: 'sarah@duelingpianostempe.com',
      notes: 'High foot traffic near college campus, 4ft open wall by entrance',
    });
    assert.equal(manualLoc.status, 201);
    assert.equal(manualLoc.data.prospect.leadType, 'location');
    assert.equal(manualLoc.data.prospect.venueType, 'Bar / Music Venue');

    // 3. Generate machine placement drafts
    const gen = await call('POST', '/api/prospects/generate', { ids: [cobra.id] });
    assert.equal(gen.status, 200);
    const { prospects } = (await call('GET', '/api/prospects')).data;
    const cobraUpdated = prospects.find((p) => p.id === cobra.id);
    assert.equal(cobraUpdated.status, 'drafted');
    assert.match(cobraUpdated.drafts.email.subject, /Free machine placement \+ revenue share/);
    assert.match(cobraUpdated.drafts.email.body, /Passive revenue.*monthly revenue share/i);
    assert.match(cobraUpdated.drafts.sms, /place free, automated machines/i);
    assert.match(cobraUpdated.drafts.callScript, /Owner \/ Manager Pitch for Cobra Arcade Bar/);

    // 4. Log in-person walk-in visit touch
    const visitTouch = await call('POST', `/api/prospects/${cobra.id}/outreach`, {
      channel: 'visit',
      note: 'Stopped by at 3pm, spoke with GM Dave. Showed photo of SlimWall unit. Loved revenue-share model.',
      followUpDays: 3,
    });
    assert.equal(visitTouch.status, 200);
    assert.equal(visitTouch.data.prospect.status, 'contacted');
    assert.equal(visitTouch.data.prospect.outreach[0].channel, 'visit');
    assert.match(visitTouch.data.prospect.outreach[0].note, /SlimWall unit/);
    const expectedDue = new Date(); expectedDue.setDate(expectedDue.getDate() + 3);
    assert.equal(visitTouch.data.prospect.nextFollowUpAt, expectedDue.toISOString().slice(0, 10));

    // 5. Locations CSV export
    const csvRes = await fetch(`${instance.base}/api/locations.csv`, { headers: auth });
    assert.equal(csvRes.status, 200);
    assert.equal(csvRes.headers.get('content-type'), 'text/csv; charset=utf-8');
    const csvText = await csvRes.text();
    assert.match(csvText, /"Business","Venue Type"/);
    assert.match(csvText, /"Cobra Arcade Bar","Arcade \/ Bar"/);
    assert.match(csvText, /"Dueling Pianos Tavern","Bar \/ Music Venue"/);
    assert.doesNotMatch(csvText, /Nova Law Group/);
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('scripts are saved server-side and shared across the admin page', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-scripts-'));
  let instance;
  try {
    instance = await start(dataDir, { SITE_URL: 'https://kwigz.test' });
    const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` };
    const call = async (method, p, body) => {
      const res = await fetch(`${instance.base}${p}`, { method, headers: auth, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, data: await res.json() };
    };
    assert.equal((await fetch(`${instance.base}/api/scripts`)).status, 401);
    assert.equal((await call('POST', '/api/scripts', { name: 'No text' })).status, 400);
    const made = await call('POST', '/api/scripts', { name: 'IG intro', channel: 'instagram', body: 'Hey {{firstName}}!' });
    assert.equal(made.status, 200);
    assert.equal((await call('GET', '/api/scripts')).data.scripts.length, 1);
    const upd = await call('PATCH', `/api/scripts/${made.data.script.id}`, { name: 'IG intro v2', channel: 'bogus', body: 'Hi' });
    assert.equal(upd.data.script.channel, 'any');
    assert.equal((await call('DELETE', `/api/scripts/${made.data.script.id}`)).status, 200);
    assert.equal((await call('GET', '/api/scripts')).data.scripts.length, 0);
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
