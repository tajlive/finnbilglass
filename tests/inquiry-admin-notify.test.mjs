import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.ts';
import { buildInquiryAdminNotification, notifyAdminNewInquiry } from '../src/mail.ts';
import { _resetCache } from '../src/kill-switch.ts';

// Helt offline og syntetisk: SQLite-stub for D1, stub for global fetch.
// Ingen Cloudflare-, SVV- eller Resend-trafikk forlater prosessen.

function fixture(envOverrides = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('CREATE TABLE feature_flags (flag TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, note TEXT, updated_at TEXT)');
  sqlite.exec('CREATE TABLE inquiry_rate_limits (ip TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0)');
  sqlite.exec(`CREATE TABLE beta_inquiries (
    id INTEGER PRIMARY KEY AUTOINCREMENT, regnr TEXT, navn TEXT NOT NULL,
    kontakt TEXT NOT NULL, melding TEXT, session_id TEXT, vehicle_json TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
  sqlite.exec(`CREATE TABLE beta_inquiry_events (
    event_id TEXT PRIMARY KEY, inquiry_id INTEGER, event_type TEXT,
    previous_status TEXT, status TEXT, note TEXT, created_at INTEGER,
    created_by TEXT, meta_json TEXT)`);
  const statement = (sql, args = []) => ({
    sql, args,
    bind(...items) { return statement(sql, items); },
    async first() { return sqlite.prepare(sql).get(...args) ?? null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() {
      const r = sqlite.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  const db = {
    prepare(sql) { return statement(sql); },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const s of statements) {
          const r = sqlite.prepare(s.sql).run(...s.args);
          results.push({ meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } });
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
  };
  const env = {
    FINNBILGLASS_DB: db,
    RESEND_API_KEY: 'synthetic-never-used',
    SUPPORT_FROM_EMAIL: 'support@finnbilglass.no',
    ...envOverrides,
  };
  const ventende = [];
  const ctx = { waitUntil(p) { ventende.push(p); } };
  return {
    sqlite, env, ctx,
    async fullforVarsler() { await Promise.all(ventende.splice(0)); },
    saker() { return sqlite.prepare('SELECT * FROM beta_inquiries ORDER BY id').all(); },
    close() { sqlite.close(); },
  };
}

function henvendelseRequest() {
  return new Request('https://finnbilglass.no/api/inquiry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      navn: 'Syntetisk Kunde',
      kontakt: 'synthetic@example.com',
      regnr: 'SU18018',
      melding: 'Sprekk i frontruta etter steinsprut',
    }),
  });
}

test('ny henvendelse: lagres og admin-varsel forsøkes sendt til support@', async () => {
  _resetCache();
  const f = fixture();
  const originalFetch = globalThis.fetch;
  const kall = [];
  globalThis.fetch = async (url, options) => {
    kall.push({ url: String(url), payload: JSON.parse(options.body) });
    return new Response(JSON.stringify({ id: 'resend-synthetic-001' }), { status: 200 });
  };
  try {
    const res = await worker.fetch(henvendelseRequest(), f.env, f.ctx);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.inquiryId, 1);
    assert.equal(f.saker().length, 1, 'Henvendelsen er lagret i D1');
    await f.fullforVarsler();
    assert.equal(kall.length, 1, 'Nøyaktig ett varselforsøk');
    assert.equal(kall[0].url, 'https://api.resend.com/emails');
    assert.deepEqual(kall[0].payload.to, ['support@finnbilglass.no']);
    assert.equal(kall[0].payload.subject, 'Ny henvendelse #1 – SU18018');
    assert.match(kall[0].payload.text, /Syntetisk Kunde/);
    assert.match(kall[0].payload.text, /synthetic@example\.com/);
    assert.match(kall[0].payload.text, /SU18018/);
    assert.match(kall[0].payload.text, /Sprekk i frontruta etter steinsprut/);
    assert.match(kall[0].payload.text, /https:\/\/finnbilglass\.no\/ops/);
    assert.doesNotMatch(kall[0].payload.text, /Eurocode|rabatt/i);
  } finally { globalThis.fetch = originalFetch; f.close(); }
});

test('ny henvendelse: Resend-feil endrer ikke svaret til kunden', async () => {
  _resetCache();
  const f = fixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('provider rejected', { status: 500 });
  try {
    const res = await worker.fetch(henvendelseRequest(), f.env, f.ctx);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.deepEqual(body, { ok: true, inquiryId: 1 });
    assert.equal(f.saker().length, 1, 'Henvendelsen er lagret selv om varselet feilet');
    await f.fullforVarsler();
  } finally { globalThis.fetch = originalFetch; f.close(); }
});

test('ny henvendelse: nettverksfeil mot Resend endrer ikke svaret til kunden', async () => {
  _resetCache();
  const f = fixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network down'); };
  try {
    const res = await worker.fetch(henvendelseRequest(), f.env, f.ctx);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.deepEqual(body, { ok: true, inquiryId: 1 });
    await f.fullforVarsler();
  } finally { globalThis.fetch = originalFetch; f.close(); }
});

test('ny henvendelse: uten RESEND_API_KEY sendes ingenting, svaret er uendret', async () => {
  _resetCache();
  const f = fixture({ RESEND_API_KEY: undefined });
  const originalFetch = globalThis.fetch;
  let kall = 0;
  globalThis.fetch = async () => { kall++; throw new Error('Network must not be called'); };
  try {
    const res = await worker.fetch(henvendelseRequest(), f.env, f.ctx);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.deepEqual(body, { ok: true, inquiryId: 1 });
    await f.fullforVarsler();
    assert.equal(kall, 0, 'Ingen nettverkskall uten API-nøkkel');
  } finally { globalThis.fetch = originalFetch; f.close(); }
});

test('varselbygger: emne med bil, og brukerinput escapes i HTML', () => {
  const mail = buildInquiryAdminNotification(
    { SUPPORT_FROM_EMAIL: 'support@finnbilglass.no' },
    {
      id: 55, regnr: 'CV53697', navn: 'Ola <script>', kontakt: '98000000',
      melding: 'Knust <b>rute</b>', opprettet: Date.UTC(2026, 11, 7, 10, 51),
      bil: { merke: 'KIA', modell: 'PICANTO', aar: 2008 },
    },
  );
  assert.equal(mail.to, 'support@finnbilglass.no');
  assert.equal(mail.subject, 'Ny henvendelse #55 – CV53697 – KIA PICANTO');
  assert.match(mail.text, /Bil: KIA PICANTO \(2008\)/);
  assert.match(mail.html, /Ola &lt;script&gt;/);
  assert.match(mail.html, /Knust &lt;b&gt;rute&lt;\/b&gt;/);
  assert.doesNotMatch(mail.html, /<script>/);
  assert.equal(mail.idempotencyKey, 'inquiry-notify-55');
});

test('notifyAdminNewInquiry: kaster aldri, heller ikke ved transportfeil', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network down'); };
  try {
    const r = await notifyAdminNewInquiry(
      { RESEND_API_KEY: 'synthetic-never-used' },
      { id: 7, regnr: null, navn: 'Syntetisk', kontakt: 'synthetic@example.com', melding: null, opprettet: Date.now(), bil: null },
    );
    assert.equal(r.ok, false);
  } finally { globalThis.fetch = originalFetch; }
});
