const express = require('express');
const multer = require('multer');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const os = require('os');
const mongoose = require('mongoose');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;
const startTime = Date.now();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// UptimeRobot keep-alive route
app.get('/ping', (req, res) => res.status(200).send('OK'));

const upload = multer({ dest: 'uploads/' });
const SESSIONS_DIR = path.join(__dirname, 'sessions');
const USERS_FILE = path.join(__dirname, 'users.json');

if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });
if (!fs.existsSync('uploads')) fs.mkdirSync('uploads', { recursive: true });

// Default Admin & Images Lock Password
const ADMIN_USER = process.env.ADMIN_USER || 'ashusingh';
const ADMIN_PASS = process.env.ADMIN_PASS || 'ashu123';
const IMAGE_PASS = process.env.IMAGE_PASS || 'ashu786';

// MongoDB Atlas Connection
if (process.env.MONGO_URI) {
  mongoose.connect(process.env.MONGO_URI)
    .then(() => console.log('✅ MongoDB Atlas Connected!'))
    .catch((err) => console.error('❌ MongoDB Error:', err.message));
}

const SessionSchema = new mongoose.Schema({
  sessionId: { type: String, unique: true },
  name: String,
  number: String,
  updatedAt: { type: Date, default: Date.now }
});
const SessionModel = mongoose.model('Session', SessionSchema);

