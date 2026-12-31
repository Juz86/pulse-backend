// ─── Sentry (moet als eerste worden geïnitialiseerd) ─────────────────────────
const Sentry = require('@sentry/node');
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  enabled: process.env.NODE_ENV === 'production',
  environment: process.env.NODE_ENV || 'development',
  tracesSampleRate: 0.2,
});

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');

// ─── Core modules ─────────────────────────────────────────────────────────────
const { admin, db } = require('./src/firebase');
const { redisPub, redisSub, getRedis, checkRateLimit } = require('./src/redis');
const { onlineUsers, inactiveUsers, activeSessions } = require('./src/state');
const { globalLimiter, securityHeaders, makeRateLimiter, makeSecondLimiter } = require('./src/middleware');

// ─── Cleanup module ───────────────────────────────────────────────────────────
const { runCleanup, scheduleDaily, setRetentionNotifier } = require('./src/cleanup');
const { startAnnouncementScheduler } = require('./src/announcementScheduler');

// ─── Route modules ────────────────────────────────────────────────────────────
const authRouter    = require('./src/routes/auth');
const nativeAuthRouter = require('./src/routes/auth.native');
const miscRouter    = require('./src/routes/misc');
const announcementsRouter = require('./src/routes/announcements');
const usersRouter   = require('./src/routes/users');
const parentRouter  = require('./src/routes/parent');
const friendsRouter = require('./src/routes/friends');
const agendaRouter  = require('./src/routes/agenda');
const e2eeRouter    = require('./src/routes/e2ee');
const callingV2NativeAuthRouter = require('./src/routes/calling.v2.nativeAuth');

// ─── Socket handler modules ───────────────────────────────────────────────────
const registerPresence      = require('./src/socket/presence');
const registerMessages      = require('./src/socket/messages');
const registerConversations = require('./src/socket/conversations');
const registerCallingV2     = require('./src/socket/calling.v2');
const { getSyncRequiredPayload } = require('./src/socket/sync');
const { RedisCallV2Store } = require('./src/calling/v2/redisStore');
const { CallV2Service } = require('./src/calling/v2/service');
const {
  getConnectingTimeoutSeconds,
  getPreparingTimeoutSeconds,
  getRingingTimeoutSeconds,
  isCallingV2Enabled,
  isCallingV2E2eeRequired,
} = require('./src/calling/v2/config');
const { startCallV2TimeoutSweeper } = require('./src/calling/v2/timeouts');
const { createCloudflareTurnCredentialsProvider } = require('./src/calling/v2/turnCredentials');
const { sendTerminalCallPush } = require('./src/push');
const { recordCallHistory } = require('./src/calling/v2/callHistory');
const { createCallE2eeIdentityAuthorizer } = require('./src/calling/v2/e2eeIdentity');
const { verifySocketDevice } = require('./src/e2ee/v2/deviceAudience');

const callV2Service = new CallV2Service(new RedisCallV2Store(getRedis), {
  preparingTimeoutMs: getPreparingTimeoutSeconds() * 1000,
  ringingTimeoutMs: getRingingTimeoutSeconds() * 1000,
  connectingTimeoutMs: getConnectingTimeoutSeconds() * 1000,
});
const getCallV2TurnCredentials = createCloudflareTurnCredentialsProvider();
const authorizeCallE2eeIdentity = createCallE2eeIdentityAuthorizer({ database: db });

// ─── App URL ──────────────────────────────────────────────────────────────────
const APP_URL = process.env.APP_URL || '';
const WEB_APP_URL = process.env.WEB_APP_URL || '';
const CORS_ORIGINS = process.env.CORS_ORIGINS || '';
const CORS_ORIGIN_SUFFIXES = process.env.CORS_ORIGIN_SUFFIXES || '';
if (!APP_URL) console.warn('⚠️ APP_URL niet ingesteld — stel dit in als de marketing URL in de Railway omgevingsvariabelen.');
if (!WEB_APP_URL) console.warn('⚠️ WEB_APP_URL niet ingesteld — stel dit in als de webapp URL in de Railway omgevingsvariabelen.');

function parseOriginList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => item.replace(/\/+$/, ''));
}

function parseHostSuffixes(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
    .map((item) => item.startsWith('.') ? item : `.${item}`);
}

