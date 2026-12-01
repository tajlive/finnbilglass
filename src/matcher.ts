/** Frontrute-matcher — kjernen i Finnbilglass.
 *  Kjede: bil {merke, modell, aar, profil} → D1-kandidater (katalogkode-utvidelse)
 *         → eurokode-dekoder + årstall → score → riktig glass.
 *  Verifisert: SU18018 (VW T5 2003, sensor+antenne, ikke coated) → 2525GYA 9 980 kr.
 *  Tuning (#91-måling 2026-12-01): en enkelt anbefaling gis kun når toppen
 *  skiller seg ut OG året er kjent — ellers holdes anbefalingen tilbake og
 *  utstyrsspørsmålene som skiller variantene returneres (se velgAnbefaling).
 */
import { dekodeEurokode, katalogKode } from './eurokode-dekoder';
import { parseAar, matcherAar, type AarIntervall } from './aar-parser';
import type { GlassAttributes, GlassSku } from './fitment-v1/glass-sku';
import { approvalPolicy, attributkonflikter, skillendeAttributter, type ApprovalVurdering } from './approval/policy';
import { lesOverrider, overrideAttributter } from './approval/overrides';

export interface BilProfil {
  coated?: boolean;
  sensor?: boolean;
  antenne?: boolean;
  sensorgel?: boolean;
  innkapslet?: boolean;
  solar?: boolean;
  fargetone?: string;
}

export interface BilInput {
  merke: string;
  modell?: string;
  aar?: number | null;
  vin?: string | null;
  nokkelord?: string[];
  profil?: BilProfil;
}

export interface Kandidat {
  varenr: string;
  varenavn: string | null;
  kommentar: string | null;
  pris: number | null;
  eurokode: string | null;
}

export interface Vurdert {
  vare: Kandidat;
  score: number;
  feil: string[];
  dek: ReturnType<typeof dekodeEurokode>;
  aar: AarIntervall | null;
}

// ── Tuning (#91-måling 2026-12-01) ──────────────────────────────────────────
// Autoglass-varenr (Kandidat.varenr) er scancoder, ikke SKU/varenr i
// Eurocode-forstand — se #91. Ingen omdøping her, kun presis terminologi
// i nye kommentarer.

/** Ikke-frontrute-keywords — SAMME liste som resolverens IKKE_FRONTRUTE
 *  (src/vin-resolver.ts) og scripts/gt-generator.mjs. Duplisert her (ikke
 *  importert) fordi vin-resolver.ts importerer fra matcher.ts (sirkulær
 *  import). Hold listene synkronisert. Ordgrense-lookaround forhindrer
 *  substring-falske positiver: «VENT» må IKKE treffe «VENTURE»/«VENTO»,
 *  «HATCH» må IKKE treffe «HATCHBACK». */
const IKKE_FRONTRUTE = ['DØRRUTE', 'DORRUTE', 'SIDERUTE', 'SIDORUTE', 'SIDORUTA', 'SIDERUTA', 'BAKRUTE', 'BAGRUTE',
  'BACKLITE', 'SUNROOF', 'SOLTAK', 'HATCH', 'TAKLUKE', 'TAKRUTE', 'PANORAMA', 'REAR', 'QUARTER', 'VENT',
  'PYNTELIST', 'GUMMILIST', 'KLIPS', 'PAKNING'];
const IKKE_FRONTRUTE_RE = new RegExp(`(?<![A-ZÆØÅ0-9])(${IKKE_FRONTRUTE.join('|')})(?![A-ZÆØÅ0-9])`);

/** True når varenavnet inneholder et klart ikke-frontrute-signal (takglass,
 *  pakning, bak/side/dør/ventil). En soltak-pakning med frontrute-dekodet
 *  eurokode passerte før dette filteret (RJ88139: 8611GZPS5, pris NULL). */
export function erIkkeFrontruteNavn(varenavn: string | null): boolean {
  return IKKE_FRONTRUTE_RE.test((varenavn ?? '').toUpperCase());
}

/** Sortering av vurderte kandidater (tuning #91-måling):
 *  1. score synkende.
 *  2. pris stigende, NULL-pris SIST (NULL sorteres først i SQLite
 *     ORDER BY pris og ville ellers vunnet lik score).
 *  3. eurokode stigende (deterministisk rekkefølge, aldri tilfeldig). */
