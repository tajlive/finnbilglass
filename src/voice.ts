/**
 * Telefon-backend, fase 1 (docs/telefon-backend.md).
 *
 * To autentiserte verktøy for taleagenten oppå eksisterende SVV,
 * beta_inquiries og manuell OPS. Hovedregelen: LLM-en skal ikke gjøre
 * usikkerhet sikker.
 *  - Serveren stoler bare på sitt eget lagrede oppslag (voice_calls),
 *    aldri på bilfelter modellen sender inn.
 *  - Usikker / ingen treff / «vil snakke med et menneske» blir OGSÅ en
 *    synlig sak i OPS, aldri menneskelig verifisert. Sperren sitter ved manuell
 *    tilbudsopprettelse (checkVoiceOfferGate), ikke ved OPS-inngang.
 *  - VIN, resolver, pris, varenummer og IP/geo går aldri til modellen
 *    og logges ikke her. VIN lagres ikke i det hele tatt i voice-flyten.
 *  - `vehicle_confirmed` er et argument modellen selv genererer: nyttig
 *    sekvensdisiplin, ikke bevis. AI-en kan høyst registrere
 *    CUSTOMER_CONFIRMATION_CLAIMED (en påstått kundebekreftelse) eller
 *    LOOKUP_MATCH/UNVERIFIED. HUMAN_VERIFIED skrives KUN av den
 *    autentiserte OPS-ruten etter manuell reg.nr.-sjekk med begrunnelse,
 *    og ALLE telefonsaker er blokkert for tilbud inntil da (eierregel:
 *    glassteamet godkjenner alltid manuelt før tilbud).
 *
 * Inert uten konfigurasjon: rutene svarer 404 med mindre
 * VOICE_TOOLS_ENABLED='true' OG VOICE_TOOL_SECRET er satt (Worker-secret,
 * aldri i repo). Krever migrasjon 0047 (voice_calls) anvendt manuelt.
 * Ingen SMS, ingen nummerkjøp, ingen automatisk pris/tilbud her.
 */
import type { Env } from './types';
import { svvLookupTyped } from './svv';
import { henvendelserTillatt } from './kill-switch';
import { notifyAdminNewInquiry } from './mail';

/** Glassposisjoner, delt av voice og OPS. Én flat enum med side bakt inn
 *  (ikke posisjon+side): taleagentens verktøyskjema får da én enum å velge
 *  fra, og ugyldige kombinasjoner (frontrute venstre) kan ikke uttrykkes.
 *  Vet ikke modellen sikkert, er UNKNOWN + kundens egne ord riktig svar. */
export const GLASS_POSITIONS = [
  'WINDSHIELD',
  'REAR_WHOLE', 'REAR_HATCH', 'REAR_SPLIT_LEFT', 'REAR_SPLIT_RIGHT',
  'FRONT_DOOR_LEFT', 'FRONT_DOOR_RIGHT', 'REAR_DOOR_LEFT', 'REAR_DOOR_RIGHT',
  'VENT_FRONT_LEFT', 'VENT_FRONT_RIGHT', 'VENT_REAR_LEFT', 'VENT_REAR_RIGHT',
  'SIDE_QUARTER_FRONT_LEFT', 'SIDE_QUARTER_FRONT_RIGHT',
  'SIDE_QUARTER_MIDDLE_LEFT', 'SIDE_QUARTER_MIDDLE_RIGHT',
  'SIDE_QUARTER_REAR_LEFT', 'SIDE_QUARTER_REAR_RIGHT',
  'SLIDING_DOOR_LEFT', 'SLIDING_DOOR_RIGHT',
  'PANORAMIC_ROOF', 'SUNROOF', 'PARTITION',
  'REAR_DOOR_GLASS_LEFT', 'REAR_DOOR_GLASS_RIGHT',
  'UNKNOWN',
] as const;
export type GlassPosition = (typeof GLASS_POSITIONS)[number];

/** Norske OPS-etiketter. REAR_DOOR_* er sidedøren bak; REAR_DOOR_GLASS_*
 *  er glass i bakdører (varebil). */
export const GLASS_POSITION_LABELS: Record<GlassPosition, string> = {
  WINDSHIELD: 'Frontrute',
  REAR_WHOLE: 'Bakrute hel', REAR_HATCH: 'Bakrute i bakluke',
  REAR_SPLIT_LEFT: 'Bakrute delt venstre', REAR_SPLIT_RIGHT: 'Bakrute delt høyre',
  FRONT_DOOR_LEFT: 'Fordør venstre', FRONT_DOOR_RIGHT: 'Fordør høyre',
  REAR_DOOR_LEFT: 'Bakdør (side) venstre', REAR_DOOR_RIGHT: 'Bakdør (side) høyre',
  VENT_FRONT_LEFT: 'Ventilrute foran venstre', VENT_FRONT_RIGHT: 'Ventilrute foran høyre',
  VENT_REAR_LEFT: 'Ventilrute bak venstre', VENT_REAR_RIGHT: 'Ventilrute bak høyre',
  SIDE_QUARTER_FRONT_LEFT: 'Siderute/quarter foran venstre',
  SIDE_QUARTER_FRONT_RIGHT: 'Siderute/quarter foran høyre',
  SIDE_QUARTER_MIDDLE_LEFT: 'Siderute/quarter midten venstre',
  SIDE_QUARTER_MIDDLE_RIGHT: 'Siderute/quarter midten høyre',
  SIDE_QUARTER_REAR_LEFT: 'Siderute/quarter bak venstre',
  SIDE_QUARTER_REAR_RIGHT: 'Siderute/quarter bak høyre',
  SLIDING_DOOR_LEFT: 'Skyvedør venstre', SLIDING_DOOR_RIGHT: 'Skyvedør høyre',
  PANORAMIC_ROOF: 'Panoramatak', SUNROOF: 'Soltak', PARTITION: 'Skillevegg',
  REAR_DOOR_GLASS_LEFT: 'Bakdørglass venstre', REAR_DOOR_GLASS_RIGHT: 'Bakdørglass høyre',
  UNKNOWN: 'Ukjent glass',
};