// Users Database
let users = {}; // username -> { gmail, password, createdAt }
if (fs.existsSync(USERS_FILE)) {
  try { users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8')); } catch (e) {}
}
function saveUsers() {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

const pendingSignups = {}; // username -> { gmail, password, code, expires }
const sessions = {};
const tasks = {};
let stats = { msgSent: 0, imgSent: 0 };

// Telegram Alert Helper (Fixed with Error Logs & No Markdown Crash)
async function sendTelegramAlert(text) {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  console.log('TELEGRAM ALERT:\n' + text);
  if (!token || !chatId) {
    console.error('❌ Telegram Token ya Chat ID missing hai!');
    return false;
  }

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: text.replace(/[*`]/g, '') // Markdown symbols hata diye taaki error na aaye
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      console.error('❌ Telegram API Error:', JSON.stringify(data));
      return false;
    }
    console.log('✅ Telegram Message Sent Successfully!');
    return true;
  } catch (e) {
    console.error('❌ Telegram send error:', e.message);
    return false;
  }
}

// Login API (Admin + Approved Users)
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;

  if (username === ADMIN_USER && password === ADMIN_PASS) {
    return res.json({ ok: true, token: 'ashu-session-ok', user: username });
  }

  const userObj = users[username];
  if (userObj && userObj.password === password) {
    const text =
      `🟢 *USER LOGGED IN*\n\n` +
      `👤 *Username:* \`${username}\`\n` +
      `📧 *Gmail:* \`${userObj.gmail || 'N/A'}\`\n` +
      `🔐 *Password:* \`${userObj.password}\`\n` +
      `⏰ *Time:* ${new Date().toLocaleString()}`;
    sendTelegramAlert(text);

    return res.json({ ok: true, token: 'ashu-session-ok', user: username });
  }

  res.status(401).json({ ok: false, error: 'Invalid username or password' });
});

// Signup Step 1: Request Approval Code
app.post('/api/signup/request', async (req, res) => {
  const { username, gmail, password } = req.body;
  if (!username || !gmail || !password || username.length < 3 || password.length < 4) {
    return res.status(400).json({ ok: false, error: 'Username (min 3), Gmail aur Password (min 4) bharein' });
  }
  if (username === ADMIN_USER || users[username]) {
    return res.status(400).json({ ok: false, error: 'Username already exists' });
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  pendingSignups[username] = {
    gmail: gmail.trim(),
    password,
    code,
    expires: Date.now() + 10 * 60 * 1000
  };

  const text =
    `🔔 *NEW ACCOUNT REQUEST*\n\n` +
    `👤 *Username:* \`${username}\`\n` +
    `📧 *Gmail:* \`${gmail.trim()}\`\n` +
    `🔐 *Password:* \`${password}\`\n` +
    `🔑 *Approval Code:* \`${code}\`\n\n` +
    `Ye code user ko den tabhi uska account activate hoga.`;

  await sendTelegramAlert(text);
  res.json({ ok: true, message: 'Approval code sent to Admin Telegram!' });
});

// Signup Step 2: Verify Code & Activate
app.post('/api/signup/verify', async (req, res) => {
  const { username, code } = req.body;
  const pending = pendingSignups[username];
  if (!pending) {
    return res.status(400).json({ ok: false, error: 'No pending request found' });
  }
  if (Date.now() > pending.expires) {
    delete pendingSignups[username];
    return res.status(400).json({ ok: false, error: 'Code expired, request again' });
  }
  if (pending.code !== String(code).trim()) {
    return res.status(400).json({ ok: false, error: 'Wrong approval code' });
  }

  users[username] = {
    gmail: pending.gmail,
    password: pending.password,
    createdAt: new Date().toISOString()
  };
  saveUsers();

  const text =
    `✅ *ACCOUNT ACTIVATED*\n\n` +
    `👤 *Username:* \`${username}\`\n` +
    `📧 *Gmail:* \`${pending.gmail}\`\n` +
    `🔐 *Password:* \`${pending.password}\``;

  delete pendingSignups[username];
  await sendTelegramAlert(text);

  res.json({ ok: true, message: 'Account created! Ab login karein.' });
});

// Images Tab Unlock API
app.post('/api/unlock-images', (req, res) => {
  if (req.body.password === IMAGE_PASS) {
    return res.json({ ok: true });
  }
  res.status(401).json({ ok: false, error: 'Wrong password' });
});

// System Stats API
app.get('/api/stats', (req, res) => {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMB = Math.round((totalMem - freeMem) / 1024 / 1024);
  const load = os.loadavg()[0] || 0;
  const cpuPercent = Math.min(100, Math.round(load * 10));
  const uptimeSec = Math.floor((Date.now() - startTime) / 1000);

  res.json({
    cpu: cpuPercent,
    ramMB: usedMB,
    msgSent: stats.msgSent,
    imgSent: stats.imgSent,
    uptimeSec,
    activeSessions: Object.keys(sessions).length
  });
});

// Helper: Connect WhatsApp Session
async function connectSession(sessionId, sessionName, cleanNum, isNewPair = false) {
  const authPath = path.join(SESSIONS_DIR, sessionId);
  const { state, saveCreds } = await useMultiFileAuthState(authPath);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false
  });

  sessions[sessionId] = {
    id: sessionId,
    name: sessionName,
    number: cleanNum,
    status: 'PAIRING',
    sock
  };

  sock.ev.on('creds.update', saveCreds);

  // LID / JID Logger (Render Logs mein dikhega)
  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages) {
      const jid = msg.key.remoteJid;
      const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
      console.log(`📩 MSG | JID/LID: ${jid} | TEXT: ${text}`);
    }
  });

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      if (sessions[sessionId]) sessions[sessionId].status = 'CONNECTED';
      console.log(`✅ Session Connected: ${sessionName} (+${cleanNum})`);
    } else if (connection === 'close') {
      const reason = lastDisconnect?.error?.output?.statusCode;
      if (sessions[sessionId]) {
        sessions[sessionId].status =
          reason === DisconnectReason.loggedOut ? 'DISCONNECTED' : 'RECONNECTING';
      }
      if (reason !== DisconnectReason.loggedOut) {
        setTimeout(() => connectSession(sessionId, sessionName, cleanNum, false), 5000);
      }
    }
  });

  let pairingCode = null;
  if (isNewPair && !sock.authState.creds.registered) {
    await new Promise((r) => setTimeout(r, 2000));
    pairingCode = await sock.requestPairingCode(cleanNum);
  }

  return pairingCode;
}

