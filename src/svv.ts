/** SVV (Statens vegvesen) enkeltoppslag — kjennemerke → bil.
 *  Endepunkt: akfell-datautlevering.atlas.vegvesen.no (offisielt datautleverings-API).
 *  Auth: header `SVV-Authorization: Apikey <nøkkel>`.
 *  Returnerer null ved alle feiltyper — frontend faller tilbake til manuell innfylling.
 */
export interface SvvBil {
  merke: string;
  modell: string;
  aar: number | null;
  vin: string | null;
  farge: string | null;
  registrert: boolean;
  /** Full førstegangsregistreringsdato i Norge (ISO: 2005-04-20). */
  forstegangsregistrert: string | null;
  /** True ved positivt bevis på BRUKTIMPORT (ikke bare fortollingsreferanse —
   *  alle biler i Norge fortolles ved innførsel). */
  import: boolean;
  /** Norsk navn på importland (f.eks. «Storbritannia») — null hvis ikke import/ukjent. */
  importLand: string | null;
}

/** ISO-3166 alpha-2 → norsk landnavn (vanligste importland til Norge). */
const LAND_NAVN: Record<string, string> = {
  SE: 'Sverige', DE: 'Tyskland', DK: 'Danmark', NL: 'Nederland', GB: 'Storbritannia',
  BE: 'Belgia', FI: 'Finland', FR: 'Frankrike', AT: 'Østerrike', CH: 'Sveits',
  PL: 'Polen', ES: 'Spania', IT: 'Italia', US: 'USA', JP: 'Japan', KR: 'Sør-Korea',
  CN: 'Kina', IE: 'Irland', CZ: 'Tsjekkia', LU: 'Luxembourg', NO: 'Norge',
  PT: 'Portugal', HU: 'Ungarn', SK: 'Slovakia', EE: 'Estland', LV: 'Latvia',
  LT: 'Litauen', RO: 'Romania', BG: 'Bulgaria', GR: 'Hellas', IS: 'Island',
  AU: 'Australia', CA: 'Canada', MX: 'Mexico', TR: 'Tyrkia', TH: 'Thailand',
};

/** Katalog-navn for merker avviker fra SVV (f.eks. MERCEDES-BENZ → MERCEDES). */
const MERKE_ALIAS: Record<string, string> = {
  'MERCEDES-BENZ': 'MERCEDES',
  'MERCEDES BENZ': 'MERCEDES',
  VOLKSWAGEN: 'VW',
  'OPEL VAUXHALL': 'OPEL',
};

export function aliasMerke(merke: string): string {
  const m = (merke || '').trim().toUpperCase();
  return MERKE_ALIAS[m] ?? m;
}

export async function svvLookup(regnrNorm: string, apiKey: string | undefined): Promise<SvvBil | null> {
  const r = await svvOppslag('kjennemerke', regnrNorm, apiKey);
  return r.status === 'MATCH' ? r.bil : null;
}

/** Typet SVV-utfall for telefonverktøyet (src/voice.ts).
 *  Eksisterende kallere beholder null-for-alt og «første treff ved flere»;
 *  voice må derimot skille ingen treff fra feil, og aldri gjette ved flere treff.
 *  ERROR dekker manglende nøkkel, HTTP-feil, timeout og uparsbart svar. */
export type SvvTypetUtfall =
  | { status: 'MATCH'; bil: SvvBil }
  | { status: 'NO_MATCH' | 'AMBIGUOUS' | 'ERROR' };

export async function svvLookupTyped(
  regnrNorm: string,
  apiKey: string | undefined,
  timeoutMs = 4000,
): Promise<SvvTypetUtfall> {
  return svvOppslag('kjennemerke', regnrNorm, apiKey, { timeoutMs, flereTreff: 'tvetydig' });
}

/** VIN-oppslag (understellsnummer) — brukes som backup når kjennemerke ikke gir treff. */
export async function svvLookupVin(vin: string, apiKey: string | undefined): Promise<SvvBil | null> {
  const r = await svvOppslag('understellsnummer', vin, apiKey);
  return r.status === 'MATCH' ? r.bil : null;
}

