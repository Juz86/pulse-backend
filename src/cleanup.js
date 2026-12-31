// src/cleanup.js — Gecentraliseerde retentiecleanup voor alle communicatiegegevens
// Beleid: communicatiedata 30 dagen, logbestanden/technische metadata 7 dagen
// Schema: Firestore (geen SQL, geen PostgreSQL)
// Uitvoering: dagelijks om 03:00, idempotent en batchgewijs

const { admin, db } = require('./firebase');
const FIREBASE_ENABLED = String(process.env.FIREBASE_ENABLED || '').toLowerCase() === 'true';

const COMM_RETENTION_DAYS = 30; // default voor communicatiegegevens
const LOG_RETENTION_DAYS  = 7;  // technische metadata (sessies), OTP-codes
const HISTORY_RETENTION_OPTIONS_DAYS = [0, 1, 7, 30];
let retentionNotifier = null;
function setRetentionNotifier(notifier) {
  retentionNotifier = typeof notifier === 'function' ? notifier : null;
}

function firestoreCleanupEnabled() {
  return FIREBASE_ENABLED &&
    !!db &&
    typeof db.collection === 'function' &&
    typeof db.collectionGroup === 'function';
}

// ─── Hulpfuncties ─────────────────────────────────────────────────────────────

function cutoffTimestamp(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return admin.firestore.Timestamp.fromDate(d);
}

function normalizeRetentionDays(value) {
  const numeric = Number(value);
  return HISTORY_RETENTION_OPTIONS_DAYS.includes(numeric) ? numeric : COMM_RETENTION_DAYS;
}

function normalizeHistoryRules(rules = {}) {
  return {
    chatRetentionDays: normalizeRetentionDays(rules?.chatRetentionDays),
    callRetentionDays: normalizeRetentionDays(rules?.callRetentionDays),
  };
}

function summarizeMessageForConversation(data = {}) {
  if (data.type === 'contact') return `Contactpersoon: ${data.sharedContact?.name || ''}`;
  return data.text || '';
}

async function getHistorySettings(collectionName, uid) {
  const doc = await db.collection(collectionName).doc(uid).get();
  const data = doc.exists ? doc.data() || {} : {};
  return normalizeHistoryRules(data.historyRules);
}

async function getUserHistoryRules(uid) {
  if (!uid) return normalizeHistoryRules();
  const userDoc = await db.collection('users').doc(uid).get();
  const userData = userDoc.exists ? userDoc.data() || {} : {};
  if (userData.role === 'child') return getHistorySettings('child_settings', uid);
  return getHistorySettings('parent_settings', uid);
}

async function getUserLegacyHistoryRules(uid) {
  if (!uid) return normalizeHistoryRules();
  const userDoc = await db.collection('users').doc(uid).get();
  const collection = userDoc.exists && userDoc.data()?.role === 'child' ? 'child_settings' : 'parent_settings';
  const settings = await db.collection(collection).doc(uid).get();
  const data = settings.exists ? (settings.data() || {}) : {};
  const current = normalizeHistoryRules(data.historyRules);
  if (data.legacyChatRetentionDays !== undefined && data.legacyChatRetentionDays !== null) {
    current.chatRetentionDays = normalizeRetentionDays(data.legacyChatRetentionDays);
  }
  return current;
}

async function resolveConversationHistoryRules(members = []) {
  const uniqueMembers = [...new Set((Array.isArray(members) ? members : []).filter(Boolean))];
  if (uniqueMembers.length === 0) return normalizeHistoryRules();
  const rulesList = await Promise.all(uniqueMembers.map(uid => getUserHistoryRules(uid)));
  return rulesList.reduce((acc, rules) => ({
    chatRetentionDays: Math.min(acc.chatRetentionDays, normalizeRetentionDays(rules.chatRetentionDays)),
    callRetentionDays: Math.min(acc.callRetentionDays, normalizeRetentionDays(rules.callRetentionDays)),
  }), normalizeHistoryRules());
}

async function resolveLegacyConversationHistoryRules(members = []) {
  const uniqueMembers = [...new Set((Array.isArray(members) ? members : []).filter(Boolean))];
  const rulesList = await Promise.all(uniqueMembers.map(uid => getUserLegacyHistoryRules(uid)));
  return rulesList.reduce((acc, rules) => ({
    chatRetentionDays: Math.min(acc.chatRetentionDays, rules.chatRetentionDays),
    callRetentionDays: Math.min(acc.callRetentionDays, rules.callRetentionDays),
  }), normalizeHistoryRules());
}

