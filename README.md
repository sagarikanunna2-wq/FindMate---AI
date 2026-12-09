# FindMate AI

FindMate AI is a full-stack community lost-and-found board for PromptWars “The Lost & Found Detective.” The existing responsive interface and matching/recovery flow now use Express, SQLite, secure account sessions, and optional Google Cloud Storage for uploaded photos. The site is styled with soft lavender, white, and dark navy.

## Local setup

Requires Node.js 22 or newer and npm.

```powershell
npm install
npm run db:init
npm start
```

Open [http://localhost:8080](http://localhost:8080). SQLite tables and indexes also initialize automatically when the app starts. In development, an empty database is seeded with five sample lost/found listings, including approximate Bengaluru coordinates. Set `SEED_DEMO=false` before both initialization and startup to keep an empty board.

## Accounts and user flows

- Create an account at `/signup.html`; log in at `/login.html`. Passwords are stored as per-user salted scrypt hashes. Sessions use random, hashed SQLite tokens in `HttpOnly`, `SameSite=Lax` cookies; the cookie is `Secure` on HTTPS.
- Sign-up requests are limited to 20 per IP per 15-minute rolling window. Failed sign-ins are tracked separately: 20 per IP and 8 per normalized account email per 15-minute rolling window. Successful logins do not increment failed-sign-in counters. A blocked response includes an accurate `Retry-After` header and retry duration. These limits are process-local; use the defaults in production. For local repeated-flow testing, set `AUTH_RATE_WINDOW_MS=60000` to keep the same limits but shorten the window to one minute.
- Posting reports, requesting an owner question, viewing a private recovery thread, messaging, and opening My Reports require login. Reports and matches remain public; account and recovery data are scoped to the user.
- Report registration accepts an optional JPEG, PNG, or WebP photo up to 2 MB. Local development images are stored under random filenames in `uploads/`; the backend checks image bytes and serves them through a database-checked route. If `GCS_BUCKET` is configured, uploads use that bucket instead.
- Nearby search is optional. Selecting “Nearby” asks the browser for permission; declining leaves manual place search available. A manually entered `latitude, longitude` pair also supports distance sorting. Current browser coordinates are rounded to two decimal places in the browser, used for that search request only, and are never written to the database or returned in report records. Report pins are also rounded to two decimal places. The UI shows rounded distances, not coordinates.
- Place-name nearby search runs only when the user submits the location form; it does not autocomplete. The server uses the OpenStreetMap Foundation public Nominatim search endpoint by default, caches successful lookups for 30 days and misses for 1 hour in SQLite, and reserves requests at least 1.1 seconds apart. Place geocodes are rounded to two decimals before distance filtering. Browser device coordinates are not sent to Nominatim and are never cached or stored. OpenStreetMap attribution is shown beside the search controls. Public Nominatim is a capacity-limited service; keep the Cloud Run deployment to one instance when using the shared SQLite limiter/cache, or configure another compatible endpoint.
- My Reports shows listings posted by the logged-in user and recovery threads they started. Owners can reply to claimants. Either authorized party can mark a handoff complete.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP listener port; Cloud Run supplies this. |
| `HOST` | `0.0.0.0` | Listener host. |
| `DATABASE_PATH` | `data/findmate.sqlite` | SQLite database file. `DB_PATH` is also accepted. |
| `DATA_DIR` | `data/` | Default directory used to create the database path. |
| `UPLOAD_DIR` | `uploads/` | Local development photo directory. |
| `GCS_BUCKET` | unset | When set, store report photos in this Cloud Storage bucket using Application Default Credentials. |
| `NOMINATIM_URL` | `https://nominatim.openstreetmap.org/search` | Configurable Nominatim-compatible search endpoint. No API key is required. |
| `GEOCODING_CONTACT` | unset | Optional contact email or URL appended to the identifying `FindMateAI/1.0` User-Agent. |
| `SEED_DEMO` | enabled outside production | Set to `false` for an empty database or `true` to force sample rows. |
| `FORCE_SECURE_COOKIE` | unset | Set to `true` when HTTPS is terminated by a proxy that does not forward its protocol. |
| `AUTH_RATE_WINDOW_MS` | `900000` (15 minutes) | Rolling window in milliseconds for authentication throttles. Use `60000` locally for faster test iteration; do not set to `0`. |
| `AUTH_SIGNUP_LIMIT` | `20` | Maximum sign-up submissions per IP within the auth window. Successful registrations count to deter automated account creation. |
| `AUTH_LOGIN_IP_LIMIT` | `20` | Maximum failed sign-ins per IP within the auth window. |
| `AUTH_LOGIN_ACCOUNT_LIMIT` | `8` | Maximum failed sign-ins per normalized email account within the auth window. |

## SQLite and Cloud Run

The app migrates the previous FindMate SQLite tables in place by adding account ownership and approximate coordinate columns. Local data lives in `data/findmate.sqlite` and `uploads/`.

For Cloud Run images, set `GCS_BUCKET` and grant the service account object create/read/delete access. Cloud Run’s container filesystem is ephemeral, so SQLite needs a mounted persistent filesystem at `DATABASE_PATH` that supports SQLite locking (for example, Filestore/NFS), with one service instance. Do not place the SQLite file on Cloud Storage FUSE or share it between service instances. For horizontal scaling, migrate the SQLite data to a shared server database such as Cloud SQL/PostgreSQL.

## API routes

- `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/me`
- `GET /api/reports?type=lost&q=bag&location=park&lat=12.97&lon=77.59&radius=25&nearby=true`
- `POST /api/geocode` with JSON `{ "place": "Indiranagar, Bengaluru" }` resolves a submitted place name to approximate coordinates, which can then be used with the existing report search and Haversine radius filter.
- `GET /api/reports/:id`, `POST /api/reports` (`multipart/form-data`)
- `GET /api/questions?reportId=...`, `POST /api/claims`, `GET /api/claims/:id`
- `POST /api/claims/:id/messages`, `POST /api/claims/:id/complete`
- `GET /api/dashboard`, `GET /api/health`, `GET /media/:random-image-name`

Private routes require the session cookie. Public report responses omit coordinates, owner questions, verification hashes, and contact information. Claim contact details are returned only to the verified claimant. The API validates input, caps request and image sizes, rejects cross-origin state changes, rate limits account and owner checks, and sends no-store headers for private responses.

## Tests

Run the main integration flows with:

```powershell
npm test
```

The test uses a temporary SQLite database, a local HTTP server, and a local mocked Nominatim endpoint; it makes no external geocoding requests. It covers place lookup, normalized cache hits, invalid places and provider failures, geocoded-coordinate radius filtering, signup/login/logout, report ownership, upload/serving, search and type filtering, approximate nearby distances, verification/privacy, account isolation, messaging, and handoff completion.

## Original repository introduction

Original repository title: FindMate---AI.

FindMate AI is an intelligent Lost &amp; Found platform that helps people recover lost belongings through smart matching, location-based discovery, secure owner verification, and real-time communication between owners and finders.
