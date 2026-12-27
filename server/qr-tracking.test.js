const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync, readFileSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { spawn } = require('node:child_process');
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