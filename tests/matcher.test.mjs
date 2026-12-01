import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ordTreff, likePrefiks, modelTokensAv, tierPris, erIkkeFrontruteNavn, sammenlignVurdert, velgAnbefaling, sporsmaalForAttributter, matchFrontrute } from '../src/matcher.ts';
import { dekodeEurokode } from '../src/eurokode-dekoder.ts';
import { DatabaseSync } from 'node:sqlite';

// ── ordTreff ────────────────────────────────────────────────────────────────
test('ordTreff: eksakt ord-treff', () => {
  assert.equal(ordTreff('VW TRANSP+CARAVELLE T5 2003-', 'T5'), true);
  assert.equal(ordTreff('TOYOTA YARIS', 'YARIS'), true);
  assert.equal(ordTreff('VOLVO V70', 'V70'), true);
});

test('ordTreff: prefiks-treff for ord ≥4 tegn (katalogforkortelser)', () => {
  assert.equal(ordTreff('VW TRANSP+CARAVELLE T5 2003-', 'TRANSPORTER'), true); // TRANSP ⊂ TRANSPORTER
  assert.equal(ordTreff('VW TRANSPORTER 2018', 'TRANSP'), true); // motsatt vei
  assert.equal(ordTreff('VW TRANSP+CARAVELLE', 'CARAVELLE'), true); // CARAV
});

test('ordTreff: korte tokens krever EKSAKT — CLA matcher IKKE CLASS/ACCLAIM/S-CLASS', () => {
  assert.equal(ordTreff('MERCEDES S-CLASS W222', 'CLA'), false);
  assert.equal(ordTreff('MERCEDES CLA 200 D', 'CLA'), true);
  assert.equal(ordTreff('PLYMOUTH ACCLAIM', 'CLA'), false);
  assert.equal(ordTreff('MERCEDES C-CLASS', 'CLA'), false);
});

test('ordTreff: tomme input', () => {
  assert.equal(ordTreff('', 'X'), false);
  assert.equal(ordTreff('BMW 320', ''), false);
  assert.equal(ordTreff(null, 'X'), false);
});

// ── likePrefiks ─────────────────────────────────────────────────────────────
test('likePrefiks: 5-tegns seed-prefiks for å treffe forkortelser', () => {
  assert.equal(likePrefiks('TRANSPORTER'), 'TRANS');
  assert.equal(likePrefiks('CARAVELLE'), 'CARAV');
  assert.equal(likePrefiks('T5'), 'T5'); // kort → uendret
  assert.equal(likePrefiks('X 5 SERIES'), 'X 5 SERIES'); // kort første token → hele strengen
});

// ── modelTokensAv ───────────────────────────────────────────────────────────
test('modelTokensAv: fjerner duplikat merke-token', () => {
  const t = modelTokensAv('NISSAN LEAF', 'NISSAN');
  assert.ok(!t.includes('NISSAN'));
  assert.ok(t.includes('LEAF'));
});

test('modelTokensAv: BMW M-prefiks-alias (M550D → 550D)', () => {
  const t = modelTokensAv('M550D', 'BMW');
  assert.ok(t.includes('550D'), 'katalogen skriver uten M');
  assert.ok(t.includes('M550D'), 'original-token beholdes');
});

test('modelTokensAv: matcher.ts beholder effekt-tokens (vin-resolveren filtrerer dem)', () => {
  // matcher.ts sin modellTokensAv er rå token-utvinning; KW/effekt-filtrering
  // skjer i vin-resolver.ts sin strengere variant — dette er dokumentert atferd.
  const t = modelTokensAv('ID.4 PRO 150 KW', 'VW');
  assert.ok(t.includes('ID'), 'ID.4 → ID');
  assert.ok(t.includes('PRO'));
});

// ── tierPris (Tom 2026-08-13: listepris × 0,60 → rund NED til tier) ─────────
test('tierPris: ×0,60 rundet ned til nærmeste tier', () => {
  // 9980 × 0,60 = 5988 → tier 5490
  assert.equal(tierPris(9980), 5490);
  // 6650 × 0,60 = 3990 → tier 3990
  assert.equal(tierPris(6650), 3990);
  // 9150 × 0,60 = 5490 → tier 5490
  assert.equal(tierPris(9150), 5490);
  // 11650 × 0,60 = 6990 → tier 6990
  assert.equal(tierPris(11650), 6990);
  // 14150 × 0,60 = 8490 → tier 8490
  assert.equal(tierPris(14150), 8490);
});

test('tierPris: over høyeste tier → null (spesial/pris på forespørsel)', () => {
  // 15000 × 0,60 = 9000 > 8490 → spesial (Tom: 5. prisgruppe «pris på forespørsel»)
  assert.equal(tierPris(15000), null);
  assert.equal(tierPris(20000), null); // 12000 → spesial
  // Grensetilfelle: 14152 × 0,60 = 8491,2 > 8490 → spesial; 14150 × 0,60 = 8490 → tier 8490
  assert.equal(tierPris(14152), null);
});

