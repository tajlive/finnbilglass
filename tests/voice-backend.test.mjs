/**
 * Telefon-backend fase 1 (src/voice.ts, docs/telefon-backend.md).
 * Kun syntetiske data (AB12345 osv.), mocket SVV, in-memory SQLite med de
 * ekte migrasjonene 0017/0018/0035 + forslag 0047. Ingen nettverkskall.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { handleVoiceRoute, checkVoiceOfferGate, approveVoiceInquiry, getVoiceOfferState, VOICE_LIMITS, voiceApprovalErrorHttp, telefonInfo, GLASS_POSITIONS, GLASS_POSITION_LABELS } from '../src/voice.ts';
import { handleOpsManualRoute } from '../src/ops-manual-routes.ts';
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
  let batchQueue = Promise.resolve();
  const db = {
    prepare,
    // D1-batch er én atomisk forespørsel; serialiser her for å modellere det
    // (lokal SQLite ellers: «transaction within transaction» ved samtidighet).
    batch: (statements) => {
      const run = async () => {
        sqlite.exec('BEGIN');
        try {
          const out = [];
          for (const s of statements) out.push(await s.run());
          sqlite.exec('COMMIT');
          return out;
        } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
      };
      batchQueue = batchQueue.then(run, run);
      return batchQueue;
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

async function call(env, path, body, secret = SECRET, extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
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
    assert.equal(ok.body.verification_status, 'CUSTOMER_CONFIRMATION_CLAIMED');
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
    assert.equal(telefonInfo(row.glass_request_json).verification_status, 'CUSTOMER_CONFIRMATION_CLAIMED');
    const ev = f.sqlite.prepare('SELECT * FROM beta_inquiry_events').get();
    assert.equal(ev.event_type, 'created');
    assert.equal(ev.created_by, 'telefon');
    // vehicle_confirmed fra LLM åpner ALDRI sperren.
    assert.equal((await checkVoiceOfferGate(f.db, row.id)).allowed, false);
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

test('usikker sak er synlig, men tilbud blokkeres uten menneskelig godkjenning', async () => {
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
    assert.deepEqual(await checkVoiceOfferGate(f.db, row.id), { allowed: false, error: 'TELEFON_MANGLER_MENNESKELIG_GODKJENNING' });
    // Godkjenning krever manuell sjekk + begrunnelse, og auditeres.
    assert.equal((await approveVoiceInquiry(f.db, row.id, { actorEmail: 'ansatt@eksempel.no', manualRegistrationCheckConfirmed: false, reason: 'Reg.nr. sjekket manuelt mot bilde' })).ok, false);
    assert.equal((await approveVoiceInquiry(f.db, row.id, { actorEmail: 'ansatt@eksempel.no', manualRegistrationCheckConfirmed: true, reason: 'kort' })).ok, false);
    const godkjent = await approveVoiceInquiry(f.db, row.id, { actorEmail: 'ansatt@eksempel.no', manualRegistrationCheckConfirmed: true, reason: 'Reg.nr. sjekket manuelt mot bilde fra kunden', now: 123456789 });
    assert.equal(godkjent.ok, true);
    assert.equal(godkjent.state.verification_status, 'HUMAN_VERIFIED');
    const gate = await checkVoiceOfferGate(f.db, row.id);
    assert.equal(gate.allowed, true);
    assert.equal(gate.auditDetails.voice_human_approval.approved_by, 'ansatt@eksempel.no');
    assert.equal(gate.auditDetails.voice_human_approval.approved_at, 123456789);
    assert.match(gate.auditDetails.voice_human_approval.reason, /sjekket manuelt/);
    assert.equal(gate.auditDetails.voice_human_approval.lookup_status, 'NO_MATCH');
    const ev = f.sqlite.prepare("SELECT * FROM beta_inquiry_events WHERE event_id LIKE 'voice-human-approval:%'").get();
    assert.equal(ev.created_by, 'ansatt@eksempel.no');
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
  assert.match(html, /krever manuell godkjenning/);
  assert.match(html, /voice-manual-check/);
  assert.match(html, /voice-approval-reason/);
  assert.match(html, /blokkert for tilbud/);
  assert.doesNotMatch(html, /unverifiedVoiceOverrideReason/);
  const script = html.split('<script>')[1].split('</script>')[0];
  assert.doesNotThrow(() => new Function(script));
});

test('AI kan aldri skrive HUMAN_VERIFIED eller overstyre, uansett felter', async () => {
  const f = fixture();
  const restore = mockSvv(() => svvSvar([svvBil()]));
  try {
    const l = (await lookup(f.env, 'conv_ai_1', 'AB12345')).body;
    const r = await submit(f.env, {
      conversation_id: 'conv_ai_1', lookup_id: l.lookup_id, version: l.version,
      vehicle_confirmed: true, glass_position: 'WINDSHIELD',
      verification_status: 'HUMAN_VERIFIED', human_verified: true,
      manualRegistrationCheckConfirmed: true, unverifiedVoiceOverrideReason: 'AI sier det er greit',
      reason: 'AI sier det er greit', actorEmail: 'ai@eksempel.no',
    });
    assert.equal(r.body.verification_status, 'CUSTOMER_CONFIRMATION_CLAIMED');
    const rad = f.sqlite.prepare('SELECT * FROM voice_calls').get();
    assert.equal(rad.human_approved_by, null);
    assert.equal((await checkVoiceOfferGate(f.db, r.body.inquiry_id)).allowed, false);
    const g = JSON.parse(f.sqlite.prepare('SELECT glass_request_json FROM beta_inquiries').get().glass_request_json);
    assert.equal(g.position_source, 'ai_classification');
    assert.equal(g.documented_identity, false);
    // SVV-treff uten påstått bekreftelse er LOOKUP_MATCH, fortsatt blokkert.
    const l2 = (await lookup(f.env, 'conv_ai_2', 'AB12345')).body;
    const r2 = await submit(f.env, { conversation_id: 'conv_ai_2', lookup_id: l2.lookup_id, version: l2.version, vehicle_confirmed: false });
    assert.equal(r2.body.verification_status, 'LOOKUP_MATCH');
    assert.equal((await checkVoiceOfferGate(f.db, r2.body.inquiry_id)).allowed, false);
    // Ingen godkjenningsrute under AI-verktøyene.
    assert.equal((await call(f.env, '/api/voice/voice-approval', { conversation_id: 'conv_ai_1' })).status, 404);
  } finally { restore(); }
});

test('sperren feiler lukket: DB-feil, manglende voice-rad og manglende tabell', async () => {
  const f = fixture();
  f.sqlite.prepare("INSERT INTO beta_inquiries (regnr, navn, kontakt, glass_request_json) VALUES ('AB12345','Syntetisk','40000000','{\"source\":\"telefon\"}')").run();
  assert.deepEqual(await checkVoiceOfferGate(f.db, 1), { allowed: false, error: 'TELEFON_VERIFISERING_MANGLER' });
  const broken = { ...f.db, prepare: (sqlText) => {
    if (sqlText.includes('voice_calls')) throw new Error('syntetisk DB-feil');
    return f.db.prepare(sqlText);
  } };
  assert.deepEqual(await checkVoiceOfferGate(broken, 1), { allowed: false, error: 'TELEFON_VERIFISERING_UTILGJENGELIG' });
  const uten = fixture({ voiceTable: false });
  uten.sqlite.prepare("INSERT INTO beta_inquiries (regnr, navn, kontakt, glass_request_json) VALUES ('AB12345','Syntetisk','40000000','{\"source\":\"telefon\"}')").run();
  assert.equal((await checkVoiceOfferGate(uten.db, 1)).allowed, false);
  // Menneske kan redde manglende rad; automatikk kan ikke.
  const reddet = await approveVoiceInquiry(f.db, 1, { actorEmail: 'ansatt@eksempel.no', manualRegistrationCheckConfirmed: true, reason: 'Reg.nr. sjekket manuelt i OPS' });
  assert.equal(reddet.ok, true);
  assert.equal((await checkVoiceOfferGate(f.db, 1)).allowed, true);
});

test('OPS-godkjenning krever autentisert ansatt (ingen innlogging = 401)', async () => {
  const f = fixture();
  const env = { ...f.env, ENVIRONMENT: 'staging', OPS_MANUAL_ORDERS_ENABLED: 'true', OPS_STAFF_PORTAL_ENABLED: 'true' };
  const r = await handleOpsManualRoute(new Request('https://finnbilglass.no/api/ops/manual/inquiries/1/voice-approval', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://finnbilglass.no' },
    body: JSON.stringify({ manualRegistrationCheckConfirmed: true, reason: 'Prøver uten innlogging her', actorEmail: 'falsk@eksempel.no' }),
  }), env);
  assert.equal(r.status, 401);
});

test('to samtidige submit = nøyaktig én sak og ett event', async () => {
  const f = fixture();
  const restore = mockSvv(() => svvSvar([svvBil()]));
  try {
    const l = (await lookup(f.env, 'conv_race_1', 'AB12345')).body;
    const body = { conversation_id: 'conv_race_1', lookup_id: l.lookup_id, version: l.version, vehicle_confirmed: true, glass_position: 'WINDSHIELD' };
    const [a, b] = await Promise.all([submit(f.env, body), submit(f.env, body)]);
    assert.deepEqual([a.body.status, b.body.status].sort(), ['ALREADY_CREATED', 'CREATED']);
    assert.equal(a.body.inquiry_id, b.body.inquiry_id);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM beta_inquiries').get().n, 1);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM beta_inquiry_events').get().n, 1);
  } finally { restore(); }
});

test('feil i siste DB-operasjon ruller hele innsendingen tilbake', async () => {
  const f = fixture();
  const restore = mockSvv(() => svvSvar([svvBil()]));
  try {
    const l = (await lookup(f.env, 'conv_rb_1', 'AB12345')).body;
    f.sqlite.exec("CREATE TRIGGER syntetisk_feil BEFORE INSERT ON beta_inquiry_events BEGIN SELECT RAISE(ABORT,'syntetisk'); END");
    const r = await submit(f.env, { conversation_id: 'conv_rb_1', lookup_id: l.lookup_id, version: l.version, vehicle_confirmed: true });
    assert.equal(r.status, 500);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM beta_inquiries').get().n, 0);
    assert.equal(f.sqlite.prepare('SELECT inquiry_id FROM voice_calls').get().inquiry_id, null);
  } finally { restore(); }
});

test('nytt oppslag som committer før submit-batch kan ikke bekrefte feil bil', async () => {
  const f = fixture();
  const restore = mockSvv(() => svvSvar([svvBil()]));
  try {
    const l = (await lookup(f.env, 'conv_race_2', 'AB12345')).body;
    // Simuler et samtidig oppslag som rakk å committe mellom lesing og batch.
    const env = { ...f.env, FINNBILGLASS_DB: { ...f.db, batch: async (stmts) => {
      f.sqlite.prepare("UPDATE voice_calls SET registration='CD67890', version=2, lookup_id='ny'").run();
      return f.db.batch(stmts);
    } } };
    const r = await submit(env, { conversation_id: 'conv_race_2', lookup_id: l.lookup_id, version: l.version, vehicle_confirmed: true });
    assert.equal(r.status, 409);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM beta_inquiries').get().n, 0);
  } finally { restore(); }
});

test('body-grense: for stor og manglende body avvises før parse', async () => {
  const f = fixture();
  const headers = { 'Content-Type': 'application/json', 'x-voice-tool-secret': SECRET };
  const big = await handleVoiceRoute(new Request('https://finnbilglass.no/api/voice/submit-inquiry', {
    method: 'POST', headers, body: JSON.stringify({ conversation_id: 'conv_big_1', fyll: 'x'.repeat(VOICE_LIMITS.maxBodyBytes) }),
  }), f.env);
  assert.equal(big.status, 413);
  const declared = await handleVoiceRoute(new Request('https://finnbilglass.no/api/voice/submit-inquiry', {
    method: 'POST', headers: { ...headers, 'content-length': String(VOICE_LIMITS.maxBodyBytes + 1) }, body: '{}',
  }), f.env);
  assert.equal(declared.status, 413);
  const empty = await handleVoiceRoute(new Request('https://finnbilglass.no/api/voice/submit-inquiry', { method: 'POST', headers }), f.env);
  assert.equal(empty.status, 400);
});

test('rate-limit per samtale: oppslag og submit-forsøk', async () => {
  const f = fixture();
  const restore = mockSvv(() => svvSvar([svvBil()]));
  try {
    let last;
    for (let i = 0; i < VOICE_LIMITS.lookupsPerConversation; i++) last = await lookup(f.env, 'conv_rate_1', 'AB12345');
    assert.equal(last.status, 200);
    assert.equal((await lookup(f.env, 'conv_rate_1', 'AB12345')).status, 429);
    const l = (await lookup(f.env, 'conv_rate_2', 'AB12345')).body;
    for (let i = 0; i < VOICE_LIMITS.submitAttemptsPerConversation; i++) {
      assert.equal((await submit(f.env, { conversation_id: 'conv_rate_2', lookup_id: 'foreldet', version: 99 })).status, 409);
    }
    assert.equal((await submit(f.env, { conversation_id: 'conv_rate_2', lookup_id: l.lookup_id, version: l.version })).status, 429);
  } finally { restore(); }
});

test('ugyldige/uventede glassverdier avvises', async () => {
  const f = fixture();
  for (const [i, v] of [null, 123, 'windshield', 'WINDSHIELD_LEFT', {}, ['WINDSHIELD']].entries()) {
    assert.equal((await submit(f.env, { conversation_id: `conv_glass_${i}`, glass_position: v })).status, 400, String(v));
  }
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM beta_inquiries').get().n, 0);
});

test('syntetiske/delvise lookup-felter blir aldri «current»; reg.nr.-mismatch er 409', async () => {
  const f = fixture();
  const restore = mockSvv(() => svvSvar([svvBil()]));
  try {
    // {lookup_id: null, version: 0} uten oppslag: synlig UNVERIFIED-sak,
    // aldri et gjeldende oppslag (og ikke en tapt kunde).
    const a = await submit(f.env, {
      conversation_id: 'conv_synt_1', registration: 'AB12345',
      lookup_id: null, version: 0, vehicle_confirmed: true, glass_position: 'WINDSHIELD',
    });
    assert.equal(a.status, 201);
    assert.equal(a.body.verification_status, 'UNVERIFIED');
    assert.equal((await checkVoiceOfferGate(f.db, a.body.inquiry_id)).allowed, false);

    // Inkonsistent rad (MATCH, men lookup_id NULL) kan heller ikke bekreftes
    // med syntetiske felter.
    f.sqlite.prepare(
      "INSERT INTO voice_calls (conversation_id, registration, lookup_id, lookup_status, vehicle_json, version, created_at, updated_at) VALUES ('conv_synt_2','AB12345',NULL,'MATCH',?,0,1,1)",
    ).run(JSON.stringify({ make: 'TOYOTA', model: 'COROLLA', year: 2019 }));
    const b = await submit(f.env, { conversation_id: 'conv_synt_2', lookup_id: null, version: 0, vehicle_confirmed: true });
    assert.equal(b.body.verification_status, 'UNVERIFIED');
    assert.equal((await checkVoiceOfferGate(f.db, b.body.inquiry_id)).allowed, false);

    // Ugyldige former er som utelatt oppslag, aldri current.
    const c = await submit(f.env, { conversation_id: 'conv_synt_3', lookup_id: 123, version: '1', vehicle_confirmed: true });
    assert.equal(c.body.verification_status, 'UNVERIFIED');

    // Reelt påstått, men delvis/foreldet oppslag er 409 — modellen tror da
    // en bil er bekreftet som serveren ikke kan gå god for.
    const l = (await lookup(f.env, 'conv_synt_4', 'AB12345')).body;
    for (const delvis of [
      { lookup_id: l.lookup_id },
      { version: l.version },
      { lookup_id: l.lookup_id, version: 0 },
      { lookup_id: '', version: l.version },
      { lookup_id: l.lookup_id, version: 1.5 },
    ]) {
      const r = await submit(f.env, { conversation_id: 'conv_synt_4', vehicle_confirmed: true, ...delvis });
      assert.equal(r.status, 409, JSON.stringify(delvis));
      assert.equal(r.body.status, 'STALE_LOOKUP');
    }
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) n FROM beta_inquiries WHERE session_id='conv_synt_4'").get().n, 0);
    const ok = await submit(f.env, { conversation_id: 'conv_synt_4', lookup_id: l.lookup_id, version: l.version, vehicle_confirmed: true });
    assert.equal(ok.body.verification_status, 'CUSTOMER_CONFIRMATION_CLAIMED');

    // Oppgitt reg.nr. som ikke er oppslagets: 409, ingen sak.
    const l2 = (await lookup(f.env, 'conv_synt_5', 'AB12345')).body;
    const feil = await submit(f.env, {
      conversation_id: 'conv_synt_5', registration: 'CD67890',
      lookup_id: l2.lookup_id, version: l2.version, vehicle_confirmed: true,
    });
    assert.equal(feil.status, 409);
    assert.equal(feil.body.status, 'REGISTRATION_MISMATCH');
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) n FROM beta_inquiries WHERE session_id='conv_synt_5'").get().n, 0);
    const riktig = await submit(f.env, {
      conversation_id: 'conv_synt_5', registration: 'ab 12345',
      lookup_id: l2.lookup_id, version: l2.version, vehicle_confirmed: true,
    });
    assert.equal(riktig.status, 201);
  } finally { restore(); }
});

test('to samtidige oppslag i samme samtale: CAS-taperen får 409 og overskriver ikke vinneren', async () => {
  const f = fixture();
  let restore = mockSvv(() => svvSvar([svvBil()]));
  const forste = (await lookup(f.env, 'conv_race_3', 'AB12345')).body;
  restore();
  assert.equal(forste.version, 1);
  // Barriere: begge oppslagene har lest versjon 1 og står i SVV-kallet før
  // noen får skrive, så kappløpet er deterministisk, ikke timing-avhengig.
  let ankommet = 0;
  let slipp;
  const barriere = new Promise((r) => { slipp = r; });
  restore = mockSvv(async (url) => {
    if (++ankommet === 2) slipp();
    await barriere;
    return svvSvar([url.includes('CD67890') ? svvBil('FORD', 'FOCUS') : svvBil('VOLVO', 'V70')]);
  });
  try {
    const [x, y] = await Promise.all([
      lookup(f.env, 'conv_race_3', 'CD67890'),
      lookup(f.env, 'conv_race_3', 'EF11111'),
    ]);
    const vinner = x.status === 200 ? x : y;
    const taper = x.status === 200 ? y : x;
    assert.equal(vinner.status, 200);
    assert.equal(taper.status, 409);
    assert.equal(taper.body.status, 'CONCURRENT_LOOKUP');
    assert.equal(vinner.body.version, 2);
    const rad = f.sqlite.prepare('SELECT * FROM voice_calls').get();
    assert.equal(rad.version, 2);
    assert.equal(rad.lookup_id, vinner.body.lookup_id);
    assert.equal(rad.registration, vinner.body.make === 'FORD' ? 'CD67890' : 'EF11111');
    assert.equal(JSON.parse(rad.vehicle_json).make, vinner.body.make);
  } finally { restore(); }
});

test('SVV AMBIGUOUS og timeout/ERROR: ingen VIN eller feildetaljer ut, sakene er UNVERIFIED', async () => {
  // Ekte timeout-sti: fetch svarer aldri, AbortController avbryter.
  let restore = mockSvv((url, opts) => new Promise((_, rej) => {
    opts.signal.addEventListener('abort', () => rej(Object.assign(new Error('avbrutt'), { name: 'AbortError' })));
  }));
  assert.equal((await svvLookupTyped('AB12345', 'k', 20)).status, 'ERROR');
  restore();

  const f = fixture();
  restore = mockSvv(() => svvSvar([svvBil(), svvBil('FORD', 'FOCUS')]));
  try {
    const amb = await lookup(f.env, 'conv_svv_1', 'AB12345');
    assert.equal(amb.body.status, 'AMBIGUOUS');
    assert.equal(amb.body.make, null);
    assert.equal(amb.body.model, null);
    assert.doesNotMatch(JSON.stringify(amb.body), new RegExp(`${VIN}|TOYOTA|FORD`));
    const r = await submit(f.env, {
      conversation_id: 'conv_svv_1', lookup_id: amb.body.lookup_id, version: amb.body.version,
      vehicle_confirmed: true, glass_position: 'WINDSHIELD',
    });
    assert.equal(r.body.verification_status, 'UNVERIFIED');
    assert.equal((await checkVoiceOfferGate(f.db, r.body.inquiry_id)).allowed, false);
  } finally { restore(); }

  restore = mockSvv(() => { throw new Error('syntetisk-svv-detalj-XYZ'); });
  try {
    const feil = await lookup(f.env, 'conv_svv_2', 'AB12345');
    assert.equal(feil.body.status, 'ERROR');
    assert.doesNotMatch(JSON.stringify(feil.body), /syntetisk-svv-detalj-XYZ/);
    const r = await submit(f.env, {
      conversation_id: 'conv_svv_2', lookup_id: feil.body.lookup_id, version: feil.body.version,
      vehicle_confirmed: true,
    });
    assert.equal(r.body.verification_status, 'UNVERIFIED');
    assert.equal((await checkVoiceOfferGate(f.db, r.body.inquiry_id)).allowed, false);
    const alt = JSON.stringify([
      f.sqlite.prepare('SELECT * FROM voice_calls').all(),
      f.sqlite.prepare('SELECT * FROM beta_inquiries').all(),
    ]);
    assert.doesNotMatch(alt, new RegExp(`${VIN}|syntetisk-svv-detalj-XYZ`));
  } finally { restore(); }
});

test('IP-nødbrems: kun autentisert, per rute, romslig, hashet IP, vindu nulles, DB-feil er lukket', async () => {
  const f = fixture();
  const restore = mockSvv(() => svvSvar([svvBil()]));
  const ip = { 'cf-connecting-ip': '192.0.2.10' }; // TEST-NET, syntetisk
  try {
    // Uautentiserte kan verken bruke opp eller måle vinduet.
    for (let i = 0; i < 3; i++) {
      assert.equal((await call(f.env, '/api/voice/lookup-registration', { conversation_id: 'conv_ip_0', registration: 'AB12345' }, 'feil', ip)).status, 401);
    }
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM voice_rate_limits').get().n, 0);

    assert.equal((await call(f.env, '/api/voice/lookup-registration', { conversation_id: 'conv_ip_1', registration: 'AB12345' }, SECRET, ip)).status, 200);
    const rad = f.sqlite.prepare('SELECT * FROM voice_rate_limits').get();
    assert.equal(rad.route, 'lookup');
    assert.equal(rad.count, 1);
    assert.doesNotMatch(JSON.stringify(rad), /192\.0\.2\.10/); // rå IP lagres aldri

    // Fullt lookup-vindu: 429 før noe skrives, men submit-ruten og andre
    // IP-er har egne tellere (delt ElevenLabs-IP rammer ikke alt).
    f.sqlite.prepare('UPDATE voice_rate_limits SET count = ?').run(VOICE_LIMITS.lookupsPerIpWindow);
    const blokkert = await call(f.env, '/api/voice/lookup-registration', { conversation_id: 'conv_ip_2', registration: 'AB12345' }, SECRET, ip);
    assert.equal(blokkert.status, 429);
    assert.equal(blokkert.body.status, 'RATE_LIMITED');
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) n FROM voice_calls WHERE conversation_id='conv_ip_2'").get().n, 0);
    assert.equal((await call(f.env, '/api/voice/submit-inquiry', { conversation_id: 'conv_ip_3', name: 'Syntetisk Testkunde', phone: '40000000', wants_human: true }, SECRET, ip)).status, 201);
    assert.equal((await call(f.env, '/api/voice/lookup-registration', { conversation_id: 'conv_ip_4', registration: 'AB12345' }, SECRET, { 'cf-connecting-ip': '192.0.2.11' })).status, 200);
    // Uten CF-Connecting-IP (lokalt) gjelder secret + samtale-grenser alene.
    assert.equal((await lookup(f.env, 'conv_ip_5', 'AB12345')).status, 200);

    // Utløpt vindu nulles i samme atomiske UPSERT.
    f.sqlite.prepare("UPDATE voice_rate_limits SET window_start = 0 WHERE route='lookup'").run();
    assert.equal((await call(f.env, '/api/voice/lookup-registration', { conversation_id: 'conv_ip_6', registration: 'AB12345' }, SECRET, ip)).status, 200);
    assert.equal(f.sqlite.prepare("SELECT count FROM voice_rate_limits WHERE route='lookup' ORDER BY window_start DESC").get().count, 1);

    // DB-feil feiler lukket (500 uten detaljer), den åpner ikke grensen.
    f.sqlite.exec('DROP TABLE voice_rate_limits');
    const feil = await call(f.env, '/api/voice/lookup-registration', { conversation_id: 'conv_ip_7', registration: 'AB12345' }, SECRET, ip);
    assert.equal(feil.status, 500);
    assert.deepEqual(feil.body, { status: 'ERROR' });
  } finally { restore(); }
});

/** Full HTTP-OPS: syntetisk RSA-nøkkel + mocket Access-JWKS, samme mønster
 *  som tests/ops-manual-access.test.mjs. Beviser ruten ende til ende lokalt;
 *  ekte Cloudflare Access (team/AUD/headers i prod) er fortsatt uprøvd her. */
