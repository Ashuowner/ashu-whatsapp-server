const express = require('express');
const multer = require('multer');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const os = require('os');
const mongoose = require('mongoose');
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  initAuthCreds,
  BufferJSON,
  proto
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;
const startTime = Date.now();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// UptimeRobot keep-alive route
app.get('/ping', (req, res) => res.status(200).send('OK'));

const upload = multer({ dest: 'uploads/' });
const USERS_FILE = path.join(__dirname, 'users.json');

if (!fs.existsSync('uploads')) fs.mkdirSync('uploads', { recursive: true });

// Default Admin & Images Lock Password
const ADMIN_USER = process.env.ADMIN_USER || 'ashusingh';
const ADMIN_PASS = process.env.ADMIN_PASS || 'ashu123';
const IMAGE_PASS = process.env.IMAGE_PASS || 'ashu811558';

// MongoDB Schemas
const SessionSchema = new mongoose.Schema({
  sessionId: { type: String, unique: true },
  name: String,
  number: String,
  updatedAt: { type: Date, default: Date.now }
});
const SessionModel = mongoose.model('Session', SessionSchema);

const AuthSchema = new mongoose.Schema({
  key: { type: String, unique: true }, // format: sessionId:creds or sessionId:type-id
  value: String
});
const AuthModel = mongoose.model('WaAuth', AuthSchema);

// Custom MongoDB Auth State for Baileys (No Logout on Restart!)
async function useMongoDBAuthState(sessionId) {
  const writeData = async (data, key) => {
    const dbKey = `${sessionId}:${key}`;
    const value = JSON.stringify(data, BufferJSON.replacer);
    await AuthModel.findOneAndUpdate(
      { key: dbKey },
      { key: dbKey, value },
      { upsert: true }
    );
  };

  const readData = async (key) => {
    const dbKey = `${sessionId}:${key}`;
    const doc = await AuthModel.findOne({ key: dbKey }).lean();
    if (!doc || !doc.value) return null;
    return JSON.parse(doc.value, BufferJSON.reviver);
  };

  const removeData = async (key) => {
    const dbKey = `${sessionId}:${key}`;
    await AuthModel.deleteOne({ key: dbKey });
  };

  const creds = (await readData('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await readData(`${type}-${id}`);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const jobs = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              jobs.push(value ? writeData(value, key) : removeData(key));
            }
          }
          await Promise.all(jobs);
        }
      }
    },
    saveCreds: async () => {
      await writeData(creds, 'creds');
    }
  };
}

