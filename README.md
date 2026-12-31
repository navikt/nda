[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/navikt/nda)

# Deployment Audit

En applikasjon for å overvåke deployments på Nav sin Nais-plattform og verifisere at alle har hatt "to sett av øyne" (four-eyes principle).

## ✨ Funksjoner

- 🔍 **Application Discovery**: Søk etter Nais teams og finn tilgjengelige applikasjoner
- 📦 **Deployment Tracking**: Automatisk synkronisering av deployments fra Nais
- ✅ **Four-Eyes Verification**: Automatisk sjekk av PR-godkjenninger
- 📝 **[Manuell repositorygodkjenning](docs/repository-manual-approval.md)**: Gjennomgå og dokumenter valgte commits fra et fryst grunnlag, uten å endre deploymentstatus
- 🚨 **Repository Alerts**: Varsler hvis deployment kommer fra uventet repository (sikkerhet!)
- 💬 **Kommentarer**: Legg til Slack-lenker for direct pushes
- 🎯 **Tertialtavler**: Koble deployments til tertialmål (tight-loose-tight)
- 📈 **Statistikk**: Oversikt over deployment-status

## 🏗️ Arkitektur

Appen bruker en applikasjon-sentrisk tilnærming hvor Team + Environment + Application er primær entitet. Hver applikasjon har et forventet repository (approved) og et detektert repository (faktisk). Hvis disse ikke matcher, opprettes automatisk et sikkerhetsfvarsel.

## Teknisk Stack

- **Runtime**: Node.js 24 LTS
- **Framework**: React Router 8 i Framework Mode med SSR
- **TypeScript**: For type-sikkerhet
- **Database**: PostgreSQL
- **UI**: Nav Aksel designsystem v8
- **APIs**: Nais GraphQL API og GitHub REST API

## 🚀 Oppsett

### 1. Installer dependencies

```bash
pnpm install
```

### 2. Konfigurer environment

Kopier `.env.example` til `.env`:

```bash
cp .env.example .env
```

Fyll inn (velg enten GitHub App eller PAT):

**GitHub App (anbefalt):**
```env
DATABASE_URL=postgresql://username:password@localhost:5432/deployment_audit
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY=<base64-encoded-private-key>
GITHUB_APP_INSTALLATION_ID=12345678
NAIS_GRAPHQL_URL=http://localhost:4242/graphql
```

**Personal Access Token (fallback):**
```env
DATABASE_URL=postgresql://username:password@localhost:5432/deployment_audit
GITHUB_TOKEN=your_github_token
NAIS_GRAPHQL_URL=http://localhost:4242/graphql
```

> **Tips:** For å base64-encode private key: `base64 -i private-key.pem | tr -d '\n'`

### 3. Initialiser database

**Med migrations (anbefalt):**
```bash
pnpm run db:migrate
```

**Eller med legacy init script (dropper alle tabeller først):**
```bash
pnpm run db:init
```

### 4. Start appen

**Lokalt (med auto-migrations):**
```bash
pnpm run dev
```