export function sammenlignVurdert(a: Vurdert, b: Vurdert): number {
  if (b.score !== a.score) return b.score - a.score;
  const pa = a.vare.pris;
  const pb = b.vare.pris;
  if (pa == null && pb == null) {
    // fall through til eurokode
  } else if (pa == null) return 1;
  else if (pb == null) return -1;
  else if (pa !== pb) return pa - pb;
  return (a.vare.eurokode ?? a.vare.varenr).localeCompare(b.vare.eurokode ?? b.vare.varenr);
}

export type AnbefalingGrunn = 'ingen-kandidater' | 'mangler-aar' | 'flere-likeverdige' | null;

/** Velg én anbefaling — eller ingen (fail-closed, #91-måling 2026-12-01).
 *  En enkelt anbefaling gis KUN når toppen skiller seg ut OG året er kjent
 *  (eller det finnes bare én kandidat i det hele tatt):
 *  - ukjent år + >1 kandidat → null ('mangler-aar'): uten år er
 *    kandidatsettet 5–10× for stort til at én anbefaling er meningsfull.
 *  - delt toppscore → null ('flere-likeverdige'): lik score må aldri
 *    avgjøres av pris — billigste variant vant før (feil i 4/5 fasitbiler).
 *  Returnerer også de likeverdige toppkandidatene, slik at flyten kan stille
 *  utstyrsspørsmålene som skiller dem i stedet for å gjette. */
export function velgAnbefaling(vurdert: Vurdert[], aar: number | null | undefined): {
  anbefaling: Vurdert | null;
  grunn: Exclude<AnbefalingGrunn, null> | null;
  likeverdige: Vurdert[];
} {
  if (!vurdert.length) return { anbefaling: null, grunn: 'ingen-kandidater', likeverdige: [] };
  if (vurdert.length === 1) return { anbefaling: vurdert[0], grunn: null, likeverdige: [] };
  if (aar == null) return { anbefaling: null, grunn: 'mangler-aar', likeverdige: [] };
  const toppScore = vurdert[0].score;
  const likeverdige = vurdert.filter((v) => v.score === toppScore);
  if (likeverdige.length > 1) return { anbefaling: null, grunn: 'flere-likeverdige', likeverdige };
  return { anbefaling: vurdert[0], grunn: null, likeverdige: [] };
}

/** GlassAttributes-nøkkel → utstyrsspørsmål-nøkkel (samme språk som
 *  resolverens `sporsmaal`, slik at frontendens SPM_DEF kan stille dem).
 *  'acoustic' har ingen kunde-spørsmål i SPM_DEF — beholdes i
 *  missingAttributes for manuell kontroll. */
const SPORSMAAL_MAP: Record<string, string> = {
  rainLightSensor: 'sensor',
  antenna: 'antenne',
  heating: 'oppvarmet',
  hud: 'hud',
  cameraBracket: 'kamera',
};

export function sporsmaalForAttributter(attributter: string[]): string[] {
  const ut: string[] = [];
  for (const a of attributter) {
    const spm = SPORSMAAL_MAP[a];
    if (spm && !ut.includes(spm)) ut.push(spm);
  }
  return ut;
}

// --- varenavn → ekstra attributter (Autoglass sine forkortelser) ---
function navnAttributter(varenavn: string | null, kommentar: string | null): Set<string> {
  const s = `${varenavn ?? ''} ${kommentar ?? ''}`.toUpperCase();
  const att = new Set<string>();
  if (/COATED|COATING|CSGY/.test(s)) att.add('coated');
  if (/INNK|INNKAPSLET/.test(s)) att.add('innkapslet');
  if (/ANT|ANTENNE/.test(s)) att.add('antenne');
  if (/SENSOR/.test(s)) att.add('sensor');
  if (/S1C|SENSORTAPE|SENSORGEL|NB S1|HUSK S1/.test(s)) att.add('sensorgel');
  if (/SOLAR/.test(s)) att.add('solar');
  if (/OPPVARMET|EL-|ELEKTRISK/.test(s)) att.add('oppvarmet');
  if (/MAX ?5\d%/.test(s)) att.add('sotet-5x');
  return att;
}

