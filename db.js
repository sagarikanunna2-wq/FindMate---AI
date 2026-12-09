const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATABASE_PATH = process.env.DATABASE_PATH || process.env.DB_PATH || path.join(DATA_DIR, 'findmate.sqlite');
process.umask(0o077);
fs.mkdirSync(path.dirname(DATABASE_PATH), { recursive: true, mode: 0o700 });

const db = new Database(DATABASE_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS users_email_idx ON users(email);
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    owner_key_hash TEXT NOT NULL,
    owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    type TEXT NOT NULL CHECK(type IN ('lost','found')),
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','recovered')),
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    category TEXT NOT NULL,
    date TEXT NOT NULL,
    location TEXT NOT NULL,
    latitude REAL,
    longitude REAL,
    image_key TEXT,
    image_signature TEXT,
    question TEXT NOT NULL,
    answer_salt TEXT NOT NULL,
    answer_hash TEXT NOT NULL,
    contact TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS reports_type_date_idx ON reports(type, date);
  CREATE INDEX IF NOT EXISTS reports_created_idx ON reports(created_at DESC);
  CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY,
    report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    claimant_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    finder_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','completed')),
    created_at TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS claims_report_idx ON claims(report_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
    sender_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    sender TEXT NOT NULL CHECK(sender IN ('owner','finder','system')),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS messages_claim_idx ON messages(claim_id, id);
  CREATE TABLE IF NOT EXISTS geocode_cache (
    query_key TEXT PRIMARY KEY,
    latitude REAL,
    longitude REAL,
    display_name TEXT,
    found INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS geocode_limiter (
    id INTEGER PRIMARY KEY CHECK(id=1),
    next_request_at INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO geocode_limiter (id, next_request_at) VALUES (1, 0);
`);

function addColumnIfMissing(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(row => row.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
addColumnIfMissing('reports', 'owner_user_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
addColumnIfMissing('reports', 'status', "TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','recovered'))");
addColumnIfMissing('reports', 'latitude', 'REAL');
addColumnIfMissing('reports', 'longitude', 'REAL');
addColumnIfMissing('claims', 'claimant_user_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
addColumnIfMissing('messages', 'sender_user_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
db.exec('CREATE INDEX IF NOT EXISTS reports_owner_idx ON reports(owner_user_id, created_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS reports_status_created_idx ON reports(status, created_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS reports_coordinates_idx ON reports(latitude, longitude)');
db.exec('CREATE INDEX IF NOT EXISTS claims_claimant_idx ON claims(claimant_user_id, created_at DESC)');
db.exec(`UPDATE reports SET status='recovered' WHERE status='active' AND EXISTS (SELECT 1 FROM claims WHERE claims.report_id=reports.id AND claims.status='completed');
  UPDATE messages SET sender_user_id=(SELECT CASE messages.sender WHEN 'owner' THEN reports.owner_user_id WHEN 'finder' THEN claims.claimant_user_id END FROM claims JOIN reports ON reports.id=claims.report_id WHERE claims.id=messages.claim_id)
    WHERE sender_user_id IS NULL AND sender IN ('owner','finder');`);
const recoveredClaims = db.prepare(`SELECT c.id, COALESCE(
    (SELECT MAX(done.completed_at) FROM claims done WHERE done.report_id=c.report_id AND done.status='completed'), ?
  ) AS completed_at
  FROM claims c JOIN reports r ON r.id=c.report_id WHERE c.status='open' AND r.status='recovered'`).all(new Date().toISOString());
if (recoveredClaims.length) {
  const closeRecoveredClaims = db.transaction(rows => {
    const closeClaim = db.prepare("UPDATE claims SET status='completed', completed_at=? WHERE id=? AND status='open'");
    const addHistoryMessage = db.prepare('INSERT INTO messages (claim_id,sender,body,created_at) VALUES (?,\'system\',?,?)');
    for (const claim of rows) {
      if (!closeClaim.run(claim.completed_at, claim.id).changes) continue;
      addHistoryMessage.run(claim.id, 'Item handed off. This recovery conversation is now read-only.', claim.completed_at);
    }
  });
  closeRecoveredClaims(recoveredClaims);
}
const demoCoordinates = [[12.97,77.59],[12.98,77.60],[12.98,77.64],[12.99,77.64],[12.95,77.59]];
demoCoordinates.forEach(([latitude, longitude], i) => db.prepare('UPDATE reports SET latitude=?,longitude=? WHERE id=? AND latitude IS NULL').run(latitude, longitude, `demo-${i+1}`));

const seedEnabled = process.env.SEED_DEMO === 'true' || (process.env.NODE_ENV !== 'production' && process.env.SEED_DEMO !== 'false');
if (seedEnabled && db.prepare('SELECT COUNT(*) AS n FROM reports').get().n === 0) {
  const scrypt = crypto.scryptSync;
  const answer = (value, salt) => ({ salt, hash: scrypt(value.trim().toLowerCase(), salt, 32).toString('hex') });
  const examples = [
    { type: 'lost', title: 'Blue canvas backpack', description: 'Navy blue canvas backpack with a tiny orange rocket pin on the front pocket.', category: 'Bags', date: '2026-12-07', location: 'Cubbon Park, Bengaluru', latitude: 12.97, longitude: 77.59, question: 'What small pin is attached to the front pocket?', answer: 'orange rocket', contact: 'Asha · demo@example.local' },
    { type: 'found', title: 'Navy backpack with pin', description: 'Found a dark blue canvas bag near the east gate, with an orange rocket badge.', category: 'Bags', date: '2026-12-08', location: 'Cubbon Park east gate, Bengaluru', latitude: 12.98, longitude: 77.60, question: 'What is inside the small zipped inner pocket?', answer: 'a green notebook', contact: 'Ravi · demo@example.local' },
    { type: 'lost', title: 'Brass key ring', description: 'Three keys on a brass ring with a green fabric tag.', category: 'Keys & cards', date: '2026-12-06', location: 'Indiranagar Metro, Bengaluru', latitude: 12.98, longitude: 77.64, question: 'What color is the fabric tag?', answer: 'green', contact: 'Mina · demo@example.local' },
    { type: 'found', title: 'Keys with green tag', description: 'A set of three keys on a brass ring, found by the station exit.', category: 'Keys & cards', date: '2026-12-07', location: 'Indiranagar Metro station, Bengaluru', latitude: 12.99, longitude: 77.64, question: 'How many keys are on the ring?', answer: 'three', contact: 'Dev · demo@example.local' },
    { type: 'found', title: 'Silver water bottle', description: 'Insulated silver bottle left on a bench after the morning walk.', category: 'Other', date: '2026-12-08', location: 'Lalbagh Botanical Garden, Bengaluru', latitude: 12.95, longitude: 77.59, question: 'What sticker is on the bottom?', answer: 'a red bicycle', contact: 'Noor · demo@example.local' }
  ];
  const insert = db.prepare(`INSERT INTO reports (id,owner_key_hash,type,title,description,category,date,location,latitude,longitude,image_key,image_signature,question,answer_salt,answer_hash,contact,created_at)
    VALUES (@id,@owner_key_hash,@type,@title,@description,@category,@date,@location,@latitude,@longitude,NULL,NULL,@question,@answer_salt,@answer_hash,@contact,@created_at)`);
  const seed = db.transaction(rows => rows.forEach((r, i) => {
    const salt = crypto.randomBytes(16).toString('hex');
    const hashed = answer(r.answer, salt);
    const { answer: _answer, ...report } = r;
    insert.run({ id: `demo-${i + 1}`, owner_key_hash: crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex'), ...report, answer_salt: salt, answer_hash: hashed.hash, created_at: new Date().toISOString() });
  }));
  seed(examples);
}

module.exports = { db, DATABASE_PATH };