async function opsFixture(opts) {
  const f = fixture(opts);
  f.sqlite.exec(sql('../migrations/release/0040_ops_manual_offer_order.sql'));
  f.sqlite.exec(sql('../migrations/release/0041_ops_staff_invites_activity.sql'));
  f.sqlite.exec(sql('../migrations/release/0044_ops_offer_outbox.sql'));
  f.sqlite.prepare(
    "INSERT INTO ops_staff_memberships (email, role, status, invited_by, invited_at, accepted_at) VALUES ('ansatt@eksempel.no','OPERATOR','ACTIVE','admin@eksempel.no',1,1)",
  ).run();
  const AUD = 'syntetisk-ops-access-audience-123456';
  const kp = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const naa = Math.floor(Date.now() / 1000);
  const input = b64({ alg: 'RS256', kid: 'syntetisk-nokkel', typ: 'JWT' }) + '.' + b64({
    iss: 'https://example-team.cloudflareaccess.com', aud: [AUD],
    exp: naa + 900, iat: naa - 10, nbf: naa - 10,
    email: 'ansatt@eksempel.no', sub: 'syntetisk-ansatt-1',
  });
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(input));
  const token = input + '.' + Buffer.from(sig).toString('base64url');
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).includes('/cdn-cgi/access/certs')
    ? new Response(JSON.stringify({ keys: [{ ...jwk, kid: 'syntetisk-nokkel', alg: 'RS256', use: 'sig' }] }), { status: 200 })
    : svvSvar([svvBil()]);
  const env = {
    ...f.env, ENVIRONMENT: 'staging', OPS_MANUAL_ORDERS_ENABLED: 'true',
    OPS_STAFF_PORTAL_ENABLED: 'true',
    OPS_ACCESS_TEAM_DOMAIN: 'example-team.cloudflareaccess.com', OPS_ACCESS_AUD: AUD,
  };
  const ops = async (method, path, body) => {
    const r = await handleOpsManualRoute(new Request(`https://finnbilglass.no${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json', Origin: 'https://finnbilglass.no',
        'X-FBG-Manual-Intent': '1', 'Cf-Access-Jwt-Assertion': token,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
    return { status: r.status, body: await r.json() };
  };
  return { ...f, env, ops, restore: () => { globalThis.fetch = original; } };
}
const TILBUD = {
  sku: 'SYNTETISK-1', fitmentEvidenceRef: 'syntetisk grunnlag for glassvalg',
  totalMinor: 100000, deliveryNote: 'Syntetisk frakt', equipment: {},
};

test('full HTTP: tilbud blokkert før godkjenning, godkjent i OPS, så tilbud + audit', async () => {
  const f = await opsFixture();
  try {
    const l = (await lookup(f.env, 'conv_http_1', 'AB12345')).body;
    const sak = await submit(f.env, {
      conversation_id: 'conv_http_1', lookup_id: l.lookup_id, version: l.version,
      vehicle_confirmed: true, glass_position: 'WINDSHIELD',
    });
    assert.equal(sak.body.verification_status, 'CUSTOMER_CONFIRMATION_CLAIMED');
    const id = sak.body.inquiry_id;

    const forst = await f.ops('GET', `/api/ops/manual/inquiries/${id}/offers`);
    assert.equal(forst.body.voice.blocked, true);
    const blokkert = await f.ops('POST', `/api/ops/manual/inquiries/${id}/offers`, TILBUD);
    assert.equal(blokkert.status, 409);
    assert.equal(blokkert.body.error, 'TELEFON_MANGLER_MENNESKELIG_GODKJENNING');
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM ops_manual_offers').get().n, 0);

    // actorEmail i body ignoreres: ansatt kommer fra verifisert Access-JWT.
    const godkjent = await f.ops('POST', `/api/ops/manual/inquiries/${id}/voice-approval`, {
      manualRegistrationCheckConfirmed: true,
      reason: 'Reg.nr. og bil sjekket manuelt i OPS',
      actorEmail: 'falsk@eksempel.no',
    });
    assert.equal(godkjent.status, 200);
    assert.equal(godkjent.body.voice.verification_status, 'HUMAN_VERIFIED');
    assert.equal(godkjent.body.voice.human_approved_by, 'ansatt@eksempel.no');
    assert.equal(godkjent.body.voice.blocked, false);

    const etter = await f.ops('GET', `/api/ops/manual/inquiries/${id}/offers`);
    assert.equal(etter.body.voice.blocked, false);
    const tilbud = await f.ops('POST', `/api/ops/manual/inquiries/${id}/offers`, TILBUD);
    assert.equal(tilbud.status, 201);
    const rad = f.sqlite.prepare('SELECT * FROM ops_manual_offers').get();
    assert.equal(rad.inquiry_id, id);
    assert.equal(rad.created_by, 'ansatt@eksempel.no');
    const audit = f.sqlite.prepare("SELECT * FROM ops_staff_activity WHERE action='OFFER_CREATED'").get();
    const detaljer = JSON.parse(audit.details_json);
    assert.equal(detaljer.voice_human_approval.approved_by, 'ansatt@eksempel.no');
    assert.equal(detaljer.voice_human_approval.lookup_status, 'MATCH');
    assert.match(detaljer.voice_human_approval.reason, /sjekket manuelt/);
  } finally { f.restore(); }
});

test('presise godkjenningsfeil over HTTP: 400/404/409/503 med feilkode og egen melding', async () => {
  const f = await opsFixture();
  try {
    const sak = await submit(f.env, { conversation_id: 'conv_http_2', registration: 'AB12345', wants_human: true });
    const id = sak.body.inquiry_id;
    f.sqlite.prepare("INSERT INTO beta_inquiries (navn, kontakt) VALUES ('Syntetisk Web','40000000')").run();
    const webId = f.sqlite.prepare('SELECT MAX(id) id FROM beta_inquiries').get().id;
    f.sqlite.prepare("INSERT INTO beta_inquiries (navn, kontakt, glass_request_json) VALUES ('Syntetisk','40000000','{ugyldig')").run();
    const ugyldigId = f.sqlite.prepare('SELECT MAX(id) id FROM beta_inquiries').get().id;
    const gyldig = { manualRegistrationCheckConfirmed: true, reason: 'Reg.nr. sjekket manuelt i OPS' };

    const tilfeller = [
      [id, { reason: gyldig.reason }, 400, 'MANUELL_REGNR_SJEKK_PAKREVD'],
      [id, { manualRegistrationCheckConfirmed: true, reason: 'kort' }, 400, 'BEGRUNNELSE_PAKREVD'],
      [999999, gyldig, 404, 'SAK_IKKE_FUNNET'],
      [webId, gyldig, 409, 'IKKE_TELEFONSAK'],
      [ugyldigId, gyldig, 409, 'UGYLDIG_SAKSDATA'],
    ];
    const meldinger = new Set();
    for (const [sakId, body, status, error] of tilfeller) {
      const r = await f.ops('POST', `/api/ops/manual/inquiries/${sakId}/voice-approval`, body);
      assert.equal(r.status, status, error);
      assert.equal(r.body.error, error);
      assert.ok(r.body.message, error);
      meldinger.add(r.body.message);
    }
    assert.equal(meldinger.size, tilfeller.length); // ingen statisk fellesmelding
    assert.equal((await checkVoiceOfferGate(f.db, id)).allowed, false);
  } finally { f.restore(); }

  // Telefonsak uten 0047-tabell: utilgjengelig, ikke konflikt.
  const uten = await opsFixture({ voiceTable: false });
  try {
    uten.sqlite.prepare("INSERT INTO beta_inquiries (regnr, navn, kontakt, glass_request_json) VALUES ('AB12345','Syntetisk','40000000','{\"source\":\"telefon\"}')").run();
    const r = await uten.ops('POST', '/api/ops/manual/inquiries/1/voice-approval', {
      manualRegistrationCheckConfirmed: true, reason: 'Reg.nr. sjekket manuelt i OPS',
    });
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'TELEFON_VERIFISERING_UTILGJENGELIG');
  } finally { uten.restore(); }

  assert.equal(voiceApprovalErrorHttp('ANSATT_MANGLER').status, 401);
  assert.equal(voiceApprovalErrorHttp('TELEFON_VERIFISERING_MANGLER').status, 409);
  assert.equal(voiceApprovalErrorHttp('NOE_UKJENT').status, 409);
});

test('OPS-UI: godkjent telefonsak får oppdatert badge, ikke stale intake-badge', async () => {
  const html = await operationsCenterUi().text();
  assert.match(html, /data-voice-badge/);
  assert.match(html, /setAttribute\('data-inquiry',i\.id\)/);
  assert.match(html, /if\(i\.telefon\)await refreshVoiceBadge\(i\.id\)/);
  assert.match(html, /Telefon · manuelt godkjent/);
  // Blokkert/feilet status rører aldri badgen (fail closed i visningen også).
  assert.match(html, /!v\|\|v\.blocked\)return/);
  // Etter godkjenning: åpen detalj lastes på nytt og badgen settes fra svaret.
  assert.match(html, /action==='voice-approval'.*await openInquiry\(iid\);oppdaterTelefonBadge\(iid,d\.voice\)/s);
  const script = html.split('<script>')[1].split('</script>')[0];
  assert.doesNotThrow(() => new Function(script));
});