export function isGlassPosition(v: unknown): v is GlassPosition {
  return typeof v === 'string' && (GLASS_POSITIONS as readonly string[]).includes(v);
}

const URGENCY = ['LOW', 'NORMAL', 'HIGH', 'UNKNOWN'] as const;
/** Verifiseringsmodell. De tre første er de eneste AI-verktøyene kan skrive;
 *  HUMAN_VERIFIED krever autentisert OPS-ansatt (approveVoiceInquiry). */
export const VOICE_VERIFICATION_STATUSES = [
  'UNVERIFIED', 'LOOKUP_MATCH', 'CUSTOMER_CONFIRMATION_CLAIMED', 'HUMAN_VERIFIED',
] as const;
export type VoiceVerificationStatus = (typeof VOICE_VERIFICATION_STATUSES)[number];
/** Enkle, dokumenterte grenser. Per samtale er det strenge vernet; per IP er
 *  bare en romslig nødbrems mot en løpsk agent eller lekket secret som finner
 *  på nye conversation_id-er. ElevenLabs kan kalle fra delte egress-IP-er,
 *  men telleren ser KUN våre egne secret-autentiserte kall (uautentiserte
 *  avvises før telling), og 300 oppslag / 150 submit per 10 minutter er
 *  langt over pilotvolum (en samtale bruker maks 5 oppslag). Ingen
 *  telefonnummer-limit. Body er små JSON-objekter. */
export const VOICE_LIMITS = {
  maxBodyBytes: 8192,
  lookupsPerConversation: 5,
  submitAttemptsPerConversation: 10,
  ipWindowMs: 10 * 60 * 1000,
  lookupsPerIpWindow: 300,
  submitsPerIpWindow: 150,
} as const;
const VALID_CONVERSATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
/** Samme standardformat som POST /api/regnr. Personlige/uvanlige
 *  kjennemerker går manuell vei (MANUAL_FORMAT), aldri til SVV her. */
const STANDARD_REGNR = /^[A-Z]{2}[0-9]{4,5}$/;

export function normalizeRegistration(v: unknown): string {
  return typeof v === 'string' ? v.toUpperCase().replace(/[\s\-–—.]+/g, '').slice(0, 20) : '';
}

type LookupStatus = 'MATCH' | 'NO_MATCH' | 'AMBIGUOUS' | 'ERROR' | 'MANUAL_FORMAT';
type VoiceVehicle = { make: string; model: string; year: number | null };
interface VoiceCallRow {
  conversation_id: string;
  registration: string | null;
  lookup_id: string | null;
  lookup_status: string | null;
  vehicle_json: string | null;
  version: number;
  verification_status: string | null;
  inquiry_id: number | null;
  submit_attempts: number;
  human_approved_by: string | null;
  human_approved_at: number | null;
  human_approval_reason: string | null;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json;charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

/** Konstant-tid-aktig sammenligning: SHA-256 av begge sider, så XOR over
 *  alle bytene. Verken lengde eller innhold lekker via tid. */
async function secretMatches(given: string | null, expected: string): Promise<boolean> {
  if (!given) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

type BodyResult = { ok: true; body: Record<string, unknown> } | { ok: false; status: 400 | 413; error: string };
/** Størrelsesgrense FØR JSON-parse: content-length når den finnes, ellers
 *  (og uansett) faktiske bytes mens strømmen leses — avbryt ved overskridelse. */
async function readBody(request: Request): Promise<BodyResult> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > VOICE_LIMITS.maxBodyBytes) {
    return { ok: false, status: 413, error: 'BODY_TOO_LARGE' };
  }
  if (!request.body) return { ok: false, status: 400, error: 'INVALID_JSON' };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > VOICE_LIMITS.maxBodyBytes) { await reader.cancel(); return { ok: false, status: 413, error: 'BODY_TOO_LARGE' }; }
      chunks.push(value);
    }
  } catch { return { ok: false, status: 400, error: 'INVALID_JSON' }; }
  if (!total) return { ok: false, status: 400, error: 'INVALID_JSON' };
  const bytes = new Uint8Array(total);
  let off = 0; for (const c of chunks) { bytes.set(c, off); off += c.byteLength; }
  try {
    const v = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v)
      ? { ok: true, body: v as Record<string, unknown> }
      : { ok: false, status: 400, error: 'INVALID_JSON' };
  } catch { return { ok: false, status: 400, error: 'INVALID_JSON' }; }
}

const getCall = (db: D1Database, id: string) => db.prepare(
  'SELECT conversation_id, registration, lookup_id, lookup_status, vehicle_json, version, verification_status, inquiry_id, submit_attempts, human_approved_by, human_approved_at, human_approval_reason FROM voice_calls WHERE conversation_id = ?',
).bind(id).first<VoiceCallRow>();