test('tierPris: under laveste tier eller ugyldig → null', () => {
  assert.equal(tierPris(6000), null); // 3600 < 3990
  assert.equal(tierPris(0), null);
  assert.equal(tierPris(null), null);
  assert.equal(tierPris(-5), null);
});

// ── Tuning (#91-måling 2026-12-01, forslag 1–5) ─────────────────────────────
// Autoglass-varenr i testene er scancoder, ikke SKU/varenr i Eurocode-forstand.

function vurdert(eurokode, pris, score) {
  return {
    vare: { varenr: eurokode, varenavn: null, kommentar: null, pris, eurokode },
    score, feil: [],
    dek: dekodeEurokode(eurokode),
    aar: null,
  };
}

// ── erIkkeFrontruteNavn (forslag 3) ──
test('erIkkeFrontruteNavn: takglass/pakning/bak/side/dør ekskluderes', () => {
  assert.equal(erIkkeFrontruteNavn('AUDI A6 4D SED 10- PAKNING SOLTAK'), true);
  assert.equal(erIkkeFrontruteNavn('VOLVO V70 BAKRUTE'), true);
  assert.equal(erIkkeFrontruteNavn('VW GOLF DØRRUTE VENSTRE'), true);
  assert.equal(erIkkeFrontruteNavn('TOYOTA YARIS SIDERUTE'), true);
  assert.equal(erIkkeFrontruteNavn('VW CADDY 04- FRONTRUTE'), false);
  assert.equal(erIkkeFrontruteNavn(null), false);
});

test('erIkkeFrontruteNavn: VENT/HATCH treffer ikke VENTURE/HATCHBACK', () => {
  assert.equal(erIkkeFrontruteNavn('VENTURE'), false);
  assert.equal(erIkkeFrontruteNavn('VW VENTO'), false);
  assert.equal(erIkkeFrontruteNavn('HATCHBACK'), false);
});

// ── sammenlignVurdert (forslag 2 + 4) ──
test('sammenlignVurdert: score først, så pris, NULL-pris sist', () => {
  const a = vurdert('1001AGNGY', 10000, 0);
  const b = vurdert('1002AGMGY', 8000, 0);
  const c = vurdert('1004AGNGY', null, 0);
  const d = vurdert('1003AGNGY', 9000, 2);
  const sortert = [a, b, c, d].sort(sammenlignVurdert);
  assert.deepEqual(sortert.map((v) => v.vare.varenr), ['1003AGNGY', '1002AGMGY', '1001AGNGY', '1004AGNGY']);
});

// ── velgAnbefaling (forslag 2 + 5) ──
test('velgAnbefaling: ingen kandidater → ingen anbefaling', () => {
  const r = velgAnbefaling([], 2020);
  assert.equal(r.anbefaling, null);
  assert.equal(r.grunn, 'ingen-kandidater');
});

test('velgAnbefaling: én kandidat → anbefaling selv uten år', () => {
  const en = [vurdert('1001AGNGY', 10000, 0)];
  assert.equal(velgAnbefaling(en, null).anbefaling, en[0]);
  assert.equal(velgAnbefaling(en, null).grunn, null);
});

test('velgAnbefaling: delt toppscore → ingen anbefaling (flere-likeverdige)', () => {
  const to = [vurdert('1001AGNGY', 10000, 0), vurdert('1002AGMGY', 8000, 0)];
  const r = velgAnbefaling(to, 2020);
  assert.equal(r.anbefaling, null);
  assert.equal(r.grunn, 'flere-likeverdige');
  assert.equal(r.likeverdige.length, 2);
});

test('velgAnbefaling: ukjent år + >1 kandidat → ingen anbefaling (mangler-aar)', () => {
  const to = [vurdert('1001AGNGY', 10000, 0), vurdert('1002AGMGY', 8000, 0)];
  const r = velgAnbefaling(to, null);
  assert.equal(r.anbefaling, null);
  assert.equal(r.grunn, 'mangler-aar');
});

test('velgAnbefaling: klar topp + kjent år → anbefaling', () => {
  const to = [vurdert('1001AGNGY', 10000, 2), vurdert('1002AGMGY', 8000, 0)];
  const r = velgAnbefaling(to, 2020);
  assert.equal(r.anbefaling, to[0]);
  assert.equal(r.grunn, null);
});

// ── sporsmaalForAttributter (forslag 1) ──
test('sporsmaalForAttributter: mapper til frontendens SPM_DEF-nøkler', () => {
  assert.deepEqual(sporsmaalForAttributter(['rainLightSensor', 'antenna']), ['sensor', 'antenne']);
  assert.deepEqual(sporsmaalForAttributter(['acoustic']), []); // ingen kunde-spørsmål for akustikk
  assert.deepEqual(sporsmaalForAttributter(['heating', 'heating', 'hud']), ['oppvarmet', 'hud']);
});