Åpne [http://localhost:5173](http://localhost:5173)

## 🐳 Docker

Applikasjonen bruker distroless Node.js 24 image for produksjon:

```bash
docker build -t deployment-audit .
docker run -e DATABASE_URL=... -e GITHUB_APP_ID=... -e GITHUB_APP_PRIVATE_KEY=... -e GITHUB_APP_INSTALLATION_ID=... -p 3000:3000 deployment-audit
```

Database migrations kjøres automatisk ved oppstart.

## 📖 Bruk

### Grunnleggende arbeidsflyt

1. **Oppdag applikasjoner**: 
   - Gå til "Oppdag applikasjoner"
   - Søk etter team (f.eks. "pensjon-q2")
   - Velg hvilke apps som skal overvåkes

2. **Automatisk synkronisering**:
   - Appen synkroniserer deployments fra Nais og verifiserer mot GitHub automatisk hvert 5. minutt
   - Nye deployments hentes, lagres, og verifiseres uten manuell inngripen
   - Se status under "Admin" → "Sync Jobs"

3. **Håndter varsler**: 
   - Se repository-mismatch varsler
   - Løs varsler med notater

> **Admin-verktøy**: Under "Admin" finnes også manuell batch-verifisering for å tvinge re-verifisering av deployments, f.eks. etter rate-limit-problemer eller ved feilsøking.

### Synkroniseringsprosessen

Appen deler opp Nais- og GitHub-kall i to steg for å håndtere rate limits:

**Steg 1: Hent fra Nais** (ingen rate limit)
- Henter alle deployments fra Nais GraphQL API
- Lagrer til database med status "pending"
- Detekterer repository fra deployment-data
- Oppretter varsel hvis repository-mismatch

**Steg 2: Verifiser med GitHub** (bruker rate limit)
- Verifiserer PR-godkjenninger
- Henter full PR-metadata:
  - PR creator, reviewers (med godkjenningsstatus), og merger
  - PR tittel, beskrivelse, labels
  - Stats: commits, filer endret, linjer lagt til/fjernet
  - CI/CD status (checks passed/failed)
  - Draft status og base branch
- Oppdaterer four-eyes status
- 3-4 GitHub requests per deployment

### PR-informasjon

Når en deployment blir verifisert mot GitHub, lagres omfattende PR-metadata i `github_pr_data` (JSONB):

**Oversikt:**
- PR tittel, beskrivelse, labels
- Opprettet og merget tidspunkt
- Base branch og base SHA
- Draft-status

**Personer:**
- **Creator**: Hvem som opprettet PR-en
- **Reviewers**: Alle som har reviewet, med:
  - State: APPROVED ✅, CHANGES_REQUESTED 🔴, eller COMMENTED 💬
  - Tidspunkt for review
- **Merger**: Hvem som merget PR-en

**Stats:**
- Antall commits
- Antall filer endret
- Linjer lagt til (+)
- Linjer fjernet (-)

**CI/CD:**
- Checks status (passed/failed/skipped)
- Detaljert liste over alle checks som ble kjørt:
  - Check navn (med lenke til GitHub)
  - Status: success ✓, failure ✗, skipped/cancelled ⊝, in_progress ⏳
  - Conclusion og completion tidspunkt
  - Visuell indikator med ikoner og farger

**Unreviewed Commits Detection:**
- Når en PR merges, sjekkes det om det ble merget inn commits fra main som ikke har godkjenning
- Sammenligner PR base commit med main's head commit ved merge-tidspunktet
- Håndterer race conditions når flere PRs merges på kort tid
- For hver commit som ikke er del av PR-en:
  - Sjekker om commit har en godkjent PR
  - Flagges med status `approved_pr_with_unreviewed` hvis ureviewed commits finnes
  - Viser detaljert liste med hvilke commits som mangler godkjenning
  - Inkluderer info om author, melding og årsak

Dette gjør det enkelt å se hele reviewprosessen og CI/CD-status for hvert deployment direkte i applikasjonen, samt fange opp situasjoner der ikke-godkjent kode smugles inn sammen med godkjente PRs.

## 🧪 Testing

```bash
# Test API
pnpm run test:nais-discovery -- pensjon-q2
pnpm run test:nais-fetch -- pensjon-q2 dev-fss pensjon-pen-q2

# Type-sjekk
pnpm run typecheck

# Lint
pnpm run lint

# Database migrations
pnpm run db:migrate              # Run pending migrations  
pnpm run db:migrate:create my-migration  # Create new migration
pnpm run db:migrate:down         # Rollback last migration
```

## 📊 Logging og observabilitet

I produksjon skrives alle logger som strukturert JSON (Winston). Loggene er tilgjengelige i både ELK og Loki.

### Loggformat

Hvert logginnslag inneholder alltid:

| Felt | Beskrivelse |
|------|-------------|
| `@timestamp` | Tidspunkt for hendelsen |
| `level` | `info`, `warn`, `error`, eller `debug` |
| `message` | Lesbar beskrivelse |
| `applicationVersion` | Versjonsnummer for appen |
| `trace_id` | Korrelerings-ID for én HTTP-forespørsel (request scoped) |

Synkjobber inkluderer i tillegg:

| Felt | Beskrivelse |
|------|-------------|
| `job_id` | ID for synkjobben som kjøres |
| `job_type` | Type jobb, f.eks. `github_verify` |
| `app_id` | Intern ID for applikasjonen som synkroniseres |

### Utgående HTTP-kall

Alle utgående HTTP-kall logges med `type: "outgoing_http"` som fast felt — bruk dette til å isolere ekstern trafikk i ELK og Loki.

Eksempel på logginnslag:
```json
{
  "@timestamp": "2026-05-23T08:00:01.234Z",
  "level": "info",
  "message": "Outgoing HTTP request",
  "log_type": "outgoing_http",
  "area": "github",
  "method": "GET",
  "host": "api.github.com",
  "path": "/repos/navikt/myapp/pulls/42/reviews",
  "status_code": 200,
  "duration_ms": 143,
  "request_number": 7,
  "trace_id": "abc123"
}
```

Felter for utgående HTTP:

| Felt | Beskrivelse |
|------|-------------|
| `log_type` | Alltid `outgoing_http` |
| `area` | Funksjonelt område: `github`, `slack`, `microsoft_graph`, `nais_auth`, `nais_graphql` |
| `method` | HTTP-metode: `GET`, `POST` osv. |
| `host` | Hostnavn uten protokoll og sti |
| `path` | URL-sti uten query-streng |
| `status_code` | HTTP-statuskode fra svaret (mangler ved nettverksfeil) |
| `duration_ms` | Svartid i millisekunder |
| `error` | Feilmelding (kun ved unntak/nettverksfeil) |

### Spørringer i Kibana (ELK)

```
# Alle utgående HTTP-kall
log_type: "outgoing_http"

# Kun GitHub-kall
log_type: "outgoing_http" AND area: "github"

# Feilede kall (HTTP 4xx/5xx)
log_type: "outgoing_http" AND status_code >= 400

# Trege kall (over 1 sekund)
log_type: "outgoing_http" AND duration_ms > 1000

# Kall knyttet til en synkjobb
log_type: "outgoing_http" AND job_id: 42

# Alle loggmeldinger for én request
trace_id: "abc123"
```

### Spørringer i Grafana Loki (LogQL)

```logql
# Alle utgående HTTP-kall
{app="nda"} | json | log_type="outgoing_http"

# Kun GitHub-kall
{app="nda"} | json | log_type="outgoing_http" | area="github"

# Feilede kall
{app="nda"} | json | log_type="outgoing_http" | status_code >= 400

# Trege kall (over 1 sekund) med path og svartid
{app="nda"} | json | log_type="outgoing_http" | duration_ms > 1000
  | line_format "{{.area}} {{.method}} {{.path}} → {{.status_code}} ({{.duration_ms}}ms)"

# Rate av utgående kall per area (per minutt)
sum by (area) (
  rate({app="nda"} | json | log_type="outgoing_http" [1m])
)

# Alle logger for én trace
{app="nda"} | json | trace_id="abc123"
```

### NDA-målinger i Grafana

NDA sender globale målinger via OpenTelemetry, uten egne labels for seksjon, team, applikasjon eller repository. Tallene leses fra PostgreSQL ved oppstart og deretter omtrent hvert femte minutt, bortsett fra fireøyemålingen for repositoryvisningen, som oppdateres separat omtrent hver halvtime.

| Måling | Betydning |
| --- | --- |
| `nda_monitored_applications` | Aktive registreringer av applikasjoner. Samme applikasjon i to miljøer teller to ganger. |
| `nda_registered_deployments` | Alle deployments som er registrert i NDA, uavhengig av revisjonsår, godkjenning og repositorykobling. Hver deployment telles én gang, også når flere deler en kodeleveranse. |
| `nda_repository_code_deliveries` | Alle registrerte kodeleveranser, også de som ennå ikke er lagt i nedlastingskøen. |
| `nda_repository_snapshots_completed` | Kodeleveranser med ferdig nedlasting for gjeldende vurderingsversjon. |
| `nda_repository_snapshots_permanently_failed` | Kodeleveranser som mangler gjeldende data og der nedlastingen har feilet permanent. |
| `nda_repository_deployments_without_code_delivery` | Deployments med kjent repository-ID, men uten kobling til en kodeleveranse, også når koblingen ikke kan opprettes automatisk. |
| `nda_deployments_without_key_result` | Deployments fra og med gjeldende revisjonsstartår som mangler en aktiv kobling til et nøkkelresultat. Uten angitt startår telles all historikk. En kobling bare til et mål eller en ekstern lenke teller ikke. |
| `nda_deployments_in_audit_period` | Alle deployments i samme revisjonsperiode som nøkkelresultatmålingen, uavhengig av kobling og godkjenning. |
| `nda_app_deployments_without_four_eyes` | Deployments der appvisningen har konstatert manglende fireøyegodkjenning. Ventende, eldre (legacy), ikke sporbare og feilede vurderinger er utelatt. |
| `nda_app_deployments_with_resolved_four_eyes` | Deployments i appens revisjonsperiode med en godkjent status eller bekreftet manglende godkjenning. |
| `nda_repository_deployments_without_four_eyes` | Deployments der repositoryvisningen har konstatert at minst én commit mangler godkjenning. Ufullstendige vurderinger og deployments uten leveransekobling er utelatt. Hver deployment telles selv om flere peker på samme kodeleveranse. |
| `nda_repository_deployments_with_resolved_four_eyes` | Deployments i repositoryets revisjonsperiode med en avklart kodeleveranse: alle commits er dekket, eller godkjenning mangler. Ankre uten kodeendringer, ufullstendig grunnlag og manglende leveransekoblinger er utelatt. |
| `nda_monitoring_snapshot_timestamp_seconds` | Tidspunkt for siste vellykkede oppdatering. Ved feil beholdes forrige verdi og tidsstempel. |
| `nda_repository_four_eyes_snapshot_timestamp_seconds` | Tidspunkt for siste vellykkede oppdatering av fireøyemålingen for repositoryvisningen. Ved feil beholdes forrige verdi og tidsstempel. |

Begge fireøyemålingene bruker statusen som gjelder nå, også ved godkjenning etter deployment. De teller fra og med revisjonsstartåret, eller hele historikken når startåret ikke er angitt. Appmålingen bruker appens gjeldende repositorykobling, mens repositorymålingen bruker repositoryet som deploymenten tilhører, også etter et repositorybytte. Målingene bygger på ulike vurderinger og skal ikke summeres.

Nedlastingsfremdrift er `100 × fullførte / registrerte`. Vis ingen prosent når antallet registrerte er null. Dette er bare et estimat for kjente kodeleveranser: se også på manglende koblinger. Deployments uten repository-ID inngår ikke i dette koblingstallet.

Dekning er `100 × (1 − antall som mangler / nevner)`. Bruk `nda_deployments_in_audit_period` for nøkkelresultater og `nda_*_deployments_with_resolved_four_eyes` for den tilsvarende fireøyevisningen. Vis ingen prosent når nevneren er null. Beregn forholdet per replika før du velger ferskeste verdi med tidsstempelet for det samme øyeblikksbildet. Fireøyeprosenten gjelder bare avklarte vurderinger, ikke hele revisjonsperioden.

Filtrer på riktig NDA-instansmiljø i Grafana. Prod-replikaene leser samme database, så ikke bruk `sum` på tvers av podene. Bruk for eksempel `max` per måling for en enkel oversikt, og bruk tidsstempelet til å sjekke om tallene er ferske. Replikaene kan vise litt ulike tall mellom oppdateringene.

## 📚 Database Schema

Database schema is managed with migrations in `app/db/migrations/`. See [Migration README](app/db/migrations/README.md) for details.

**Tables:**
- **monitored_applications**: Overvåkede apps (team + env + app)
- **deployments**: Deployment-info med four-eyes status
- **repository_alerts**: Sikkerhetsvarsler ved repo-mismatch
- **deployment_comments**: Kommentarer, Slack-lenker, og manuelle godkjenninger
- **tertial_boards/goals**: Tertialmål

## 📋 Verifiseringslogikk

For detaljert dokumentasjon av hvordan fire-øyne-prinsippet verifiseres, se [docs/verification.md](docs/verification.md). Dokumentet dekker:

- Beslutningsflyt med flytdiagram
- Alle mulige verifikasjonsresultater og hva de betyr
- PR-verifisering i detalj (reviews, tidspunkt, base branch merge)
- Implisitt godkjenning (moduser og regler)
- Kodereferanser for sporbarhet

Datalagring og caching av GitHub-data (checks-henting, fallback-SHA, konvergens) er dokumentert i [docs/data-storage.md](docs/data-storage.md).

Arkivering av rå GitHub API-svar for rapport-/visningsdata og four-eyes-beslutningsporter er dokumentert i [docs/raw-data-archival.md](docs/raw-data-archival.md).

## 🤝 Bidrag

Internt Nav-verktøy. Bidrag velkomne!

## 🔌 API

### Verification Summary (M2M)

Sikret API-endepunkt for maskin-til-maskin (M2M) konsumering. Brukes av KISS for å hente fire-øyne-dekning og endringsopphav-data.

```
GET /api/v1/apps/:team/:env/:app/verification-summary
```

**Autentisering**: Entra ID M2M-token (client_credentials) med audience lik denne appens `AZURE_APP_CLIENT_ID`. Token valideres via NAIS token introspection.

**Query-parametre**:
| Parameter | Type | Default | Beskrivelse |
|-----------|------|---------|-------------|
| `from` | ISO 8601 | Årets start | Periodens startdato |
| `to` | ISO 8601 | Nå | Periodens sluttdato |

**Respons (200)**:
```json
{
  "app": { "team": "my-team", "environment": "prod-gcp", "name": "my-app", "isActive": true },
  "period": { "from": "2026-01-01T00:00:00Z", "to": "2026-06-01T00:00:00Z" },
  "fourEyesCoverage": { "total": 100, "approved": 85, "unapproved": 10, "pending": 5, "coveragePercent": 85.0 },
  "changeOriginCoverage": { "total": 85, "linked": 60, "dependabot": 15, "coveragePercent": 70.6 },
  "lastDeployment": {
    "createdAt": "2026-04-09T12:00:00Z", "deployer": "user123",
    "commitSha": "abc123def", "fourEyesStatus": "approved", "hasChangeOrigin": true
  }
}
```

**Feilkoder**: 400 (ugyldig dato), 401 (manglende/ugyldig token), 403 (mangler rolle), 404 (app ikke funnet)

## 📋 Installasjonsguide for produksjon

### GitHub App

Applikasjonen trenger lesetilgang til repositories på GitHub for å hente PR-metadata og godkjenninger.

#### 1. Opprett GitHub App

1. Gå til **github.com** → **Settings** → **Developer settings** → **GitHub Apps** → **New GitHub App**
2. Fyll inn:
   - **GitHub App name**: `deployment-audit` (eller tilsvarende)
   - **Homepage URL**: URL til applikasjonen
   - **Webhook**: Deaktiver (appen bruker polling, ikke webhooks)

#### 2. Sett tilganger (Permissions)

Under **Repository permissions**, gi **Read-only** tilgang til:

| Tilgang | Brukes til |
|---------|-----------|
| **Contents** | Lese commits og sammenligne brancher |
| **Metadata** | Lese repository-info (alltid påkrevd) |
| **Pull requests** | Lese PR-metadata, reviews og godkjenninger |
| **Checks** | Lese CI/CD-status for commits |

Ingen andre tilganger er nødvendig. Appen skriver aldri til GitHub.

#### 3. Installer appen

1. Gå til **Install App** i GitHub App-innstillingene
2. Velg organisasjonen (f.eks. `navikt`)
3. Velg **Only select repositories** og legg til repositories som skal overvåkes
4. Noter **Installation ID** fra URL-en etter installasjon (`/installations/<id>`)

#### 4. Generer private key

1. Gå til **General** → **Private keys** → **Generate a private key**
2. Last ned `.pem`-filen
3. Base64-encode: `base64 -i private-key.pem | tr -d '\n'`

#### 5. Konfigurer environment-variabler

```env
GITHUB_APP_ID=<App ID fra GitHub App-innstillingene>
GITHUB_APP_PRIVATE_KEY=<base64-encoded private key>
GITHUB_APP_INSTALLATION_ID=<Installation ID>
```

> **Alternativ**: For enklere oppsett (men lavere rate limit) kan et Personal Access Token brukes med `GITHUB_TOKEN` i stedet.

---

### Slack App

Slack-integrasjonen bruker Socket Mode, som betyr at appen kobler seg til Slack via WebSocket i stedet for å eksponere webhook-endepunkter.

#### 1. Opprett Slack App

1. Gå til [api.slack.com/apps](https://api.slack.com/apps) → **Create New App** → **From scratch**
2. Gi appen et navn og velg workspace

#### 2. Aktiver Socket Mode

1. Gå til **Settings** → **Socket Mode** → aktiver
2. Opprett et **App-Level Token** med scope `connections:write`
3. Noter tokenet (starter med `xapp-`)

#### 3. Sett OAuth Scopes

Under **OAuth & Permissions** → **Bot Token Scopes**, legg til:

| Scope | Brukes til |
|-------|-----------|
| `chat:write` | Sende deployment-varsler til kanaler |
| `chat:write.public` | Sende til kanaler uten å være invitert |
| `channels:read` | Sjekke kanaltilgang og medlemskap for offentlige deploykanaler |
| `groups:read` | Sjekke private deploykanaler som boten har tilgang til |
| `users:read.email` | Slå opp Slack-medlems-ID basert på e-post |

Installer Slack-appen på nytt i workspacet ved endring av scopes. Kanalsjekken bruker kanal-ID, ikke kanalnavn.

#### 4. Aktiver Events

Under **Event Subscriptions** → aktiver og legg til:

| Event | Brukes til |
|-------|-----------|
| `app_home_opened` | Vise Home Tab med oversikt og statistikk |

#### 5. Aktiver Interactivity

Under **Interactivity & Shortcuts** → aktiver interactivity. Ingen Request URL trengs da appen bruker Socket Mode.

#### 6. Installer i workspace

1. Gå til **Install App** → **Install to Workspace**
2. Godkjenn tilgangene
3. Noter **Bot User OAuth Token** (starter med `xoxb-`)

#### 7. Konfigurer environment-variabler

```env
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
SLACK_CHANNEL_ID=C01234567  # Valgfri: standard-kanal for varsler
```

> **Tips**: Kanal-ID finner du ved å høyreklikke på kanalen i Slack → **View channel details** → kopier ID nederst.

---

### Nais API

Applikasjonen henter deployment-data fra Nais sitt GraphQL API med polling hvert 5. minutt.

```env
NAIS_GRAPHQL_URL=https://console.nav.cloud.nais.io/graphql
```

Autentisering mot Nais-APIet skjer via et service account-token som Nais-plattformen automatisk monterer som en fil. Token-stien injiseres via `NAIS_SERVICE_ACCOUNT_TOKEN_PATH` og leses ved hvert API-kall for å støtte rotasjon.

> **Lokal utvikling**: Bruk `nais alpha api proxy` for å få tilgang til Nais-APIet lokalt. Proxyen kjører på `http://localhost:4242` og håndterer autentisering automatisk.

---

### Nais-hemmeligheter

På Nais legges GitHub- og Slack-variabler i en Kubernetes secret som refereres fra `nais.yaml`:

```yaml
envFrom:
  - secret: nais-deployment-audit
```

Secreten må inneholde: `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_INSTALLATION_ID`, og eventuelt `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` og `SLACK_CHANNEL_ID`.