/**
 * lookup_registration: normaliser, SVV med kort timeout og typet utfall.
 * Hvert kall er en ny versjon (korreksjon nuller forrige lookup), så et
 * gammelt lookup_id kan aldri bekrefte feil bil. Svaret er KUN
 * {status, make, model, year, lookup_id, version}.
 */
async function lookupRegistration(env: Env, b: Record<string, unknown>): Promise<Response> {
  const conversationId = typeof b.conversation_id === 'string' ? b.conversation_id.trim() : '';
  if (!VALID_CONVERSATION_ID.test(conversationId)) return json({ status: 'INVALID_CONVERSATION_ID' }, 400);
  const registration = normalizeRegistration(b.registration);
  if (!registration) return json({ status: 'INVALID_REGISTRATION' }, 400);
  const db = env.FINNBILGLASS_DB;
  const existing = await getCall(db, conversationId);
  if (existing?.inquiry_id) return json({ status: 'ALREADY_SUBMITTED' }, 409);
  // version teller vellykkede oppslag (CAS under), så grensen holder også
  // ved samtidige kall: bare én kan ta siste versjon.
  if ((existing?.version ?? 0) >= VOICE_LIMITS.lookupsPerConversation) return json({ status: 'RATE_LIMITED' }, 429);

  let status: LookupStatus;
  let vehicle: VoiceVehicle | null = null;
  if (!STANDARD_REGNR.test(registration)) {
    status = 'MANUAL_FORMAT';
  } else {
    const r = await svvLookupTyped(registration, env.SVV_API_KEY, 4000);
    status = r.status;
    // Kun merke/modell/år tas vare på. VIN m.m. fra SVV forkastes her.
    if (r.status === 'MATCH') vehicle = { make: r.bil.merke, model: r.bil.modell, year: r.bil.aar };
  }
  const lookupId = crypto.randomUUID();
  const now = Date.now();
  const version = (existing?.version ?? 0) + 1;
  // CAS på forrige versjon: to samtidige oppslag i samme samtale kan ikke
  // stille overskrive hverandre — taperen får 409 og må slå opp på nytt.
  const write = existing
    ? await db.prepare(
        'UPDATE voice_calls SET registration = ?, lookup_id = ?, lookup_status = ?, vehicle_json = ?, version = ?, vehicle_confirmed = 0, verification_status = NULL, updated_at = ? WHERE conversation_id = ? AND version = ? AND inquiry_id IS NULL',
      ).bind(registration, lookupId, status, vehicle ? JSON.stringify(vehicle) : null, version, now, conversationId, existing.version).run()
    : await db.prepare(
        'INSERT INTO voice_calls (conversation_id, registration, lookup_id, lookup_status, vehicle_json, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(conversation_id) DO NOTHING',
      ).bind(conversationId, registration, lookupId, status, vehicle ? JSON.stringify(vehicle) : null, version, now, now).run();
  if (Number(write.meta.changes ?? 0) !== 1) return json({ status: 'CONCURRENT_LOOKUP' }, 409);
  return json({
    status,
    make: vehicle?.make ?? null,
    model: vehicle?.model ?? null,
    year: vehicle?.year ?? null,
    lookup_id: lookupId,
    version,
  });
}

/**
 * submit_inquiry: conversation_id er idempotensnøkkelen (første innsending
 * vinner; client_request_id-unikheten fra 0035 er det atomiske vernet mot
 * samtidige retries). Bilen hentes fra eget lagret oppslag. Et oppgitt,
 * men foreldet lookup_id/versjon avvises med 409 i stedet for å gjette;
 * utelatt lookup gir synlig UNVERIFIED-sak, aldri en tapt kunde.
 */
