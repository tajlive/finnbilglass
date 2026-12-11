/**
 * Telefon-backend, fase 1 (docs/telefon-backend.md).
 *
 * To autentiserte verktøy for taleagenten oppå eksisterende SVV,
 * beta_inquiries og manuell OPS. Hovedregelen: LLM-en skal ikke gjøre
 * usikkerhet sikker.
 *  - Serveren stoler bare på sitt eget lagrede oppslag (voice_calls),
 *    aldri på bilfelter modellen sender inn.
 *  - Usikker / ingen treff / «vil snakke med et menneske» blir OGSÅ en
 *    synlig sak i OPS, merket UNVERIFIED. Sperren sitter ved manuell
 *    tilbudsopprettelse (checkVoiceOfferGate), ikke ved OPS-inngang.
 *  - VIN, resolver, pris, varenummer og IP/geo går aldri til modellen
 *    og logges ikke her. VIN lagres ikke i det hele tatt i voice-flyten.
 *  - `vehicle_confirmed` er et argument modellen selv genererer: nyttig
 *    sekvensdisiplin, ikke bevis. VERIFIED betyr derfor bare «SVV-treff
 *    + bil lest tilbake og bekreftet i samtalen» — glassvalget sjekkes
 *    fortsatt alltid manuelt før tilbud.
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

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const v = await request.json();
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; }
}

const getCall = (db: D1Database, id: string) => db.prepare(
  'SELECT conversation_id, registration, lookup_id, lookup_status, vehicle_json, version, verification_status, inquiry_id FROM voice_calls WHERE conversation_id = ?',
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
  if (submittedRegistration && call.registration && submittedRegistration !== call.registration) {
    return json({ status: 'REGISTRATION_MISMATCH' }, 409);
  }
  const lookupGiven = b.lookup_id !== undefined || b.version !== undefined;
  const lookupCurrent = lookupGiven && b.lookup_id === call.lookup_id && b.version === call.version;
  if (lookupGiven && !lookupCurrent) return json({ status: 'STALE_LOOKUP' }, 409);

  const verified = lookupCurrent && call.lookup_status === 'MATCH' && vehicleConfirmed && !wantsHuman;
  const verification = verified ? 'VERIFIED' : 'UNVERIFIED';
  let vehicle: VoiceVehicle | null = null;
  try { if (call.vehicle_json) vehicle = JSON.parse(call.vehicle_json) as VoiceVehicle; } catch { /* ugyldig snapshot = ingen bil */ }

  const glassRequest = {
    source: 'telefon',
    position: glass,
    position_label: GLASS_POSITION_LABELS[glass],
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
    `Telefonhenvendelse (${verification === 'VERIFIED' ? 'bil bekreftet i samtalen' : 'IKKE verifisert — sjekk reg.nr. manuelt'}).`,
    `Glass: ${GLASS_POSITION_LABELS[glass]}${customerWords ? ` — kundens ord: «${customerWords}»` : ''}.`,
    urgency !== 'UNKNOWN' ? `Hastegrad: ${urgency}.` : '',
    wantsHuman ? 'Kunden ba om å snakke med et menneske.' : '',
  ].filter(Boolean).join(' ').slice(0, 1000);

  const now = Date.now();
  let inquiryId: number | null = null;
  try {
    // Én batch = én transaksjon: sak + voice-kobling + created-event kan
    // aldri havne i utakt. Eventet leser inquiry_id fra voice_calls fordi
    // last_insert_rowid() flytter seg ved hver INSERT.
    const results = await db.batch([
      db.prepare(
        'INSERT INTO beta_inquiries (regnr, navn, kontakt, melding, session_id, vehicle_json, glass_request_json, client_request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(call.registration, name, phone, melding, conversationId, vehicleJson, JSON.stringify(glassRequest), `voice:${conversationId}`),
      db.prepare(
        'UPDATE voice_calls SET inquiry_id = last_insert_rowid(), verification_status = ?, vehicle_confirmed = ?, updated_at = ? WHERE conversation_id = ? AND inquiry_id IS NULL',
      ).bind(verification, vehicleConfirmed ? 1 : 0, now, conversationId),
      db.prepare(
        "INSERT INTO beta_inquiry_events (event_id, inquiry_id, event_type, previous_status, status, note, created_at, created_by, meta_json) SELECT ?, inquiry_id, 'created', NULL, 'NEW', ?, ?, 'telefon', ? FROM voice_calls WHERE conversation_id = ? AND inquiry_id IS NOT NULL",
      ).bind(`created-${crypto.randomUUID()}`, melding, now, JSON.stringify({ source: 'telefon', verification_status: verification }), conversationId),
    ]);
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

/** Ruter: POST /api/voice/lookup-registration | /api/voice/submit-inquiry.
 *  Fail closed: uten flagg eller secret finnes de ikke (404); feil secret
 *  er 401. Ingen CORS — dette er server-til-server, ikke en nettleserflate. */
export async function handleVoiceRoute(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (env.VOICE_TOOLS_ENABLED !== 'true' || !env.VOICE_TOOL_SECRET) return json({ status: 'NOT_FOUND' }, 404);
  if (request.method !== 'POST') return json({ status: 'NOT_FOUND' }, 404);
  if (!(await secretMatches(request.headers.get('x-voice-tool-secret'), env.VOICE_TOOL_SECRET))) {
    return json({ status: 'UNAUTHORISED' }, 401);
  }
  const b = await readBody(request);
  if (!b) return json({ status: 'INVALID_JSON' }, 400);
  const path = new URL(request.url).pathname;
  try {
    if (path === '/api/voice/lookup-registration') return await lookupRegistration(env, b);
    if (path === '/api/voice/submit-inquiry') return await submitInquiry(env, b, ctx);
  } catch (e) {
    // F.eks. manglende 0047-tabell. Aldri detaljer (eller reg.nr.) ut.
    console.error('voice-verktøy feilet:', e instanceof Error ? e.message : String(e));
    return json({ status: 'ERROR' }, 500);
  }
  return json({ status: 'NOT_FOUND' }, 404);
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
      verification_status: v.status === 'VERIFIED' ? 'VERIFIED' : 'UNVERIFIED',
      lookup_status: typeof v.lookup_status === 'string' ? v.lookup_status : null,
      glass_position: position,
      glass_label: isGlassPosition(position) ? GLASS_POSITION_LABELS[position] : null,
      customer_words: typeof g.customer_words === 'string' ? g.customer_words : null,
      wants_human: g.wants_human === true,
    };
  } catch { return null; }
}