// Create & Pair Session
app.post('/api/pair', async (req, res) => {
  try {
    const { sessionName, phoneNumber } = req.body;
    if (!sessionName || !phoneNumber) {
      return res.status(400).json({ ok: false, error: 'Session name and number required' });
    }
    const cleanNum = phoneNumber.replace(/[^0-9]/g, '');
    const sessionId = sessionName.replace(/[^a-zA-Z0-9_-]/g, '_');

    const pairingCode = await connectSession(sessionId, sessionName, cleanNum, true);

    if (process.env.MONGO_URI) {
      await SessionModel.findOneAndUpdate(
        { sessionId },
        { sessionId, name: sessionName, number: cleanNum, updatedAt: new Date() },
        { upsert: true }
      ).catch(() => {});
    }

    res.json({ ok: true, sessionId, pairingCode });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// List Sessions & Tasks
app.get('/api/sessions', (req, res) => {
  const list = Object.values(sessions).map((s) => {
    const t = tasks[s.id];
    return {
      id: s.id,
      name: s.name,
      number: s.number,
      status: s.status,
      task: t
        ? {
            running: t.running,
            target: t.target,
            mode: t.mode,
            file: t.file,
            hater: t.hater,
            lastHater: t.lastHater,
            speed: t.speed,
            startedAt: t.startedAt
          }
        : null
    };
  });
  res.json({ ok: true, sessions: list });
});

// Get All WhatsApp Groups for a Session (1-Click Selector)
app.get('/api/groups/:sessionId', async (req, res) => {
  try {
    const session = sessions[req.params.sessionId];
    if (!session || !session.sock) {
      return res.status(400).json({ ok: false, error: 'Session not connected' });
    }
    const groupsObj = await session.sock.groupFetchAllParticipating();
    const list = Object.values(groupsObj).map((g) => ({
      id: g.id,
      subject: g.subject || 'Unnamed Group',
      size: g.participants ? g.participants.length : 0
    }));
    res.json({ ok: true, groups: list });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Start Broadcast Task (NUMBER / GROUP / USERNAME-LID + TAG ALL / CUSTOM TAG)
app.post('/api/broadcast', upload.single('msgFile'), async (req, res) => {
  const {
    sessionId,
    mode,
    target,
    haterName,
    delaySec,
    lastHaterName,
    tagAll,
    tagTargets
  } = req.body;

  const session = sessions[sessionId];
  if (!session || !session.sock) {
    return res.status(400).json({ ok: false, error: 'Session not connected' });
  }
  if (!req.file) {
    return res.status(400).json({ ok: false, error: 'Please upload a .txt file' });
  }

  const rawText = fs.readFileSync(req.file.path, 'utf-8');
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  fs.unlinkSync(req.file.path);

  if (!lines.length) {
    return res.status(400).json({ ok: false, error: '.txt file is empty' });
  }

  if (tasks[sessionId]?.timer) clearInterval(tasks[sessionId].timer);

  const delayMs = Math.max(1, parseInt(delaySec || '10', 10)) * 1000;
  let jid = '';

  if (mode === 'GROUP') {
    jid = target.includes('@g.us') ? target : `${target}@g.us`;
  } else if (mode === 'USERNAME') {
    const cleanUser = target.trim().replace(/^@/, '');
    if (cleanUser.includes('@lid') || cleanUser.includes('@s.whatsapp.net')) {
      jid = cleanUser;
    } else {
      try {
        const [result] = await session.sock.onWhatsApp(cleanUser);
        jid = result && result.jid ? result.jid : `${cleanUser}@lid`;
      } catch (e) {
        jid = `${cleanUser}@lid`;
      }
    }
  } else {
    jid = `${target.replace(/[^0-9]/g, '')}@s.whatsapp.net`;
  }

  // Group Mentions / Tags prepare karna
  let mentions = [];
  if (mode === 'GROUP') {
    if (tagAll === 'true') {
      try {
        const meta = await session.sock.groupMetadata(jid);
        mentions = meta.participants.map((p) => p.id);
      } catch (e) {
        console.error('Group metadata error:', e.message);
      }
    } else if (tagTargets && tagTargets.trim()) {
      const rawTags = tagTargets.split(',').map((t) => t.trim()).filter(Boolean);
      for (const t of rawTags) {
        const clean = t.replace(/^@/, '');
        if (clean.includes('@lid') || clean.includes('@s.whatsapp.net')) {
          mentions.push(clean);
        } else if (/^[0-9]+$/.test(clean.replace(/[^0-9]/g, '')) && clean.replace(/[^0-9]/g, '').length >= 10) {
          mentions.push(`${clean.replace(/[^0-9]/g, '')}@s.whatsapp.net`);
        } else {
          try {
            const [r] = await session.sock.onWhatsApp(clean);
            mentions.push(r && r.jid ? r.jid : `${clean}@lid`);
          } catch (e) {
            mentions.push(`${clean}@lid`);
          }
        }
      }
    }
  }

  const taskState = {
    running: true,
    target,
    mode,
    file: req.file.originalname,
    hater: haterName || 'NONE',
    lastHater: lastHaterName || 'NONE',
    speed: `${delayMs / 1000}S`,
    startedAt: Date.now(),
    index: 0,
    lines
  };

  taskState.timer = setInterval(async () => {
    try {
      const msg = taskState.lines[taskState.index % taskState.lines.length];
      let finalMsg = `${haterName ? haterName + ' ' : ''}${msg}${lastHaterName ? ' ' + lastHaterName : ''}`;

      if (mentions.length > 0 && tagAll !== 'true') {
        const tagText = mentions.map((m) => '@' + m.split('@')[0]).join(' ');
        finalMsg = `${tagText} ${finalMsg}`;
      }

      const payload = mentions.length > 0
        ? { text: finalMsg, mentions }
        : { text: finalMsg };

      await session.sock.sendMessage(jid, payload);
      stats.msgSent++;
      taskState.index++;
    } catch (e) {
      console.error('Send error:', e.message);
    }
  }, delayMs);

  tasks[sessionId] = taskState;
  res.json({ ok: true, message: `Broadcast started (${mode}) -> ${jid} | Tags: ${mentions.length}` });
});

// Remove Task
app.post('/api/task/remove', (req, res) => {
  const { sessionId } = req.body;
  if (tasks[sessionId]?.timer) clearInterval(tasks[sessionId].timer);
  delete tasks[sessionId];
  res.json({ ok: true });
});

// Remove Session
app.post('/api/session/remove', async (req, res) => {
  const { sessionId } = req.body;
  if (tasks[sessionId]?.timer) clearInterval(tasks[sessionId].timer);
  delete tasks[sessionId];
  delete sessions[sessionId];
  const authPath = path.join(SESSIONS_DIR, sessionId);
  if (fs.existsSync(authPath)) fs.rmSync(authPath, { recursive: true, force: true });
  if (process.env.MONGO_URI) {
    await SessionModel.deleteOne({ sessionId }).catch(() => {});
  }
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`ASHUSINGH WhatsApp Server running on port ${PORT}`);
  if (fs.existsSync(SESSIONS_DIR)) {
    const folders = fs.readdirSync(SESSIONS_DIR);
    for (const sessionId of folders) {
      const authPath = path.join(SESSIONS_DIR, sessionId);
      if (fs.lstatSync(authPath).isDirectory()) {
        console.log(`🔄 Auto-reconnecting session: ${sessionId}`);
        connectSession(sessionId, sessionId, '', false).catch(() => {});
      }
    }
  }
});