async function submitInquiry(env: Env, b: Record<string, unknown>, ctx?: ExecutionContext): Promise<Response> {
  const conversationId = typeof b.conversation_id === 'string' ? b.conversation_id.trim() : '';
  if (!VALID_CONVERSATION_ID.test(conversationId)) return json({ status: 'INVALID_CONVERSATION_ID' }, 400);
  const db = env.FINNBILGLASS_DB;
  let call = await getCall(db, conversationId);
  if (call?.inquiry_id) {
    return json({ status: 'ALREADY_CREATED', inquiry_id: call.inquiry_id, verification_status: call.verification_status ?? 'UNVERIFIED' });
  }
  if (!(await henvendelserTillatt(env))) return json({ status: 'INQUIRIES_DISABLED' }, 503);

  const name = typeof b.name === 'string' ? b.name.trim().slice(0, 120) : '';
  const phone = typeof b.phone === 'string' ? b.phone.trim().slice(0, 30) : '';
  if (name.length < 2) return json({ status: 'INVALID_NAME' }, 400);
  const digits = phone.replace(/[^0-9]/g, '');
  if (digits.length < 8 || digits.length > 15) return json({ status: 'INVALID_PHONE' }, 400);
  const glass = b.glass_position === undefined ? 'UNKNOWN' : b.glass_position;
  if (!isGlassPosition(glass)) return json({ status: 'INVALID_GLASS_POSITION' }, 400);
  const urgency = b.urgency === undefined ? 'UNKNOWN' : b.urgency;
  if (typeof urgency !== 'string' || !(URGENCY as readonly string[]).includes(urgency)) {
    return json({ status: 'INVALID_URGENCY' }, 400);
  }
  const customerWords = typeof b.glass_customer_words === 'string' ? b.glass_customer_words.trim().slice(0, 500) : '';
  const wantsHuman = b.wants_human === true;
  const vehicleConfirmed = b.vehicle_confirmed === true;
  const submittedRegistration = normalizeRegistration(b.registration);

  if (!call) {
    // Ingen oppslag gjort (f.eks. kunden ba om menneske med en gang):
    // saken skal likevel inn, utrygg, med nummeret slik det ble sagt.
    const now = Date.now();
    await db.prepare(
      'INSERT INTO voice_calls (conversation_id, registration, version, created_at, updated_at) VALUES (?, ?, 0, ?, ?) ON CONFLICT(conversation_id) DO NOTHING',
    ).bind(conversationId, submittedRegistration || null, now, now).run();
    call = await getCall(db, conversationId);
    if (!call) return json({ status: 'ERROR' }, 500);
    if (call.inquiry_id) return json({ status: 'ALREADY_CREATED', inquiry_id: call.inquiry_id, verification_status: call.verification_status ?? 'UNVERIFIED' });
  }
  // Rate-limit: atomisk teller, så samtidige kall ikke kan snike forbi.
  // Idempotente retries etter opprettet sak returnerte over og telles ikke.
  const attempt = await db.prepare(
    'UPDATE voice_calls SET submit_attempts = submit_attempts + 1 WHERE conversation_id = ? AND inquiry_id IS NULL AND submit_attempts < ?',
  ).bind(conversationId, VOICE_LIMITS.submitAttemptsPerConversation).run();
  if (Number(attempt.meta.changes ?? 0) !== 1) {
    const winner = await getCall(db, conversationId);
    if (winner?.inquiry_id) return json({ status: 'ALREADY_CREATED', inquiry_id: winner.inquiry_id, verification_status: winner.verification_status ?? 'UNVERIFIED' });
    return json({ status: 'RATE_LIMITED' }, 429);
  }
  if (submittedRegistration && call.registration && submittedRegistration !== call.registration) {
    return json({ status: 'REGISTRATION_MISMATCH' }, 409);
  }
  // Et gjeldende oppslag krever BEGGE feltene i riktig form pluss et ekte
  // lagret oppslag: {lookup_id: null, version: 0} (slik et verktøyskjema kan
  // serialisere «ingen oppslag») kan aldri bli «current», heller ikke mot en
  // inkonsistent rad med lookup_id NULL. Versjoner starter på 1, så 0,
  // negative og ikke-heltall er aldri en ekte versjon. Syntetiske/tomme
  // felter telles som utelatt oppslag (synlig UNVERIFIED-sak, ikke en tapt
  // kunde); et reelt påstått oppslag som er delvis eller foreldet er 409,
  // fordi modellen da tror en annen bil er bekreftet.
  const hasLookupId = typeof b.lookup_id === 'string' && b.lookup_id.length > 0;
  const hasVersion = typeof b.version === 'number' && Number.isInteger(b.version) && b.version > 0;
  const lookupClaimed = hasLookupId || hasVersion;
  const lookupCurrent = hasLookupId && hasVersion && call.lookup_id !== null
    && b.lookup_id === call.lookup_id && b.version === call.version;
  if (lookupClaimed && !lookupCurrent) return json({ status: 'STALE_LOOKUP' }, 409);

  // AI-en kan ALDRI skrive HUMAN_VERIFIED, uansett hvilke felter modellen
  // sender (human_verified/override o.l. leses ikke her i det hele tatt).
  const verification: VoiceVerificationStatus =
    lookupCurrent && call.lookup_status === 'MATCH' && vehicleConfirmed && !wantsHuman
      ? 'CUSTOMER_CONFIRMATION_CLAIMED'
      : lookupCurrent && call.lookup_status === 'MATCH' ? 'LOOKUP_MATCH' : 'UNVERIFIED';
  let vehicle: VoiceVehicle | null = null;
  try { if (call.vehicle_json) vehicle = JSON.parse(call.vehicle_json) as VoiceVehicle; } catch { /* ugyldig snapshot = ingen bil */ }

  const glassRequest = {
    source: 'telefon',
    position: glass,
    position_label: GLASS_POSITION_LABELS[glass],
    // Glassposisjon er AI-klassifisering av kundens ord, aldri dokumentert
    // glassidentitet. Ugyldige verdier ble avvist over (400).
    position_source: 'ai_classification',
    documented_identity: false,
    customer_words: customerWords || null,
    urgency,
    wants_human: wantsHuman,
    verification: {
      status: verification,
      lookup_status: call.lookup_status,
      vehicle_confirmed: vehicleConfirmed,
      lookup_version: call.version,
    },
  };
  // Samme form som web-snapshotet ({bil:{merke,modell,aar}}) så OPS viser
  // bilen likt — men uten VIN og uten frontrute-resolver (misvisende for
  // annet glass, og glassvalget er manuelt uansett).
  const vehicleJson = JSON.stringify({
    bil: vehicle ? { merke: vehicle.make, modell: vehicle.model, aar: vehicle.year } : null,
    kilde: 'telefon',
    verifisering: verification,
    tattVedInnsending: Date.now(),
  });
  const melding = [
    `Telefonhenvendelse (${verification === 'CUSTOMER_CONFIRMATION_CLAIMED' ? 'AI-en hevder kunden bekreftet bilen — IKKE menneskelig verifisert' : verification === 'LOOKUP_MATCH' ? 'SVV-treff, IKKE menneskelig verifisert' : 'IKKE verifisert'} — sjekk reg.nr. manuelt og godkjenn i OPS før tilbud).`,
    `Glass: ${GLASS_POSITION_LABELS[glass]}${customerWords ? ` — kundens ord: «${customerWords}»` : ''}.`,
    urgency !== 'UNKNOWN' ? `Hastegrad: ${urgency}.` : '',
    wantsHuman ? 'Kunden ba om å snakke med et menneske.' : '',
  ].filter(Boolean).join(' ').slice(0, 1000);

  const now = Date.now();
  let inquiryId: number | null = null;
  try {
    // Én batch = én transaksjon: sak + voice-kobling + created-event kan
    // aldri havne i utakt. INSERT-en er betinget av at voice-raden fortsatt
    // har NØYAKTIG den versjonen vi leste (og ingen sak): et samtidig nytt
    // oppslag som rakk å committe først gir 0 rader her i stedet for en sak
    // bekreftet mot feil bil. Koblingen slås opp via client_request_id
    // (last_insert_rowid() er ubrukelig når INSERT kan gi 0 rader), og
    // event-id er deterministisk så retries aldri gir to events.
    const results = await db.batch([
      db.prepare(
        'INSERT INTO beta_inquiries (regnr, navn, kontakt, melding, session_id, vehicle_json, glass_request_json, client_request_id) SELECT ?, ?, ?, ?, ?, ?, ?, ? FROM voice_calls WHERE conversation_id = ? AND version = ? AND inquiry_id IS NULL',
      ).bind(call.registration, name, phone, melding, conversationId, vehicleJson, JSON.stringify(glassRequest), `voice:${conversationId}`, conversationId, call.version),
      db.prepare(
        'UPDATE voice_calls SET inquiry_id = (SELECT id FROM beta_inquiries WHERE client_request_id = ?), verification_status = ?, vehicle_confirmed = ?, updated_at = ? WHERE conversation_id = ? AND version = ? AND inquiry_id IS NULL AND EXISTS (SELECT 1 FROM beta_inquiries WHERE client_request_id = ?)',
      ).bind(`voice:${conversationId}`, verification, vehicleConfirmed ? 1 : 0, now, conversationId, call.version, `voice:${conversationId}`),
      db.prepare(
        "INSERT OR IGNORE INTO beta_inquiry_events (event_id, inquiry_id, event_type, previous_status, status, note, created_at, created_by, meta_json) SELECT ?, inquiry_id, 'created', NULL, 'NEW', ?, ?, 'telefon', ? FROM voice_calls WHERE conversation_id = ? AND inquiry_id IS NOT NULL",
      ).bind(`created-voice:${conversationId}`, melding, now, JSON.stringify({ source: 'telefon', verification_status: verification }), conversationId),
    ]);
    if (Number(results[0]?.meta?.changes ?? 0) !== 1) {
      const winner = await getCall(db, conversationId);
      if (winner?.inquiry_id) {
        return json({ status: 'ALREADY_CREATED', inquiry_id: winner.inquiry_id, verification_status: winner.verification_status ?? 'UNVERIFIED' });
      }
      return json({ status: 'STALE_LOOKUP' }, 409);
    }
    inquiryId = Number(results[0]?.meta?.last_row_id ?? 0) || null;
  } catch {
    // Sannsynligst client_request_id-kollisjon fra en samtidig retry:
    // returner den saken som vant, ikke en feil til kunden i telefonen.
    const winner = await getCall(db, conversationId);
    if (winner?.inquiry_id) {
      return json({ status: 'ALREADY_CREATED', inquiry_id: winner.inquiry_id, verification_status: winner.verification_status ?? 'UNVERIFIED' });
    }
    return json({ status: 'ERROR' }, 500);
  }
  if (!inquiryId) return json({ status: 'ERROR' }, 500);

  // Admin-varsel som for web: strengt best-effort, aldri blokkerende.
  const varsel = notifyAdminNewInquiry(env, {
    id: inquiryId, regnr: call.registration, navn: name, kontakt: phone, melding,
    opprettet: now,
    bil: vehicle ? { merke: vehicle.make, modell: vehicle.model, aar: vehicle.year } : null,
  }).catch((e) => { console.error('admin-varsel (telefon) feilet:', e); });
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(varsel);
  return json({ status: 'CREATED', inquiry_id: inquiryId, verification_status: verification }, 201);
}

