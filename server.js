const express = require('express');
const helmet = require('helmet');
const multer = require('multer');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { Storage } = require('@google-cloud/storage');
const { db, DATABASE_PATH } = require('./db');

const app = express();
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, 'uploads'));
const GCS_BUCKET = process.env.GCS_BUCKET || '';
const NOMINATIM_URL = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org/search';
const GEOCODING_CONTACT = process.env.GEOCODING_CONTACT || '';
const storage = GCS_BUCKET ? new Storage() : null;
const scrypt = promisify(crypto.scrypt);
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const CATEGORIES = new Set(['Accessories', 'Electronics', 'Clothing', 'Keys & cards', 'Bags', 'Pets', 'Other']);
const attempts = new Map();
const signupAttempts = new Map();
const failedLoginByIp = new Map();
const failedLoginByAccount = new Map();
const authWindowMs = positiveInt(process.env.AUTH_RATE_WINDOW_MS, 15 * 60_000);
const signupLimit = positiveInt(process.env.AUTH_SIGNUP_LIMIT, 20);
const failedLoginIpLimit = positiveInt(process.env.AUTH_LOGIN_IP_LIMIT, 20);
const failedLoginAccountLimit = positiveInt(process.env.AUTH_LOGIN_ACCOUNT_LIMIT, 8);
const now = () => new Date().toISOString();
const clean = (value, max = 200) => String(value ?? '').trim().slice(0, max);
const sha = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const answerHash = (value, salt) => scrypt(String(value).trim().toLocaleLowerCase(), salt, 32).then(b => b.toString('hex'));
const randomToken = () => crypto.randomBytes(32).toString('hex');

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], imgSrc: ["'self'", 'data:'], styleSrc: ["'self'"], scriptSrc: ["'self'"], connectSrc: ["'self'"], baseUri: ["'none'"], frameAncestors: ["'none'"] } },
  crossOriginResourcePolicy: { policy: 'same-origin' }
}));
app.use(express.json({ limit: '32kb', strict: true }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 12, fieldSize: 64 * 1024, fieldNameSize: 100 }, fileFilter: (_req, file, cb) => {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) return cb(new ApiError(400, 'Choose a JPEG, PNG, or WebP photo.'));
  cb(null, true);
} });