// Verwijder documenten in batches van max 500 (Firestore-limiet)
async function deleteDocs(docs) {
  let deleted = 0;
  for (let i = 0; i < docs.length; i += 500) {
    const batch = db.batch();
    docs.slice(i, i + 500).forEach(d => batch.delete(d.ref));
    await batch.commit();
    deleted += Math.min(500, docs.length - i);
  }
  return deleted;
}

// Subcollecties blijven in Firestore bestaan wanneer alleen het bericht wordt
// verwijderd. Verwijder enveloppen eerst in kleine batches; bij een fout blijft
// het bericht bestaan zodat de volgende opruimronde opnieuw kan proberen.
async function deleteExpiredMessages(docs, conversationId) {
  for (const doc of docs) {
    const envelopes = doc.ref.collection('deviceEnvelopes');
    for (;;) {
      const snapshot = await envelopes.limit(400).get();
      if (snapshot.empty) break;
      await deleteDocs(snapshot.docs);
    }
    await deleteDocs([doc]);
    try { retentionNotifier?.({ convId: conversationId, msgId: doc.id }); }
    catch (error) { console.warn('[Cleanup] Verwijdermelding mislukt:', error.message); }
  }
  return docs.length;
}

async function syncConversationSummary(convDoc, convData = {}) {
  const messagesRef = convDoc.ref.collection('messages');
  if (typeof messagesRef.orderBy !== 'function') return;
  const latestSnap = await messagesRef
    .orderBy('createdAt', 'desc')
    .limit(1)
    .get();

  if (latestSnap.empty) {
    await convDoc.ref.update({
      lastMessage: null,
      lastMessageAt: null,
      lastMessageType: admin.firestore.FieldValue.delete(),
      lastCallEvent: admin.firestore.FieldValue.delete(),
      updatedAt: convData.createdAt || null,
    });
    return;
  }

  const latestData = latestSnap.docs[0].data() || {};
  const latestCreatedAt = latestData.createdAt || convData.updatedAt || convData.createdAt || null;
  const latestType = latestData.type || latestData.messageType || 'text';
  const update = {
    lastMessage: summarizeMessageForConversation(latestData),
    lastMessageAt: latestCreatedAt,
    lastMessageType: latestType,
    lastCallEvent: latestType === 'call'
      ? {
          sessionId: latestData.sessionId,
          mediaType: latestData.mediaType || 'audio',
          terminalReason: latestData.terminalReason || 'missed',
          callerUid: latestData.callerUid,
          calleeUid: latestData.calleeUid,
          occurredAt: latestData.occurredAt,
          presentations: latestData.presentations || {},
        }
      : admin.firestore.FieldValue.delete(),
    updatedAt: latestCreatedAt,
  };

  await convDoc.ref.update(update);
}

async function cleanConversation(convDoc) {
  const convData = convDoc.data() || {};
  const messagesSnap = await convDoc.ref.collection('messages').get();
  if (messagesSnap.empty) return 0;

  const nowMs = Date.now();
  const rulesBySenderUid = new Map();
  let fallbackHistoryRules = null;
  const getSenderHistoryRules = async (senderUid) => {
    if (!senderUid) {
      fallbackHistoryRules ||= await resolveLegacyConversationHistoryRules(convData.members || []);
      return fallbackHistoryRules;
    }
    if (!rulesBySenderUid.has(senderUid)) {
      rulesBySenderUid.set(senderUid, getUserLegacyHistoryRules(senderUid));
    }
    return rulesBySenderUid.get(senderUid);
  };
  const docsToDelete = [];

  for (const doc of messagesSnap.docs) {
    const data = doc.data() || {};
    const isCallEvent = data.type === 'call' || data.messageType === 'call';
    if (!isCallEvent && data.retentionExpiresAt !== undefined) {
      const deadline = typeof data.retentionExpiresAt?.toMillis === 'function'
        ? data.retentionExpiresAt.toMillis() : Date.parse(data.retentionExpiresAt);
      // Invalid explicit deadlines must not cause deletion.
      if (Number.isFinite(deadline) && deadline <= nowMs) docsToDelete.push(doc);
      continue;
    }
    const senderUid = data.senderId || data.senderUserId || data.callerUid || null;
    const historyRules = await getSenderHistoryRules(senderUid);
    const days = normalizeRetentionDays(
      isCallEvent ? historyRules.callRetentionDays : historyRules.chatRetentionDays,
    );
    if (days === 0) {
      docsToDelete.push(doc);
      continue;
    }
    const createdAt = data.createdAt?.toDate ? data.createdAt.toDate().getTime() : data.createdAt?._seconds ? data.createdAt._seconds * 1000 : new Date(data.createdAt || 0).getTime();
    if (createdAt && createdAt < (nowMs - days * 24 * 60 * 60 * 1000)) {
      docsToDelete.push(doc);
    }
  }

  if (docsToDelete.length === 0) return 0;
  const deleted = await deleteExpiredMessages(docsToDelete, convDoc.id);
  await syncConversationSummary(convDoc, convData);
  return deleted;
}

