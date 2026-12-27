const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync, readFileSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const vm = require('node:vm');
const QRCode = require('qrcode');

const password = 'test-admin-password-not-for-production';

async function start(dataDir) {
  const child = spawn(process.execPath, [path.join(__dirname, 'leads-server.js')], {
    env: { ...process.env, PORT: '0', DATA_DIR: dataDir, ADMIN_PASSWORD: password, NODE_ENV: 'production', SITE_URL: 'https://kwigz.com' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('Server startup timed out')), 10000);
    child.stdout.on('data', (chunk) => { output += chunk; const match = output.match(/http:\/\/localhost:(\d+)/); if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); } });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.once('exit', () => { clearTimeout(timer); reject(new Error(output)); });
  });
  return { child, base };
}

async function stop(child) {
  if (child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGTERM'); });
}

test('QR form refreshes after submission even after the event currentTarget is cleared', async () => {
  const html = readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
  const start = html.indexOf("  $('#qrCreate').addEventListener('submit'");
  const end = html.indexOf("  $('#qrList').addEventListener('toggle'", start);
  assert.ok(start >= 0 && end > start);
  const button = { disabled: false };
  const form = { resetCount: 0, reset() { this.resetCount++; }, querySelector: () => button };
  const event = { currentTarget: form, preventDefault() {} };
  let handler, refreshed = false, message = '';
  const context = {
    $: () => ({ addEventListener: (type, callback) => { handler = callback; } }),
    FormData: class { constructor() { return [['slug', 'test']]; } },
    api: async () => { event.currentTarget = null; },
    loadQr: async () => { refreshed = true; },
    toast: (value) => { message = value; },
  };
  vm.runInNewContext(html.slice(start, end), context);
  await handler(event);
  assert.equal(form.resetCount, 1);
  assert.equal(refreshed, true);
  assert.equal(message, 'QR code created');
  assert.equal(button.disabled, false);
});

test('QR codes can be created without campaigns and matched later', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-qr-match-'));
  let instance;
  try {
    instance = await start(dataDir);
    const admin = (pathname, options = {}) => fetch(`${instance.base}${pathname}`, { ...options, headers: { Authorization: `Bearer ${password}`, 'Content-Type': 'application/json' } });
    const response = await admin('/api/qr/codes', { method: 'POST', body: JSON.stringify({ slug: 'Breezy Test!', destination: 'https://example.com' }) });
    assert.equal(response.status, 201);
    const id = (await response.json()).id;
    let codes = (await (await admin('/api/qr/codes')).json()).codes;
    assert.equal(codes[0].slug, 'breezy-test');
    assert.equal(codes[0].advertiser, 'Breezy Test!');
    assert.equal(codes[0].machine_id, '');
    await fetch(`${instance.base}/go/breezy-test`, { redirect: 'manual' });
    const patch = (body) => admin(`/api/qr/codes/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
    assert.equal((await patch({ machineId: 'unknown' })).status, 400);
    assert.equal((await patch({ categoryId: 'unknown' })).status, 400);
    assert.equal((await patch({ advertiser: 'Breezy Ink', machineId: 'cousins-wappapello', categoryId: 'tattoo' })).status, 200);
    await stop(instance.child);
    instance = await start(dataDir);
    codes = (await (await admin('/api/qr/codes')).json()).codes;
    assert.equal(codes[0].advertiser, 'Breezy Ink');
    assert.equal(codes[0].machine_id, 'cousins-wappapello');
    assert.equal(codes[0].category_id, 'tattoo');
    assert.equal(codes[0].scans, 1);
    assert.equal((await fetch(`${instance.base}/go/breezy-test`, { redirect: 'manual' })).status, 302);
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('existing QR databases keep their links and scans when matching is added', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-qr-legacy-'));
  const database = new DatabaseSync(path.join(dataDir, 'qr-tracking.sqlite'));
  database.exec(`
    CREATE TABLE codes (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, campaign_id TEXT NOT NULL, machine_id TEXT NOT NULL, advertiser TEXT NOT NULL, destination TEXT NOT NULL, enabled INTEGER NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE scans (id INTEGER PRIMARY KEY AUTOINCREMENT, code_id TEXT NOT NULL REFERENCES codes(id), scanned_at TEXT NOT NULL, device TEXT NOT NULL);
    INSERT INTO codes VALUES ('abc-123', 'breezy-cousins', 'campaign-1', 'cousins-wappapello', 'Breezy Ink', 'https://example.com/', 1, '2026-01-01T00:00:00.000Z');
    INSERT INTO scans (code_id, scanned_at, device) VALUES ('abc-123', '2026-01-01T00:00:00.000Z', 'iOS');
  `);
  database.close();
  let instance;
  try {
    instance = await start(dataDir);
    const admin = (pathname, options = {}) => fetch(`${instance.base}${pathname}`, { ...options, headers: { Authorization: `Bearer ${password}`, 'Content-Type': 'application/json' } });
    let codes = (await (await admin('/api/qr/codes')).json()).codes;
    assert.equal(codes[0].slug, 'breezy-cousins');
    assert.equal(codes[0].scans, 1);
    assert.equal(codes[0].category_id, '');
    assert.equal((await admin('/api/qr/codes/abc-123', { method: 'PATCH', body: JSON.stringify({ categoryId: 'tattoo' }) })).status, 200);
    codes = (await (await admin('/api/qr/codes')).json()).codes;
    assert.equal(codes[0].category_id, 'tattoo');
    assert.equal(codes[0].scans, 1);
    assert.equal((await fetch(`${instance.base}/go/breezy-cousins`, { redirect: 'manual' })).headers.get('location'), 'https://example.com/');
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Node QR tracking keeps machine-specific codes, counts, and destinations across restarts', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kwigz-qr-'));
  writeFileSync(path.join(dataDir, 'campaigns.json'), JSON.stringify([
    { id: 'campaign-1', business: 'Breezy Ink', machineId: 'machine-one', status: 'pending' },
    { id: 'campaign-2', business: 'Breezy Ink', machineId: 'machine-two', status: 'pending' },
  ]));
  let instance;
  try {
    instance = await start(dataDir);
    const admin = (pathname, options = {}) => fetch(`${instance.base}${pathname}`, { ...options, headers: { Authorization: `Bearer ${password}`, 'Content-Type': 'application/json', ...options.headers } });
    assert.equal((await fetch(`${instance.base}/api/qr/codes`)).status, 401);
    const create = (campaignId, slug, destination = 'https://example.com/first') => admin('/api/qr/codes', { method: 'POST', body: JSON.stringify({ campaignId, slug, destination, machineId: 'forged' }) });
    assert.equal((await create('missing', 'missing')).status, 400);
    assert.equal((await create('campaign-1', 'invalid', 'javascript:alert(1)')).status, 400);
    const first = await create('campaign-1', 'breezy-one');
    assert.equal(first.status, 201);
    const firstId = (await first.json()).id;
    assert.equal((await create('campaign-2', 'breezy-two')).status, 201);
    assert.equal((await create('campaign-2', 'breezy-one')).status, 409);
    let result = await (await admin('/api/qr/codes')).json();
    assert.equal(result.baseUrl, 'https://kwigz.com/go');
    assert.equal(result.codes.find((code) => code.id === firstId).machine_id, 'machine-one');
    let scan = await fetch(`${instance.base}/go/breezy-one`, { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 (iPhone)' } });
    assert.equal(scan.status, 302);
    assert.equal(scan.headers.get('location'), 'https://example.com/first');
    assert.equal(scan.headers.get('cache-control'), 'no-store');
    await fetch(`${instance.base}/go/breezy-one`, { redirect: 'manual', headers: { 'User-Agent': 'facebookexternalhit/1.1' } });
    await fetch(`${instance.base}/go/breezy-one`, { method: 'HEAD', redirect: 'manual' });
    await fetch(`${instance.base}/go/breezy-two`, { redirect: 'manual', headers: { 'User-Agent': 'Android' } });
    result = await (await admin('/api/qr/codes')).json();
    assert.deepEqual(result.codes.map((code) => Number(code.scans)).sort(), [1, 1]);
    const stats = await (await admin(`/api/qr/codes/${firstId}/stats`)).json();
    assert.equal(stats.devices[0].device, 'iOS');
    assert.equal(Number(stats.weekdays[0].scans), 1);
    assert.equal(stats.locations, undefined);
    const image = await admin(`/api/qr/codes/${firstId}/image`);
    assert.equal(image.headers.get('content-type'), 'image/png');
    const expected = await QRCode.toBuffer('https://kwigz.com/go/breezy-one', { type: 'png', width: 1200, margin: 4, errorCorrectionLevel: 'M' });
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), expected);
    assert.equal((await admin(`/api/qr/codes/${firstId}`, { method: 'PATCH', body: JSON.stringify({ destination: 'https://example.com/changed' }) })).status, 200);
    scan = await fetch(`${instance.base}/go/breezy-one`, { redirect: 'manual' });
    assert.equal(scan.headers.get('location'), 'https://example.com/changed');
    assert.equal((await admin(`/api/qr/codes/${firstId}`, { method: 'PATCH', body: JSON.stringify({ enabled: false }) })).status, 200);
    assert.equal((await fetch(`${instance.base}/go/breezy-one`, { redirect: 'manual' })).status, 410);
    assert.equal((await create('campaign-1', 'breezy-one')).status, 409);
    await stop(instance.child);
    instance = await start(dataDir);
    result = await (await admin('/api/qr/codes')).json();
    const saved = result.codes.find((code) => code.id === firstId);
    assert.equal(saved.destination, 'https://example.com/changed');
    assert.equal(saved.enabled, 0);
    assert.equal(Number(saved.scans), 2);
    assert.equal((await admin(`/api/qr/codes/${firstId}`, { method: 'PATCH', body: JSON.stringify({ enabled: true }) })).status, 200);
    assert.equal((await fetch(`${instance.base}/go/breezy-one`, { redirect: 'manual' })).status, 302);
    const html = readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
    const script = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
    assert.doesNotThrow(() => new vm.Script(script));
  } finally {
    if (instance) await stop(instance.child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});