app.use('/api', (req, _res, next) => {
  try {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) validateSameOrigin(req);
    const token = sessionToken(req);
    if (token) {
      const session = db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?`).get(sha(token), now());
      if (session) req.user = session;
      else db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(token));
    }
    next();
  } catch (error) { next(error); }
});

class ApiError extends Error { constructor(status, message, retryAfter = 0) { super(message); this.status = status; this.retryAfter = retryAfter; } }
function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, 1_000_000) : fallback;
}
function limitAttempts(req) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const t = Date.now(); const recent = (attempts.get(ip) || []).filter(at => t - at < 600_000);
  if (recent.length >= 12) return false;
  recent.push(t); attempts.set(ip, recent);
  if (attempts.size > 1000) for (const [key, times] of attempts) if (!times.some(at => t - at < 600_000)) attempts.delete(key);
  return true;
}
function recentAuthAttempts(map, key, at = Date.now()) {
  const recent = (map.get(key) || []).filter(time => at - time < authWindowMs);
  if (recent.length) map.set(key, recent); else map.delete(key);
  return recent;
}
function retryAfterSeconds(map, key, limit, at = Date.now()) {
  const recent = recentAuthAttempts(map, key, at);
  if (recent.length < limit) return 0;
  return Math.max(1, Math.ceil((recent[recent.length - limit] + authWindowMs - at) / 1000));
}
function recordAuthAttempt(map, key, at = Date.now()) {
  const recent = recentAuthAttempts(map, key, at);
  recent.push(at); map.set(key, recent);
  if (map.size > 1000) for (const [entryKey] of map) if (!recentAuthAttempts(map, entryKey, at).length) map.delete(entryKey);
}
function durationText(seconds) {
  const minutes = Math.floor(seconds / 60), remaining = seconds % 60;
  if (minutes && remaining) return `${minutes} minute${minutes === 1 ? '' : 's'} and ${remaining} second${remaining === 1 ? '' : 's'}`;
  if (minutes) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}
function rateLimitError(kind, retryAfter) {
  const noun = kind === 'signup' ? 'sign-up attempts' : 'failed sign-in attempts';
  return new ApiError(429, `Too many ${noun}. Try again in ${durationText(retryAfter)}.`, retryAfter);
}
function checkSignupRateLimit(req) {
  const retryAfter = retryAfterSeconds(signupAttempts, req.ip || 'unknown', signupLimit);
  if (retryAfter) throw rateLimitError('signup', retryAfter);
  // Sign-up successes are counted too to limit automated account creation.
  recordAuthAttempt(signupAttempts, req.ip || 'unknown');
}
function checkLoginRateLimit(req, email) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const accountKey = sha(email || '<empty-email>');
  const retryAfter = Math.max(
    retryAfterSeconds(failedLoginByIp, ip, failedLoginIpLimit),
    retryAfterSeconds(failedLoginByAccount, accountKey, failedLoginAccountLimit)
  );
  if (retryAfter) throw rateLimitError('login', retryAfter);
  return { ip, accountKey };
}
function safeUser(user) { return { id: user.id, name: user.name, email: user.email, createdAt: user.created_at }; }
const sessionCookie = 'findmate_session';
function sessionToken(req) {
  const cookie = req.headers.cookie || '';
  const value = cookie.match(new RegExp(`(?:^|;\\s*)${sessionCookie}=([^;]+)`))?.[1];
  try { return value ? decodeURIComponent(value) : ''; } catch { return ''; }
}
function setSessionCookie(req, res, token, maxAge) {
  const secure = req.secure || process.env.FORCE_SECURE_COOKIE === 'true' ? '; Secure' : '';
  res.append('Set-Cookie', `${sessionCookie}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}
function requireUser(req, _res, next) {
  if (!req.user) return next(new ApiError(401, 'Log in to continue.'));
  next();
}
function validateSameOrigin(req) {
  const origin = req.get('origin');
  if (origin) {
    let parsed;
    try { parsed = new URL(origin); } catch { throw new ApiError(403, 'Request origin is not allowed.'); }
    if (parsed.host !== req.get('host') || !['http:', 'https:'].includes(parsed.protocol)) throw new ApiError(403, 'Request origin is not allowed.');
  }
}
function validateImage(file) {
  if (!file) return null;
  const b = file.buffer;
  let ext = '';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ext = 'jpg';
  else if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ext = 'png';
  else if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') ext = 'webp';
  if (!ext) throw new ApiError(400, 'The uploaded file is not a valid JPEG, PNG, or WebP image.');
  return { ext, key: `${crypto.randomUUID()}.${ext}` };
}
async function saveImage(file, validated) {
  if (!file || !validated) return null;
  if (storage) {
    const contentType = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[validated.ext];
    await storage.bucket(GCS_BUCKET).file(`findmate/${validated.key}`).save(file.buffer, { resumable: false, metadata: { contentType, cacheControl: 'public, max-age=86400' } });
  } else {
    await fs.mkdir(UPLOAD_DIR, { recursive: true });
    await fs.writeFile(path.join(UPLOAD_DIR, validated.key), file.buffer, { flag: 'wx', mode: 0o600 });
  }
  return validated.key;
}
async function deleteImage(key) {
  if (!key) return;
  try { if (storage) await storage.bucket(GCS_BUCKET).file(`findmate/${key}`).delete(); else await fs.unlink(path.join(UPLOAD_DIR, key)); } catch {}
}
function safeReport(row) {
  return { id: row.id, type: row.type, status: row.status || 'active', title: row.title, description: row.description, category: row.category, date: row.date, location: row.location, image: row.image_key ? `/media/${encodeURIComponent(row.image_key)}` : '', createdAt: row.created_at };
}
function score(a, b) {
  if (a.type === b.type) return 0;
  const words = value => new Set(String(value).toLocaleLowerCase().match(/[a-z0-9]{3,}/g) || []);
  const aw = words(`${a.title} ${a.description} ${a.category}`), bw = words(`${b.title} ${b.description} ${b.category}`);
  const overlap = [...aw].filter(w => bw.has(w)).length / Math.max(1, new Set([...aw, ...bw]).size);
  const category = a.category === b.category ? 1 : 0;
  const dayGap = Math.abs((Date.parse(a.date) - Date.parse(b.date)) / 86_400_000);
  const date = Number.isFinite(dayGap) ? Math.max(0, 1 - dayGap / 45) : 0;
  const locA = a.location.toLocaleLowerCase().split(/[,\s]+/).filter(w => w.length > 2);
  const locB = b.location.toLocaleLowerCase().split(/[,\s]+/).filter(w => w.length > 2);
  const physicalDistance = distanceKm(a, b);
  const location = locA.some(w => locB.includes(w)) || (physicalDistance !== null && physicalDistance <= 5) ? 1 : 0;
  let image = 0;
  if (a.image_signature && b.image_signature && a.image_signature.length === b.image_signature.length) {
    let distance = 0;
    for (let i = 0; i < a.image_signature.length; i += 2) distance += Math.abs(parseInt(a.image_signature.slice(i, i + 2), 16) - parseInt(b.image_signature.slice(i, i + 2), 16));
    image = Math.max(0, 1 - distance / (a.image_signature.length / 2) / 255 * 1.25);
  }
  return Math.round(Math.min(99, overlap * 50 + category * 14 + date * 11 + location * 11 + image * 14));
}
function matchesFor(report, allRows) {
  if (report.status === 'recovered') return [];
  return allRows.filter(row => row.id !== report.id).map(row => ({ report: { id: row.id, title: row.title }, score: score(report, row) })).filter(match => match.score >= 10).sort((a, b) => b.score - a.score).slice(0, 4);
}
function publicReport(row, allRows) { return { ...safeReport(row), matches: matchesFor(row, allRows) }; }
function reportById(id) { return db.prepare('SELECT * FROM reports WHERE id = ?').get(id); }
function claimAccess(req, claim, report) {
  const isFinder = claim.claimant_user_id === req.user?.id;
  const isOwner = report.owner_user_id === req.user?.id;
  return { isFinder, isOwner, allowed: isFinder || isOwner };
}
function parseApproximateCoordinate(value, min, max, label) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new ApiError(400, `Enter a valid ${label}.`);
  return Math.round(n * 100) / 100;
}
function distanceKm(a, b) {
  if (a.latitude == null || b.latitude == null || a.longitude == null || b.longitude == null) return null;
  const rad = Math.PI / 180, dLat = (b.latitude - a.latitude) * rad, dLon = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function geocodePlace(place) {
  const key = place.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
  const cached = db.prepare('SELECT * FROM geocode_cache WHERE query_key=? AND expires_at>?').get(key, Date.now());
  if (cached) {
    if (!cached.found) throw new ApiError(404, 'We could not find that place. Try a city, neighborhood, or nearby landmark.');
    return { latitude: cached.latitude, longitude: cached.longitude, displayName: cached.display_name, cached: true };
  }

  // Reserve one application-wide request slot in SQLite; public Nominatim allows at most 1 req/sec.
  const slot = db.transaction(() => {
    const current = Date.now();
    const row = db.prepare('SELECT next_request_at FROM geocode_limiter WHERE id=1').get();
    const startAt = Math.max(current, row.next_request_at);
    db.prepare('UPDATE geocode_limiter SET next_request_at=? WHERE id=1').run(startAt + 1100);
    return startAt;
  })();
  if (slot > Date.now()) await sleep(slot - Date.now());

  try {
    const url = new URL(NOMINATIM_URL);
    url.searchParams.set('q', place);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '1');
    const headers = { 'User-Agent': `FindMateAI/1.0${GEOCODING_CONTACT ? ` (${GEOCODING_CONTACT})` : ''}`, 'Accept': 'application/json' };
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`Nominatim returned ${response.status}`);
    const results = await response.json();
    if (!Array.isArray(results)) throw new Error('Unexpected Nominatim response');
    if (!results.length) {
      db.prepare('INSERT OR REPLACE INTO geocode_cache (query_key,found,expires_at) VALUES (?,0,?)').run(key, Date.now() + 60 * 60_000);
      throw new ApiError(404, 'We could not find that place. Try a city, neighborhood, or nearby landmark.');
    }
    const latitude = Number(results[0].lat), longitude = Number(results[0].lon);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) throw new Error('Invalid Nominatim coordinates');
    const displayName = clean(results[0].display_name, 180);
    db.prepare('INSERT OR REPLACE INTO geocode_cache (query_key,latitude,longitude,display_name,found,expires_at) VALUES (?,?,?,?,1,?)').run(key, latitude, longitude, displayName, Date.now() + 30 * 24 * 60 * 60_000);
    return { latitude: Math.round(latitude * 100) / 100, longitude: Math.round(longitude * 100) / 100, displayName, cached: false };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.error('Place lookup unavailable:', error.message);
    throw new ApiError(503, 'Place search is temporarily unavailable. Please try again in a moment.');
  }
}
function claimMessages(claimId) {
  return db.prepare('SELECT sender AS "from", sender_user_id AS senderId, body AS text, created_at AS at FROM messages WHERE claim_id = ? ORDER BY id').all(claimId);
}
function backfillMessageSenderIds() {
  db.prepare(`UPDATE messages SET sender_user_id=(SELECT CASE messages.sender WHEN 'owner' THEN reports.owner_user_id WHEN 'finder' THEN claims.claimant_user_id END
    FROM claims JOIN reports ON reports.id=claims.report_id WHERE claims.id=messages.claim_id)
    WHERE sender_user_id IS NULL AND sender IN ('owner','finder')`).run();
}
function claimView(claim, report, isFinder) {
  return { id: claim.id, reportId: report.id, itemTitle: report.title, finderName: claim.finder_name, status: claim.status, contact: isFinder && report.status === 'active' && claim.status === 'open' ? report.contact : '', messages: claimMessages(claim.id), createdAt: claim.created_at, completedAt: claim.completed_at };
}