/** Romslig IP-nødbrems (se VOICE_LIMITS), kun for autentiserte kall på kjente
 *  ruter. Gjenbruker bevisst IKKE inquiry_rate_limits (0019): den er per IP
 *  alene med 5/10 min for web, så delte tellere ville blokkert telefon.
 *  Egen tabell i samme foreslåtte 0047 (ingen KV/ny infra, ingen ny
 *  migrasjon å anvende). Rå IP lagres aldri: nøkkelen er HMAC-SHA-256 med
 *  verktøy-secreten som nøkkel, så raden ikke kan slås tilbake til en IP
 *  uten secreten (rotasjon av secret nuller bare vinduene). Én atomisk
 *  UPSERT med RETURNING teller, også ved samtidige kall. Manglende
 *  CF-Connecting-IP (lokalt/utenfor Cloudflare) hopper over IP-grensen —
 *  secret + grenser per samtale gjelder fortsatt, som web-mønsteret i
 *  src/index.ts. DB-feil kaster videre til 500 (fail closed): rutene er
 *  uansett avhengige av 0047-tabellene i samme database. */
async function ipRateLimited(request: Request, env: Env, secret: string, route: 'lookup' | 'submit'): Promise<boolean> {
  const ip = (request.headers.get('cf-connecting-ip') ?? '').trim();
  if (!ip || ip.length > 64) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', key, enc.encode(ip));
  const ipHash = Array.from(new Uint8Array(digest)).map((x) => x.toString(16).padStart(2, '0')).join('');
  const now = Date.now();
  const w = VOICE_LIMITS.ipWindowMs;
  // I SQLite leser CASE-uttrykkene de opprinnelige radverdiene, så et utløpt
  // vindu nulles til 1 i samme setning som det ellers ville telt opp.
  const row = await env.FINNBILGLASS_DB.prepare(
    'INSERT INTO voice_rate_limits (ip_hash, route, window_start, count) VALUES (?, ?, ?, 1) '
    + 'ON CONFLICT(ip_hash, route) DO UPDATE SET '
    + 'window_start = CASE WHEN ? - window_start >= ? THEN ? ELSE window_start END, '
    + 'count = CASE WHEN ? - window_start >= ? THEN 1 ELSE count + 1 END '
    + 'RETURNING count',
  ).bind(ipHash, route, now, now, w, now, now, w).first<{ count: number }>();
  const max = route === 'lookup' ? VOICE_LIMITS.lookupsPerIpWindow : VOICE_LIMITS.submitsPerIpWindow;
  return (row?.count ?? 1) > max;
}

