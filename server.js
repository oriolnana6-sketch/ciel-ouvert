// Serveur tout-en-un CIEL OUVERT (SQLite intégré Node + API + Socket.IO + WebRTC + PWA)
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const sqlite = require('node:sqlite');
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');

const Database = sqlite.Database || sqlite.DatabaseSync;
const PORT = Number(process.env.PORT) || 4000;
const JWT_SECRET = process.env.JWT_SECRET || 'ciel_ouvert_secret_2026_production';
const DB_PATH = process.env.DB_PATH || (process.env.RENDER ? '/tmp/ciel_ouvert.db' : path.join(__dirname, 'ciel_ouvert.db'));

// ==================== BASE DE DONNÉES SQLITE ====================
const db = new Database(DB_PATH);
db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');

function runTx(fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    phone TEXT DEFAULT '',
    role TEXT NOT NULL DEFAULT 'membre' CHECK (role IN ('admin', 'membre')),
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS themes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    key_verse TEXT NOT NULL,
    week_label TEXT NOT NULL,
    meditation TEXT NOT NULL,
    author_id INTEGER,
    author_name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    theme_id INTEGER NOT NULL,
    user_id INTEGER,
    author_name TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (theme_id) REFERENCES themes(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE TABLE IF NOT EXISTS prayers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    user_id INTEGER,
    author_name TEXT NOT NULL,
    is_anonymous INTEGER NOT NULL DEFAULT 0,
    is_answered INTEGER NOT NULL DEFAULT 0,
    answered_at DATETIME DEFAULT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    scheduled_at DATETIME NOT NULL,
    meeting_link TEXT DEFAULT '',
    description TEXT DEFAULT '',
    created_by INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE TABLE IF NOT EXISTS session_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER,
    room_key TEXT NOT NULL DEFAULT 'general',
    user_id INTEGER,
    sender_name TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

const initSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
initSetting.run('vision', '« Susciter des disciples zélés » (Matthieu 28:19-20).\n\nCIEL OUVERT est un groupe de prière chrétien dédié à l\'intercession fervente, à la méditation de la Parole de Dieu et à la croissance spirituelle.');
initSetting.run('rules', '1. Respect, bienveillance et confidentialité absolue sur les sujets de prière.\n2. Fidélité aux temps de prière et de méditation.\n3. Partages fondés sur la Bible (Louis Segond 1910).\n4. Soutien fraternel dans l\'amour de Christ.');

// ==================== GÉNÉRATEUR D'ICÔNES PNG POUR PWA / APK ====================
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function makeIconPng(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const c = size / 2;
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const i = row + 1 + x * 4;
      const dx = x - c, dy = y - c, d = Math.sqrt(dx * dx + dy * dy);
      let r = 30, g = 58, b = 95, a = 255;
      if (d < size * 0.44) {
        const t = 1 - d / (size * 0.44);
        r = Math.round(30 + 44 * t);
        g = Math.round(58 + 65 * t);
        b = Math.round(95 + 72 * t);
      }
      if (d >= size * 0.42 && d <= size * 0.45) { r = 203; g = 213; b = 225; }
      const v = Math.abs(dx) < size * 0.045 && dy > -size * 0.24 && dy < size * 0.24;
      const h = Math.abs(dy + size * 0.05) < size * 0.045 && Math.abs(dx) < size * 0.16;
      if (v || h) { r = 255; g = 255; b = 255; }
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b; raw[i + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}
const ICON_192 = makeIconPng(192);
const ICON_512 = makeIconPng(512);

// ==================== EXPRESS & MIDDLEWARES ====================
const app = express();
const server = http.createServer(app);
app.use(cors());
app.use(express.json({ limit: '10mb' }));

function auth(req, res, next) {
  try {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!token) return res.status(401).json({ error: 'Veuillez vous connecter.' });
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = db.prepare('SELECT id, name, email, phone, role, created_at FROM users WHERE id = ?').get(decoded.id);
    if (!user) return res.status(401).json({ error: 'Compte introuvable.' });
    req.user = user;
    next();
  } catch {
    res.status(401).json({ error: 'Session expirée, reconnectez-vous.' });
  }
}

function adminOnly(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Réservé aux administrateurs.' });
  next();
}

// ==================== FICHIERS PWA SERVIS AUTOMATIQUEMENT ====================
app.get('/icon-192.png', (req, res) => res.type('image/png').send(ICON_192));
app.get('/icon-512.png', (req, res) => res.type('image/png').send(ICON_512));

app.get('/manifest.json', (req, res) => {
  res.type('application/manifest+json').json({
    name: 'CIEL OUVERT — Groupe de Prière',
    short_name: 'CIEL OUVERT',
    description: 'Susciter des disciples zélés — Prière, Bible LSG 1910, Méditation et Salle en ligne.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait-primary',
    background_color: '#1e3a5f',
    theme_color: '#1e3a5f',
    lang: 'fr',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }
    ]
  });
});