function normalizeOrigin(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

const marketingOrigins = new Set(parseOriginList(APP_URL));
const appOrigins = new Set([
  ...parseOriginList(WEB_APP_URL),
  ...parseOriginList(CORS_ORIGINS),
  'http://localhost:3000',
  'http://localhost:5173',
]);
const allowedHostSuffixes = new Set(parseHostSuffixes(CORS_ORIGIN_SUFFIXES));

function isAllowedOrigin(origin) {
  const cleanOrigin = normalizeOrigin(origin);
  if (!cleanOrigin) return true;

  try {
    const url = new URL(cleanOrigin);
    if (['localhost', '127.0.0.1', '0.0.0.0'].includes(url.hostname)) return true;
    if (marketingOrigins.has(url.origin)) return true;
    if (appOrigins.has(url.origin)) return true;
    const hostname = String(url.hostname || '').toLowerCase();
    for (const suffix of allowedHostSuffixes) {
      if (hostname.endsWith(suffix)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function applyCorsHeaders(res, origin) {
  if (!origin) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type,Authorization,X-Pulse-E2EE-Status-Version',
  );
  res.setHeader('Access-Control-Max-Age', '86400');
}

// ─── Express + HTTP + Socket.IO ──────────────────────────────────────────────
const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin(origin, cb) {
      cb(null, isAllowedOrigin(origin));
    },
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

// Redis adapter: synchroniseert Socket.IO events tussen meerdere server-instanties
if (redisPub && redisSub) {
  try {
    const { createAdapter } = require('@socket.io/redis-adapter');
    io.adapter(createAdapter(redisPub, redisSub));
    console.log('✅ Socket.IO Redis adapter actief');
  } catch (e) {
    console.warn('⚠️ Socket.IO Redis adapter mislukt:', e.message);
  }
}

if (isCallingV2Enabled()) {
  startCallV2TimeoutSweeper({
    service: callV2Service,
    async onExpired(session) {
      io.to(session.callerUid).emit('call:v2:updated', session);
      io.to(session.calleeUid).emit('call:v2:updated', session);
      await sendTerminalCallPush(session);
      if (session.terminalReason === 'missed') {
        try {
          const history = await recordCallHistory(session);
          if (['CREATED', 'DUPLICATE'].includes(history.status)) {
            const payload = {
              conversationId: history.conversationId,
              sessionId: session.sessionId,
            };
            if (history.status === 'CREATED' && history.message) {
              io.to(history.conversationId).emit('message:received', history.message);
            }
            io.to(session.callerUid).emit('call-history:updated', payload);
            io.to(session.calleeUid).emit('call-history:updated', payload);
          } else if (history.status === 'CONVERSATION_NOT_FOUND') {
            console.warn(`[Calling v2] Geen gesprek gevonden voor gemiste oproep ${session.sessionId}`);
          }
        } catch (error) {
          console.error('[Calling v2] Gemiste oproep opslaan mislukt:', error.message);
        }
      }
    },
  });
}

// ─── Express middleware ───────────────────────────────────────────────────────
app.set('trust proxy', 1);
app.use((req, res, next) => {
  const requestOrigin = normalizeOrigin(req.headers.origin);

  if (!requestOrigin) {
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  }

  if (!isAllowedOrigin(requestOrigin)) {
    return res.status(403).json({ error: 'origin_not_allowed' });
  }

  applyCorsHeaders(res, requestOrigin);

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }

  return next();
});
app.use(express.json());
app.use(globalLimiter);
app.use(securityHeaders);

// ─── Routes ───────────────────────────────────────────────────────────────────
app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'pulse-backend' });
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'pulse-backend',
    appOrigins: Array.from(appOrigins),
    marketingOrigins: Array.from(marketingOrigins),
  });
});

app.use(authRouter);
app.use(nativeAuthRouter(io));
app.use(miscRouter);
app.use(announcementsRouter);
app.use(usersRouter(io, onlineUsers));
app.use(parentRouter(io, onlineUsers));
app.use(friendsRouter(io, onlineUsers));
app.use(agendaRouter(io));
app.use(e2eeRouter(io));
app.use(callingV2NativeAuthRouter());