// ── Integrasjon: matchFrontrute med sqlite-D1 ───────────────────────────────
// Samme D1-mock-mønster som tests/approval-decisions.test.mjs (node:sqlite).
function d1Env(db) {
  function stmt(sql) {
    const base = {
      async all(...params) { const rows = db.prepare(sql).all(...params); return { results: rows }; },
      async first(...params) { const r = db.prepare(sql).get(...params); return r ?? null; },
      async run(...params) { const info = db.prepare(sql).run(...params); return { meta: { last_row_id: Number(info.lastInsertRowid) } }; },
    };
    return {
      bind(...params) { return { all: () => base.all(...params), first: () => base.first(...params), run: () => base.run(...params) }; },
      all: () => base.all(), first: () => base.first(), run: () => base.run(),
    };
  }
  return { FINNBILGLASS_DB: { prepare: stmt, async batch(stmts) { for (const s of stmts) await s.run(); } } };
}

function opprettTuningDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE glass_prisliste (
      varenr TEXT, varenavn TEXT, kommentar TEXT, pris REAL, eurokode TEXT,
      alias_av TEXT, rad_type TEXT
    );
    CREATE TABLE manual_review_overrides (
      id INTEGER PRIMARY KEY AUTOINCREMENT, vin_prefix TEXT, make TEXT, model_series TEXT,
      valid_from TEXT, valid_to TEXT, attributes_json TEXT, approved_sku TEXT, eurocode TEXT,
      source TEXT DEFAULT 'manual_review', approved_by TEXT,
      approved_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), notes TEXT
    );
  `);
  const ins = db.prepare('INSERT INTO glass_prisliste VALUES (?,?,?,?,?,?,?)');
  // To likeverdige frontrute-varianter (samme år-intervall, samme score uten profil)
  ins.run('1001', 'TEST BIL 2020- FRONTRUTE', null, 10000, '1001AGNGY', null, 'glass');
  ins.run('1002', 'TEST BIL 2020- FRONTRUTE', null, 8000, '1002AGMGY', null, 'glass');
  // Soltak-pakning med frontrute-dekodet eurokode og NULL-pris (skal ekskluderes)
  ins.run('1003', 'TEST BIL 2020- PAKNING SOLTAK', null, null, '1003AGNMV1B', null, 'glass');
  // Lik variant som 1001, men NULL-pris (skal sorteres sist ved lik score)
  ins.run('1004', 'TEST BIL 2020- FRONTRUTE', null, null, '1004AGNGY', null, 'glass');
  return db;
}

test('tuning: delt toppscore gir ingen anbefaling, men sensorspørsmål', async () => {
  const res = await matchFrontrute(d1Env(opprettTuningDb()), { merke: 'TEST', modell: 'BIL', aar: 2020 });
  assert.equal(res.anbefaling, null);
  assert.equal(res.anbefalingGrunn, 'flere-likeverdige');
  assert.equal(res.likeverdige.length, 3);
  assert.ok(res.sporsmaal.includes('sensor'), 'sensor skiller variantene');
  assert.equal(res.kandidater.length, 3, 'soltak-pakningen er ekskludert');
  assert.ok(!res.kandidater.some((k) => k.varenr === '1003'));
  // NULL-pris sist ved lik score
  assert.deepEqual(res.kandidater.map((k) => k.varenr), ['1002', '1001', '1004']);
});

test('tuning: besvart sensorspørsmål gir entydig anbefaling', async () => {
  const res = await matchFrontrute(d1Env(opprettTuningDb()), { merke: 'TEST', modell: 'BIL', aar: 2020, profil: { sensor: true } });
  assert.equal(res.anbefaling.varenr, '1002');
  assert.equal(res.anbefalingGrunn, null);
});

test('tuning: ukjent år gir ingen anbefaling (mangler-aar)', async () => {
  const res = await matchFrontrute(d1Env(opprettTuningDb()), { merke: 'TEST', modell: 'BIL', aar: null });
  assert.equal(res.anbefaling, null);
  assert.equal(res.anbefalingGrunn, 'mangler-aar');
  assert.equal(res.manglerAar, true);
  assert.equal(res.kandidater.length, 3);
});

test('tuning: én kandidat gir anbefaling selv uten år', async () => {
  const db = opprettTuningDb();
  db.exec(`DELETE FROM glass_prisliste WHERE varenr != '1001'`);
  const res = await matchFrontrute(d1Env(db), { merke: 'TEST', modell: 'BIL', aar: null });
  assert.equal(res.anbefaling.varenr, '1001');
});