app.get('/sw.js', (req, res) => {
  res.type('application/javascript').send(`
    const CACHE = 'ciel-ouvert-v1';
    self.addEventListener('install', e => {
      e.waitUntil(caches.open(CACHE).then(c => c.addAll(['/', '/manifest.json', '/icon-192.png', '/icon-512.png'])));
      self.skipWaiting();
    });
    self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
    self.addEventListener('fetch', e => {
      if (e.request.method !== 'GET' || e.request.url.includes('/api/') || e.request.url.includes('/socket.io/')) return;
      e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
    });
  `);
});

// ==================== ROUTES API ====================
app.get('/api/health', (req, res) => res.json({ status: 'ok', app: 'CIEL OUVERT' }));

// Auth
app.post('/api/auth/register', (req, res) => {
  try {
    const { name, email, password, phone } = req.body || {};
    if (!name || name.trim().length < 2) return res.status(400).json({ error: 'Nom requis (min 2 lettres).' });
    if (!email || !email.includes('@')) return res.status(400).json({ error: 'Email invalide.' });
    if (!password || password.length < 6) return res.status(400).json({ error: 'Mot de passe min 6 caractères.' });

    const normEmail = email.trim().toLowerCase();
    if (db.prepare('SELECT id FROM users WHERE email = ?').get(normEmail)) {
      return res.status(409).json({ error: 'Email déjà utilisé.' });
    }
    const role = db.prepare('SELECT COUNT(*) AS c FROM users').get().c === 0 ? 'admin' : 'membre';
    const hash = bcrypt.hashSync(password, 10);
    const r = db.prepare('INSERT INTO users (name, email, password_hash, phone, role) VALUES (?, ?, ?, ?, ?)').run(name.trim(), normEmail, hash, (phone || '').trim(), role);
    const user = db.prepare('SELECT id, name, email, phone, role, created_at FROM users WHERE id = ?').get(Number(r.lastInsertRowid));
    const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET, { expiresIn: '30d' });
    res.status(201).json({ message: role === 'admin' ? 'Compte Admin créé !' : 'Bienvenue dans CIEL OUVERT !', token, user });
  } catch (e) { res.status(500).json({ error: 'Erreur inscription.' }); }
});

app.post('/api/auth/login', (req, res) => {
  try {
    const { email, password } = req.body || {};
    const row = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').trim().toLowerCase());
    if (!row || !bcrypt.compareSync(String(password || ''), row.password_hash)) {
      return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
    }
    const user = { id: row.id, name: row.name, email: row.email, phone: row.phone, role: row.role, created_at: row.created_at };
    const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ message: 'Connexion réussie.', token, user });
  } catch { res.status(500).json({ error: 'Erreur connexion.' }); }
});

app.get('/api/auth/me', auth, (req, res) => res.json({ user: req.user }));

// Thèmes & Notes
app.get('/api/themes', (req, res) => {
  const themes = db.prepare('SELECT t.*, (SELECT COUNT(*) FROM notes n WHERE n.theme_id = t.id) AS notes_count FROM themes t ORDER BY t.created_at DESC, t.id DESC').all();
  res.json({ themes });
});