// ─── Socket.IO auth middleware ────────────────────────────────────────────────
io.use(async (socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error('Authenticatie vereist.'));
  let userId = null;
  let callPlatform = null;
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    userId = decoded.uid;
    callPlatform = socket.handshake.auth?.callPlatform === 'web' ? 'web' : null;
  } catch {
    try {
      const nativeSecret = process.env.NATIVE_AUTH_JWT_SECRET || process.env.JWT_SECRET || 'dev-native-secret-change-me';
      const decodedNative = jwt.verify(token, nativeSecret);
      if (!decodedNative?.sub) return next(new Error('Ongeldig token.'));
      userId = String(decodedNative.sub);
    } catch {
      return next(new Error('Ongeldig token.'));
    }
  }

  socket.userId = userId;
  socket.data.callPlatform = callPlatform;
  socket.data.canReceiveAudioCalls = false;

  const requestedDeviceId = socket.handshake.auth?.e2eeDeviceId;
  const v2Enabled = String(process.env.E2EE_V2_ENABLED || '').toLowerCase() === 'true';
  if (requestedDeviceId && v2Enabled) {
    try {
      const binding = await verifySocketDevice({
        database: db,
        userId,
        deviceId: requestedDeviceId,
      });
      if (
        binding.platform === 'web'
        && String(process.env.E2EE_V2_WEB_PROVIDER_ENABLED || '').toLowerCase() !== 'true'
      ) {
        return next(new Error('E2EE v2 is niet beschikbaar voor dit platform.'));
      }
      socket.data.e2eeDeviceId = binding.deviceId;
      socket.data.e2eeDeviceRoom = binding.room;
    } catch {
      return next(new Error('E2EE-apparaat is niet geautoriseerd.'));
    }
  }
  return next();
});

// ─── Socket.IO connection handler ────────────────────────────────────────────
const CALL_START_LIMITS = {
  burst: { max: 5, windowMs: 60 * 1000 },
  account: { max: 30, windowMs: 60 * 60 * 1000 },
  recipient: { max: 6, windowMs: 10 * 60 * 1000 },
};

io.on('connection', (socket) => {
  const uid = socket.userId;
  console.log('🔌 Verbonden:', socket.id, uid);

  if (socket.data.e2eeDeviceRoom) {
    socket.join(socket.data.e2eeDeviceRoom);
  }

  // Socket.IO may not replay events that happened while this device was
  // offline. The client uses this versioned signal to reconcile its cached
  // API-backed lists before resuming normal realtime handling.
  socket.emit('sync:required', getSyncRequiredPayload());

  // In-memory limiters per socket (eerste verdedigingslinie, altijd actief)
  const limits = {
    'message:send':           makeSecondLimiter(10),
    'message:react':          makeRateLimiter(60),
    'message:edit':           makeRateLimiter(20),
    'typing:start':           makeRateLimiter(60),
    'conversation:create':    makeRateLimiter(10, 60 * 60 * 1000), // 10 per uur
    'conversation:addMember': makeRateLimiter(20),
    'call:v2:start':          makeRateLimiter(
      CALL_START_LIMITS.burst.max,
      CALL_START_LIMITS.burst.windowMs,
    ),
    'call:v2:command':        makeRateLimiter(120),
    'call:v2:snapshot':       makeRateLimiter(60),
    'call:v2:ice-config':     makeRateLimiter(6),
    'call:v2:media':          makeSecondLimiter(80),
  };
  // Redis-limieten voor cross-instance bescherming (tweede verdedigingslinie)
  const redisLimits = {
    'conversation:create': { max: 10, windowMs: 60 * 60 * 1000 },
    'message:send':        { max: 600, windowMs: 60 * 1000 },
    'call:v2:start':       CALL_START_LIMITS.account,
    'call:v2:command':     { max: 120, windowMs: 60 * 1000 },
    'call:v2:ice-config':  { max: 12, windowMs: 60 * 1000 },
    'call:v2:media':       { max: 4800, windowMs: 60 * 1000 },
  };
  // Middleware: in-memory check synchroon, Redis check asynchroon
  socket.use(async ([event, ...args], next) => {
    const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
    // In-memory check
    const check = limits[event];
    if (check && !check()) {
      console.warn(`[Pulse] Rate limit (lokaal): ${uid} → ${event}`);
      if (cb) cb({
        ok: false,
        status: 'RATE_LIMITED',
        error: 'Te veel verzoeken. Wacht even.',
      });
      return;
    }
    // Redis cross-instance check
    const rDef = redisLimits[event];
    if (rDef && !(await checkRateLimit(uid, event, rDef.max, rDef.windowMs))) {
      console.warn(`[Pulse] Rate limit (Redis): ${uid} → ${event}`);
      if (cb) cb({
        ok: false,
        status: 'RATE_LIMITED',
        error: 'Te veel verzoeken. Wacht even.',
      });
      return;
    }
    if (event === 'call:v2:start') {
      const calleeUid = typeof args[0]?.calleeUid === 'string' ? args[0].calleeUid : '';
      const recipientEvent = `call:v2:start:recipient:${calleeUid}`;
      if (calleeUid && !(await checkRateLimit(
        uid,
        recipientEvent,
        CALL_START_LIMITS.recipient.max,
        CALL_START_LIMITS.recipient.windowMs,
      ))) {
        console.warn(`[Pulse] Rate limit (ontvanger): ${uid} → call:v2:start`);
        if (cb) cb({
          ok: false,
          status: 'RATE_LIMITED',
          error: 'Te veel verzoeken. Wacht even.',
        });
        return;
      }
    }
    next();
  });

  // Typing indicators (inline — not worth a separate module)
  const typingTimers = {};
  socket.on('typing:start', ({ convId, conversationId, name, displayName } = {}) => {
    const resolvedConvId = convId || conversationId;
    if (!resolvedConvId) return;
    const resolvedName = displayName || name || 'Iemand';
    socket.to(resolvedConvId).emit('typing:update', {
      uid,
      convId: resolvedConvId,
      conversationId: resolvedConvId,
      name: resolvedName,
      displayName: resolvedName,
      typing: true,
    });
    clearTimeout(typingTimers[resolvedConvId]);
    typingTimers[resolvedConvId] = setTimeout(() => {
      socket.to(resolvedConvId).emit('typing:update', {
        uid,
        convId: resolvedConvId,
        conversationId: resolvedConvId,
        typing: false,
      });
      delete typingTimers[resolvedConvId];
    }, 2000);
  });
  socket.on('typing:stop', ({ convId, conversationId } = {}) => {
    const resolvedConvId = convId || conversationId;
    if (!resolvedConvId) return;
    clearTimeout(typingTimers[resolvedConvId]);
    delete typingTimers[resolvedConvId];
    socket.to(resolvedConvId).emit('typing:update', {
      uid,
      convId: resolvedConvId,
      conversationId: resolvedConvId,
      typing: false,
    });
  });

  // Register all socket handler modules
  registerPresence(io, socket, uid);
  registerMessages(io, socket, uid);
  registerConversations(io, socket, uid);
  if (isCallingV2Enabled()) {
    registerCallingV2(io, socket, uid, {
      service: callV2Service,
      getTurnCredentials: getCallV2TurnCredentials,
      requireE2eeIdentity: isCallingV2E2eeRequired(),
      authorizeCallE2eeIdentity,
    });
  }

  // ── Verbreken ──
  socket.on('disconnect', async () => {
    const uid = socket.userId ?? socket.data.uid;
    if (uid) {
      onlineUsers[uid]?.delete(socket.id);
      if (!onlineUsers[uid]?.size) {
        delete onlineUsers[uid];
        inactiveUsers.delete(uid);
        io.emit('user:status', { uid, online: false });
        db.collection('users').doc(uid).update({ online: false, inactive: false, lastSeen: admin.firestore.FieldValue.serverTimestamp() }).catch(e => console.warn('Offline-update mislukt:', e.message));
        // Sessie afsluiten
        if (activeSessions[uid]) {
          const { sessionDocId, startTime, accumulated, pausedAt } = activeSessions[uid];
          delete activeSessions[uid];
          const activeTime = pausedAt ? 0 : Math.round((Date.now() - startTime) / 1000);
          const duration = accumulated + activeTime;
          db.collection('userSessions').doc(sessionDocId).update({
            endTime: admin.firestore.FieldValue.serverTimestamp(), duration,
          }).catch(e => console.warn('Session end opslaan mislukt:', e.message));
        }
      }
      console.log(`👋 Offline: ${uid}`);
    }
  });
});