/** Ruter: POST /api/voice/lookup-registration | /api/voice/submit-inquiry.
 *  Fail closed: uten flagg eller secret finnes de ikke (404); feil secret
 *  er 401. Ingen CORS — dette er server-til-server, ikke en nettleserflate. */
export async function handleVoiceRoute(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (env.VOICE_TOOLS_ENABLED !== 'true' || !env.VOICE_TOOL_SECRET) return json({ status: 'NOT_FOUND' }, 404);
  if (request.method !== 'POST') return json({ status: 'NOT_FOUND' }, 404);
  if (!(await secretMatches(request.headers.get('x-voice-tool-secret'), env.VOICE_TOOL_SECRET))) {
    return json({ status: 'UNAUTHORISED' }, 401);
  }
  const path = new URL(request.url).pathname;
  const route = path === '/api/voice/lookup-registration' ? 'lookup'
    : path === '/api/voice/submit-inquiry' ? 'submit' : null;
  if (!route) return json({ status: 'NOT_FOUND' }, 404);
  try {
    // Etter secret-sjekken, før body-lesing: uautentiserte kan verken bruke
    // opp vinduet eller måle det, og ugyldige bodies teller også.
    if (await ipRateLimited(request, env, env.VOICE_TOOL_SECRET, route)) return json({ status: 'RATE_LIMITED' }, 429);
    const parsed = await readBody(request);
    if (!parsed.ok) return json({ status: parsed.error }, parsed.status);
    const b = parsed.body;
    if (route === 'lookup') return await lookupRegistration(env, b);
    return await submitInquiry(env, b, ctx);
  } catch (e) {
    // F.eks. manglende 0047-tabell. Aldri detaljer (eller reg.nr.) ut.
    console.error('voice-verktøy feilet:', e instanceof Error ? e.message : String(e));
    return json({ status: 'ERROR' }, 500);
  }
}

/** OPS-visning: trekk telefonfeltene ut av glass_request_json (0035).
 *  Returnerer null for alle ikke-telefon-saker, så eksisterende svar er uendret. */
export function telefonInfo(glassRequestJson: string | null | undefined): {
  source: 'telefon'; verification_status: string; lookup_status: string | null;
  glass_position: string; glass_label: string | null; customer_words: string | null;
  wants_human: boolean;
} | null {
  if (!glassRequestJson) return null;
  try {
    const g = JSON.parse(glassRequestJson) as Record<string, unknown>;
    if (g.source !== 'telefon') return null;
    const v = (g.verification ?? {}) as Record<string, unknown>;
    const position = typeof g.position === 'string' ? g.position : 'UNKNOWN';
    return {
      source: 'telefon',
      // Intake-snapshot fra AI-en: HUMAN_VERIFIED (eller gammel VERIFIED)
      // her er aldri gyldig — menneskelig godkjenning bor i voice_calls.
      verification_status: v.status === 'CUSTOMER_CONFIRMATION_CLAIMED' || v.status === 'LOOKUP_MATCH' ? v.status : 'UNVERIFIED',
      lookup_status: typeof v.lookup_status === 'string' ? v.lookup_status : null,
      glass_position: position,
      glass_label: isGlassPosition(position) ? GLASS_POSITION_LABELS[position] : null,
      customer_words: typeof g.customer_words === 'string' ? g.customer_words : null,
      wants_human: g.wants_human === true,
    };
  } catch { return null; }
}

export interface VoiceOfferState {
  source: 'telefon';
  verification_status: string;
  lookup_status: string | null;
  blocked: boolean;
  block_reason: string | null;
  human_approved_by: string | null;
  human_approved_at: number | null;
  human_approval_reason: string | null;
}