// ─── 1. Berichten ─────────────────────────────────────────────────────────────
// Collection: conversations/{convId}/messages
// Veld: createdAt (Firestore serverTimestamp)
// Chats en oproepgebeurtenissen volgen de bewaartermijn van de afzender.
// Daardoor heeft ieder account in een groepschat controle over eigen historie.
async function cleanMessages() {
  let totalDeleted = 0;

  const convsSnap = await db.collection('conversations').get();

  for (const convDoc of convsSnap.docs) {
    totalDeleted += await cleanConversation(convDoc);
  }

  return totalDeleted;
}

async function cleanupCommunicationsForUser(uid) {
  if (!firestoreCleanupEnabled()) return 0;
  if (!uid) return 0;
  const convsSnap = await db.collection('conversations')
    .where('members', 'array-contains', uid)
    .get();

  let totalDeleted = 0;
  for (const convDoc of convsSnap.docs) {
    totalDeleted += await cleanConversation(convDoc);
  }
  return totalDeleted;
}

// ─── 2. Technische metadata (gebruikerssessies van kinderen) ──────────────────
// Collection: userSessions
// Veld: startTime (Firestore serverTimestamp)
// Logbestanden → 7 dagen retentie
async function cleanUserSessions() {
  const cutoff = cutoffTimestamp(LOG_RETENTION_DAYS);

  const snap = await db.collection('userSessions')
    .where('startTime', '<', cutoff)
    .get();

  if (snap.empty) return 0;
  return deleteDocs(snap.docs);
}

// ─── 3. Support- en incidentdossiers (ouderactiviteiten) ──────────────────────
// Collection: parentActivities
// Veld: createdAt (Firestore serverTimestamp)
// Support/incident → 30 dagen retentie
async function cleanParentActivities() {
  const cutoff = cutoffTimestamp(COMM_RETENTION_DAYS);

  const snap = await db.collection('parentActivities')
    .where('createdAt', '<', cutoff)
    .get();

  if (snap.empty) return 0;
  return deleteDocs(snap.docs);
}

// ─── 4. Verlopen OTP-codes (logbestanden / verificatiedata) ───────────────────
// Collection: verificationCodes/{email}
// Veld: createdAt (Unix ms timestamp)
// Codes worden verwijderd bij gebruik (otpDel), maar verlopen/geabandoneerde
// codes kunnen blijven staan als Firestore-document.
// Logbestanden → 7 dagen retentie
async function cleanVerificationCodes() {
  const cutoffMs = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;

  const snap = await db.collection('verificationCodes').get();

  const expired = snap.docs.filter(d => {
    const data = d.data();
    // Verwijder als createdAt ouder is dan 30 dagen, of als expiresAt al lang verstreken is
    const createdAt = data.createdAt || 0;
    const expiresAt = data.expiresAt || 0;
    return createdAt < cutoffMs || expiresAt < cutoffMs;
  });

  if (expired.length === 0) return 0;
  return deleteDocs(expired);
}

// ─── 5. Vriendschapsverzoeken ─────────────────────────────────────────────────
// Collection: friendRequests
// Veld: createdAt (Firestore serverTimestamp)
// Verwijder verzoeken ouder dan 30 dagen ongeacht status (pending/accepted/declined).
// Geaccepteerde verzoeken resulteren in contacts-subcollectie-documenten die
// los van friendRequests bestaan — die worden hier NIET geraakt.
// Accounts (users collection) worden nooit aangeraakt.
async function cleanFriendRequests() {
  const cutoff = cutoffTimestamp(COMM_RETENTION_DAYS);

  const snap = await db.collection('friendRequests')
    .where('createdAt', '<', cutoff)
    .get();

  if (snap.empty) return 0;
  return deleteDocs(snap.docs);
}