// Users Database
let users = {};
if (fs.existsSync(USERS_FILE)) {
  try { users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8')); } catch (e) {}
}
function saveUsers() {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

const pendingSignups = {};
const sessions = {};
const tasks = {}; // tasks[sessionId][taskType] -> supports multiple tasks at once!
let stats = { msgSent: 0, imgSent: 0 };

// Helper: Har task type ko alag slot mein chalane ke liye (Parallel Tasks)
function setSessionTask(sessionId, taskType, taskState) {
  if (!tasks[sessionId]) tasks[sessionId] = {};
  if (tasks[sessionId][taskType]?.timer) {
    clearInterval(tasks[sessionId][taskType].timer);
  }
  tasks[sessionId][taskType] = taskState;
}

// Helper: Text lines from uploaded .txt file OR manual text input
function getLinesFromInput(file, manualText) {
  let lines = [];
  if (file && file.path && fs.existsSync(file.path)) {
    const raw = fs.readFileSync(file.path, 'utf-8');
    lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    fs.unlinkSync(file.path);
  }
  if (manualText && manualText.trim()) {
    const manualLines = manualText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    lines = lines.concat(manualLines);
  }
  return lines;
}

// Helper: Format JID
async function resolveJid(sock, mode, target) {
  if (mode === 'GROUP') {
    return target.includes('@g.us') ? target : `${target}@g.us`;
  }
  if (mode === 'USERNAME') {
    const cleanUser = target.trim().replace(/^@/, '');
    if (cleanUser.includes('@lid') || cleanUser.includes('@s.whatsapp.net')) {
      return cleanUser;
    }
    try {
      const [result] = await sock.onWhatsApp(cleanUser);
      return result && result.jid ? result.jid : `${cleanUser}@lid`;
    } catch (e) {
      return `${cleanUser}@lid`;
    }
  }
  return `${target.replace(/[^0-9]/g, '')}@s.whatsapp.net`;
}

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
        text: text.replace(/[*`]/g, '')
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

// Login API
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

// Signup Step 1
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

// Signup Step 2
app.post('/api/signup/verify', async (req, res) => {
  const { username, code } = req.body;
  const pending = pendingSignups[username];
  if (!pending) return res.status(400).json({ ok: false, error: 'No pending request found' });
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

// Connect WhatsApp Session using MongoDB Auth State
async function connectSession(sessionId, sessionName, cleanNum, isNewPair = false) {
  const { state, saveCreds } = await useMongoDBAuthState(sessionId);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false
  });

  sessions[sessionId] = { id: sessionId, name: sessionName, number: cleanNum, status: 'PAIRING', sock };
  sock.ev.on('creds.update', saveCreds);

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

// List Sessions & ALL Running Parallel Tasks
app.get('/api/sessions', (req, res) => {
  const list = Object.values(sessions).map((s) => {
    const userTasks = tasks[s.id] || {};
    const activeTasks = Object.entries(userTasks).map(([type, t]) => ({
      type,
      running: t.running,
      target: t.target,
      mode: t.mode,
      file: t.file,
      hater: t.hater,
      lastHater: t.lastHater,
      speed: t.speed,
      startedAt: t.startedAt
    }));
    return {
      id: s.id,
      name: s.name,
      number: s.number,
      status: s.status,
      tasks: activeTasks
    };
  });
  res.json({ ok: true, sessions: list });
});

// Get All WhatsApp Groups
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

// 1. Broadcast Text Task (1-Sec Overlap Safe + Auto-Reconnect Live Socket + Infinite Loop)
app.post('/api/broadcast', upload.single('msgFile'), async (req, res) => {
  const { sessionId, mode, target, haterName, delaySec, lastHaterName, tagAll, tagTargets, manualText } = req.body;
  const session = sessions[sessionId];
  if (!session || !session.sock) return res.status(400).json({ ok: false, error: 'Session not connected' });

  const lines = getLinesFromInput(req.file, manualText);
  if (!lines.length) return res.status(400).json({ ok: false, error: 'Please upload a .txt file or type text' });

  const delayMs = Math.max(1, parseInt(delaySec || '10', 10)) * 1000;
  const jid = await resolveJid(session.sock, mode, target);

  let mentions = [];
  if (mode === 'GROUP') {
    if (tagAll === 'true') {
      try {
        const meta = await session.sock.groupMetadata(jid);
        mentions = meta.participants.map((p) => p.id);
      } catch (e) {}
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
    file: req.file ? req.file.originalname : 'MANUAL TEXT',
    hater: haterName || 'NONE',
    lastHater: lastHaterName || 'NONE',
    speed: `${delayMs / 1000}S`,
    startedAt: Date.now(),
    index: 0,
    lines
  };

  let isSendingBc = false;
  taskState.timer = setInterval(async () => {
    if (isSendingBc) return;
    const activeSession = sessions[sessionId];
    if (!activeSession || !activeSession.sock || activeSession.status !== 'CONNECTED') return;

    isSendingBc = true;
    try {
      if (!taskState.lines || !taskState.lines.length) return;
      if (taskState.index >= taskState.lines.length) {
        taskState.index = 0;
      }
      const msg = taskState.lines[taskState.index];
      let finalMsg = `${haterName ? haterName + ' ' : ''}${msg}${lastHaterName ? ' ' + lastHaterName : ''}`;
      if (mentions.length > 0 && tagAll !== 'true') {
        const tagText = mentions.map((m) => '@' + m.split('@')[0]).join(' ');
        finalMsg = `${tagText} ${finalMsg}`;
      }
      const payload = mentions.length > 0 ? { text: finalMsg, mentions } : { text: finalMsg };
      await activeSession.sock.sendMessage(jid, payload);
      stats.msgSent++;
      taskState.index++;
    } catch (e) {
      console.error('❌ Broadcast send error:', e.message);
      if (!String(e.message || '').includes('Connection Closed')) {
        taskState.index = (taskState.index + 1) % taskState.lines.length;
      }
    } finally {
      isSendingBc = false;
    }
  }, delayMs);

  setSessionTask(sessionId, 'broadcast', taskState);
  res.json({ ok: true, message: `Broadcast started (${lines.length} lines infinite loop) -> ${jid}` });
});

// 2. Photo/Image Broadcast (Overlap Safe + Live Socket + Infinite Loop)
app.post('/api/images/send', upload.fields([{ name: 'photos', maxCount: 20 }, { name: 'captionFile', maxCount: 1 }]), async (req, res) => {
  const { sessionId, mode, target, delaySec, manualCaption } = req.body;
  const session = sessions[sessionId];
  if (!session || !session.sock) return res.status(400).json({ ok: false, error: 'Session not connected' });

  const photoFiles = req.files?.photos || [];
  if (!photoFiles.length) return res.status(400).json({ ok: false, error: 'Please select at least 1 photo' });

  const imageBuffers = photoFiles.map((f) => {
    const buf = fs.readFileSync(f.path);
    fs.unlinkSync(f.path);
    return buf;
  });

  const captionFile = req.files?.captionFile ? req.files.captionFile[0] : null;
  const captions = getLinesFromInput(captionFile, manualCaption);

  const delayMs = Math.max(1, parseInt(delaySec || '10', 10)) * 1000;
  const jid = await resolveJid(session.sock, mode, target);

  const taskState = {
    running: true,
    target,
    mode: 'PHOTO_LOOP',
    file: `${imageBuffers.length} Photos`,
    hater: 'NONE',
    lastHater: 'NONE',
    speed: `${delayMs / 1000}S`,
    startedAt: Date.now(),
    index: 0
  };

  let isSendingImg = false;
  taskState.timer = setInterval(async () => {
    if (isSendingImg) return;
    const activeSession = sessions[sessionId];
    if (!activeSession || !activeSession.sock || activeSession.status !== 'CONNECTED') return;

    isSendingImg = true;
    try {
      if (taskState.index >= imageBuffers.length) taskState.index = 0;
      const imgBuffer = imageBuffers[taskState.index];
      const caption = captions.length ? captions[taskState.index % captions.length] : '';
      await activeSession.sock.sendMessage(jid, { image: imgBuffer, caption });
      stats.imgSent++;
      taskState.index++;
    } catch (e) {
      console.error('❌ Image send error:', e.message);
      if (!String(e.message || '').includes('Connection Closed')) {
        taskState.index = (taskState.index + 1) % imageBuffers.length;
      }
    } finally {
      isSendingImg = false;
    }
  }, delayMs);

  setSessionTask(sessionId, 'photo', taskState);
  res.json({ ok: true, message: `Photo loop started (${imageBuffers.length} photos) -> ${jid}` });
});

// 3. Group Icon / DP Changer (Overlap Safe + Live Socket + Infinite Loop)
app.post('/api/group/icon', upload.array('photos', 20), async (req, res) => {
  const { sessionId, groupId, delaySec } = req.body;
  const session = sessions[sessionId];
  if (!session || !session.sock) return res.status(400).json({ ok: false, error: 'Session not connected' });
  if (!req.files || !req.files.length) return res.status(400).json({ ok: false, error: 'Select at least 1 photo' });

  const imageBuffers = req.files.map((f) => {
    const buf = fs.readFileSync(f.path);
    fs.unlinkSync(f.path);
    return buf;
  });

  const delayMs = Math.max(2, parseInt(delaySec || '10', 10)) * 1000;
  const jid = groupId.includes('@g.us') ? groupId : `${groupId}@g.us`;

  const taskState = {
    running: true,
    target: jid,
    mode: 'GROUP_ICON',
    file: `${imageBuffers.length} Icons`,
    hater: 'NONE',
    lastHater: 'NONE',
    speed: `${delayMs / 1000}S`,
    startedAt: Date.now(),
    index: 0
  };

  let isSendingIcon = false;
  taskState.timer = setInterval(async () => {
    if (isSendingIcon) return;
    const activeSession = sessions[sessionId];
    if (!activeSession || !activeSession.sock || activeSession.status !== 'CONNECTED') return;

    isSendingIcon = true;
    try {
      if (taskState.index >= imageBuffers.length) taskState.index = 0;
      const imgBuffer = imageBuffers[taskState.index];
      await activeSession.sock.updateProfilePicture(jid, imgBuffer);
      console.log(`✅ Group DP [${taskState.index + 1}/${imageBuffers.length}] updated`);
      taskState.index++;
    } catch (e) {
      console.error('❌ Group icon error:', e.message);
      if (!String(e.message || '').includes('Connection Closed')) {
        taskState.index = (taskState.index + 1) % imageBuffers.length;
      }
    } finally {
      isSendingIcon = false;
    }
  }, delayMs);

  setSessionTask(sessionId, 'icon', taskState);
  res.json({ ok: true, message: `Group DP loop started (${imageBuffers.length} photos)` });
});

// 4. Group Name Changer (Overlap Safe + Live Socket + Infinite Loop)
app.post('/api/group/name', upload.single('nameFile'), async (req, res) => {
  const { sessionId, groupId, delaySec, manualNames } = req.body;
  const session = sessions[sessionId];
  if (!session || !session.sock) return res.status(400).json({ ok: false, error: 'Session not connected' });

  const lines = getLinesFromInput(req.file, manualNames);
  if (!lines.length) return res.status(400).json({ ok: false, error: 'Upload a .txt file or type group names' });

  const delayMs = Math.max(2, parseInt(delaySec || '10', 10)) * 1000;
  const jid = groupId.includes('@g.us') ? groupId : `${groupId}@g.us`;

  const taskState = {
    running: true,
    target: jid,
    mode: 'GROUP_NAME',
    file: `${lines.length} Names`,
    hater: 'NONE',
    lastHater: 'NONE',
    speed: `${delayMs / 1000}S`,
    startedAt: Date.now(),
    index: 0,
    lines
  };

  let isSendingName = false;
  taskState.timer = setInterval(async () => {
    if (isSendingName) return;
    const activeSession = sessions[sessionId];
    if (!activeSession || !activeSession.sock || activeSession.status !== 'CONNECTED') return;

    isSendingName = true;
    try {
      if (!taskState.lines || !taskState.lines.length) return;
      if (taskState.index >= taskState.lines.length) {
        taskState.index = 0;
      }
      const newName = taskState.lines[taskState.index];
      await activeSession.sock.groupUpdateSubject(jid, newName);
      console.log(`✅ Group Name [${taskState.index + 1}/${taskState.lines.length}] updated`);
      taskState.index++;
    } catch (e) {
      console.error('❌ Group name error:', e.message);
      if (!String(e.message || '').includes('Connection Closed')) {
        taskState.index = (taskState.index + 1) % taskState.lines.length;
      }
    } finally {
      isSendingName = false;
    }
  }, delayMs);

  setSessionTask(sessionId, 'name', taskState);
  res.json({ ok: true, message: `Group Name loop started (${lines.length} names)` });
});

// 5. Group Description Changer (Overlap Safe + Live Socket + Infinite Loop)
app.post('/api/group/description', upload.single('descFile'), async (req, res) => {
  const { sessionId, groupId, delaySec, manualDesc } = req.body;
  const session = sessions[sessionId];
  if (!session || !session.sock) return res.status(400).json({ ok: false, error: 'Session not connected' });

  const lines = getLinesFromInput(req.file, manualDesc);
  if (!lines.length) return res.status(400).json({ ok: false, error: 'Upload a .txt file or type descriptions' });

  const delayMs = Math.max(2, parseInt(delaySec || '10', 10)) * 1000;
  const jid = groupId.includes('@g.us') ? groupId : `${groupId}@g.us`;

  const taskState = {
    running: true,
    target: jid,
    mode: 'GROUP_DESC',
    file: `${lines.length} Descriptions`,
    hater: 'NONE',
    lastHater: 'NONE',
    speed: `${delayMs / 1000}S`,
    startedAt: Date.now(),
    index: 0,
    lines
  };

  let isSendingDesc = false;
  taskState.timer = setInterval(async () => {
    if (isSendingDesc) return;
    const activeSession = sessions[sessionId];
    if (!activeSession || !activeSession.sock || activeSession.status !== 'CONNECTED') return;

    isSendingDesc = true;
    try {
      if (!taskState.lines || !taskState.lines.length) return;
      if (taskState.index >= taskState.lines.length) {
        taskState.index = 0;
      }
      const newDesc = taskState.lines[taskState.index];
      await activeSession.sock.groupUpdateDescription(jid, newDesc);
      console.log(`✅ Group Desc [${taskState.index + 1}/${taskState.lines.length}] updated`);
      taskState.index++;
    } catch (e) {
      console.error('❌ Group desc error:', e.message);
      if (!String(e.message || '').includes('Connection Closed')) {
        taskState.index = (taskState.index + 1) % taskState.lines.length;
      }
    } finally {
      isSendingDesc = false;
    }
  }, delayMs);

  setSessionTask(sessionId, 'desc', taskState);
  res.json({ ok: true, message: `Group Description loop started (${lines.length} lines)` });
});

// Update Running Broadcast Task Live (Overlap Safe + Live Socket)
app.post('/api/task/update', upload.single('msgFile'), async (req, res) => {
  const { sessionId, mode, target, haterName, delaySec, lastHaterName } = req.body;
  const session = sessions[sessionId];
  const oldTask = tasks[sessionId]?.broadcast;

  if (!session || !session.sock) {
    return res.status(400).json({ ok: false, error: 'Session not connected' });
  }
  if (!oldTask) {
    return res.status(400).json({ ok: false, error: 'No running message task found' });
  }

  let lines = oldTask.lines || [];
  let fileName = oldTask.file;
  if (req.file && req.file.path && fs.existsSync(req.file.path)) {
    const raw = fs.readFileSync(req.file.path, 'utf-8');
    const newLines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    fs.unlinkSync(req.file.path);
    if (newLines.length) {
      lines = newLines;
      fileName = req.file.originalname;
    }
  }

  const newMode = mode || oldTask.mode || 'NUMBER';
  const newTarget = (target && target.trim()) ? target.trim() : oldTask.target;
  const newDelayMs = Math.max(1, parseInt(delaySec || '10', 10)) * 1000;
  const newHater = haterName !== undefined ? haterName.trim() : oldTask.hater;
  const newLastHater = lastHaterName !== undefined ? lastHaterName.trim() : oldTask.lastHater;
  const jid = await resolveJid(session.sock, newMode, newTarget);

  const taskState = {
    running: true,
    target: newTarget,
    mode: newMode,
    file: fileName,
    hater: newHater || 'NONE',
    lastHater: newLastHater || 'NONE',
    speed: `${newDelayMs / 1000}S`,
    startedAt: oldTask.startedAt || Date.now(),
    index: oldTask.index || 0,
    lines
  };

  let isSendingUpd = false;
  taskState.timer = setInterval(async () => {
    if (isSendingUpd) return;
    const activeSession = sessions[sessionId];
    if (!activeSession || !activeSession.sock || activeSession.status !== 'CONNECTED') return;

    isSendingUpd = true;
    try {
      if (!taskState.lines || !taskState.lines.length) return;
      if (taskState.index >= taskState.lines.length) taskState.index = 0;
      const msg = taskState.lines[taskState.index];
      const finalMsg = `${newHater ? newHater + ' ' : ''}${msg}${newLastHater ? ' ' + newLastHater : ''}`;
      await activeSession.sock.sendMessage(jid, { text: finalMsg });
      stats.msgSent++;
      taskState.index++;
    } catch (e) {
      console.error('❌ Update send error:', e.message);
      if (!String(e.message || '').includes('Connection Closed')) {
        taskState.index = (taskState.index + 1) % taskState.lines.length;
      }
    } finally {
      isSendingUpd = false;
    }
  }, newDelayMs);

  setSessionTask(sessionId, 'broadcast', taskState);
  res.json({ ok: true, message: 'Task updated successfully!' });
});

// Remove Specific Task (or all tasks if taskType omitted)
app.post('/api/task/remove', (req, res) => {
  const { sessionId, taskType } = req.body;
  if (!tasks[sessionId]) return res.json({ ok: true });

  if (taskType && tasks[sessionId][taskType]) {
    if (tasks[sessionId][taskType].timer) clearInterval(tasks[sessionId][taskType].timer);
    delete tasks[sessionId][taskType];
  } else {
    Object.values(tasks[sessionId]).forEach((t) => {
      if (t.timer) clearInterval(t.timer);
    });
    delete tasks[sessionId];
  }
  res.json({ ok: true });
});

// Remove Session (Also deletes auth data from MongoDB)
app.post('/api/session/remove', async (req, res) => {
  const { sessionId } = req.body;
  if (tasks[sessionId]) {
    Object.values(tasks[sessionId]).forEach((t) => {
      if (t.timer) clearInterval(t.timer);
    });
    delete tasks[sessionId];
  }
  delete sessions[sessionId];
  if (process.env.MONGO_URI) {
    await SessionModel.deleteOne({ sessionId }).catch(() => {});
    await AuthModel.deleteMany({ key: { $regex: `^${sessionId}:` } }).catch(() => {});
  }
  res.json({ ok: true });
});

// Auto Memory & Temp Uploads Cleanup (Every 60 Seconds)
setInterval(() => {
  try {
    if (fs.existsSync('uploads')) {
      const files = fs.readdirSync('uploads');
      const now = Date.now();
      for (const file of files) {
        const filePath = path.join('uploads', file);
        const stat = fs.statSync(filePath);
        if (now - stat.mtimeMs > 2 * 60 * 1000) {
          fs.unlinkSync(filePath);
        }
      }
    }
    if (global.gc) {
      global.gc();
    }
    const memMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
    console.log(`🧹 Auto-Clean OK | RAM Used: ${memMB} MB`);
  } catch (e) {
    console.error('Auto-clean error:', e.message);
  }
}, 60 * 1000);

// Start Server & Auto-Load Sessions from MongoDB Atlas
app.listen(PORT, async () => {
  console.log(`ASHUSINGH WhatsApp Server running on port ${PORT}`);
  if (process.env.MONGO_URI) {
    try {
      await mongoose.connect(process.env.MONGO_URI);
      console.log('✅ MongoDB Atlas Connected!');
      const savedSessions = await SessionModel.find({}).lean();
      for (const s of savedSessions) {
        console.log(`🔄 Auto-reconnecting session from MongoDB: ${s.sessionId}`);
        connectSession(s.sessionId, s.name || s.sessionId, s.number || '', false).catch((err) => {
          console.error(`❌ Reconnect failed for ${s.sessionId}:`, err.message);
        });
      }
    } catch (err) {
      console.error('❌ MongoDB Startup Error:', err.message);
    }
  }
});