type InquirySource =
  | { kind: 'web' }
  | { kind: 'telefon'; regnr: string | null }
  | { kind: 'blocked'; error: string };

/** Kilden avgjøres av beta_inquiries.glass_request_json FØR voice_calls
 *  røres: web-saker (også i miljøer uten 0047) er helt uendret, mens en
 *  telefonsak aldri kan bli «web» fordi voice-raden/tabellen mangler.
 *  Uleselig glass_request_json eller DB-feil = blokkert (fail closed). */
async function inquirySource(db: D1Database, inquiryId: number): Promise<InquirySource> {
  let row: { regnr: string | null; glass_request_json: string | null } | null;
  try {
    row = await db.prepare('SELECT regnr, glass_request_json FROM beta_inquiries WHERE id = ?')
      .bind(inquiryId).first<{ regnr: string | null; glass_request_json: string | null }>();
  } catch { return { kind: 'blocked', error: 'TELEFON_VERIFISERING_UTILGJENGELIG' }; }
  if (!row) return { kind: 'blocked', error: 'SAK_IKKE_FUNNET' };
  if (!row.glass_request_json) return { kind: 'web' };
  try {
    const g = JSON.parse(row.glass_request_json) as Record<string, unknown>;
    return g.source === 'telefon' ? { kind: 'telefon', regnr: row.regnr } : { kind: 'web' };
  } catch { return { kind: 'blocked', error: 'UGYLDIG_SAKSDATA' }; }
}

const blockedState = (reason: string, status = 'UNVERIFIED', lookup: string | null = null): VoiceOfferState => ({
  source: 'telefon', verification_status: status, lookup_status: lookup, blocked: true,
  block_reason: reason, human_approved_by: null, human_approved_at: null, human_approval_reason: null,
});

/** Autoritativ telefonstatus for OPS (null = ikke telefonsak). */
export async function getVoiceOfferState(db: D1Database, inquiryId: number): Promise<VoiceOfferState | null> {
  const src = await inquirySource(db, inquiryId);
  if (src.kind === 'web') return null;
  if (src.kind === 'blocked') return blockedState(src.error);
  let call: VoiceCallRow | null;
  try {
    call = await db.prepare(
      'SELECT conversation_id, registration, lookup_id, lookup_status, vehicle_json, version, verification_status, inquiry_id, submit_attempts, human_approved_by, human_approved_at, human_approval_reason FROM voice_calls WHERE inquiry_id = ?',
    ).bind(inquiryId).first<VoiceCallRow>();
  } catch { return blockedState('TELEFON_VERIFISERING_UTILGJENGELIG'); }
  if (!call) return blockedState('TELEFON_VERIFISERING_MANGLER');
  const status = call.verification_status ?? 'UNVERIFIED';
  const documented = status === 'HUMAN_VERIFIED' && !!call.human_approved_by
    && !!call.human_approved_at && (call.human_approval_reason ?? '').length >= 10;
  if (!documented) {
    return { ...blockedState(status === 'HUMAN_VERIFIED' ? 'TELEFON_VERIFISERING_MANGLER' : 'TELEFON_MANGLER_MENNESKELIG_GODKJENNING', status, call.lookup_status) };
  }
  return {
    source: 'telefon', verification_status: status, lookup_status: call.lookup_status,
    blocked: false, block_reason: null, human_approved_by: call.human_approved_by,
    human_approved_at: call.human_approved_at, human_approval_reason: call.human_approval_reason,
  };
}

/**
 * Den reelle sperren, der tilbud opprettes. Eierregel: ALLE telefonsaker
 * krever dokumentert menneskelig OPS-godkjenning før tilbud — også
 * SVV-treff med påstått kundebekreftelse. Fail closed: DB-feil, manglende
 * voice-rad eller udokumentert status blokkerer. Web-saker er uendret.
 * Ingen overstyringsparameter her: godkjenning er en egen autentisert
 * handling (approveVoiceInquiry), ikke et felt AI-en eller et tilbudskall
 * kan snike med.
 */
export async function checkVoiceOfferGate(
  db: D1Database,
  inquiryId: number,
): Promise<{ allowed: true; auditDetails: Record<string, unknown> } | { allowed: false; error: string }> {
  const state = await getVoiceOfferState(db, inquiryId);
  if (!state) return { allowed: true, auditDetails: {} };
  if (state.blocked) return { allowed: false, error: state.block_reason ?? 'TELEFON_MANGLER_MENNESKELIG_GODKJENNING' };
  return {
    allowed: true,
    auditDetails: {
      voice_human_approval: {
        approved_by: state.human_approved_by,
        approved_at: state.human_approved_at,
        reason: state.human_approval_reason,
        lookup_status: state.lookup_status,
      },
    },
  };
}

/**
 * Eneste vei til HUMAN_VERIFIED. Kalles KUN fra den autentiserte OPS-ruten
 * (src/ops-manual-routes.ts), som setter actorEmail fra verifisert ansatt —
 * aldri fra request-body og aldri fra AI-verktøyene. Krever eksplisitt
 * manuell reg.nr.-sjekk + begrunnelse; ansatt/tid/begrunnelse lagres på
 * voice-raden og som tidslinje-event i samme transaksjon, og gjentas i
 * OFFER_CREATED-audit når tilbudet opprettes. Manglende voice-rad på en
 * telefonsak kan reddes her av et menneske (egen ops-rad), aldri automatisk.
 */
