/**
 * Telefon-backend fase 1 (src/voice.ts, docs/telefon-backend.md).
 * Kun syntetiske data (AB12345 osv.), mocket SVV, in-memory SQLite med de
 * ekte migrasjonene 0017/0018/0035 + forslag 0047. Ingen nettverkskall.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { handleVoiceRoute, checkVoiceOfferGate, telefonInfo, GLASS_POSITIONS, GLASS_POSITION_LABELS } from '../src/voice.ts';
import { svvLookup, svvLookupTyped } from '../src/svv.ts';
import { _resetCache } from '../src/kill-switch.ts';
import { operationsCenterUi } from '../src/ops-center-ui.ts';

const SECRET = 'syntetisk-test-secret';
const VIN = 'SYNTHETICVIN000001';
const sql = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

function fixture({ voiceTable = true } = {}) {
  _resetCache();
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  sqlite.exec(sql('../migrations/0017_beta_inquiries.sql'));
  sqlite.exec(sql('../migrations/0018_beta_inquiries_ops.sql'));
  sqlite.exec(sql('../migrations/0035_inquiry_glass_request.sql'));
  sqlite.exec('CREATE TABLE feature_flags (flag TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1)');
  if (voiceTable) sqlite.exec(sql('../migrations/proposed/0047_voice_calls.sql.proposed'));
  function prepare(statement, args = []) {
    return {
      bind: (...values) => prepare(statement, values),
      first: async () => sqlite.prepare(statement).get(...args) ?? null,
      all: async () => ({ results: sqlite.prepare(statement).all(...args) }),
      run: async () => {
        const r = sqlite.prepare(statement).run(...args);
        return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
    };
  }
  const db = {
    prepare,
    batch: async (statements) => {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
  };
  return {
    sqlite, db,
    env: { FINNBILGLASS_DB: db, ENVIRONMENT: 'test', VOICE_TOOLS_ENABLED: 'true', VOICE_TOOL_SECRET: SECRET, SVV_API_KEY: 'syntetisk' },
  };
}

const svvBil = (merke = 'TOYOTA', modell = 'COROLLA') => ({
  kjoretoyId: { understellsnummer: VIN },
  forstegangsregistrering: { registrertForstegangNorgeDato: '2019-05-01' },
  registrering: { registreringsstatus: { kodeVerdi: 'REGISTRERT' } },
  godkjenning: { tekniskGodkjenning: { tekniskeData: { generelt: {
    merke: [{ merke }], handelsbetegnelse: [modell],
  } } } },
});
function mockSvv(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => handler(String(url), opts);
  return () => { globalThis.fetch = original; };
}
const svvSvar = (liste) => ({ ok: true, status: 200, json: async () => ({ kjoretoydataListe: liste }) });

async function call(env, path, body, secret = SECRET) {
  const headers = { 'Content-Type': 'application/json' };
  if (secret) headers['x-voice-tool-secret'] = secret;
  const r = await handleVoiceRoute(new Request(`https://finnbilglass.no${path}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  }), env);
  return { status: r.status, body: await r.json() };
}
const lookup = (env, id, registration) => call(env, '/api/voice/lookup-registration', { conversation_id: id, registration });
const submit = (env, body) => call(env, '/api/voice/submit-inquiry', {
  name: 'Syntetisk Testkunde', phone: '40000000', ...body,
});

test('typet SVV: MATCH/NO_MATCH/AMBIGUOUS/ERROR, legacy uendret', async () => {
  let restore = mockSvv(() => svvSvar([svvBil()]));
  assert.equal((await svvLookupTyped('AB12345', 'k')).status, 'MATCH');
  restore();
  restore = mockSvv(() => ({ ok: true, status: 204, json: async () => { throw new Error('tom'); } }));
  assert.equal((await svvLookupTyped('AB12345', 'k')).status, 'NO_MATCH');
  restore();
  restore = mockSvv(() => svvSvar([]));
  assert.equal((await svvLookupTyped('AB12345', 'k')).status, 'NO_MATCH');
  restore();
  restore = mockSvv(() => svvSvar([svvBil(), svvBil('FORD', 'FOCUS')]));
  assert.equal((await svvLookupTyped('AB12345', 'k')).status, 'AMBIGUOUS');
  // Eksisterende kallere: fortsatt første treff, ikke en stille atferdsendring.
  assert.equal((await svvLookup('AB12345', 'k')).merke, 'TOYOTA');
  restore();
  restore = mockSvv(() => ({ ok: false, status: 500, json: async () => ({}) }));
  assert.equal((await svvLookupTyped('AB12345', 'k')).status, 'ERROR');
  assert.equal(await svvLookup('AB12345', 'k'), null);
  restore();
  restore = mockSvv(() => { throw new Error('timeout'); });
  assert.equal((await svvLookupTyped('AB12345', 'k')).status, 'ERROR');
  restore();
  assert.equal((await svvLookupTyped('AB12345', undefined)).status, 'ERROR');
});

test('auth feiler lukket: uten flagg/secret 404, feil/manglende secret 401', async () => {
  const f = fixture();
  const body = { conversation_id: 'conv_test_1', registration: 'AB12345' };
  assert.equal((await call({ ...f.env, VOICE_TOOLS_ENABLED: undefined }, '/api/voice/lookup-registration', body)).status, 404);
  assert.equal((await call({ ...f.env, VOICE_TOOL_SECRET: undefined }, '/api/voice/lookup-registration', body)).status, 404);
  assert.equal((await call(f.env, '/api/voice/lookup-registration', body, 'feil')).status, 401);
  assert.equal((await call(f.env, '/api/voice/lookup-registration', body, null)).status, 401);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM voice_calls').get().n, 0);
});

test('lookup: kun status/bil/lookup_id/versjon ut — ingen VIN eller pris noe sted', async () => {
  const f = fixture();
  const restore = mockSvv(() => svvSvar([svvBil()]));
  try {
    const r = await lookup(f.env, 'conv_test_2', 'ab 12345');
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body).sort(), ['lookup_id', 'make', 'model', 'status', 'version', 'year']);
    assert.equal(r.body.status, 'MATCH');
    assert.equal(r.body.make, 'TOYOTA');
    assert.equal(r.body.year, 2019);
    assert.equal(r.body.version, 1);
    assert.doesNotMatch(JSON.stringify(r.body), new RegExp(`${VIN}|vin|pris|price|eurokode|varenr`, 'i'));
    const row = f.sqlite.prepare('SELECT * FROM voice_calls').get();
    assert.equal(row.registration, 'AB12345');
    assert.doesNotMatch(JSON.stringify(row), new RegExp(VIN));
    // Uvanlig format går manuell vei, aldri til SVV.
    globalThis.fetch = async () => { throw new Error('SVV skal ikke kalles'); };
    const m = await lookup(f.env, 'conv_test_3', 'ABC12');
    assert.equal(m.body.status, 'MANUAL_FORMAT');
    assert.equal(m.body.make, null);
  } finally { restore(); }
});

test('gammel versjon avvises; serveren stoler på eget oppslag, ikke LLM-bilfelter', async () => {
  const f = fixture();
  const restore = mockSvv((url) => svvSvar([url.includes('CD67890') ? svvBil('FORD', 'FOCUS') : svvBil()]));
  try {
    const first = (await lookup(f.env, 'conv_test_4', 'AB12345')).body;
    const second = (await lookup(f.env, 'conv_test_4', 'CD67890')).body;
    assert.equal(second.version, 2);
    const stale = await submit(f.env, {
      conversation_id: 'conv_test_4', lookup_id: first.lookup_id, version: first.version,
      vehicle_confirmed: true, glass_position: 'WINDSHIELD',
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.status, 'STALE_LOOKUP');
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM beta_inquiries').get().n, 0);

    const ok = await submit(f.env, {
      conversation_id: 'conv_test_4', lookup_id: second.lookup_id, version: second.version,
      vehicle_confirmed: true, glass_position: 'FRONT_DOOR_LEFT',
      glass_customer_words: 'ruta i førerdøra', urgency: 'NORMAL',
      make: 'FEIL', model: 'FEIL', year: 1900, vin: VIN, price: 1,
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.verification_status, 'VERIFIED');
    assert.doesNotMatch(JSON.stringify(ok.body), new RegExp(`${VIN}|pris|price`, 'i'));
    const row = f.sqlite.prepare('SELECT * FROM beta_inquiries').get();
    assert.equal(row.regnr, 'CD67890');
    assert.equal(row.session_id, 'conv_test_4');
    assert.equal(row.status, 'NEW');
    assert.deepEqual(JSON.parse(row.vehicle_json).bil, { merke: 'FORD', modell: 'FOCUS', aar: 2019 });
    assert.doesNotMatch(row.vehicle_json + row.glass_request_json, new RegExp(VIN));
    const g = JSON.parse(row.glass_request_json);
    assert.equal(g.position, 'FRONT_DOOR_LEFT');
    assert.equal(g.customer_words, 'ruta i førerdøra');
    assert.equal(telefonInfo(row.glass_request_json).verification_status, 'VERIFIED');
    const ev = f.sqlite.prepare('SELECT * FROM beta_inquiry_events').get();
    assert.equal(ev.event_type, 'created');
    assert.equal(ev.created_by, 'telefon');
    assert.deepEqual(await checkVoiceOfferGate(f.db, row.id, undefined), { allowed: true, auditDetails: {} });
  } finally { restore(); }
});

test('dobbelt submit = én sak', async () => {
  const f = fixture();
  const restore = mockSvv(() => svvSvar([svvBil()]));
  try {
    const l = (await lookup(f.env, 'conv_test_5', 'AB12345')).body;
    const body = { conversation_id: 'conv_test_5', lookup_id: l.lookup_id, version: l.version, vehicle_confirmed: true, glass_position: 'WINDSHIELD' };
    const a = await submit(f.env, body);
    const b = await submit(f.env, { ...body, glass_position: 'SUNROOF' });
    assert.equal(a.body.status, 'CREATED');
    assert.equal(b.body.status, 'ALREADY_CREATED');
    assert.equal(b.body.inquiry_id, a.body.inquiry_id);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM beta_inquiries').get().n, 1);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM beta_inquiry_events').get().n, 1);
  } finally { restore(); }
});

test('usikker sak er synlig, men tilbud blokkeres uten begrunnet overstyring', async () => {
  const f = fixture();
  const restore = mockSvv(() => svvSvar([]));
  try {
    const l = (await lookup(f.env, 'conv_test_6', 'AB12345')).body;
    assert.equal(l.status, 'NO_MATCH');
    const r = await submit(f.env, {
      conversation_id: 'conv_test_6', lookup_id: l.lookup_id, version: l.version,
      vehicle_confirmed: true, glass_position: 'UNKNOWN', glass_customer_words: 'den bak',
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.verification_status, 'UNVERIFIED');
    const row = f.sqlite.prepare('SELECT * FROM beta_inquiries').get();
    assert.equal(row.status, 'NEW'); // synlig i OPS, ikke gjemt
    assert.match(row.melding, /IKKE verifisert/);
    assert.deepEqual(await checkVoiceOfferGate(f.db, row.id, undefined), { allowed: false, error: 'TELEFON_IKKE_VERIFISERT' });
    assert.equal((await checkVoiceOfferGate(f.db, row.id, 'kort')).allowed, false);
    const override = await checkVoiceOfferGate(f.db, row.id, 'Reg.nr. sjekket manuelt mot bilde fra kunden');
    assert.equal(override.allowed, true);
    assert.equal(override.auditDetails.voice_unverified_override, true);
    assert.match(override.auditDetails.override_reason, /sjekket manuelt/);
    assert.equal(override.auditDetails.lookup_status, 'NO_MATCH');
  } finally { restore(); }
});

test('«vil snakke med et menneske» uten oppslag blir sak, utrygg', async () => {
  const f = fixture();
  const r = await submit(f.env, { conversation_id: 'conv_test_7', registration: 'ab12345', wants_human: true });
  assert.equal(r.status, 201);
  assert.equal(r.body.verification_status, 'UNVERIFIED');
  const row = f.sqlite.prepare('SELECT * FROM beta_inquiries').get();
  assert.equal(row.regnr, 'AB12345');
  assert.equal(telefonInfo(row.glass_request_json).wants_human, true);
  assert.equal((await checkVoiceOfferGate(f.db, row.id, undefined)).allowed, false);
});

test('ikke-telefon er uendret, også før 0047-tabellen finnes', async () => {
  const f = fixture();
  f.sqlite.prepare("INSERT INTO beta_inquiries (navn, kontakt) VALUES ('Syntetisk Web', '40000000')").run();
  assert.deepEqual(await checkVoiceOfferGate(f.db, 1, undefined), { allowed: true, auditDetails: {} });
  assert.equal(telefonInfo(null), null);
  assert.equal(telefonInfo('{"source":"web"}'), null);
  const uten = fixture({ voiceTable: false });
  uten.sqlite.prepare("INSERT INTO beta_inquiries (navn, kontakt) VALUES ('Syntetisk Web', '40000000')").run();
  assert.deepEqual(await checkVoiceOfferGate(uten.db, 1, undefined), { allowed: true, auditDetails: {} });
});

test('glass-enum valideres; alle posisjoner har OPS-etikett', async () => {
  const f = fixture();
  const bad = await submit(f.env, { conversation_id: 'conv_test_8', glass_position: 'FRONTRUTE_VENSTRE' });
  assert.equal(bad.status, 400);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM beta_inquiries').get().n, 0);
  for (const p of ['WINDSHIELD', 'REAR_HATCH', 'REAR_SPLIT_LEFT', 'VENT_REAR_RIGHT',
    'SIDE_QUARTER_MIDDLE_LEFT', 'SLIDING_DOOR_RIGHT', 'PANORAMIC_ROOF', 'SUNROOF',
    'PARTITION', 'REAR_DOOR_GLASS_LEFT', 'UNKNOWN']) assert.ok(GLASS_POSITIONS.includes(p), p);
  for (const p of GLASS_POSITIONS) assert.ok(GLASS_POSITION_LABELS[p], p);
});

test('kill switch for henvendelser stopper også telefon', async () => {
  const f = fixture();
  f.sqlite.prepare("INSERT INTO feature_flags VALUES ('inquiries_enabled', 0)").run();
  const r = await submit(f.env, { conversation_id: 'conv_test_9', wants_human: true });
  assert.equal(r.status, 503);
  _resetCache();
});

test('OPS-UI: telefon-badge er med og skriptet parser', async () => {
  const html = await operationsCenterUi().text();
  assert.match(html, /i\.telefon/);
  assert.match(html, /IKKE verifisert/);
  const script = html.split('<script>')[1].split('</script>')[0];
  assert.doesNotThrow(() => new Function(script));
});
