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
   derfor ikke rørt. Additiv: to nye tabeller (`voice_calls` +
   `voice_rate_limits`), gamle `voice_sessions`/
   `voice_drafts` (0029/0030) og alle historiske rader urørt.
2. `VOICE_TOOLS_ENABLED=true` (Worker-variabel).
3. `VOICE_TOOL_SECRET` som Worker-secret. Verdien skal aldri i repo, chat
   eller logger; samme verdi legges som header i taleagentens verktøy.

`inquiries_enabled`-kill switchen stopper også telefon-innsending.

## Endepunkter

Server-til-server, ingen CORS. Header på begge: `x-voice-tool-secret: <secret>`
(konstant-tid-sammenligning; feil/manglende = 401). Grenser (`VOICE_LIMITS`
i `src/voice.ts`): body maks 8192 bytes (413, sjekket på content-length og
faktiske bytes før JSON-parse; manglende/ugyldig body = 400), maks 5
SVV-oppslag og 10 validerte submit-forsøk per samtale (429 `RATE_LIMITED`;
atomiske tellere i D1, idempotente retries etter opprettet sak telles ikke).
I tillegg en romslig IP-nødbrems per rute: 300 oppslag / 150 submit per
10 minutter, kun for secret-autentiserte kall på kjente ruter (uautentiserte
avvises før telling, så ingen kan bruke opp vinduet for oss). ElevenLabs kan
kalle fra delte egress-IP-er, men telleren ser bare våre egne autentiserte
kall, og grensene er langt over pilotvolum — den skal bare stoppe en løpsk
agent eller lekket secret som finner på nye `conversation_id`-er. Egen
`voice_rate_limits` i samme foreslåtte 0047 (bevisst ikke web-telleren i
0019 med 5/10 min, ingen KV/ny infra); rå IP lagres aldri, nøkkelen er
HMAC-SHA-256 med verktøy-secreten. Én atomisk UPSERT teller og nuller utløpte
vinduer. Manglende `CF-Connecting-IP` (lokalt) hopper over IP-grensen;
DB-feil er 500 (fail closed, rutene avhenger uansett av 0047). Ingen
telefonnummer-limit; secret + kill switch er fortsatt ytre vern.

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
  Gjeldende oppslag krever begge feltene i riktig form (ikke-tom
  `lookup_id`-streng + positiv heltallsversjon) pluss et ekte lagret
  oppslag: syntetiske felter som `{lookup_id: null, version: 0}` kan aldri
  bli «current», de telles som utelatt oppslag og gir synlig utrygg sak i
  stedet for en tapt kunde. Reelt påstått, men delvis/foreldet oppslag =
  409 `STALE_LOOKUP`; oppgitt reg.nr. som ikke er oppslagets = 409
  `REGISTRATION_MISMATCH`.
- Verifiseringsstatus: `CUSTOMER_CONFIRMATION_CLAIMED` (gjeldende `MATCH`
  + `vehicle_confirmed` + ikke `wants_human`), `LOOKUP_MATCH` (treff uten
  påstått bekreftelse) eller `UNVERIFIED`. `vehicle_confirmed` er et
  argument modellen genererer, så AI-en kan **aldri** skrive
  `HUMAN_VERIFIED` eller åpne tilbudssperren, uansett ekstra felter.
  Alle saker er synlige `NEW` med merking i melding, `glass_request_json`
  og event, og **alle** telefonsaker krever menneskelig OPS-godkjenning
  før tilbud (eierregel: glassteamet godkjenner alltid manuelt).
- `glass_position` er AI-klassifisering (`position_source:
  ai_classification`, `documented_identity: false`), aldri dokumentert
  glassidentitet; ugyldige/uventede verdier avvises med 400.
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

- `/api/ops/inquiries` og detalj returnerer `telefon` (intake-snapshot:
  kilde, AI-status, oppslagsstatus, glass + etikett, kundens ord,
  menneskeønske) eller `null`. Badge: «Telefon · krever manuell
  godkjenning». Autoritativ status kommer fra `voice_calls` via manuell
  salgs-GET (`voice`): saksdetaljen henter den og viser grønn «manuelt
  godkjent»-badge for godkjente saker (feilet henting lar «krever manuell
  godkjenning» stå), og etter en godkjenning lastes åpen detalj på nytt.
  Listen viser fortsatt intake-badgen.
- Sperren (`checkVoiceOfferGate`) avgjør kilde fra
  `beta_inquiries.glass_request_json` først: web er uendret (også uten
  0047). Telefonsak er **fail closed** — DB-feil, manglende voice-rad/
  tabell, uleselig saksdata eller manglende godkjenning blokkerer
  tilbudsopprettelse med 409. Ingen overstyringsparameter på tilbudskallet.
- Godkjenning er egen autentisert handling:
  `POST /api/ops/manual/inquiries/:id/voice-approval` (samme Cloudflare
  Access + ansattregister som øvrig manuell OPS; ansatt tas fra verifisert
  identitet, aldri body). Krever `manualRegistrationCheckConfirmed: true`
  og `reason` (10–500 tegn). Skriver `HUMAN_VERIFIED` + ansatt/tid/
  begrunnelse på voice-raden og et tidslinje-event i én transaksjon;
  godkjenningen gjentas i `details_json` på `OFFER_CREATED`-audit.
  Manglende voice-rad kan reddes av mennesket her, aldri automatisk.
  Feil er presise, med feilkode i svaret: 400 manglende manuell sjekk/
  begrunnelse, 404 ukjent sak, 503 utilgjengelig verifisering, 409
  konflikt/ikke-telefon/uleselig saksdata (`voiceApprovalErrorHttp`).
- OPS-UI i tilbudsdelen viser hvorfor saken er blokkert, avkrysning for
  manuell reg.nr.-sjekk, begrunnelsesfelt og godkjenningsknapp — eller
  hvem som godkjente, når og hvorfor. AI-en har ingen rute hit.

## Ikke gjort

SMS/token-lenke/bildeopplasting for telefon (fase 2, venter på skriftlig
nummer-/leverandørrute), nummerkjøp/portering, ElevenLabs-konfigurasjon,
transkriptlagring, overføring til menneske, secrets, migrasjonsanvendelse,
deploy. Personvern (opptak av/på, lagringstid) og SVV-vilkår for talebruk
må avklares før ekte kunder. Ingen rate-limit per telefonnummer.
Samtidighet er testet med lokal SQLite-wrapper som serialiserer batcher
slik D1 gjør én batch atomisk (også CAS-taper ved samtidige oppslag og
UPSERT-telleren) — ekte D1-samtidighet og `RETURNING` mot D1 er ikke bevist
her. Tilbudssperren er testet fullt over HTTP med syntetisk Access-JWT og
mocket JWKS; ekte Cloudflare Access (team/AUD/headers) og ElevenLabs sine
egress-IP-er er fortsatt uprøvd til staging.

Tester: `npm run test:voice` (også i `npm run qa`), syntetiske data.