export async function approveVoiceInquiry(
  db: D1Database,
  inquiryId: number,
  input: { actorEmail: string; manualRegistrationCheckConfirmed: unknown; reason: unknown; now?: number },
): Promise<{ ok: true; state: VoiceOfferState } | { ok: false; error: string }> {
  const actor = typeof input.actorEmail === 'string' ? input.actorEmail.trim() : '';
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!actor) return { ok: false, error: 'ANSATT_MANGLER' };
  if (input.manualRegistrationCheckConfirmed !== true) return { ok: false, error: 'MANUELL_REGNR_SJEKK_PAKREVD' };
  if (reason.length < 10 || reason.length > 500) return { ok: false, error: 'BEGRUNNELSE_PAKREVD' };
  const src = await inquirySource(db, inquiryId);
  if (src.kind === 'web') return { ok: false, error: 'IKKE_TELEFONSAK' };
  if (src.kind === 'blocked') return { ok: false, error: src.error };
  const existing = await getVoiceOfferState(db, inquiryId);
  if (existing && !existing.blocked) return { ok: true, state: existing };
  if (existing?.block_reason === 'TELEFON_VERIFISERING_UTILGJENGELIG') return { ok: false, error: existing.block_reason };
  const now = input.now ?? Date.now();
  try {
    await db.batch([
      // Redningsrad bare hvis ingen voice-rad finnes (inquiry_id er UNIQUE).
      db.prepare(
        'INSERT OR IGNORE INTO voice_calls (conversation_id, registration, version, verification_status, inquiry_id, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?, ?)',
      ).bind(`ops-approval-${inquiryId}`, src.regnr, 'UNVERIFIED', inquiryId, now, now),
      db.prepare(
        "UPDATE voice_calls SET verification_status = 'HUMAN_VERIFIED', human_approved_by = ?, human_approved_at = ?, human_approval_reason = ?, updated_at = ? WHERE inquiry_id = ? AND (verification_status IS NOT 'HUMAN_VERIFIED' OR human_approved_by IS NULL OR human_approved_at IS NULL OR human_approval_reason IS NULL OR length(human_approval_reason) < 10)",
      ).bind(actor, now, reason, now, inquiryId),
      db.prepare(
        "INSERT OR IGNORE INTO beta_inquiry_events (event_id, inquiry_id, event_type, previous_status, status, note, created_at, created_by, meta_json) SELECT ?, inquiry_id, 'note', NULL, NULL, ?, ?, ?, ? FROM voice_calls WHERE inquiry_id = ? AND human_approved_by = ? AND human_approved_at = ?",
      ).bind(`voice-human-approval:${inquiryId}`, `Telefonsak manuelt godkjent etter reg.nr.-sjekk: ${reason}`, now, actor,
        JSON.stringify({ voice_human_approval: true, manual_registration_check: true, reason }), inquiryId, actor, now),
    ]);
  } catch { return { ok: false, error: 'TELEFON_VERIFISERING_UTILGJENGELIG' }; }
  const state = await getVoiceOfferState(db, inquiryId);
  return state && !state.blocked ? { ok: true, state } : { ok: false, error: state?.block_reason ?? 'TELEFON_VERIFISERING_MANGLER' };
}

/** Presis HTTP-mapping for godkjenningsfeil, så OPS-UI-en (og logger) kan
 *  skille «fyll inn feltene» fra «saken finnes ikke», «ikke telefonsak» og
 *  «verifiseringen er utilgjengelig» i stedet for én statisk 409. Selve
 *  feilkoden sendes alltid med i svaret av ruten; ukjente koder er 409. */
export function voiceApprovalErrorHttp(error: string): { status: number; message: string } {
  switch (error) {
    case 'ANSATT_MANGLER':
      return { status: 401, message: 'Godkjenning krever en innlogget ansatt.' };
    case 'MANUELL_REGNR_SJEKK_PAKREVD':
      return { status: 400, message: 'Bekreft at du har sjekket reg.nr. og bil manuelt før godkjenning.' };
    case 'BEGRUNNELSE_PAKREVD':
      return { status: 400, message: 'Begrunnelse for godkjenning må være 10–500 tegn.' };
    case 'SAK_IKKE_FUNNET':
      return { status: 404, message: 'Saken finnes ikke.' };
    case 'TELEFON_VERIFISERING_UTILGJENGELIG':
      return { status: 503, message: 'Telefonverifiseringen er utilgjengelig akkurat nå. Prøv igjen senere.' };
    case 'IKKE_TELEFONSAK':
      return { status: 409, message: 'Dette er ikke en telefonsak, så den trenger ingen telefongodkjenning.' };
    case 'UGYLDIG_SAKSDATA':
      return { status: 409, message: 'Saksdataene kan ikke leses, så telefonsaken kan ikke godkjennes automatisk her.' };
    case 'TELEFON_VERIFISERING_MANGLER':
    case 'TELEFON_MANGLER_MENNESKELIG_GODKJENNING':
      return { status: 409, message: 'Telefonsaken er fortsatt ikke dokumentert godkjent. Kontroller saken og prøv igjen.' };
    default:
      return { status: 409, message: 'Telefonsaken kunne ikke godkjennes.' };
  }
}