function scoreKandidat(vare: Kandidat, profil: BilProfil, bilAar: number | null | undefined): Vurdert {
  const dek = dekodeEurokode(vare.eurokode);
  const att = navnAttributter(vare.varenavn, vare.kommentar);
  let score = 0;
  const feil: string[] = [];

  // Årstall-avstand (straff for åpne intervall som "2003-" når bilen er 2016)
  let aar: AarIntervall | null = null;
  if (bilAar != null) {
    aar = parseAar(vare.varenavn);
    if (aar && isFinite(aar.start)) {
      const avstand = Math.abs(bilAar - aar.start);
      score -= Math.min(avstand / 5, 6);
      if (avstand > 8) feil.push(`årsmodell: bil ${bilAar}, vare starter ${aar.start}`);
    }
  }

  const har = (a: string) => att.has(a) || dek.egenskaper.includes(a);
  const kryss = (navn: keyof BilProfil, kandidatHar: boolean) => {
    if (profil[navn] === undefined) return; // ukjent → ikke straff
    if (profil[navn] === true && kandidatHar) score += 3;
    else if (profil[navn] === false && !kandidatHar) score += 2;
    else { score -= 4; feil.push(`${navn}: bil ${profil[navn]}, vare ${kandidatHar}`); }
  };
  kryss('coated', har('coated'));
  kryss('sensor', har('sensor'));
  kryss('antenne', har('antenne'));
  kryss('sensorgel', har('sensorgel'));
  kryss('innkapslet', har('innkapslet'));
  kryss('solar', har('solar'));

  if (profil.fargetone && dek.fargetone) {
    if (dek.fargetone.includes(profil.fargetone)) score += 2;
    else { score -= 2; feil.push(`fargetone: bil ${profil.fargetone}, vare ${dek.fargetone}`); }
  }

  return { vare, score, feil, dek, aar };
}

// ── GlassSku-mapping (Oppgave 2): hver vurdert kandidat → enhetlig GlassSku ──
// Attributter uten kilde forblir null (UKJENT) — aldri fabrikkert.
// ekstra (Oppgave 6a-2): glavista-attributter fyller kun hull (null → verdi).
function tilGlassSku(v: Vurdert, merke: string, verified: boolean, ekstra?: Partial<GlassAttributes>): GlassSku {
  const egenskaper = new Set([...v.dek.egenskaper, ...navnAttributter(v.vare.varenavn, v.vare.kommentar)]);
  const attributes: GlassAttributes = {
    windshield: v.dek.posisjon === 'frontrute' || /FRONT/.test(v.vare.varenavn ?? ''),
    hud: null,
    cameraBracket: null,
    rainLightSensor: egenskaper.has('sensor') ? true : null,
    heating: egenskaper.has('oppvarmet') ? true : null,
    acoustic: null,
    antenna: egenskaper.has('antenne') ? true : null,
    tint: v.dek.fargetone,
  };
  if (ekstra) {
    for (const [k, verdi] of Object.entries(ekstra)) {
      if (attributes[k as keyof GlassAttributes] === null && verdi !== null && verdi !== undefined) {
        (attributes as unknown as Record<string, unknown>)[k] = verdi;
      }
    }
  }
  return {
    sku: `AUTOGLASS:${v.vare.varenr}`,
    varenr: v.vare.varenr,
    supplier: 'AUTOGLASS',
    supplierPartNumbers: [v.vare.varenr],
    oemPartNumbers: [],
    eurocodes: v.vare.eurokode ? [v.vare.eurokode] : [],
    vehicleRules: [{
      make: merke.toUpperCase(),
      model: v.vare.varenavn,
      yearFrom: v.aar?.start ?? null,
      yearTo: v.aar?.slutt ?? null,
      source: 'glass_prisliste',
      raw: v.vare.varenavn ?? '',
      provenance: { source: 'glass_prisliste', sourceClass: 'INTERNAL_CATALOG', sourceRecord: v.vare.eurokode ?? v.vare.varenr },
    }],
    attributes,
    evidence: [{
      source: 'glass_prisliste',
      sourceClass: verified ? 'AUTHORITATIVE' : 'INTERNAL_CATALOG',
      sourceRecord: v.vare.eurokode ?? v.vare.varenr,
      notes: verified ? 'matchet manuell override (manual_review)' : undefined,
    }],
    status: verified ? 'verified' : 'candidate',
  };
}

