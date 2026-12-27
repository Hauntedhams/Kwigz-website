const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');

function qrError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function destination(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048) return null;
    return url.href;
  } catch { return null; }
}

function deviceType(agent) {
  if (/android/i.test(agent)) return 'Android';
  if (/iphone|ipad|ipod/i.test(agent)) return 'iOS';
  if (/mobile/i.test(agent)) return 'Mobile';
  return agent ? 'Desktop / other' : 'Unknown';
}

function createQrStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS codes (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, campaign_id TEXT NOT NULL,
      machine_id TEXT NOT NULL, advertiser TEXT NOT NULL, destination TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS scans (
      id INTEGER PRIMARY KEY AUTOINCREMENT, code_id TEXT NOT NULL REFERENCES codes(id),
      scanned_at TEXT NOT NULL, device TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scans_code_time ON scans(code_id, scanned_at);
  `);
  if (!db.prepare('PRAGMA table_info(codes)').all().some((column) => column.name === 'category_id')) {
    db.exec("ALTER TABLE codes ADD COLUMN category_id TEXT NOT NULL DEFAULT ''");
  }
  return {
    list() {
      return db.prepare('SELECT codes.*, COUNT(scans.id) AS scans FROM codes LEFT JOIN scans ON scans.code_id = codes.id GROUP BY codes.id ORDER BY codes.created_at DESC').all();
    },
    byId(id) { return db.prepare('SELECT * FROM codes WHERE id = ?').get(id); },
    bySlug(slug) { return db.prepare('SELECT * FROM codes WHERE slug = ?').get(slug); },
    create(input, campaign) {
      const name = String(input.slug || '').trim();
      const id = randomUUID();
      const slug = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '') || `qr-${id.slice(0, 8)}`;
      const url = destination(input.destination);
      const advertiser = String(campaign?.business || name).trim();
      if (!name || name.length > 200 || !url || !advertiser) throw qrError('Enter a link name and a valid destination.');
      try {
        db.prepare('INSERT INTO codes (id, slug, campaign_id, machine_id, advertiser, destination, enabled, created_at, category_id) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)').run(id, slug, campaign?.id || '', campaign?.machineId || '', advertiser, url, new Date().toISOString(), campaign?.categoryId || '');
      } catch (error) {
        if (String(error.message).includes('UNIQUE constraint failed')) throw qrError('This QR link already exists.', 409);
        throw error;
      }
      return id;
    },
    update(code, input) {
      const url = input.destination === undefined ? code.destination : destination(input.destination);
      if (!url || (input.enabled !== undefined && typeof input.enabled !== 'boolean')) throw qrError('Provide a valid destination and enabled status.');
      const advertiser = input.advertiser === undefined ? code.advertiser : String(input.advertiser).trim();
      const machineId = input.machineId === undefined ? code.machine_id : input.machineId;
      const categoryId = input.categoryId === undefined ? code.category_id : input.categoryId;
      if (!advertiser || advertiser.length > 200) throw qrError('Enter an advertiser name.');
      const changedMatch = advertiser !== code.advertiser || machineId !== code.machine_id || categoryId !== code.category_id;
      db.prepare('UPDATE codes SET destination = ?, enabled = ?, advertiser = ?, machine_id = ?, category_id = ?, campaign_id = ? WHERE id = ?').run(url, input.enabled === undefined ? code.enabled : Number(input.enabled), advertiser, machineId, categoryId, changedMatch ? '' : code.campaign_id, code.id);
    },
    record(code, agent) {
      db.prepare('INSERT INTO scans (code_id, scanned_at, device) VALUES (?, ?, ?)').run(code.id, new Date().toISOString(), deviceType(agent));
    },
    stats(id) {
      return {
        daily: db.prepare('SELECT substr(scanned_at, 1, 10) AS day, COUNT(*) AS scans FROM scans WHERE code_id = ? GROUP BY day ORDER BY day DESC LIMIT 90').all(id),
        devices: db.prepare('SELECT device, COUNT(*) AS scans FROM scans WHERE code_id = ? GROUP BY device ORDER BY scans DESC').all(id),
        hours: db.prepare('SELECT substr(scanned_at, 12, 2) AS hour, COUNT(*) AS scans FROM scans WHERE code_id = ? GROUP BY hour ORDER BY hour').all(id),
        weekdays: db.prepare("SELECT strftime('%w', scanned_at) AS weekday, COUNT(*) AS scans FROM scans WHERE code_id = ? GROUP BY weekday ORDER BY weekday").all(id),
      };
    },
    close() { db.close(); },
  };
}

module.exports = { createQrStore };