app.post('/api/themes', auth, (req, res) => {
  const { title, key_verse, week_label, meditation } = req.body || {};
  if (!title?.trim() || !key_verse?.trim() || !week_label?.trim() || !meditation?.trim()) {
    return res.status(400).json({ error: 'Tous les champs du thème sont requis.' });
  }
  const r = db.prepare('INSERT INTO themes (title, key_verse, week_label, meditation, author_id, author_name) VALUES (?, ?, ?, ?, ?, ?)').run(title.trim(), key_verse.trim(), week_label.trim(), meditation.trim(), req.user.id, req.user.name);
  res.status(201).json({ theme: db.prepare('SELECT * FROM themes WHERE id = ?').get(Number(r.lastInsertRowid)) });
});

app.delete('/api/themes/:id', auth, (req, res) => {
  const t = db.prepare('SELECT * FROM themes WHERE id = ?').get(Number(req.params.id));
  if (!t) return res.status(404).json({ error: 'Introuvable.' });
  if (req.user.role !== 'admin' && t.author_id !== req.user.id) return res.status(403).json({ error: 'Non autorisé.' });
  db.prepare('DELETE FROM themes WHERE id = ?').run(t.id);
  res.json({ message: 'Thème et notes supprimés.' });
});

app.get('/api/notes', (req, res) => {
  const tid = Number(req.query.themeId);
  const notes = tid ? db.prepare('SELECT * FROM notes WHERE theme_id = ? ORDER BY created_at DESC, id DESC').all(tid) : db.prepare('SELECT * FROM notes ORDER BY created_at DESC').all();
  res.json({ notes });
});

app.post('/api/notes', auth, (req, res) => {
  const { theme_id, content } = req.body || {};
  if (!Number(theme_id) || !content?.trim()) return res.status(400).json({ error: 'Note vide ou thème invalide.' });
  const r = db.prepare('INSERT INTO notes (theme_id, user_id, author_name, content) VALUES (?, ?, ?, ?)').run(Number(theme_id), req.user.id, req.user.name, content.trim());
  res.status(201).json({ note: db.prepare('SELECT * FROM notes WHERE id = ?').get(Number(r.lastInsertRowid)) });
});

app.delete('/api/notes/:id', auth, (req, res) => {
  const n = db.prepare('SELECT * FROM notes WHERE id = ?').get(Number(req.params.id));
  if (!n) return res.status(404).json({ error: 'Introuvable.' });
  if (req.user.role !== 'admin' && n.user_id !== req.user.id) return res.status(403).json({ error: 'Non autorisé.' });
  db.prepare('DELETE FROM notes WHERE id = ?').run(n.id);
  res.json({ message: 'Note supprimée.' });
});

// Prières
app.get('/api/prayers', (req, res) => {
  const prayers = db.prepare('SELECT * FROM prayers ORDER BY created_at DESC, id DESC').all().map(p => ({ ...p, author_name: p.is_anonymous ? 'Membre (Anonyme)' : p.author_name }));
  res.json({ prayers });
});

app.post('/api/prayers', auth, (req, res) => {
  const { title, description, is_anonymous } = req.body || {};
  if (!title?.trim()) return res.status(400).json({ error: 'Sujet requis.' });
  const r = db.prepare('INSERT INTO prayers (title, description, user_id, author_name, is_anonymous) VALUES (?, ?, ?, ?, ?)').run(title.trim(), (description || '').trim(), req.user.id, req.user.name, is_anonymous ? 1 : 0);
  res.status(201).json({ prayer: db.prepare('SELECT * FROM prayers WHERE id = ?').get(Number(r.lastInsertRowid)) });
});

