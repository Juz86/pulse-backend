const { admin, db, storage } = require('../firebase');
const { verifyAuth, strictLimiter, lookupUsernameLimiter } = require('../middleware');
const { getSocketId } = require('../state');
const { sendPush } = require('../push');
const {
  normalizeHistoryRules,
  HISTORY_RETENTION_OPTIONS_DAYS,
  COMM_RETENTION_DAYS,
  resolveConversationHistoryRules,
} = require('../cleanup');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_REGEX = /^[a-z0-9_]{3,20}$/;
function validEmail(e) { return typeof e === 'string' && EMAIL_REGEX.test(e.trim()); }
function normalizeIdentifier(value) { return typeof value === 'string' ? value.trim().toLowerCase() : ''; }
const DEFAULT_HISTORY_RETENTION_DAYS = COMM_RETENTION_DAYS;

function toMillis(value) {
  if (!value) return 0;
  if (typeof value?.toDate === 'function') return value.toDate().getTime();
  if (Number.isFinite(value?._seconds)) return value._seconds * 1000;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

async function deleteDocumentSnapshotsInBatches(docs = []) {
  for (let index = 0; index < docs.length; index += 500) {
    const batch = db.batch();
    docs.slice(index, index + 500).forEach((docSnap) => batch.delete(docSnap.ref));
    await batch.commit();
  }
}

async function deleteConversationAndMessages(conversationRef) {
  const messagesSnap = await conversationRef.collection('messages').get();
  await deleteDocumentSnapshotsInBatches(messagesSnap.docs);
  await conversationRef.delete();
}

function isMessageAuthoredBy(data = {}, uid) {
  return data.senderId === uid
    || data.senderUserId === uid
    || data.callerUid === uid;
}

function summarizeConversationMessage(data = {}) {
  if (data.type === 'contact') return `Contactpersoon: ${data.sharedContact?.name || ''}`;
  if (data.type === 'call' || data.messageType === 'call') {
    return data.terminalReason === 'declined' ? 'Oproep geweigerd' : 'Gemiste spraakoproep';
  }
  return data.text || '';
}

function buildConversationSummaryUpdate(messages = []) {
  const latest = [...messages].sort((left, right) => (
    toMillis(right.data().createdAt) - toMillis(left.data().createdAt)
  ))[0];

  if (!latest) {
    return {
      lastMessage: null,
      lastMessageAt: null,
      lastMessageType: null,
      lastCallEvent: admin.firestore.FieldValue.delete(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
  }

  const data = latest.data() || {};
  const isCall = data.type === 'call' || data.messageType === 'call';
  return {
    lastMessage: summarizeConversationMessage(data),
    lastMessageAt: data.createdAt || admin.firestore.FieldValue.serverTimestamp(),
    lastMessageType: data.type || data.messageType || 'text',
    lastCallEvent: isCall
      ? {
          sessionId: data.sessionId,
          mediaType: data.mediaType || 'audio',
          terminalReason: data.terminalReason || 'missed',
          callerUid: data.callerUid,
          calleeUid: data.calleeUid,
          occurredAt: data.occurredAt,
          presentations: data.presentations || {},
        }
      : admin.firestore.FieldValue.delete(),
    updatedAt: data.createdAt || admin.firestore.FieldValue.serverTimestamp(),
  };
}

async function removeAuthoredConversationItems(convRef, uid, { hideConversation = false } = {}) {
  const messagesSnap = await convRef.collection('messages').get();
  const ownMessages = messagesSnap.docs.filter((messageDoc) => (
    isMessageAuthoredBy(messageDoc.data() || {}, uid)
  ));
  const remainingMessages = messagesSnap.docs.filter((messageDoc) => !ownMessages.includes(messageDoc));

  for (let offset = 0; offset < ownMessages.length; offset += 500) {
    const batch = db.batch();
    ownMessages.slice(offset, offset + 500).forEach((messageDoc) => batch.delete(messageDoc.ref));
    await batch.commit();
  }

  await convRef.update({
    ...buildConversationSummaryUpdate(remainingMessages),
    deletedFor: hideConversation
      ? admin.firestore.FieldValue.arrayUnion(uid)
      : admin.firestore.FieldValue.arrayRemove(uid),
    [`clearedAt.${uid}`]: admin.firestore.FieldValue.serverTimestamp(),
  });

  return ownMessages.map((messageDoc) => messageDoc.id);
}

function isFirestoreMissingIndexError(error) {
  const code = String(error?.code || '').toLowerCase();
  const message = String(error?.message || '').toLowerCase();
  return code === 'failed-precondition'
    || message.includes('requires an index')
    || message.includes('query requires an index')
    || message.includes('failed precondition');
}

async function getUserHistoryRules(uid) {
  const userDoc = await db.collection('users').doc(uid).get();
  const userData = userDoc.exists ? userDoc.data() || {} : {};
  const isChild = userData.role === 'child';
  const settingsCollection = isChild ? 'child_settings' : 'parent_settings';
  const settingsDoc = await db.collection(settingsCollection).doc(uid).get();
  const settings = settingsDoc.exists ? settingsDoc.data() || {} : {};
  return normalizeHistoryRules(settings.historyRules);
}

async function ensureParentChildContacts(userId, userData) {
  const parentId = userData?.parentId || userData?.parentUid || userData?.managedByParentId || null;
  if (!parentId || parentId === userId) return;

  const parentDoc = await db.collection('users').doc(parentId).get();
  if (!parentDoc.exists) return;
  const parentData = parentDoc.data() || {};
  const now = new Date().toISOString();

  const batch = db.batch();
  batch.set(db.collection('users').doc(userId).collection('contacts').doc(parentId), {
    uid: parentId,
    displayName: parentData.displayName || parentData.username || parentData.email || parentId,
    email: parentData.email || null,
    photoURL: parentData.photoURL || null,
    username: parentData.username || null,
    relation: 'familie',
    addedAt: now,
  }, { merge: true });
  batch.set(db.collection('users').doc(parentId).collection('contacts').doc(userId), {
    uid: userId,
    displayName: userData.displayName || userData.username || userData.email || userId,
    email: userData.email || null,
    photoURL: userData.photoURL || null,
    username: userData.username || null,
    relation: 'familie',
    addedAt: now,
  }, { merge: true });
  await batch.commit();
}

function isChildTryingToManageParent(userData, targetData) {
  return userData?.role === 'child' && targetData?.role === 'parent';
}

async function findUserByIdentifier(identifier) {
  const clean = normalizeIdentifier(identifier);
  if (!clean) return null;

  if (validEmail(clean)) {
    const emailSnap = await db.collection('users').where('email', '==', clean).limit(1).get();
    if (!emailSnap.empty) return emailSnap.docs[0].data();
  }

  if (USERNAME_REGEX.test(clean)) {
    const usernameSnap = await db.collection('users').where('username', '==', clean).limit(1).get();
    if (!usernameSnap.empty) return usernameSnap.docs[0].data();
  }

  return null;
}

// ─── Helper: verwijder Firebase Auth account met retry ────────────────────────
// Gooit een fout als alle pogingen mislukken — aanroeper moet dit afhandelen.
async function deleteAuthUser(uid, maxAttempts = 3) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await admin.auth().deleteUser(uid);
      return; // gelukt
    } catch (err) {
      if (err.code === 'auth/user-not-found') return; // al verwijderd, ok
      if (attempt === maxAttempts) throw err;
      await new Promise(r => setTimeout(r, attempt * 1000)); // 1s, 2s backoff
    }
  }
}