app.get('/api/health', (_req, res) => res.json({ ok: true, database: path.basename(DATABASE_PATH) }));
app.post('/api/geocode', async (req, res) => {
  const place = clean(req.body?.place, 120);
  if (place.length < 3) throw new ApiError(400, 'Enter at least 3 characters for a place name.');
  if (/^\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*$/.test(place)) throw new ApiError(400, 'Enter a place name here, or use the coordinate pair directly.');
  const result = await geocodePlace(place);
  res.set('Cache-Control', 'no-store').json(result);
});
app.get('/api/me', requireUser, (req, res) => res.set('Cache-Control', 'no-store').json({ user: safeUser(req.user) }));
app.post('/api/auth/signup', async (req, res) => {
  checkSignupRateLimit(req);
  const name = clean(req.body.name, 70), email = clean(req.body.email, 254).toLocaleLowerCase();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (name.length < 2) throw new ApiError(400, 'Enter your name (at least 2 characters).');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, 'Enter a valid email address.');
  if (password.length < 12 || password.length > 128) throw new ApiError(400, 'Use a password between 12 and 128 characters.');
  const salt = crypto.randomBytes(16).toString('hex'), digest = await answerHash(password, salt), created = now();
  let user;
  try {
    const info = db.prepare('INSERT INTO users (name,email,password_salt,password_hash,created_at) VALUES (?,?,?,?,?)').run(name, email, salt, digest, created);
    user = db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid);
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') throw new ApiError(409, 'An account with that email already exists. Log in instead.');
    throw error;
  }
  const token = randomToken(), expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)').run(sha(token), user.id, expiresAt, created);
  setSessionCookie(req, res, token, 30 * 86_400);
  res.set('Cache-Control', 'no-store').status(201).json({ user: safeUser(user) });
});
app.post('/api/auth/login', async (req, res) => {
  const email = clean(req.body.email, 254).toLocaleLowerCase();
  const failureKeys = checkLoginRateLimit(req, email);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  const salt = user?.password_salt || 'findmate-invalid-login-salt';
  const actual = Buffer.from(await answerHash(password, salt), 'hex');
  const expected = Buffer.from(user?.password_hash || '00'.repeat(32), 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    recordAuthAttempt(failedLoginByIp, failureKeys.ip);
    recordAuthAttempt(failedLoginByAccount, failureKeys.accountKey);
    throw new ApiError(401, 'Email or password is incorrect.');
  }
  const token = randomToken(), created = now(), expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)').run(sha(token), user.id, expiresAt, created);
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(created);
  setSessionCookie(req, res, token, 30 * 86_400);
  res.set('Cache-Control', 'no-store').json({ user: safeUser(user) });
});
app.post('/api/auth/logout', (req, res) => {
  const token = sessionToken(req);
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(token));
  res.append('Set-Cookie', `${sessionCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${req.secure || process.env.FORCE_SECURE_COOKIE === 'true' ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/auth/migrate-legacy', requireUser, (req, res) => {
  const ownerKeys = Array.isArray(req.body.ownerKeys) ? req.body.ownerKeys.slice(0, 50) : [];
  const legacyClaims = Array.isArray(req.body.claims) ? req.body.claims.slice(0, 50) : [];
  let reportsLinked = 0, claimsLinked = 0;
  const migrate = db.transaction(() => {
    const linkOwner = db.prepare('UPDATE reports SET owner_user_id=? WHERE owner_key_hash=? AND owner_user_id IS NULL');
    for (const key of ownerKeys) if (typeof key === 'string' && /^[a-f\d]{64}$/i.test(key)) reportsLinked += linkOwner.run(req.user.id, sha(key)).changes;
    const findClaim = db.prepare('SELECT c.id,r.owner_user_id FROM claims c JOIN reports r ON r.id=c.report_id WHERE c.id=? AND c.token_hash=? AND c.claimant_user_id IS NULL');
    const linkClaim = db.prepare('UPDATE claims SET claimant_user_id=? WHERE id=? AND claimant_user_id IS NULL');
    for (const item of legacyClaims) {
      if (!item || typeof item.id !== 'string' || typeof item.token !== 'string' || !/^[a-f\d]{64}$/i.test(item.token)) continue;
      const claim = findClaim.get(item.id, sha(item.token));
      if (claim && claim.owner_user_id !== req.user.id) claimsLinked += linkClaim.run(req.user.id, claim.id).changes;
    }
  });
  migrate(); backfillMessageSenderIds(); res.set('Cache-Control', 'no-store').json({ reportsLinked, claimsLinked });
});
app.get('/api/reports', (req, res) => {
  const type = req.query.type;
  if (type && !['lost', 'found'].includes(type)) throw new ApiError(400, 'Type must be lost or found.');
  const query = clean(req.query.q, 100).toLocaleLowerCase();
  const category = clean(req.query.category, 40);
  const location = clean(req.query.location, 120).toLocaleLowerCase();
  const latRaw = req.query.lat, lonRaw = req.query.lon;
  if ((latRaw === undefined) !== (lonRaw === undefined)) throw new ApiError(400, 'Provide both latitude and longitude.');
  const latitude = parseApproximateCoordinate(latRaw, -90, 90, 'latitude'), longitude = parseApproximateCoordinate(lonRaw, -180, 180, 'longitude');
  const nearby = req.query.nearby === 'true' || req.query.nearby === '1';
  const radiusKm = req.query.radius === undefined ? 25 : Number(req.query.radius);
  if (nearby && latitude === null) throw new ApiError(400, 'Choose your current location or enter coordinates to search nearby.');
  if (!Number.isFinite(radiusKm) || radiusKm < 1 || radiusKm > 100) throw new ApiError(400, 'Nearby radius must be between 1 and 100 km.');
  const params = [];
  let sql = "SELECT * FROM reports WHERE status='active'";
  if (type) { sql += ' AND type = ?'; params.push(type); }
  if (category) { sql += ' AND category = ?'; params.push(category); }
  if (query) { sql += " AND (LOWER(title) LIKE ? ESCAPE '!' OR LOWER(description) LIKE ? ESCAPE '!' OR LOWER(location) LIKE ? ESCAPE '!')"; const term = `%${query.replace(/[!%_]/g, c => `!${c}`)}%`; params.push(term, term, term); }
  if (location) { sql += " AND LOWER(location) LIKE ? ESCAPE '!'"; params.push(`%${location.replace(/[!%_]/g, c => `!${c}`)}%`); }
  const allRows = db.prepare("SELECT * FROM reports WHERE status='active' ORDER BY created_at DESC").all();
  let filtered = db.prepare(`${sql} ORDER BY created_at DESC LIMIT 300`).all(...params).map(row => {
    const distance = latitude === null ? null : distanceKm({ latitude, longitude }, row);
    return { ...publicReport(row, allRows), distanceKm: distance === null ? null : Math.round(distance * 10) / 10 };
  });
  if (nearby) filtered = filtered.filter(row => row.distanceKm !== null && row.distanceKm <= radiusKm);
  if (latitude !== null) filtered.sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity));
  const counts = db.prepare("SELECT COUNT(*) AS all_count, SUM(type='lost') AS lost_count, SUM(type='found') AS found_count FROM reports WHERE status='active'").get();
  res.json({ reports: filtered, counts: { all: counts.all_count, lost: counts.lost_count || 0, found: counts.found_count || 0 } });
});
app.get('/api/reports/:id', (req, res) => {
  const row = reportById(req.params.id);
  if (!row) throw new ApiError(404, 'Report not found.');
  const allRows = db.prepare("SELECT * FROM reports WHERE status='active' ORDER BY created_at DESC").all();
  res.json({ report: publicReport(row, allRows) });
});
app.post('/api/reports', requireUser, upload.single('photo'), async (req, res) => {
  const type = clean(req.body.type, 10);
  const title = clean(req.body.title, 90), description = clean(req.body.description, 900);
  const location = clean(req.body.location, 120), category = clean(req.body.category, 40);
  const latitude = parseApproximateCoordinate(req.body.latitude, -90, 90, 'latitude');
  const longitude = parseApproximateCoordinate(req.body.longitude, -180, 180, 'longitude');
  if ((latitude === null) !== (longitude === null)) throw new ApiError(400, 'Set both approximate location coordinates.');
  const date = clean(req.body.date, 10), dateMs = Date.parse(`${date}T12:00:00Z`);
  if (!['lost', 'found'].includes(type)) throw new ApiError(400, 'Choose whether the item is lost or found.');
  if (title.length < 3 || description.length < 8 || location.length < 2) throw new ApiError(400, 'Add an item name, a little detail, and a location.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(dateMs) || dateMs > Date.now() + 2 * 86_400_000) throw new ApiError(400, 'Choose a valid date no later than tomorrow.');
  if (!CATEGORIES.has(category)) throw new ApiError(400, 'Choose a valid category.');
  const question = clean(req.body.question, 160), answer = clean(req.body.answer, 160), contact = clean(req.body.contact, 180);
  if (question.length < 8 || answer.length < 2 || !contact) throw new ApiError(400, 'Add a private ownership question, answer, and a way to reach you.');
  if (db.prepare('SELECT COUNT(*) AS n FROM reports').get().n >= 300) throw new ApiError(507, 'The demo report limit has been reached.');
  const imageSignature = clean(req.body.imageSignature, 400);
  if (imageSignature && !/^[a-f\d]{384}$/i.test(imageSignature)) throw new ApiError(400, 'The photo could not be analyzed. Please choose it again.');
  if (req.file && !imageSignature) throw new ApiError(400, 'Please choose the photo again so it can be matched.');
  const validatedImage = validateImage(req.file);
  const imageKey = await saveImage(req.file, validatedImage);
  const id = crypto.randomUUID(), salt = crypto.randomBytes(16).toString('hex');
  const hashed = await answerHash(answer, salt);
  const createdAt = now();
  try {
    db.prepare(`INSERT INTO reports (id,owner_key_hash,owner_user_id,type,title,description,category,date,location,latitude,longitude,image_key,image_signature,question,answer_salt,answer_hash,contact,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, sha(randomToken()), req.user.id, type, title, description, category, date, location, latitude, longitude, imageKey, imageSignature || null, question, salt, hashed, contact, createdAt);
  } catch (error) { await deleteImage(imageKey); throw error; }
  const row = reportById(id), allRows = db.prepare("SELECT * FROM reports WHERE status='active' ORDER BY created_at DESC").all();
  res.status(201).json({ report: publicReport(row, allRows) });
});
app.get('/api/questions', requireUser, (req, res) => {
  if (!limitAttempts(req)) throw new ApiError(429, 'Too many verification attempts. Try again in a few minutes.');
  const report = reportById(clean(req.query.reportId, 40));
  if (!report) throw new ApiError(404, 'That listing is no longer available.');
  if (report.owner_user_id === req.user.id) throw new ApiError(403, 'You cannot claim your own listing. Choose a listing posted by someone else.');
  const verified = db.prepare('SELECT id, status FROM claims WHERE report_id=? AND claimant_user_id=? ORDER BY created_at LIMIT 1').get(report.id, req.user.id);
  if (verified) return res.set('Cache-Control', 'no-store').json({ verified: true, claimId: verified.id, status: verified.status });
  if (report.status === 'recovered') throw new ApiError(409, 'This item has already been handed off. View it in your report history.');
  res.set('Cache-Control', 'no-store').json({ question: report.question });
});
app.post('/api/claims', requireUser, async (req, res) => {
  if (!limitAttempts(req)) throw new ApiError(429, 'Too many verification attempts. Try again in a few minutes.');
  const report = reportById(clean(req.body.reportId, 40));
  if (!report) throw new ApiError(404, 'That listing is no longer available.');
  if (report.owner_user_id === req.user.id) throw new ApiError(403, 'You cannot claim your own listing. Choose a listing posted by someone else.');
  const verified = db.prepare('SELECT id FROM claims WHERE report_id=? AND claimant_user_id=? ORDER BY created_at LIMIT 1').get(report.id, req.user.id);
  if (verified) return res.status(200).json({ claimId: verified.id, itemTitle: report.title, reused: true });
  if (report.status === 'recovered') throw new ApiError(409, 'This item has already been handed off. View it in your report history.');
  const answer = clean(req.body.answer, 160);
  const actual = Buffer.from(await answerHash(answer, report.answer_salt), 'hex');
  const expected = Buffer.from(report.answer_hash, 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) throw new ApiError(403, 'That answer does not match. Only the item owner can see the recovery details.');
  const id = crypto.randomUUID(), createdAt = now();
  const finderName = clean(req.body.finderName, 60) || 'A community member';
  let created = false;
  const makeClaim = db.transaction(() => {
    const freshReport = reportById(report.id);
    if (!freshReport || freshReport.status === 'recovered') throw new ApiError(409, 'This item has already been handed off. View it in your report history.');
    if (freshReport.owner_user_id === req.user.id) throw new ApiError(403, 'You cannot claim your own listing. Choose a listing posted by someone else.');
    const existing = db.prepare('SELECT id FROM claims WHERE report_id=? AND claimant_user_id=? ORDER BY created_at LIMIT 1').get(report.id, req.user.id);
    if (existing) return existing.id;
    db.prepare('INSERT INTO claims (id,report_id,token_hash,claimant_user_id,finder_name,created_at) VALUES (?,?,?,?,?,?)').run(id, report.id, sha(randomToken()), req.user.id, finderName, createdAt);
    db.prepare('INSERT INTO messages (claim_id,sender,body,created_at) VALUES (?,?,?,?)').run(id, 'system', 'Ownership verified. Coordinate a safe handoff here.', createdAt);
    created = true;
    return id;
  });
  const claimId = makeClaim.immediate();
  res.status(created ? 201 : 200).json({ claimId, itemTitle: report.title, reused: !created });
});
app.get('/api/claims/:id', requireUser, (req, res) => {
  const claim = db.prepare('SELECT * FROM claims WHERE id = ?').get(req.params.id);
  if (!claim) throw new ApiError(404, 'Recovery thread not found.');
  const report = reportById(claim.report_id), access = claimAccess(req, claim, report);
  if (!access.allowed) throw new ApiError(403, 'This recovery thread is private.');
  res.set('Cache-Control', 'no-store').json({ claim: claimView(claim, report, access.isFinder) });
});
app.post('/api/claims/:id/messages', requireUser, (req, res) => {
  const claim = db.prepare('SELECT * FROM claims WHERE id = ?').get(req.params.id);
  if (!claim) throw new ApiError(404, 'Recovery thread not found.');
  const report = reportById(claim.report_id), access = claimAccess(req, claim, report);
  if (!access.allowed) throw new ApiError(403, 'This recovery thread is private.');
  if (claim.status !== 'open' || report.status !== 'active') throw new ApiError(409, 'This handoff is already marked complete. This conversation is read-only.');
  const text = clean(req.body.text, 800);
  if (!text) throw new ApiError(400, 'Write a message first.');
  db.prepare('INSERT INTO messages (claim_id,sender_user_id,sender,body,created_at) VALUES (?,?,?,?,?)').run(claim.id, req.user.id, access.isOwner ? 'owner' : 'finder', text, now());
  res.status(201).json({ ok: true });
});
app.post('/api/claims/:id/complete', requireUser, (req, res) => {
  const claim = db.prepare('SELECT * FROM claims WHERE id = ?').get(req.params.id);
  if (!claim) throw new ApiError(404, 'Recovery thread not found.');
  const report = reportById(claim.report_id), access = claimAccess(req, claim, report);
  if (!access.allowed) throw new ApiError(403, 'This recovery thread is private.');
  const doneAt = now();
  const complete = db.transaction(() => {
    db.prepare("UPDATE reports SET status='recovered' WHERE id=?").run(report.id);
    const openClaims = db.prepare("SELECT id FROM claims WHERE report_id=? AND status='open'").all(report.id);
    const closeClaim = db.prepare("UPDATE claims SET status='completed', completed_at=? WHERE id=? AND status='open'");
    const addMessage = db.prepare('INSERT INTO messages (claim_id,sender,body,created_at) VALUES (?,?,?,?)');
    for (const openClaim of openClaims) {
      if (closeClaim.run(doneAt, openClaim.id).changes) addMessage.run(openClaim.id, 'system', openClaim.id === claim.id ? 'Handoff marked complete. Thanks for helping this item get home.' : 'This item was handed off through another recovery conversation. This thread is now read-only.', doneAt);
    }
  });
  complete.immediate(); res.json({ ok: true, status: 'completed' });
});
app.get('/api/dashboard', requireUser, (req, res) => {
  const rows = db.prepare('SELECT * FROM reports WHERE owner_user_id=? ORDER BY created_at DESC').all(req.user.id);
  const reports = rows.map(row => ({ ...safeReport(row), claims: db.prepare('SELECT * FROM claims WHERE report_id=? ORDER BY created_at DESC').all(row.id).map(c => ({ id: c.id, finderName: c.finder_name, status: c.status, createdAt: c.created_at, completedAt: c.completed_at, messages: claimMessages(c.id) })) }));
  const claims = db.prepare('SELECT c.*, r.title AS report_title FROM claims c JOIN reports r ON r.id=c.report_id WHERE c.claimant_user_id=? ORDER BY c.created_at DESC').all(req.user.id).map(claim => {
    const report = reportById(claim.report_id);
    return claimView(claim, report, true);
  });
  const conversations = db.prepare(`SELECT c.* FROM claims c JOIN reports r ON r.id=c.report_id
    WHERE r.owner_user_id=? OR c.claimant_user_id=? ORDER BY c.created_at DESC`).all(req.user.id, req.user.id).map(claim => {
    const report = reportById(claim.report_id), isClaimant = claim.claimant_user_id === req.user.id;
    return { ...claimView(claim, report, isClaimant), role: isClaimant ? 'finder' : 'owner' };
  });
  res.set('Cache-Control', 'no-store').json({ reports, claims, conversations });
});