app.patch('/api/prayers/:id/answered', auth, (req, res) => {
  const p = db.prepare('SELECT * FROM prayers WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'Introuvable.' });
  const next = p.is_answered ? 0 : 1;
  db.prepare('UPDATE prayers SET is_answered = ?, answered_at = ? WHERE id = ?').run(next, next ? new Date().toISOString() : null, p.id);
  res.json({ message: next ? 'Gloire à Dieu ! Prière marquée exaucée.' : 'Statut modifié.' });
});

app.delete('/api/prayers/:id', auth, (req, res) => {
  const p = db.prepare('SELECT * FROM prayers WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'Introuvable.' });
  if (req.user.role !== 'admin' && p.user_id !== req.user.id) return res.status(403).json({ error: 'Non autorisé.' });
  db.prepare('DELETE FROM prayers WHERE id = ?').run(p.id);
  res.json({ message: 'Prière supprimée.' });
});

// Séances & Messages
app.get('/api/sessions', (req, res) => {
  res.json({ sessions: db.prepare('SELECT * FROM sessions ORDER BY scheduled_at ASC, id DESC').all() });
});

app.post('/api/sessions', auth, (req, res) => {
  const { title, scheduled_at, meeting_link, description } = req.body || {};
  if (!title?.trim() || !scheduled_at || Number.isNaN(Date.parse(scheduled_at))) {
    return res.status(400).json({ error: 'Titre et date valides requis.' });
  }
  const r = db.prepare('INSERT INTO sessions (title, scheduled_at, meeting_link, description, created_by) VALUES (?, ?, ?, ?, ?)').run(title.trim(), new Date(scheduled_at).toISOString(), (meeting_link || '').trim(), (description || '').trim(), req.user.id);
  res.status(201).json({ session: db.prepare('SELECT * FROM sessions WHERE id = ?').get(Number(r.lastInsertRowid)) });
});

app.delete('/api/sessions/:id', auth, (req, res) => {
  const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'Introuvable.' });
  if (req.user.role !== 'admin' && s.created_by !== req.user.id) return res.status(403).json({ error: 'Non autorisé.' });
  db.prepare('DELETE FROM sessions WHERE id = ?').run(s.id);
  res.json({ message: 'Séance supprimée.' });
});

app.get('/api/sessions/:roomKey/messages', (req, res) => {
  const messages = db.prepare('SELECT * FROM session_messages WHERE room_key = ? ORDER BY created_at ASC, id ASC LIMIT 150').all(String(req.params.roomKey || 'general'));
  res.json({ messages });
});

// Membres
app.get('/api/members', auth, (req, res) => {
  res.json({ members: db.prepare('SELECT id, name, email, phone, role, created_at FROM users ORDER BY role ASC, name ASC').all() });
});

app.post('/api/members', auth, adminOnly, (req, res) => {
  const { name, email, phone, role } = req.body || {};
  if (!name?.trim() || !email?.includes('@')) return res.status(400).json({ error: 'Nom et email requis.' });
  const norm = email.trim().toLowerCase();
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(norm)) return res.status(409).json({ error: 'Email déjà existant.' });
  const hash = bcrypt.hashSync('CielOuvert2026!', 10);
  db.prepare('INSERT INTO users (name, email, password_hash, phone, role) VALUES (?, ?, ?, ?, ?)').run(name.trim(), norm, hash, (phone || '').trim(), role === 'admin' ? 'admin' : 'membre');
  res.status(201).json({ message: 'Membre ajouté.' });
});

app.delete('/api/members/:id', auth, adminOnly, (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: 'Impossible de vous supprimer.' });
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  res.json({ message: 'Membre supprimé.' });
});

// Vision & Règles
app.get('/api/settings/public', (req, res) => {
  const rows = db.prepare("SELECT key, value FROM settings WHERE key IN ('vision','rules')").all();
  const out = { vision: '', rules: '' };
  rows.forEach(r => { out[r.key] = r.value; });
  res.json(out);
});

app.put('/api/settings', auth, adminOnly, (req, res) => {
  const { vision, rules } = req.body || {};
  const up = db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=CURRENT_TIMESTAMP');
  runTx(() => {
    if (typeof vision === 'string') up.run('vision', vision.trim());
    if (typeof rules === 'string') up.run('rules', rules.trim());
  });
  res.json({ message: 'Vision et règles enregistrées.' });
});