// ─── Retentiecleanup — 30 dagen voor alle communicatiegegevens ───────────────
// Direct éénmalig uitvoeren bij opstarten (voor backfill van bestaande data),
// daarna dagelijks om 03:00 via de scheduler in cleanup.js
setRetentionNotifier(({ convId, msgId }) => io.to(convId).emit('message:deleted', { convId, msgId }));
runCleanup();
scheduleDaily();
startAnnouncementScheduler();

// ─── Reset online-status bij serverstart ──────────────────────────────────────
(async () => {
  try {
    const snap = await db.collection('users').where('online', '==', true).get();
    if (snap.empty) return;
    const batch = db.batch();
    snap.docs.forEach(d => batch.update(d.ref, { online: false, inactive: false }));
    await batch.commit();
    console.log(`🔄 Online-status gereset voor ${snap.size} gebruiker(s) bij serverstart`);
  } catch (err) {
    console.warn('Online-reset bij start mislukt:', err.message);
  }
})();

// ─── Sentry error handler (na alle routes) ───────────────────────────────────
Sentry.setupExpressErrorHandler(app);

// Generieke Express error handler
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error('[Pulse] Server error:', err.message);
  const requestOrigin = normalizeOrigin(req.headers.origin);
  if (isAllowedOrigin(requestOrigin)) {
    applyCorsHeaders(res, requestOrigin);
  }
  res.status(500).json({ error: 'Interne serverfout' });
});

// ─── Server starten ───────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`🚀 Pulse server draait op poort ${PORT}`);
});