// ─── Helper: verwijder Storage-bestand (gooit als het niet 404 is) ────────────
async function deleteStorageFile(path) {
  try {
    await storage.bucket().file(path).delete();
  } catch (e) {
    if (e.code === 404 || (e.message && e.message.includes('No such object'))) return;
    throw e;
  }
}

// ─── Gedeelde helper: verwijder alle Firestore- en Storage-data van een account ─
// Firebase Auth wordt ALTIJD eerst verwijderd door de aanroeper via deleteAuthUser.
// Als Auth-verwijdering mislukt moet de aanroeper stoppen — Firestore niet aanraken.
async function deleteAccountData(uid) {
  // a) Gesprekken + berichten
  const convsSnap = await db.collection('conversations')
    .where('members', 'array-contains', uid).get();
  for (const convDoc of convsSnap.docs) {
    const convData = convDoc.data();
    const { members = [], isGroup } = convData;
    const msgsSnap = await convDoc.ref.collection('messages').get();
    const batch = db.batch();
    msgsSnap.docs.forEach(d => batch.delete(d.ref));
    if (members.length <= 2) {
      batch.delete(convDoc.ref);
      // Groepsfoto verwijderen als het een groep is
      if (isGroup) {
        deleteStorageFile(`groups/${convDoc.id}/photo`).catch(e =>
          console.warn(`Groepsfoto verwijderen mislukt voor gesprek ${convDoc.id}:`, e.message)
        );
      }
    } else {
      // Verwijder member + memberNames-vermelding van verwijderde gebruiker
      batch.update(convDoc.ref, {
        members: members.filter(m => m !== uid),
        [`memberNames.${uid}`]: admin.firestore.FieldValue.delete(),
      });
    }
    await batch.commit();
  }

  // b) Eigen contacts-subcollectie
  const ownContactsSnap = await db.collection('users').doc(uid).collection('contacts').get();
  if (!ownContactsSnap.empty) {
    const batch = db.batch();
    ownContactsSnap.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
  }

  // c) Verwijder uid uit contacts-subcollecties van andere gebruikers (ghost contacts)
  const reverseContactsSnap = await db.collectionGroup('contacts')
    .where('uid', '==', uid).get();
  if (!reverseContactsSnap.empty) {
    for (let i = 0; i < reverseContactsSnap.docs.length; i += 500) {
      const batch = db.batch();
      reverseContactsSnap.docs.slice(i, i + 500).forEach(d => batch.delete(d.ref));
      await batch.commit();
    }
  }

  // d) Vriendschapsverzoeken
  const [frFromSnap, frToSnap] = await Promise.all([
    db.collection('friendRequests').where('fromUid', '==', uid).get(),
    db.collection('friendRequests').where('toUid',   '==', uid).get(),
  ]);
  const frDocs = [...frFromSnap.docs, ...frToSnap.docs];
  if (frDocs.length > 0) {
    for (let i = 0; i < frDocs.length; i += 500) {
      const batch = db.batch();
      frDocs.slice(i, i + 500).forEach(d => batch.delete(d.ref));
      await batch.commit();
    }
  }

  // e) Gebruikerssessies (technische metadata)
  const sessionsSnap = await db.collection('userSessions').where('uid', '==', uid).get();
  if (!sessionsSnap.empty) {
    for (let i = 0; i < sessionsSnap.docs.length; i += 500) {
      const batch = db.batch();
      sessionsSnap.docs.slice(i, i + 500).forEach(d => batch.delete(d.ref));
      await batch.commit();
    }
  }

  // f) Ouderactiviteiten (parentId of childUid verwijzing)
  const [paParentSnap, paChildSnap] = await Promise.all([
    db.collection('parentActivities').where('parentId', '==', uid).get(),
    db.collection('parentActivities').where('childUid', '==', uid).get(),
  ]);
  const paDocs = [...paParentSnap.docs, ...paChildSnap.docs];
  if (paDocs.length > 0) {
    for (let i = 0; i < paDocs.length; i += 500) {
      const batch = db.batch();
      paDocs.slice(i, i + 500).forEach(d => batch.delete(d.ref));
      await batch.commit();
    }
  }

  // g) Firestore gebruikersdocument
  await db.collection('users').doc(uid).delete();

  // h) Firebase Storage: profielfoto + achtergrond
  await deleteStorageFile(`users/${uid}/profilePhoto`);
  await deleteStorageFile(`users/${uid}/chatBackground`);
}