// Administration
app.get('/api/admin/stats', (req, res) => {
  res.json({
    stats: {
      themes: db.prepare('SELECT COUNT(*) AS c FROM themes').get().c,
      notes: db.prepare('SELECT COUNT(*) AS c FROM notes').get().c,
      prayers: db.prepare('SELECT COUNT(*) AS c FROM prayers').get().c,
      prayers_answered: db.prepare('SELECT COUNT(*) AS c FROM prayers WHERE is_answered=1').get().c,
      sessions: db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c,
      members: db.prepare('SELECT COUNT(*) AS c FROM users').get().c
    }
  });
});

app.get('/api/admin/export', auth, adminOnly, (req, res) => {
  res.json({
    app: 'CIEL OUVERT',
    exported_at: new Date().toISOString(),
    data: {
      users: db.prepare('SELECT id, name, email, phone, role, created_at FROM users').all(),
      themes: db.prepare('SELECT * FROM themes').all(),
      notes: db.prepare('SELECT * FROM notes').all(),
      prayers: db.prepare('SELECT * FROM prayers').all(),
      sessions: db.prepare('SELECT * FROM sessions').all(),
      session_messages: db.prepare('SELECT * FROM session_messages').all(),
      settings: db.prepare('SELECT * FROM settings').all()
    }
  });
});

app.post('/api/admin/import', auth, adminOnly, (req, res) => {
  const data = req.body?.data || req.body || {};
  const defHash = bcrypt.hashSync('CielOuvert2026!', 10);
  runTx(() => {
    (data.users || []).forEach(u => u.email && db.prepare('INSERT OR IGNORE INTO users (id, name, email, password_hash, phone, role) VALUES (?,?,?,?,?,?)').run(u.id || null, u.name || 'Membre', u.email, defHash, u.phone || '', u.role === 'admin' ? 'admin' : 'membre'));
    (data.themes || []).forEach(t => t.title && db.prepare('INSERT OR REPLACE INTO themes (id, title, key_verse, week_label, meditation, author_id, author_name, created_at) VALUES (?,?,?,?,?,?,?,?)').run(t.id || null, t.title, t.key_verse || '', t.week_label || '', t.meditation || '', t.author_id || req.user.id, t.author_name || req.user.name, t.created_at || new Date().toISOString()));
    (data.notes || []).forEach(n => n.theme_id && db.prepare('INSERT OR REPLACE INTO notes (id, theme_id, user_id, author_name, content, created_at) VALUES (?,?,?,?,?,?)').run(n.id || null, n.theme_id, n.user_id || req.user.id, n.author_name || req.user.name, n.content || '', n.created_at || new Date().toISOString()));
    (data.prayers || []).forEach(p => p.title && db.prepare('INSERT OR REPLACE INTO prayers (id, title, description, user_id, author_name, is_anonymous, is_answered, answered_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(p.id || null, p.title, p.description || '', p.user_id || req.user.id, p.author_name || req.user.name, p.is_anonymous ? 1 : 0, p.is_answered ? 1 : 0, p.answered_at || null, p.created_at || new Date().toISOString()));
    (data.sessions || []).forEach(s => s.title && db.prepare('INSERT OR REPLACE INTO sessions (id, title, scheduled_at, meeting_link, description, created_by, created_at) VALUES (?,?,?,?,?,?,?)').run(s.id || null, s.title, s.scheduled_at, s.meeting_link || '', s.description || '', s.created_by || req.user.id, s.created_at || new Date().toISOString()));
    (data.settings || []).forEach(st => st.key && db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)').run(st.key, st.value || ''));
  });
  res.json({ message: 'Import JSON réussi.' });
});

app.post('/api/admin/reset', auth, adminOnly, (req, res) => {
  runTx(() => {
    db.prepare('DELETE FROM session_messages').run();
    db.prepare('DELETE FROM notes').run();
    db.prepare('DELETE FROM themes').run();
    db.prepare('DELETE FROM prayers').run();
    db.prepare('DELETE FROM sessions').run();
    db.prepare('DELETE FROM users WHERE id != ?').run(req.user.id);
  });
  res.json({ message: 'Données réinitialisées.' });
});

// ==================== SOCKET.IO (CHAT + SIGNALISATION WEBRTC) ====================
const io = new Server(server, { cors: { origin: '*' } });
const rooms = new Map();
const getParticipants = rk => rooms.has(rk) ? Array.from(rooms.get(rk).values()) : [];

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (token) {
    try {
      const dec = jwt.verify(token, JWT_SECRET);
      socket.user = db.prepare('SELECT id, name, role FROM users WHERE id = ?').get(dec.id);
    } catch {}
  }
  next();
});