/**
 * Den reelle sperren, der tilbud opprettes: en telefonsak som ikke er
 * VERIFIED får ikke manuell tilbudsopprettelse uten eksplisitt menneskelig
 * overstyring med begrunnelse. Begrunnelsen legges i details_json på den
 * eksisterende OFFER_CREATED-auditraden (0041-CHECK har ingen egen action,
 * og audit er append-only). Smalt avgrenset: ingen voice_calls-rad — eller
 * ingen tabell ennå, som betyr at ingen telefonsaker kan finnes — er
 * uendret eksisterende flyt.
 */
export async function checkVoiceOfferGate(
  db: D1Database,
  inquiryId: number,
  overrideReason: unknown,
): Promise<{ allowed: true; auditDetails: Record<string, unknown> } | { allowed: false; error: string }> {
  let call: { verification_status: string | null; lookup_status: string | null } | null = null;
  try {
    call = await db.prepare(
      'SELECT verification_status, lookup_status FROM voice_calls WHERE inquiry_id = ?',
    ).bind(inquiryId).first<{ verification_status: string | null; lookup_status: string | null }>();
  } catch { return { allowed: true, auditDetails: {} }; }
  if (!call || call.verification_status === 'VERIFIED') return { allowed: true, auditDetails: {} };
  const reason = typeof overrideReason === 'string' ? overrideReason.trim() : '';
  if (reason.length < 10 || reason.length > 500) {
    return { allowed: false, error: 'TELEFON_IKKE_VERIFISERT' };
  }
  return {
    allowed: true,
    auditDetails: {
      voice_unverified_override: true,
      override_reason: reason,
      lookup_status: call.lookup_status,
    },
  };
}
