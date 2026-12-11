# Telefon-backend, fase 1

To autentiserte verktøy for taleagenten (`src/voice.ts`) oppå eksisterende
SVV, `beta_inquiries` og manuell OPS. Ingen ny inquiry-/OPS-datamodell.
Prinsipp: LLM-en skal ikke gjøre usikkerhet sikker — serveren stoler bare
på sitt eget lagrede oppslag, usikre saker er synlige i OPS, og sperren
sitter ved tilbudsopprettelse, ikke ved OPS-inngang.

## Aktivering (ikke gjort)

Alt er inert som standard: rutene svarer 404 med mindre **begge** er satt.

1. Migrasjon `migrations/proposed/0047_voice_calls.sql.proposed` anvendt
   manuelt med egen godkjenning og kontrollpunkter (som 0040/0041/0044).
   Den ligger i `proposed/` fordi wrangler kun skanner `migrations/` på
   toppnivå; `_status.json` dekker bare de 11 rekonstruerte filene og er
   derfor ikke rørt. Additiv: én ny tabell, gamle `voice_sessions`/
   `voice_drafts` (0029/0030) og alle historiske rader urørt.
2. `VOICE_TOOLS_ENABLED=true` (Worker-variabel).
3. `VOICE_TOOL_SECRET` som Worker-secret. Verdien skal aldri i repo, chat
   eller logger; samme verdi legges som header i taleagentens verktøy.

`inquiries_enabled`-kill switchen stopper også telefon-innsending.

## Endepunkter

Server-til-server, ingen CORS. Header på begge: `x-voice-tool-secret: <secret>`
(konstant-tid-sammenligning; feil/manglende = 401).

### `POST /api/voice/lookup-registration`

```json
{ "conversation_id": "conv_...", "registration": "AB12345" }
```

Normaliserer (store bokstaver, uten mellomrom/bindestreker).
Standardformat `^[A-Z]{2}[0-9]{4,5}$`, ellers `MANUAL_FORMAT` uten
SVV-kall. SVV med 4 s timeout og typet utfall. Svar er **kun**:

```json
{ "status": "MATCH", "make": "TOYOTA", "model": "COROLLA", "year": 2019,
  "lookup_id": "...", "version": 1 }
```

`status`: `MATCH | NO_MATCH | AMBIGUOUS | ERROR | MANUAL_FORMAT`
(409 `ALREADY_SUBMITTED`/`CONCURRENT_LOOKUP`). Ingen VIN, resolver, pris,
varenummer eller IP/geo-logging; VIN lagres ikke i det hele tatt.
Hvert kall er en ny versjon og nuller forrige lookup (CAS på versjon).
Merk: SVV-året er første registrering/godkjenning, ikke garantert
årsmodell, og merke/modell er SVVs store bokstaver/aliaser (f.eks. `VW`).

### `POST /api/voice/submit-inquiry`

```json
{ "conversation_id": "conv_...", "name": "...", "phone": "40000000",
  "registration": "AB12345", "lookup_id": "...", "version": 1,
  "vehicle_confirmed": true, "glass_position": "FRONT_DOOR_LEFT",
  "glass_customer_words": "ruta i førerdøra", "urgency": "NORMAL",
  "wants_human": false }
```

- `conversation_id` er idempotensnøkkelen: dobbelt submit = én sak
  (`ALREADY_CREATED` med samme `inquiry_id`; `client_request_id`-unikheten
  fra 0035 er det atomiske vernet). `session_id = conversation_id`.
- Bilen hentes fra eget lagret oppslag; bilfelter fra modellen ignoreres.
  Oppgitt, men foreldet `lookup_id`/`version` = 409 `STALE_LOOKUP`;
  utelatt lookup gir synlig utrygg sak i stedet for en tapt kunde.
- `VERIFIED` bare ved gjeldende `MATCH` + `vehicle_confirmed` + ikke
  `wants_human`. Det betyr «SVV-treff + bil bekreftet i samtalen», ikke
  bevis — `vehicle_confirmed` er et argument modellen genererer, og
  glassvalget sjekkes alltid manuelt før tilbud. Alt annet = `UNVERIFIED`,
  synlig `NEW`-sak med merking i melding, `glass_request_json` og event.
- Skriver `beta_inquiries` + `created`-event + voice-kobling i én batch,
  `glass_request_json` med fast enum + kundens ord, admin-varsel
  best-effort (samme som web; meldingen sier telefon + verifiseringsstatus).
  Ingen frontrute-resolver-snapshot.
- Svar: `{ "status": "CREATED", "inquiry_id": 123, "verification_status": "UNVERIFIED" }`

`glass_position` er én flat enum med side bakt inn (`GLASS_POSITIONS` i
`src/voice.ts`, norske etiketter delt med OPS): frontrute; bakrute
hel/bakluke/delt V/H; for-/bakdør V/H; ventil foran/bak V/H;
siderute/quarter foran/midten/bak V/H; skyvedør V/H; panoramatak; soltak;
skillevegg; bakdørglass V/H; `UNKNOWN`. Flat fordi verktøyskjemaet da får
én enum og ugyldige kombinasjoner ikke kan uttrykkes. Usikker = `UNKNOWN`
+ kundens ord. `urgency`: `LOW | NORMAL | HIGH | UNKNOWN`.

## ElevenLabs-verktøy (skisse, ikke konfigurert)

To webhook-verktøy, `POST`, JSON-body som over, header
`x-voice-tool-secret`, `conversation_id` fra systemvariabelen for samtalen
(aldri noe modellen finner på). `lookup_registration` med parametrene
`conversation_id`, `registration`; `submit_inquiry` med feltene over og
`glass_position`/`urgency` som enum. Prompt-regler som hører til:
les nummeret tilbake i enkeltsifre én gang, krev tydelig ja til bilen før
`vehicle_confirmed: true`, lov aldri pris eller eksakt glass, og send inn
saken også ved usikkerhet/menneskeønske. Eksakt skjema-syntaks må sjekkes
mot kontoens UI når det settes opp — ikke verifisert her.

## OPS

- `/api/ops/inquiries` og detalj returnerer `telefon` (kilde,
  verifiseringsstatus, oppslagsstatus, glass + etikett, kundens ord,
  menneskeønske) eller `null` for alle andre saker. UI viser badge
  «Telefon · verifisert/IKKE verifisert · glass» i liste og detalj.
- Manuell tilbudsopprettelse (`POST /api/ops/manual/inquiries/:id/offers`)
  blokkeres med 409 `TELEFON_IKKE_VERIFISERT` for utrygge telefonsaker.
  Overstyring: `unverifiedVoiceOverrideReason` (10–500 tegn) i samme
  payload; begrunnelsen lagres i `details_json` på den append-only
  `OFFER_CREATED`-auditraden (0041-CHECK har ingen egen action).
  Ikke-telefon-saker — og miljøer uten 0047-tabellen — er uendret.
  NB: overstyringsfeltet har ennå ingen UI-kontroll i tilbudsskjemaet.

## Ikke gjort

SMS/token-lenke/bildeopplasting for telefon (fase 2, venter på skriftlig
nummer-/leverandørrute), nummerkjøp/portering, ElevenLabs-konfigurasjon,
transkriptlagring, overføring til menneske, secrets, migrasjonsanvendelse,
deploy. Personvern (opptak av/på, lagringstid) og SVV-vilkår for talebruk
må avklares før ekte kunder. Rate-limit per samtale/telefon er ikke bygget;
secret + kill switch er vernet i pilot.

Tester: `npm run test:voice` (også i `npm run qa`), syntetiske data.