const mediaName = /^([\da-f-]{36})\.(jpg|png|webp)$/i;
app.get('/media/:name', async (req, res, next) => {
  if (!mediaName.test(req.params.name)) return next(new ApiError(404, 'Image not found.'));
  const exists = db.prepare('SELECT 1 FROM reports WHERE image_key = ?').get(req.params.name);
  if (!exists) return next(new ApiError(404, 'Image not found.'));
  const type = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[path.extname(req.params.name).slice(1)];
  res.set({ 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Type': type });
  if (storage) {
    const stream = storage.bucket(GCS_BUCKET).file(`findmate/${req.params.name}`).createReadStream();
    stream.on('error', next); return stream.pipe(res);
  }
  return res.sendFile(path.join(UPLOAD_DIR, req.params.name), err => { if (err && !res.headersSent) next(err); });
});

app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', maxAge: '1h', etag: true }));
app.use((req, _res, next) => next(new ApiError(404, 'Page not found.')));
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Photo must be 2 MB or smaller.' : 'Upload one photo at a time.' });
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) return res.status(400).json({ error: 'Please send valid JSON.' });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
  res.status(status).json({ error: status >= 500 ? 'Something went wrong. Please try again.' : err.message });
});

if (process.argv.includes('--init-db')) {
  console.log(`SQLite initialized at ${DATABASE_PATH}`);
  console.log(`Reports: ${db.prepare('SELECT COUNT(*) AS n FROM reports').get().n}`);
  db.close();
} else {
  app.listen(PORT, HOST, () => console.log(`FindMate AI listening on http://${HOST}:${PORT} (SQLite: ${DATABASE_PATH})`));
}