module.exports = (io, onlineUsers) => {
  const router = require('express').Router();

  function emitDeletedMessages(convId, messageIds, members = []) {
    messageIds.forEach((msgId) => {
      const payload = { convId, msgId };
      io.to(convId).emit('message:deleted', payload);
      members.forEach((memberUid) => {
        const sockets = onlineUsers[memberUid];
        if (sockets) sockets.forEach((sid) => io.to(sid).emit('message:deleted', payload));
      });
    });
  }

  // ─── REST: Gebruikersprofiel opslaan ─────────────────────────────────────────
  router.post('/api/users', verifyAuth, async (req, res) => {
    try {
      const { uid, displayName, email, photoURL, role } = req.body;
      if (!uid || !validEmail(email)) return res.status(400).json({ error: 'uid en geldig e-mailadres zijn verplicht' });
      if (req.uid !== uid) return res.status(403).json({ error: 'Geen toegang.' });

      const name = displayName || email.split('@')[0];
      const updateData = { uid, displayName: name, email, photoURL: photoURL || '', updatedAt: admin.firestore.FieldValue.serverTimestamp(), online: true };
      // Role mag alleen worden gezet bij aanmaken of upgraden van 'user' naar 'parent'
      // 'child' en 'parent' mogen nooit verlaagd worden via client-request
      const existingDoc = await db.collection('users').doc(uid).get();
      if (!existingDoc.exists && role === 'parent') updateData.role = 'parent';
      else if (!existingDoc.exists) updateData.role = 'user';
      else if (existingDoc.data()?.role === 'user' && role === 'parent') updateData.role = 'parent';
      await db.collection('users').doc(uid).set(updateData, { merge: true });

      // memberNames bijwerken in alle gesprekken van deze gebruiker
      const convs = await db.collection('conversations').where('members', 'array-contains', uid).get();
      if (!convs.empty) {
        const batch = db.batch();
        convs.docs.forEach(d => batch.update(d.ref, { [`memberNames.${uid}`]: name }));
        await batch.commit();
      }

      res.json({ success: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout' });
    }
  });

  router.post('/api/users/sync-self', verifyAuth, async (req, res) => {
    try {
      const uid = req.uid;
      const { displayName, email, photoURL, username, role } = req.body || {};
      const existingDoc = await db.collection('users').doc(uid).get();
      const existing = existingDoc.exists ? existingDoc.data() || {} : {};
      const cleanUsername = typeof username === 'string' ? username.trim().toLowerCase() : existing.username || null;
      const existingRole = existing.role || null;
      const safeRole = !existingRole || (existingRole === 'user' && role === 'parent')
        ? (role === 'parent' ? 'parent' : 'user')
        : existingRole;
      const nextUser = {
        uid,
        displayName: displayName || existing.displayName || email || existing.email || uid,
        email: email || existing.email || null,
        photoURL: photoURL || existing.photoURL || '',
        username: cleanUsername || null,
        role: safeRole,
        status: existing.status || 'active',
        parentId: existing.parentId || existing.parentUid || existing.managedByParentId || null,
        parentIds: existing.parentIds || (existing.parentId ? [existing.parentId] : []),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        online: true,
      };

      if (!existingDoc.exists) {
        nextUser.createdAt = admin.firestore.FieldValue.serverTimestamp();
      }

      await db.collection('users').doc(uid).set(nextUser, { merge: true });
      await ensureParentChildContacts(uid, { ...existing, ...nextUser });

      res.json({ success: true, ok: true, uid });
    } catch (err) {
      console.error('sync-self fout:', err);
      res.status(500).json({ error: 'Serverfout' });
    }
  });

  // ─── REST: Gebruikersnaam opzoeken voor login (openbaar — geen auth) ──────────
  router.get('/api/users/lookup-username', lookupUsernameLimiter, async (req, res) => {
    try {
      const { username } = req.query;
      if (!username || typeof username !== 'string') return res.status(400).json({ error: 'Gebruikersnaam verplicht.' });
      const clean = username.trim().toLowerCase();
      const snap = await db.collection('users').where('username', '==', clean).limit(1).get();
      if (snap.empty) return res.status(404).json({ error: 'Gebruikersnaam niet gevonden.' });
      // Geef alleen terug dat de gebruiker bestaat — intern e-mailadres niet tonen
      res.json({ exists: true, email: `${clean}@pulse.internal` });
    } catch (err) { res.status(500).json({ error: 'Serverfout' }); }
  });

  // ─── REST: Gebruiker zoeken op e-mailadres, pulse.internal of gebruikersnaam ──
  router.get('/api/users/search', verifyAuth, async (req, res) => {
    try {
      const query = normalizeIdentifier(req.query.q || req.query.email || '');
      if (!query) return res.status(400).json({ error: 'Voer een e-mailadres of gebruikersnaam in.' });
      if (!validEmail(query) && !USERNAME_REGEX.test(query)) {
        return res.status(400).json({ error: 'Zoek op een geldig e-mailadres of gebruikersnaam.' });
      }

      const user = await findUserByIdentifier(query);
      if (!user) return res.status(404).json({ error: 'Gebruiker niet gevonden' });

      res.json({ uid: user.uid, displayName: user.displayName, email: user.email, photoURL: user.photoURL, username: user.username || null });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout' });
    }
  });

  // ─── REST: Gesprekken ophalen ─────────────────────────────────────────────────
  router.get('/api/conversations/:uid', verifyAuth, async (req, res) => {
    try {
      const { uid } = req.params;
      if (req.uid !== uid) return res.status(403).json({ error: 'Geen toegang.' });
      let snap;
      try {
        snap = await db.collection('conversations')
          .where('members', 'array-contains', uid)
          .orderBy('updatedAt', 'desc')
          .limit(50)
          .get();
      } catch (queryError) {
        if (!isFirestoreMissingIndexError(queryError)) throw queryError;
        console.warn('[Pulse] Firestore index ontbreekt voor conversations query; fallback zonder orderBy wordt gebruikt.');
        snap = await db.collection('conversations')
          .where('members', 'array-contains', uid)
          .limit(200)
          .get();
      }

      const visibleConversationDocs = snap.docs
        .filter((docSnap) => !(docSnap.data().deletedFor || []).includes(uid));
      const orphanedDirectConversationIds = new Set();

      await Promise.all(visibleConversationDocs.map(async (docSnap) => {
        const conversation = docSnap.data() || {};
        const uniqueMembers = [...new Set((conversation.members || []).filter(Boolean))];
        if (conversation.isGroup || uniqueMembers.length !== 2 || !uniqueMembers.includes(uid)) return;

        const otherUid = uniqueMembers.find((memberUid) => memberUid !== uid);
        const otherUser = await db.collection('users').doc(otherUid).get();
        if (!otherUser.exists) orphanedDirectConversationIds.add(docSnap.id);
      }));

      const orphanedConversationDocs = visibleConversationDocs
        .filter((docSnap) => orphanedDirectConversationIds.has(docSnap.id));
      await Promise.all(orphanedConversationDocs.map((docSnap) => (
        deleteConversationAndMessages(docSnap.ref).catch((error) => {
          console.error('Verwijderen verweesd gesprek mislukt:', error);
          orphanedDirectConversationIds.delete(docSnap.id);
        })
      )));

      const convs = visibleConversationDocs
        .filter((docSnap) => !orphanedDirectConversationIds.has(docSnap.id))
        .map(d => ({ id: d.id, ...d.data() }))
        .sort((a, b) => toMillis(b.updatedAt) - toMillis(a.updatedAt))
        .slice(0, 50);

      const staleSummaryUpdates = [];
      await Promise.all(convs.map(async (conv) => {
        if (conv.isGroup) return;
        const historyRules = await resolveConversationHistoryRules(conv.members || []);
        const isAttachmentSummary = conv.lastMessageType === 'attachment';
        const isContactSummary = conv.lastMessageType === 'contact';
        const isCallSummary = conv.lastMessageType === 'call';

        const shouldHidePreview = Number(historyRules?.chatRetentionDays ?? COMM_RETENTION_DAYS) === 0;

        if (!shouldHidePreview || isAttachmentSummary || isContactSummary || isCallSummary) return;

        if (conv.lastMessage || conv.lastMessageAt || conv.lastMessageType) {
          const update = {
            lastMessage: admin.firestore.FieldValue.delete(),
            lastMessageAt: admin.firestore.FieldValue.delete(),
            lastMessageType: admin.firestore.FieldValue.delete(),
          };
          staleSummaryUpdates.push(
            db.collection('conversations').doc(conv.id).update(update).catch(() => {})
          );
        }

        conv.lastMessage = '';
        delete conv.lastMessageAt;
        delete conv.lastMessageType;
      }));

      if (staleSummaryUpdates.length > 0) {
        await Promise.all(staleSummaryUpdates);
      }

      // Alleen leden van gesprekken van de ingelogde gebruiker worden aangevuld.
      // Firebase accepteert maximaal 100 gebruikers per aanvraag.
      const uidsNeeded = new Set();
      convs.forEach(c => {
        (c.members || []).forEach(m => {
          if (m && !c.memberEmails?.[m]) uidsNeeded.add(m);
        });
      });
      const emailMap = {};
      const missingUids = [...uidsNeeded];
      for (let offset = 0; offset < missingUids.length; offset += 100) {
        try {
          const results = await admin.auth().getUsers(
            missingUids.slice(offset, offset + 100).map(uid => ({ uid }))
          );
          results.users.forEach(u => { if (u.email) emailMap[u.uid] = u.email; });
        } catch (error) {
          console.warn('[Pulse] E-mailadressen van gespreksleden ophalen mislukt:', error.message);
        }
      }
      convs.forEach(c => {
        c.memberEmails = { ...(c.memberEmails || {}) };
        (c.members || []).forEach(m => {
          if (!c.memberEmails[m] && emailMap[m]) c.memberEmails[m] = emailMap[m];
        });
      });

      res.json(convs);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout' });
    }
  });

  // ─── REST: Berichten ophalen ──────────────────────────────────────────────────
  router.get('/api/messages/:convId', verifyAuth, async (req, res) => {
    try {
      const { convId } = req.params;
      const uid = req.uid;
      const limit = parseInt(req.query.limit) || 50;

      const convDoc = await db.collection('conversations').doc(convId).get();
      if (!convDoc.exists) return res.status(404).json({ error: 'Gesprek niet gevonden.' });
      const convData = convDoc.data();
      if (!(convData.members || []).includes(uid)) return res.status(403).json({ error: 'Geen toegang tot dit gesprek.' });

      let query = db.collection('conversations').doc(convId)
        .collection('messages')
        .orderBy('createdAt', 'desc')
        .limit(limit);

      const clearedAt = convData.clearedAt?.[uid];
      if (clearedAt) query = query.where('createdAt', '>', clearedAt);

      const snap = await query.get();
      const msgs = snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(m => !(m.deletedFor || []).includes(uid))
        .reverse();
      res.json(msgs);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout' });
    }
  });

  // Controleer alleen het bestaan van bekende berichten, niet hun inhoud.
  // Een volledige feed is hiervoor niet geschikt: die kan gepagineerd zijn of
  // alleen nog niet afgeleverde berichten bevatten.
  router.post('/api/messages/:convId/existence', verifyAuth, async (req, res) => {
    try {
      const ids = req.body?.messageIds;
      if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => typeof id !== 'string' || !id || id.length > 500 || id.includes('/'))) {
        return res.status(400).json({ error: 'Ongeldige berichtlijst.' });
      }
      const convRef = db.collection('conversations').doc(req.params.convId);
      const conversation = await convRef.get();
      if (!conversation.exists) return res.status(404).json({ error: 'Gesprek niet gevonden.' });
      if (!(conversation.data()?.members || []).includes(req.uid)) return res.status(403).json({ error: 'Geen toegang tot dit gesprek.' });
      const uniqueIds = [...new Set(ids)];
      const snapshots = await Promise.all(uniqueIds.map(id => convRef.collection('messages').doc(id).get()));
      return res.json({ missingMessageIds: uniqueIds.filter((_, index) => !snapshots[index].exists) });
    } catch (error) {
      console.error('[Pulse] Berichtcontrole mislukt:', error.message);
      return res.status(500).json({ error: 'Berichtcontrole mislukt.' });
    }
  });

  // ─── REST: Emoji-reactie op bericht ───────────────────────────────────────
  router.post('/api/messages/:convId/:msgId/react', verifyAuth, async (req, res) => {
    try {
      const { convId, msgId } = req.params;
      const { emoji } = req.body || {};
      const uid = req.uid;

      if (!emoji || typeof emoji !== 'string') {
        return res.status(400).json({ error: 'Ongeldige reactie.' });
      }

      const convDoc = await db.collection('conversations').doc(convId).get();
      if (!convDoc.exists) return res.status(404).json({ error: 'Gesprek niet gevonden.' });
      const convData = convDoc.data() || {};
      const members = convData.members || [];
      if (!members.includes(uid)) return res.status(403).json({ error: 'Geen toegang tot dit gesprek.' });

      const msgRef = db.collection('conversations').doc(convId).collection('messages').doc(msgId);
      const msgDoc = await msgRef.get();
      if (!msgDoc.exists) return res.status(404).json({ error: 'Bericht niet gevonden.' });

      const currentReactors = (msgDoc.data().reactions || {})[emoji] || [];
      const hasReacted = currentReactors.includes(uid);
      const field = `reactions.${emoji}`;

      await msgRef.update({
        [field]: hasReacted
          ? admin.firestore.FieldValue.arrayRemove(uid)
          : admin.firestore.FieldValue.arrayUnion(uid),
      });

      const reactions = (await msgRef.get()).data().reactions || {};
      const conversationUpdate = hasReacted
        ? (
          convData.lastReactionMessageId === msgId
          && convData.lastReactionEmoji === emoji
          && convData.lastReactionReactorId === uid
            ? {
                lastReactionMessageId: admin.firestore.FieldValue.delete(),
                lastReactionEmoji: admin.firestore.FieldValue.delete(),
                lastReactionReactorId: admin.firestore.FieldValue.delete(),
                lastReactionAt: admin.firestore.FieldValue.delete(),
              }
            : null
        )
        : {
            lastReactionMessageId: msgId,
            lastReactionEmoji: emoji,
            lastReactionReactorId: uid,
            lastReactionAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          };
      if (conversationUpdate) await convDoc.ref.update(conversationUpdate);
      const payload = {
        convId,
        msgId,
        reactions,
        emoji,
        reactorId: uid,
        reactionAt: new Date().toISOString(),
      };

      io.to(convId).emit('message:reaction', payload);
      members.forEach(memberUid => {
        const sockets = onlineUsers[memberUid];
        if (sockets) sockets.forEach(sid => io.to(sid).emit('message:reaction', payload));
      });

      res.json({ success: true, reactions });
    } catch (err) {
      console.error('Fout bij reactie:', err);
      res.status(500).json({ error: 'Serverfout bij reactie' });
    }
  });

  // ─── REST: Bericht verwijderen ───────────────────────────────────────────────
  router.delete('/api/messages/:convId/:msgId', verifyAuth, async (req, res) => {
    try {
      const { convId, msgId } = req.params;
      const scope = req.query.scope === 'all' ? 'all' : 'self';
      const uid = req.uid;

      const convDoc2 = await db.collection('conversations').doc(convId).get();
      if (!convDoc2.exists || !(convDoc2.data().members || []).includes(uid)) return res.status(403).json({ error: 'Geen toegang tot dit gesprek.' });
      const msgRef = db.collection('conversations').doc(convId).collection('messages').doc(msgId);
      const msgDoc = await msgRef.get();
      if (!msgDoc.exists) return res.status(404).json({ error: 'Bericht niet gevonden' });

      if (scope === 'all') {
        // Alleen de afzender mag voor iedereen verwijderen
        if (msgDoc.data().senderId !== uid) return res.status(403).json({ error: 'Geen toegang.' });
        await msgRef.delete();
        // Stuur event naar iedereen in de room én rechtstreeks naar elk lid
        io.to(convId).emit('message:deleted', { convId, msgId });
        const convDoc = await db.collection('conversations').doc(convId).get();
        const members = convDoc.exists ? (convDoc.data().members || []) : [];
        members.forEach(memberUid => {
          const sockets = onlineUsers[memberUid];
          if (sockets) sockets.forEach(sid => io.to(sid).emit('message:deleted', { convId, msgId }));
        });
      } else {
        // Voor mezelf: voeg uid toe aan deletedFor array
        await msgRef.update({ deletedFor: admin.firestore.FieldValue.arrayUnion(uid) });
      }

      res.json({ success: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout' });
    }
  });

  // ─── REST: Gesprek verwijderen (soft delete per gebruiker) ───────────────────
  router.delete('/api/conversations/:convId', verifyAuth, async (req, res) => {
    try {
      const { convId } = req.params;
      const uid = req.uid;

      const convRef = db.collection('conversations').doc(convId);
      const convDoc = await convRef.get();
      if (!convDoc.exists) return res.status(404).json({ error: 'Niet gevonden' });

      const convData = convDoc.data() || {};
      const members = convData.members || [];
      if (!members.includes(uid)) return res.status(403).json({ error: 'Geen toegang tot dit gesprek.' });

      // Een expliciete chatverwijdering wist onmiddellijk de eigen inhoud.
      // Inhoud van andere deelnemers blijft voor hen beschikbaar.
      const deletedMessageIds = await removeAuthoredConversationItems(convRef, uid, {
        hideConversation: true,
      });
      emitDeletedMessages(convId, deletedMessageIds, members);

      res.json({ success: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout bij verwijderen' });
    }
  });

  router.delete('/api/conversations/:convId/clear', verifyAuth, async (req, res) => {
    try {
      const { convId } = req.params;
      const uid = req.uid;

      const convRef = db.collection('conversations').doc(convId);
      const convDoc = await convRef.get();
      if (!convDoc.exists) return res.status(404).json({ error: 'Niet gevonden' });

      const convData = convDoc.data() || {};
      const members = convData.members || [];
      if (!members.includes(uid)) return res.status(403).json({ error: 'Geen toegang.' });

      // Ook wissen is een expliciete verwijderactie: eigen inhoud gaat direct
      // uit de database, terwijl de chat beschikbaar blijft voor nieuwe inhoud.
      const deletedMessageIds = await removeAuthoredConversationItems(convRef, uid);
      emitDeletedMessages(convId, deletedMessageIds, members);

      io.to(convId).emit('conversation:cleared', { convId, uid });
      const sockets = onlineUsers[uid];
      if (sockets) sockets.forEach((sid) => io.to(sid).emit('conversation:cleared', { convId, uid }));

      res.json({ success: true, convId });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout bij wissen' });
    }
  });

  router.delete('/api/conversations/:convId/hard', verifyAuth, async (req, res) => {
    try {
      const { convId } = req.params;
      const mode = req.query.mode === 'delete' ? 'delete' : 'clear';
      const uid = req.uid;

      const convRef = db.collection('conversations').doc(convId);
      const convDoc = await convRef.get();
      if (!convDoc.exists) return res.status(404).json({ error: 'Niet gevonden' });

      const convData = convDoc.data() || {};
      const members = convData.members || [];
      if (!members.includes(uid)) return res.status(403).json({ error: 'Geen toegang.' });
      const deletedMessageIds = await removeAuthoredConversationItems(convRef, uid, {
        hideConversation: mode === 'delete',
      });
      emitDeletedMessages(convId, deletedMessageIds, members);

      res.json({ success: true, mode });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout bij volledig verwijderen' });
    }
  });

  // ─── REST: Account verwijderen ───────────────────────────────────────────────
  router.delete('/api/account/:uid', verifyAuth, strictLimiter, async (req, res) => {
    try {
      const { uid } = req.params;
      if (!uid) return res.status(400).json({ error: 'uid is verplicht' });
      if (req.uid !== uid) return res.status(403).json({ error: 'Geen toegang.' });

      const userDoc = await db.collection('users').doc(uid).get();
      if (!userDoc.exists) return res.status(404).json({ error: 'Account niet gevonden.' });

      const isParent = userDoc.data()?.role === 'parent';
      if (!isParent) {
        return res.status(403).json({
          error: 'Een kindaccount kan niet zelf worden verwijderd. Alleen een ouder kan een kindaccount verwijderen.',
        });
      }

      // 1. Als ouder: verwijder gekoppelde kindaccounts eerst (cascade)
      // Auth-verwijdering van elk kind eerst — als dat mislukt stoppen we.
      if (isParent) {
        const childrenSnap = await db.collection('users').where('parentId', '==', uid).get();
        for (const childDoc of childrenSnap.docs) {
          await deleteAuthUser(childDoc.id); // gooit bij mislukking
          await deleteAccountData(childDoc.id);
        }
      }

      // 2. Verwijder Firebase Auth EERST — als dit mislukt, raken we Firestore niet aan.
      await deleteAuthUser(uid);

      // 3. Verwijder alle Firestore- en Storage-data
      await deleteAccountData(uid);

      res.json({ success: true });
    } catch (err) {
      console.error('Account verwijderen mislukt:', err);
      res.status(500).json({ error: 'Serverfout bij verwijderen account' });
    }
  });

  // ─── REST: Profielfoto ophalen ────────────────────────────────────────────────
  router.get('/api/users/:uid/photo', verifyAuth, async (req, res) => {
    try {
      const { uid } = req.params;
      if (req.uid !== uid) return res.status(403).json({ error: 'Geen toegang.' });
      const userDoc = await db.collection('users').doc(uid).get();
      if (!userDoc.exists) return res.status(404).json({ error: 'Gebruiker niet gevonden.' });
      res.json({ photoURL: userDoc.data().photoURL || null });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout' });
    }
  });

  // ─── REST: Profielfoto opslaan ────────────────────────────────────────────────
  router.post('/api/users/:uid/photo', verifyAuth, async (req, res) => {
    try {
      const { uid } = req.params;
      if (req.uid !== uid) return res.status(403).json({ error: 'Geen toegang.' });
      const { photoURL } = req.body;
      if (!photoURL || typeof photoURL !== 'string') return res.status(400).json({ error: 'photoURL is verplicht.' });
      await db.collection('users').doc(uid).update({ photoURL });
      res.json({ success: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout' });
    }
  });

  // ─── REST: Contact blokkeren ──────────────────────────────────────────────────
  router.post('/api/users/:uid/block', verifyAuth, strictLimiter, async (req, res) => {
    try {
      const { uid } = req.params;
      const { targetUid } = req.body;
      if (req.uid !== uid) return res.status(403).json({ error: 'Geen toegang.' });
      if (!targetUid || typeof targetUid !== 'string') return res.status(400).json({ error: 'targetUid is verplicht.' });
      if (targetUid === uid) return res.status(400).json({ error: 'Je kunt jezelf niet blokkeren.' });

      const [userDoc, targetDoc] = await Promise.all([
        db.collection('users').doc(uid).get(),
        db.collection('users').doc(targetUid).get(),
      ]);
      const userData = userDoc.data() || {};
      const targetData = targetDoc.data() || {};
      if (isChildTryingToManageParent(userData, targetData)) {
        return res.status(403).json({ error: 'Een kindaccount kan geen ouderaccount blokkeren.' });
      }

      await db.collection('users').doc(uid).update({
        blockedUsers: admin.firestore.FieldValue.arrayUnion(targetUid),
      });

      // Parent notificatie
      const targetName = targetDoc.exists ? (targetData.displayName || targetUid) : targetUid;
      const parentId = userData.parentId;
      const childName = userData.displayName || uid;

      if (parentId) {
        const description = `${childName} heeft ${targetName} geblokkeerd.`;
        db.collection('parentActivities').add({
          parentId, childUid: uid, childName,
          type: 'contact_blocked', description, targetName,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        }).catch(() => {});
        const parentSocket = getSocketId(parentId);
        if (parentSocket) io.to(parentSocket).emit('parent:activity', { type: 'contact_blocked', description, childName });
        sendPush(parentId,
          { title: 'Pulse — Contact geblokkeerd', body: description },
          { type: 'contact_blocked' }
        ).catch(() => {});
      }

      res.json({ success: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout' });
    }
  });

  // ─── REST: Contact deblokkeren ────────────────────────────────────────────────
  router.post('/api/users/:uid/unblock', verifyAuth, strictLimiter, async (req, res) => {
    try {
      const { uid } = req.params;
      const { targetUid } = req.body;
      if (req.uid !== uid) return res.status(403).json({ error: 'Geen toegang.' });
      if (!targetUid || typeof targetUid !== 'string') return res.status(400).json({ error: 'targetUid is verplicht.' });

      // Weiger als contact geblokkeerd is door ouder
      const preCheckDoc = await db.collection('users').doc(uid).get();
      const blockedByParent = preCheckDoc.data()?.blockedByParent || [];
      if (blockedByParent.includes(targetUid)) {
        return res.status(403).json({ error: 'Dit contact is geblokkeerd door je ouder en kan niet worden gedeblokkeerd.' });
      }

      await db.collection('users').doc(uid).update({
        blockedUsers: admin.firestore.FieldValue.arrayRemove(targetUid),
      });

      // Parent notificatie
      const [userDoc, targetDoc] = await Promise.all([
        db.collection('users').doc(uid).get(),
        db.collection('users').doc(targetUid).get(),
      ]);
      const userData = userDoc.data() || {};
      const targetName = targetDoc.exists ? (targetDoc.data().displayName || targetUid) : targetUid;
      const parentId = userData.parentId;
      const childName = userData.displayName || uid;

      if (parentId) {
        const description = `${childName} heeft ${targetName} gedeblokkeerd.`;
        db.collection('parentActivities').add({
          parentId, childUid: uid, childName,
          type: 'contact_unblocked', description, targetName,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        }).catch(() => {});
        const parentSocket = getSocketId(parentId);
        if (parentSocket) io.to(parentSocket).emit('parent:activity', { type: 'contact_unblocked', description, childName });
        sendPush(parentId,
          { title: 'Pulse — Contact gedeblokkeerd', body: description },
          { type: 'contact_unblocked' }
        ).catch(() => {});
      }

      res.json({ success: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout' });
    }
  });

  // ─── REST: Geblokkeerde contacten ophalen ──────────────────────────────────────
  router.get('/api/users/:uid/blocked', verifyAuth, async (req, res) => {
    try {
      const { uid } = req.params;
      if (req.uid !== uid) return res.status(403).json({ error: 'Geen toegang.' });
      const userDoc = await db.collection('users').doc(uid).get();
      const blockedUids        = userDoc.exists ? (userDoc.data().blockedUsers    || []) : [];
      const parentBlockedUids  = userDoc.exists ? (userDoc.data().blockedByParent || []) : [];
      if (blockedUids.length === 0) return res.json({ contacts: [], parentBlockedUids });
      const docs = await Promise.all(blockedUids.map(bUid => db.collection('users').doc(bUid).get()));
      const contacts = docs
        .filter(d => d.exists)
        .map(d => ({ uid: d.id, displayName: d.data().displayName, email: d.data().email, photoURL: d.data().photoURL || null, isBlockedByParent: parentBlockedUids.includes(d.id) }));
      res.json({ contacts, parentBlockedUids });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Serverfout' });
    }
  });

  router.get('/api/users/:uid/history-settings', verifyAuth, async (req, res) => {
    try {
      const { uid } = req.params;
      if (req.uid !== uid) return res.status(403).json({ error: 'Geen toegang.' });
      const historyRules = await getUserHistoryRules(uid);
      res.json({
        historyRules: {
          ...historyRules,
          options: HISTORY_RETENTION_OPTIONS_DAYS,
          defaultRetentionDays: DEFAULT_HISTORY_RETENTION_DAYS,
        },
      });
    } catch (err) {
      console.error('history-settings ophalen mislukt:', err);
      res.status(500).json({ error: 'Serverfout' });
    }
  });

  return router;
};