function leaveRoom(socket) {
  const rk = socket.currentRoom;
  if (!rk) return;
  socket.leave(rk);
  const rm = rooms.get(rk);
  if (rm) {
    rm.delete(socket.id);
    if (rm.size === 0) rooms.delete(rk);
    else io.to(rk).emit('room-participants', { roomKey: rk, participants: getParticipants(rk) });
  }
  socket.to(rk).emit('user-left', { socketId: socket.id });
  socket.currentRoom = null;
}

io.on('connection', socket => {
  socket.on('join-room', ({ roomKey, userName, mediaEnabled }) => {
    const rk = String(roomKey || 'general').trim() || 'general';
    if (socket.currentRoom && socket.currentRoom !== rk) leaveRoom(socket);
    socket.join(rk);
    socket.currentRoom = rk;
    if (!rooms.has(rk)) rooms.set(rk, new Map());
    const existing = getParticipants(rk).filter(p => p.socketId !== socket.id);
    rooms.get(rk).set(socket.id, { socketId: socket.id, name: socket.user?.name || userName || 'Invité', mediaEnabled: !!mediaEnabled });
    socket.emit('room-joined', { roomKey: rk, participants: existing });
    io.to(rk).emit('room-participants', { roomKey: rk, participants: getParticipants(rk) });
  });

  socket.on('media-state', ({ mediaEnabled }) => {
    const rk = socket.currentRoom;
    const p = rk && rooms.get(rk)?.get(socket.id);
    if (p) {
      p.mediaEnabled = !!mediaEnabled;
      io.to(rk).emit('room-participants', { roomKey: rk, participants: getParticipants(rk) });
    }
  });

  socket.on('webrtc-offer', ({ targetSocketId, sdp }) => {
    const sender = socket.currentRoom && rooms.get(socket.currentRoom)?.get(socket.id);
    io.to(targetSocketId).emit('webrtc-offer', { fromSocketId: socket.id, fromName: sender?.name || 'Membre', sdp });
  });
  socket.on('webrtc-answer', ({ targetSocketId, sdp }) => io.to(targetSocketId).emit('webrtc-answer', { fromSocketId: socket.id, sdp }));
  socket.on('webrtc-ice-candidate', ({ targetSocketId, candidate }) => io.to(targetSocketId).emit('webrtc-ice-candidate', { fromSocketId: socket.id, candidate }));

  socket.on('chat-message', ({ roomKey, message, senderName }) => {
    const rk = String(roomKey || socket.currentRoom || 'general').trim();
    const txt = String(message || '').trim();
    if (!txt) return;
    const author = socket.user?.name || senderName || 'Invité';
    const sid = /^\d+$/.test(rk) && db.prepare('SELECT id FROM sessions WHERE id=?').get(Number(rk)) ? Number(rk) : null;
    const r = db.prepare('INSERT INTO session_messages (session_id, room_key, user_id, sender_name, message) VALUES (?,?,?,?,?)').run(sid, rk, socket.user?.id || null, author, txt);
    io.to(rk).emit('chat-message', db.prepare('SELECT * FROM session_messages WHERE id=?').get(Number(r.lastInsertRowid)));
  });

  socket.on('disconnect', () => leaveRoom(socket));
});

// ==================== PAGE PRINCIPALE ====================
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

server.listen(PORT, () => console.log(`🕊️ CIEL OUVERT en ligne sur le port ${PORT}`));