async function svvOppslag(
  param: 'kjennemerke' | 'understellsnummer',
  verdi: string,
  apiKey: string | undefined,
  opts: { timeoutMs?: number; flereTreff?: 'forste' | 'tvetydig' } = {}
): Promise<SvvTypetUtfall> {
  if (!apiKey) return { status: 'ERROR' };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15000);
  try {
    const res = await fetch(
      `https://akfell-datautlevering.atlas.vegvesen.no/enkeltoppslag/kjoretoydata?${param}=${encodeURIComponent(verdi)}`,
      {
        signal: ctrl.signal,
        headers: {
          Accept: 'application/json',
          'SVV-Authorization': `Apikey ${apiKey}`,
          'User-Agent': 'Finnbilglass/1.0',
        },
      }
    );
    if (res.status === 204) return { status: 'NO_MATCH' }; // ingen treff (tom body)
    if (!res.ok) return { status: 'ERROR' };
    const data = (await res.json()) as {
      kjoretoydataListe?: Array<{
        kjoretoyId?: { understellsnummer?: string };
        forstegangsregistrering?: { registrertForstegangNorgeDato?: string };
        registrering?: { registreringsstatus?: { kodeVerdi?: string } };
        godkjenning?: {
          tekniskGodkjenning?: {
            tekniskeData?: {
              generelt?: {
                merke?: Array<{ merke: string }>;
                handelsbetegnelse?: Array<string>;
              };
              karosseriOgLasteplan?: { rFarge?: Array<{ kodeNavn?: string }> };
            };
            kjoretoyklassifisering?: {
              nasjonalGodkjenning?: { nasjonaltGodkjenningsAr?: number };
            };
          };
          forstegangsGodkjenning?: {
            gyldigFraDato?: string;
            forstegangRegistrertDato?: string;
            fortollingOgMva?: {
              fortollingsreferanse?: string;
              beskrivelse?: string;
            };
            bruktimport?: {
              importland?: { landkode?: string; landNavn?: string };
              kilometerstand?: number;
            };
          };
        };
      }>;
    };
    const liste = data.kjoretoydataListe ?? [];
    if (liste.length === 0) return { status: 'NO_MATCH' };
    if (liste.length > 1 && opts.flereTreff === 'tvetydig') return { status: 'AMBIGUOUS' };
    const k = liste[0];
    const g = k.godkjenning?.tekniskGodkjenning?.tekniskeData?.generelt;
    const merke = aliasMerke(g?.merke?.[0]?.merke ?? '');
    const modell = (g?.handelsbetegnelse?.[0] ?? '').trim().toUpperCase();
    if (!merke) return { status: 'ERROR' }; // svar uten merke er ikke et brukbart treff
    const regDato = k.forstegangsregistrering?.registrertForstegangNorgeDato ?? '';
    const fg = k.godkjenning?.forstegangsGodkjenning;
    // Årsmodell/årgang: SVVs forstegangRegistrertDato er bilens FØRSTE registrering
    // noensinne (uansett land) — for bruktimport er det f.eks. 2014-04-14 (Nederland)
    // selv om den ble registrert i Norge først i 2025. nasjonaltGodkjenningsAr er
    // typegodkjenningsåret og kan ligge 1–2 år FØR bilen (Caddy 2017: nasjAr 2016),
    // så den brukes kun som siste fallback. Registreringsåret i Norge er IKKE
    // årsmodellen for bruktimport — en 2014-bil importert i 2025 er fra 2014.
    const forsteReg = fg?.forstegangRegistrertDato;
    const nasjAr = k.godkjenning?.tekniskGodkjenning?.kjoretoyklassifisering?.nasjonalGodkjenning?.nasjonaltGodkjenningsAr;
    const aarKandidat = forsteReg
      ? parseInt(forsteReg.slice(0, 4), 10)
      : nasjAr ?? (regDato ? parseInt(regDato.slice(0, 4), 10) : null);
    const aar = aarKandidat && aarKandidat > 1900 && aarKandidat < 2100 ? aarKandidat : null;
    // Bruktimport-deteksjon — krever POSITIVT bevis. Fortollingsreferanse alene
    // betyr IKKE importbil: alle biler i Norge fortolles ved innførsel (MVA/
    // engangsavgift), også helt vanlige nybiler levert via norsk importør.
    //  Kilder til positivt bevis, i prioritert rekkefølge:
    //  1) SVVs EGET bruktimport-objekt (importland + kilometerstand) = autoritativt
    //  2) gap typegodkjenning (COC gyldigFraDato) → norsk førstegangsregistrering
    //     > 24 mnd = bilen var registrert/brukt i utlandet før import til Norge
    //  NB: landkode i fortollingsbeskrivelsen er IKKE bevis — «GB Model Y 2023
    //  Europe 11GB TESLA…» er tollformatets feltkoder (11GB/12GB), ikke importland
    //  (Tesla EF 93128, 2026-08-17: norsk-levert nybil flagget feil som GB-import).
    //  Landkoden brukes KUN som importland-navn når importen allerede er bevist.
    const bruktimport = fg?.bruktimport;
    const fortoll = fg?.fortollingOgMva;
    const cocDato = fg?.gyldigFraDato;
    const importLandKode = fortoll?.beskrivelse ? /^([A-Z]{2})\b/.exec(fortoll.beskrivelse.trim())?.[1] : undefined;
    const gapMnd = cocDato && regDato ? (Date.parse(regDato) - Date.parse(cocDato)) / (1000 * 60 * 60 * 24 * 30.44) : 0;
    const importBrukt = !!bruktimport || gapMnd > 24;
    // Importland: kun relevant når import er bevist. SVVs landNavn (autoritativt)
    // vinner; ellers landkode-konvertering som siste fallback for COC-gap-import.
    const importLand = !importBrukt
      ? null
      : bruktimport?.importland?.landNavn
        ?? (importLandKode ? LAND_NAVN[importLandKode] ?? importLandKode : null);
    return { status: 'MATCH', bil: {
      merke,
      modell,
      aar,
      vin: k.kjoretoyId?.understellsnummer ?? null,
      farge: k.godkjenning?.tekniskGodkjenning?.tekniskeData?.karosseriOgLasteplan?.rFarge?.[0]?.kodeNavn ?? null,
      registrert: k.registrering?.registreringsstatus?.kodeVerdi === 'REGISTRERT',
      forstegangsregistrert: regDato || null,
      import: importBrukt,
      importLand,
    } };
  } catch (e) {
    console.error('SVV-oppslag feilet:', e instanceof Error ? e.message : String(e));
    return { status: 'ERROR' };
  } finally {
    clearTimeout(t);
  }
}