// ─── 6. Agenda-activiteiten (verlopen items) ──────────────────────────────────
// Collection: agenda/{uid}/activities
// Veld: date (YYYY-MM-DD string)
// Verwijder activiteiten waarvan de datum meer dan 30 dagen geleden was.
async function cleanAgendaActivities() {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - COMM_RETENTION_DAYS);
  const cutoffStr = cutoff.toISOString().slice(0, 10); // YYYY-MM-DD

  const snap = await db.collectionGroup('activities')
    .where('date', '<', cutoffStr)
    .get();

  if (snap.empty) return 0;
  return deleteDocs(snap.docs);
}

// ─── Hoofdfunctie: voer alle cleanup-taken uit ────────────────────────────────
async function runCleanup() {
  const started = new Date().toISOString();
  console.log(`[Cleanup] Gestart om ${started}`);

  if (!firestoreCleanupEnabled()) {
    console.log('[Cleanup] Overgeslagen: Firebase/Firestore staat uit (native/postgres mode).');
    return;
  }

  const results = {};

  try {
    results.messages = await cleanMessages();
    console.log(`[Cleanup] Berichten/oproepen/video: ${results.messages} verwijderd`);
  } catch (err) {
    console.error('[Cleanup] Berichten mislukt:', err.message);
    results.messages = 'FOUT';
  }

  try {
    results.userSessions = await cleanUserSessions();
    console.log(`[Cleanup] Gebruikerssessies: ${results.userSessions} verwijderd`);
  } catch (err) {
    console.error('[Cleanup] Gebruikerssessies mislukt:', err.message);
    results.userSessions = 'FOUT';
  }

  try {
    results.parentActivities = await cleanParentActivities();
    console.log(`[Cleanup] Ouderactiviteiten: ${results.parentActivities} verwijderd`);
  } catch (err) {
    console.error('[Cleanup] Ouderactiviteiten mislukt:', err.message);
    results.parentActivities = 'FOUT';
  }

  try {
    results.verificationCodes = await cleanVerificationCodes();
    console.log(`[Cleanup] OTP-codes: ${results.verificationCodes} verwijderd`);
  } catch (err) {
    console.error('[Cleanup] OTP-codes mislukt:', err.message);
    results.verificationCodes = 'FOUT';
  }

  try {
    results.agendaActivities = await cleanAgendaActivities();
    console.log(`[Cleanup] Agenda-activiteiten: ${results.agendaActivities} verwijderd`);
  } catch (err) {
    console.error('[Cleanup] Agenda-activiteiten mislukt:', err.message);
    results.agendaActivities = 'FOUT';
  }

  try {
    results.friendRequests = await cleanFriendRequests();
    console.log(`[Cleanup] Vriendschapsverzoeken: ${results.friendRequests} verwijderd`);
  } catch (err) {
    console.error('[Cleanup] Vriendschapsverzoeken mislukt:', err.message);
    results.friendRequests = 'FOUT';
  }

  console.log(`[Cleanup] Klaar — berichten=${results.messages} sessies=${results.userSessions} parentActiviteiten=${results.parentActivities} otp=${results.verificationCodes} agenda=${results.agendaActivities} vriendschapsverzoeken=${results.friendRequests}`);
}

// ─── Dagelijkse planning om 03:00 (Railway-compatibel) ───────────────────────
// Berekent de milliseconden tot de volgende 03:00 en herhaalt daarna elke 24u.
// Idempotent: meermaals draaien is veilig.
function scheduleDaily() {
  function msUntilNext03() {
    const now = new Date();
    const next = new Date();
    next.setHours(3, 0, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    return next.getTime() - now.getTime();
  }

  const delay = msUntilNext03();
  const nextRun = new Date(Date.now() + delay).toISOString();
  console.log(`[Cleanup] Volgende run gepland om ${nextRun}`);

  setTimeout(() => {
    runCleanup();
    // Na de eerste run elke 24 uur herhalen
    setInterval(runCleanup, 24 * 60 * 60 * 1000);
  }, delay);
}

module.exports = {
  setRetentionNotifier,
  runCleanup,
  scheduleDaily,
  cleanupCommunicationsForUser,
  normalizeRetentionDays,
  normalizeHistoryRules,
  getUserHistoryRules,
  resolveConversationHistoryRules,
  HISTORY_RETENTION_OPTIONS_DAYS,
  COMM_RETENTION_DAYS,
};