// ── Glavista-attributter (Oppgave 6a-2): D1 glass_sku_attributes ──
async function lesGlavistaAttributter(
  env: { FINNBILGLASS_DB: D1Database },
  eurokoder: string[],
): Promise<Map<string, Partial<GlassAttributes>>> {
  const ut = new Map<string, Partial<GlassAttributes>>();
  const unike = [...new Set(eurokoder.filter((k): k is string => !!k))];
  if (!unike.length) return ut;
  try {
    for (let i = 0; i < unike.length; i += 40) {
      const batch = unike.slice(i, i + 40);
      const ph = batch.map(() => '?').join(',');
      const res = await env.FINNBILGLASS_DB
        .prepare(`SELECT eurocode, attributes_json FROM glass_sku_attributes WHERE eurocode IN (${ph})`)
        .bind(...batch)
        .all<{ eurocode: string; attributes_json: string }>();
      for (const r of res.results ?? []) {
        try { ut.set(r.eurocode.toUpperCase(), JSON.parse(r.attributes_json) as Partial<GlassAttributes>); } catch { /* ugyldig JSON ignorert */ }
      }
    }
  } catch {
    // glass_sku_attributes finnes ikke (ennå) — ingen attributter, ingen krasj.
  }
  return ut;
}

function esc(s: string): string {
  return s.replace(/'/g, "''");
}

// Ordbasert treff med forkortelses-toleranse:
//  - Eksakt ord-treff (f.eks. "YARIS", "V70", "T5").
//  - Prefiks-treff for ord ≥4 tegn: "TRANSPORTER" ↔ "TRANSP", "CARAVELLE" ↔ "CARAV".
//    (Autoglass-katalogen forkorter: "VW TRANSP+CARAVELLE T5 2003-".)
//  - Korte tokens (1-3 tegn) krever EKSAKT ord-treff — "CLA" matcher dermed
//    IKKE "S-CLASS"/"ACCLAIM"/"CLASS" (prefiksen kan ikke gjelde korte tokens).
export function ordTreff(tekst: string, tok: string): boolean {
  const ord = (tekst ?? '').toUpperCase().split(/[^A-ZÆØÅ0-9]+/).filter(Boolean);
  const T = tok.toUpperCase();
  if (!T) return false;
  return ord.some((o) => {
    if (o === T) return true;
    return T.length >= 4 && o.length >= 4 && (o.startsWith(T) || T.startsWith(o));
  });
}

/** Seed-LIKE: bruker forkortet prefiks (5 tegn) av hvert søkeord for å treffe
 *  katalogforkortelser som "TRANSP" for "TRANSPORTER" (LIKE '%TRANS%' treffer begge).
 *  Presisjonen håndteres i ordTreff (steg 3). */
export function likePrefiks(tok: string): string {
  const t = tok.toUpperCase().replace(/[^A-ZÆØÅ0-9]+/g, ' ').trim();
  const ord = t.split(/\s+/);
  return ord.length >= 1 && ord[0].length >= 5 ? ord[0].slice(0, 5) : t;
}

/** Modell-tokens med hygiene:
 *  - Fjern duplikat merke-token («NISSAN NISSAN LEAF» → «NISSAN LEAF»).
 *  - BMW M-prefiks-alias («M550D» → «550D» — katalogen skriver uten M). */
export function modelTokensAv(modell: string, merke: string): string[] {
  const merkeNorm = merke.toUpperCase().replace(/[^A-ZÆØÅ0-9]+/g, '');
  let tokens = modell.toUpperCase().split(/[^A-ZÆØÅ0-9]+/).filter((t) => t.length >= 2);
  if (tokens.length > 1 && tokens[0] === merkeNorm) tokens = tokens.slice(1);
  // M-prefiks-alias: «M550D» → «550D» (SVV skriver M, katalogen uten).
  // Tillater drivverk-suffiks («M550D XDRIVE» → token «M550D» → alias «550D»).
  const alias = tokens.filter((t) => /^M\d{3,}[A-ZÆØÅ]*$/.test(t)).map((t) => t.slice(1));
  if (alias.length) tokens = [...tokens, ...alias];
  return tokens;
}

/** Prisregel (Tom 2026-08-13, intern): listepris × 0,60 → rund NED til nærmeste tier.
 *  5 prisgrupper: 3 990 / 5 490 / 6 990 / 8 490 kr + «spesial» (pris på forespørsel)
 *  når rabattert pris er OVER 8 490 (eller under laveste tier). */
const TIERS = [3990, 5490, 6990, 8490];
export function tierPris(listepris: number | null): number | null {
  if (listepris == null || listepris <= 0) return null;
  const rabattert = listepris * 0.6;
  if (rabattert > TIERS[TIERS.length - 1]) return null; // over høyeste tier → «Spesial» (null)
  const tier = TIERS.filter((t) => t <= rabattert).pop();
  return tier ?? null; // under laveste tier → «Spesial» (null)
}

/** Hovedmatcher: bil → sortert kandidatliste + anbefaling. */
export async function matchFrontrute(env: { FINNBILGLASS_DB: D1Database }, bil: BilInput) {
  const primaer = bil.nokkelord ?? [bil.merke];
  // Seed-ord: modell-ord (≥2 tegn) + evt. årstall. LIKE bruker forkortet prefiks for å
  // treffe katalogforkortelser ("TRANSP" for "TRANSPORTER"); presisjon i ordTreff (steg 3).
  const seedOrd: string[] = [];
  if (bil.modell) seedOrd.push(...modelTokensAv(bil.modell, bil.merke));
  if (bil.aar) seedOrd.push(String(bil.aar));

  // Steg 1: seed via varenavn (parametrisert)
  const frontGlob = "(varenavn LIKE '%FRONTRUTE%' OR varenavn LIKE '%FRONT%'" +
    " OR eurokode GLOB '[0-9][0-9][0-9]A*'" +
    " OR eurokode GLOB '[0-9][0-9][0-9][0-9]A*'" +
    " OR eurokode GLOB '[0-9][0-9][0-9][0-9][0-9]A*')";
  const likePrim = primaer.map(() => 'varenavn LIKE ?').join(' AND ');
  const likeSek = seedOrd.map(() => 'varenavn LIKE ?').join(' OR ');
  const primParams = primaer.map((k) => `%${k.toUpperCase()}%`);
  const sekParams = seedOrd.map((k) => `%${likePrefiks(k)}%`);

  const seedSql = `SELECT varenr, varenavn, kommentar, pris, eurokode, alias_av, rad_type
    FROM glass_prisliste
    WHERE rad_type='glass' AND ${frontGlob} AND ${likePrim} AND (${likeSek})
    ORDER BY pris IS NULL, pris`; // NULL-pris sist (tuning #91-måling): NULL sorteres først i SQLite og ville vunnet lik score
  const seed = await env.FINNBILGLASS_DB.prepare(seedSql)
    .bind(...primParams, ...sekParams)
    .all<Kandidat>();

  // Steg 2: katalogkode-utvidelse (Toms regel)
  const koder = new Set<string>();
  for (const r of seed.results ?? []) {
    const k = katalogKode(r.eurokode);
    if (k) koder.add(k);
  }
  let alle: Kandidat[] = [...(seed.results ?? [])];
  // Chunket i biter à 40: D1/SQLite krasjer med >100 OR-ledd
  // («Expression tree is too large (maximum depth 100)»).
  const koderArr = [...koder];
  for (let i = 0; i < koderArr.length; i += 40) {
    const batch = koderArr.slice(i, i + 40);
    const globs = batch.map(() => 'eurokode LIKE ?').join(' OR ');
    const params = batch.map((k) => `${k}%`);
    const ekstra = await env.FINNBILGLASS_DB.prepare(
      `SELECT varenr, varenavn, kommentar, pris, eurokode, alias_av, rad_type
       FROM glass_prisliste WHERE rad_type='glass' AND (${globs})`
    ).bind(...params).all<Kandidat>();
    alle = [...alle, ...(ekstra.results ?? [])];
  }

  // Steg 3: dedupe + kollisjonsvalidering.
  //    Merke + modell-tokens (≥2 tegn) må matche ordbasert (med forkortelses-toleranse).
  //    Rene tall-tokens (2-3 siffer = motorstørrelse, f.eks. "200" i "CLA 200 D") droppes
  //    når modellen har andre tokens — "200" ville ellers matchet "MERCEDES 200-280E".
  //    Modeller som KUN er tall ("308", "5008") beholdes.
  //    Årstall alene er IKKE nok — forhindrer feil bil (f.eks. CLA → S-CLASS via årstallet).
  let modelTokens = modelTokensAv(bil.modell ?? '', bil.merke);
  if (modelTokens.some((t) => !/^\d+$/.test(t))) {
    modelTokens = modelTokens.filter((t) => !/^\d{2,3}$/.test(t));
  }
  const sett = new Map<string, Kandidat>();
  for (const r of alle) {
    const n = (r.varenavn ?? '').toUpperCase();
    const okMerke = primaer.every((k) => ordTreff(n, k));
    const okSek = modelTokens.length === 0 || modelTokens.some((t) => ordTreff(n, t));
    // Nøkkel = eurokode (unikt produkt), IKKE varenr — varenr kan ha flere eurokode-varianter
    // (f.eks. 3172GNCM finnes som 5381AGACMVW1B OG 5381AGACMVW1T = to ulike produkter).
    if (okMerke && okSek) sett.set(r.eurokode ?? r.varenr, r);
  }

  // Steg 4: frontrute-filter (posisjon A) + Steg 5: årstall-hardfilter.
  //    Utelukk trim/lister (PYNTELIST, KLIPS, LIST) — de er ikke glass.
  //    PY*-/GU*-varenr-suffiks = pyntelist/gummilist (dekorlist rundt glasset,
  //    Tom 2026-08-17): «1979PY» 625 kr er en list, ikke frontrute. YP*/YPC*/
  //    YPS*/YPL* er EKTE glass med list-attributt — behold.
  const TRIM_RE = /PYNTELIST|KLIPS|LISTE\b|LIST\b|TAKELIST|BAGASJEROMSLIST/;
  // PY*-/GU*-varenr-suffiks = pyntelist/gummilist; K-suffiks (siffer+K) =
  // klips-kit per bilmodell (popnagler) — ingen er glass (Tom 2026-08-17).
  const TRIM_VARENR_RE = /(?:PY|GU)[A-Z]{0,4}$|^\d{3,5}K$/;
  const front = [...sett.values()].filter((r) => {
    const dek = dekodeEurokode(r.eurokode);
    const erTrim = TRIM_RE.test(r.varenavn ?? '') || TRIM_VARENR_RE.test((r.varenr ?? '').toUpperCase());
    // Tuning (#91-måling): resolverens IKKE_FRONTRUTE-nøkkelord (takglass,
    // pakning, bak/side/dør) — samme guard som erFrontrute i vin-resolver.ts.
    if (erTrim || erIkkeFrontruteNavn(r.varenavn)) return false;
    return dek.posisjon === 'frontrute' || /FRONT/.test(r.varenavn ?? '');
  });
  const kandidater = bil.aar != null ? front.filter((r) => matcherAar(parseAar(r.varenavn), bil.aar)) : front;

  // Steg 6: score. Tuning (#91-måling): lik score avgjøres aldri av pris
  // alene — se sammenlignVurdert (score desc, pris asc NULL sist, eurokode).
  const profil = bil.profil ?? {};
  const vurdert = kandidater
    .map((r) => scoreKandidat(r, profil, bil.aar))
    .sort(sammenlignVurdert);

  // Steg 7: pinpoint — ETT entydig treff når toppen er feilfri og skiller seg klart ut.
  const topp = vurdert[0];
  const nest = vurdert[1];
  const margin = topp ? (nest ? topp.score - nest.score : 99) : 0;
  // A high heuristic score is not an independently verified vehicle→OE edge.
  // Public fallback matching must never claim exact glass fitment from a score.
  const pinpoint = false;

  // Steg 8 (Oppgave 2): verifiserte regler (manual_review_overrides) → snevrer
  // kandidatlisten til den godkjente SKU-en og gir hasVerifiedCatalogRule=true.
  const overrideTreff = await lesOverrider(env, bil);
  const override = overrideTreff.override;
  // An old manual override can be surfaced to staff in its audit trail, but
  // cannot silently suppress other possible glass variants on a NEW vehicle.
  // Without a vehicle-specific evidence edge we keep the full candidate set.
  let vurdertFinale = vurdert;

  // Steg 8b (Oppgave 6a-2): glavista-attributter (glass_sku_attributes) beriker
  // kandidatene og skiller mot bilens profil. KUN kjente motsigelser
  // eliminerer; null/UKJENT hos kandidaten beholdes konservativt — aldri
  // tolket som «ingen kamera/sensor». Policyens harde regler er urørt.
  const glavista = await lesGlavistaAttributter(env, vurdertFinale.map((v) => v.vare.eurokode ?? ''));
  const vurdertEtterAttributter = vurdertFinale.filter((v) => {
    const ekstra = v.vare.eurokode ? glavista.get(v.vare.eurokode.toUpperCase()) : undefined;
    if (!ekstra) return true;
    if (profil.sensor === false && ekstra.rainLightSensor === true) return false;
    if (profil.sensor === true && ekstra.rainLightSensor === false) return false;
    if (profil.antenne === false && ekstra.antenna === true) return false;
    if (profil.antenne === true && ekstra.antenna === false) return false;
    return true;
  });
  vurdertFinale = vurdertEtterAttributter.length ? vurdertEtterAttributter : vurdertFinale; // aldri 0-kandidat ved uventet utslag

  // Steg 9 (Oppgave 2): enhetlig GlassSku-liste + godkjenningsvurdering.
  const candidateSkus: GlassSku[] = vurdertFinale.map((v) => tilGlassSku(v, bil.merke, overrideTreff.hasVerifiedCatalogRule,
    v.vare.eurokode ? glavista.get(v.vare.eurokode.toUpperCase()) : undefined));
  const missingAttributes = skillendeAttributter(candidateSkus);
  const bevisProfil = override ? overrideAttributter(override) : {};
  const konflikter = candidateSkus.length ? attributkonflikter(candidateSkus, bevisProfil) : [];
  const approval: ApprovalVurdering = approvalPolicy(candidateSkus, overrideTreff.hasVerifiedCatalogRule, konflikter);

  // Steg 10 (tuning #91-måling): velg én anbefaling — eller ingen.
  // Anbefalingen tas fra vurdertFinale (listen som overlevde attributt-
  // filteret i steg 8b), aldri fra en kandidat som er eliminert der.
  const valg = velgAnbefaling(vurdertFinale, bil.aar);
  // Utstyrsspørsmålene som skiller de likeverdige toppkandidatene (eller hele
  // kandidatsettet når året mangler) — samme språk som resolverens `sporsmaal`,
  // slik at frontendens SPM_DEF kan stille dem før en anbefaling gis.
  const sporsmaal = valg.grunn === 'flere-likeverdige'
    ? sporsmaalForAttributter(skillendeAttributter(candidateSkus.slice(0, valg.likeverdige.length)))
    : valg.grunn === 'mangler-aar'
      ? sporsmaalForAttributter(missingAttributes)
      : [];
  const anbefalingSvar = valg.anbefaling ? {
    varenr: valg.anbefaling.vare.varenr,
    varenavn: valg.anbefaling.vare.varenavn,
    pris: tierPris(valg.anbefaling.vare.pris),
    listepris: valg.anbefaling.vare.pris,
    eurokode: valg.anbefaling.vare.eurokode,
    score: valg.anbefaling.score,
    feil: valg.anbefaling.feil,
    egenskaper: valg.anbefaling.dek.egenskaper,
    fargetone: valg.anbefaling.dek.fargetone,
  } : null;
  const tilKandidatSvar = (v: Vurdert) => ({
    varenr: v.vare.varenr,
    varenavn: v.vare.varenavn,
    kommentar: v.vare.kommentar,
    pris: tierPris(v.vare.pris),
    listepris: v.vare.pris,
    eurokode: v.vare.eurokode,
    score: v.score,
    feil: v.feil,
    posisjon: v.dek.posisjon,
    fargetone: v.dek.fargetone,
    egenskaper: v.dek.egenskaper,
    aarIntervall: v.aar,
  });

  return {
    kandidater: vurdert.map(tilKandidatSvar),
    anbefaling: anbefalingSvar,
    anbefalingGrunn: valg.grunn,
    likeverdige: valg.likeverdige.map(tilKandidatSvar),
    sporsmaal,
    manglerAar: bil.aar == null,
    pinpoint,
    margin,
    // Oppgave 2: enhetlig SKU-kandidatliste + godkjenningsgrunnlag.
    candidateSkus,
    candidateCount: candidateSkus.length,
    missingAttributes,
    hasVerifiedCatalogRule: overrideTreff.hasVerifiedCatalogRule,
    approval,
    meta: {
      seedAntall: seed.results?.length ?? 0,
      katalogkoder: [...koder],
      kandidaterTotalt: front.length,
      aarEkskludert: front.length - kandidater.length,
      overrideId: override ? override.id : null,
    },
  };
}
