const router = require('express').Router();
const { admin, db } = require('../firebase');
const { verifyAuth } = require('../middleware');
const { sendAnnouncementPush } = require('../push');
const { AnnouncementAiError, generateAnnouncementDraft, generateAnnouncementImage } = require('../announcementAi');

function adminEmails() {
  return new Set(String(process.env.PULSE_ADMIN_EMAILS || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean));
}
function requirePulseAdmin(req, res, next) {
  if (!adminEmails().has(String(req.auth?.email || '').toLowerCase())) return res.status(403).json({ error: 'pulse_admin_required' });
  next();
}
function normalizeAnnouncementImage(value, uid) {
  const imageUrl = typeof value?.imageUrl === 'string' ? value.imageUrl.trim() : '';
  const imagePath = typeof value?.imagePath === 'string' ? value.imagePath.trim() : '';
  if (!imageUrl && !imagePath) return {};

  const userPrefix = `announcements/${uid}/`;
  if (!imageUrl || !imagePath.startsWith(userPrefix) || imageUrl.length > 2048 || imagePath.length > 512) return null;
  try {
    if (new URL(imageUrl).protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return { imageUrl, imagePath };
}

function normalizeAudience(value) {
  return ['all', 'parent', 'child'].includes(value) ? value : null;
}

function canReceiveAnnouncement(announcement, role) {
  const audience = announcement?.audience || 'all';
  return audience === 'all' || audience === role;
}

function validAnnouncement(value, uid) {
  return value && ['tip', 'storing', 'veiligheid', 'update', 'feature', 'nieuws'].includes(value.type)
    && typeof value.title === 'string' && value.title.trim().length > 0 && value.title.trim().length <= 120
    && typeof value.body === 'string' && value.body.trim().length > 0 && value.body.trim().length <= 2000
    && normalizeAnnouncementImage(value, uid) !== null
    && normalizeAudience(value.audience || 'all') !== null;
}

function announcementResponse(doc) {
  return { id: doc.id, ...doc.data() };
}

function announcementSortTime(announcement = {}) {
  const value = announcement.updatedAt || announcement.publishedAt || announcement.createdAt;
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (Number.isFinite(value?.seconds)) return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6);
  if (value instanceof Date) return value.getTime();
  const parsed = new Date(value || 0).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortAnnouncementResponses(documents) {
  return documents
    .map(announcementResponse)
    // Older official announcements predate the management console and do not
    // have updatedAt. Sort in the API after reading the small admin set so
    // they remain visible beside newly managed announcements.
    .sort((left, right) => announcementSortTime(right) - announcementSortTime(left));
}

function auditPayload({ action, announcementId, announcement, uid }) {
  return {
    action,
    announcementId,
    type: announcement.type,
    audience: announcement.audience || 'all',
    title: announcement.title,
    actorUid: uid,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  };
}

function scheduledDate(value) {
  const date = new Date(value?.scheduledAt);
  if (Number.isNaN(date.getTime()) || date.getTime() < Date.now() + 60 * 1000) return null;
  if (date.getTime() > Date.now() + 366 * 24 * 60 * 60 * 1000) return null;
  return date;
}

router.get('/api/announcements', verifyAuth, async (req, res) => {
  const snapshot = await db.collection('announcements').where('status', '==', 'published').orderBy('publishedAt', 'desc').limit(100).get();
  const profile = await db.collection('users').doc(req.uid).get();
  const role = profile.data()?.role;
  const visibleDocs = snapshot.docs.filter((doc) => canReceiveAnnouncement(doc.data(), role));
  const announcements = await Promise.all(visibleDocs.map(async (doc) => {
    const likedByCurrentUser = (await doc.ref.collection('likes').doc(req.uid).get()).exists;
    return { ...announcementResponse(doc), likedByCurrentUser };
  }));
  res.json({ announcements });
});

// A like is private engagement metadata: one document per account and
// announcement. It never exposes E2EE content or a list of other users.
router.post('/api/announcements/:id/like', verifyAuth, async (req, res) => {
  const announcementRef = db.collection('announcements').doc(req.params.id);
  const reactionRef = announcementRef.collection('likes').doc(req.uid);
  const result = await db.runTransaction(async (transaction) => {
    const [announcementSnapshot, reactionSnapshot] = await Promise.all([
      transaction.get(announcementRef),
      transaction.get(reactionRef),
    ]);
    if (!announcementSnapshot.exists || announcementSnapshot.data()?.status !== 'published') {
      const error = new Error('announcement_not_likeable');
      error.code = 'announcement_not_likeable';
      throw error;
    }
    const alreadyLiked = reactionSnapshot.exists;
    if (alreadyLiked) transaction.delete(reactionRef);
    else transaction.set(reactionRef, { createdAt: admin.firestore.FieldValue.serverTimestamp() });
    const currentCount = Math.max(0, Number(announcementSnapshot.data()?.likeCount || 0));
    const likeCount = Math.max(0, currentCount + (alreadyLiked ? -1 : 1));
    transaction.update(announcementRef, {
      likeCount,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { liked: !alreadyLiked, likeCount };
  });
  res.json({ ok: true, ...result });
});

router.get('/api/admin/announcements/access', verifyAuth, (req, res) => {
  res.json({ isPulseAdmin: adminEmails().has(String(req.auth?.email || '').toLowerCase()) });
});

router.get('/api/admin/announcements', verifyAuth, requirePulseAdmin, async (_req, res) => {
  const snapshot = await db.collection('announcements').limit(200).get();
  res.json({ announcements: sortAnnouncementResponses(snapshot.docs).slice(0, 100) });
});

router.get('/api/admin/announcements/audit', verifyAuth, requirePulseAdmin, async (_req, res) => {
  const snapshot = await db.collection('announcementAudit').orderBy('createdAt', 'desc').limit(100).get();
  res.json({ entries: snapshot.docs.map(announcementResponse) });
});

router.post('/api/admin/announcements/generate', verifyAuth, requirePulseAdmin, async (req, res) => {
  try {
    const draft = await generateAnnouncementDraft(req.body || {});
    res.json({ ok: true, draft });
  } catch (error) {
    if (error instanceof AnnouncementAiError) {
      const status = error.code === 'invalid_generation_request' ? 400 : error.code === 'ai_not_configured' ? 503 : 502;
      return res.status(status).json({ error: error.code });
    }
    console.error('[Pulse announcement AI] Unexpected generation error', error);
    res.status(502).json({ error: 'ai_generation_failed' });
  }
});

router.post('/api/admin/announcements/generate-image', verifyAuth, requirePulseAdmin, async (req, res) => {
  try {
    const image = await generateAnnouncementImage({ ...req.body, uid: req.uid });
    res.json({ ok: true, image });
  } catch (error) {
    if (error instanceof AnnouncementAiError) {
      const status = error.code === 'invalid_generation_request' ? 400 : error.code === 'ai_not_configured' ? 503 : 502;
      return res.status(status).json({ error: error.code });
    }
    console.error('[Pulse announcement image AI] Unexpected generation error', error);
    res.status(502).json({ error: 'ai_image_generation_failed' });
  }
});

router.post('/api/admin/announcements', verifyAuth, requirePulseAdmin, async (req, res) => {
  const value = req.body || {};
  if (!validAnnouncement(value, req.uid)) return res.status(400).json({ error: 'invalid_announcement' });
  const image = normalizeAnnouncementImage(value, req.uid);
  const now = admin.firestore.FieldValue.serverTimestamp();
  const doc = db.collection('announcements').doc();
  const announcement = {
    type: value.type, title: value.title.trim(), body: value.body.trim(), audience: normalizeAudience(value.audience || 'all'),
    status: 'draft', createdBy: req.uid, createdAt: now, updatedAt: now, ...image,
  };
  const batch = db.batch();
  batch.set(doc, announcement);
  batch.set(db.collection('announcementAudit').doc(), auditPayload({ action: 'draft_created', announcementId: doc.id, announcement, uid: req.uid }));
  await batch.commit();
  res.status(201).json({ ok: true, id: doc.id, status: 'draft' });
});

router.put('/api/admin/announcements/:id', verifyAuth, requirePulseAdmin, async (req, res) => {
  const value = req.body || {};
  if (!validAnnouncement(value, req.uid)) return res.status(400).json({ error: 'invalid_announcement' });
  const image = normalizeAnnouncementImage(value, req.uid);
  const ref = db.collection('announcements').doc(req.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.status !== 'draft') return res.status(404).json({ error: 'announcement_not_editable' });
  const announcement = { type: value.type, title: value.title.trim(), body: value.body.trim(), audience: normalizeAudience(value.audience || 'all'), ...image };
  const imageUpdate = image.imageUrl
    ? image
    : { imageUrl: admin.firestore.FieldValue.delete(), imagePath: admin.firestore.FieldValue.delete() };
  const batch = db.batch();
  batch.update(ref, { ...announcement, ...imageUpdate, updatedAt: admin.firestore.FieldValue.serverTimestamp(), updatedBy: req.uid });
  batch.set(db.collection('announcementAudit').doc(), auditPayload({ action: 'draft_updated', announcementId: ref.id, announcement, uid: req.uid }));
  await batch.commit();
  res.json({ ok: true, id: ref.id, status: 'draft' });
});

// Drafts have never reached users, so an administrator may permanently remove
// one after an explicit UI confirmation. Published announcements use retract
// instead to preserve the public and audit history.
router.delete('/api/admin/announcements/:id', verifyAuth, requirePulseAdmin, async (req, res) => {
  const ref = db.collection('announcements').doc(req.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.status !== 'draft') {
    return res.status(404).json({ error: 'announcement_not_deletable' });
  }
  const announcement = snapshot.data();
  const batch = db.batch();
  batch.delete(ref);
  batch.set(db.collection('announcementAudit').doc(), auditPayload({
    action: 'draft_deleted', announcementId: ref.id, announcement, uid: req.uid,
  }));
  await batch.commit();
  res.json({ ok: true, id: ref.id, deleted: true });
});

router.post('/api/admin/announcements/:id/schedule', verifyAuth, requirePulseAdmin, async (req, res) => {
  const scheduleAt = scheduledDate(req.body || {});
  if (!scheduleAt) return res.status(400).json({ error: 'invalid_schedule_time' });
  const ref = db.collection('announcements').doc(req.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.status !== 'draft') return res.status(404).json({ error: 'announcement_not_schedulable' });
  const announcement = snapshot.data();
  const batch = db.batch();
  batch.update(ref, {
    status: 'scheduled',
    scheduledAt: admin.firestore.Timestamp.fromDate(scheduleAt),
    scheduledBy: req.uid,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  batch.set(db.collection('announcementAudit').doc(), auditPayload({ action: 'scheduled', announcementId: ref.id, announcement, uid: req.uid }));
  await batch.commit();
  res.json({ ok: true, id: ref.id, status: 'scheduled', scheduledAt: scheduleAt.toISOString() });
});

router.post('/api/admin/announcements/:id/cancel-schedule', verifyAuth, requirePulseAdmin, async (req, res) => {
  const ref = db.collection('announcements').doc(req.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.status !== 'scheduled') return res.status(404).json({ error: 'announcement_not_scheduled' });
  const announcement = snapshot.data();
  const batch = db.batch();
  batch.update(ref, {
    status: 'draft',
    scheduledAt: admin.firestore.FieldValue.delete(),
    scheduledBy: admin.firestore.FieldValue.delete(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  batch.set(db.collection('announcementAudit').doc(), auditPayload({ action: 'schedule_cancelled', announcementId: ref.id, announcement, uid: req.uid }));
  await batch.commit();
  res.json({ ok: true, id: ref.id, status: 'draft' });
});

// Een correctie wijzigt altijd het bestaande gepubliceerde bericht. Zo blijft
// er precies één openbare aankondiging zichtbaar, met de eerste
// publicatiedatum en een afzonderlijke gewijzigd-op-tijd.
router.post('/api/admin/announcements/:id/correct', verifyAuth, requirePulseAdmin, async (req, res) => {
  const value = req.body || {};
  if (!validAnnouncement(value, req.uid)) return res.status(400).json({ error: 'invalid_announcement' });
  const image = normalizeAnnouncementImage(value, req.uid);
  const ref = db.collection('announcements').doc(req.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.status !== 'published') return res.status(404).json({ error: 'announcement_not_correctable' });
  const correctedAnnouncement = {
    type: value.type,
    title: value.title.trim(),
    body: value.body.trim(),
    audience: normalizeAudience(value.audience || 'all'),
    ...image,
  };
  const imageUpdate = image.imageUrl
    ? image
    : { imageUrl: admin.firestore.FieldValue.delete(), imagePath: admin.firestore.FieldValue.delete() };
  const batch = db.batch();
  batch.update(ref, {
    ...correctedAnnouncement,
    ...imageUpdate,
    correctedAt: admin.firestore.FieldValue.serverTimestamp(),
    correctedBy: req.uid,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  batch.set(db.collection('announcementAudit').doc(), auditPayload({ action: 'corrected', announcementId: ref.id, announcement: correctedAnnouncement, uid: req.uid }));
  await batch.commit();
  const result = await sendAnnouncementPush({ announcementId: ref.id, title: correctedAnnouncement.title, body: correctedAnnouncement.body, type: correctedAnnouncement.type, audience: correctedAnnouncement.audience });
  res.json({ ok: true, id: ref.id, ...result });
});

router.post('/api/admin/announcements/:id/retract', verifyAuth, requirePulseAdmin, async (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : '';
  const ref = db.collection('announcements').doc(req.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.status !== 'published') return res.status(404).json({ error: 'announcement_not_retractable' });
  const announcement = snapshot.data();
  const batch = db.batch();
  batch.update(ref, {
    status: 'retracted',
    retractedAt: admin.firestore.FieldValue.serverTimestamp(),
    retractedBy: req.uid,
    retractionReason: reason || null,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  batch.set(db.collection('announcementAudit').doc(), {
    ...auditPayload({ action: 'retracted', announcementId: ref.id, announcement, uid: req.uid }),
    ...(reason ? { reason } : {}),
  });
  await batch.commit();
  res.json({ ok: true, id: ref.id, status: 'retracted' });
});

router.post('/api/admin/announcements/:id/pin', verifyAuth, requirePulseAdmin, async (req, res) => {
  const ref = db.collection('announcements').doc(req.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.status !== 'published') return res.status(404).json({ error: 'announcement_not_pinnable' });
  const announcement = snapshot.data();
  const existing = await db.collection('announcements').where('pinned', '==', true).get();
  const batch = db.batch();
  existing.docs.forEach((doc) => batch.update(doc.ref, { pinned: false, updatedAt: admin.firestore.FieldValue.serverTimestamp() }));
  batch.update(ref, { pinned: true, pinnedAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  batch.set(db.collection('announcementAudit').doc(), auditPayload({ action: 'pinned', announcementId: ref.id, announcement, uid: req.uid }));
  await batch.commit();
  res.json({ ok: true, id: ref.id, pinned: true });
});

router.post('/api/admin/announcements/:id/unpin', verifyAuth, requirePulseAdmin, async (req, res) => {
  const ref = db.collection('announcements').doc(req.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.status !== 'published' || snapshot.data()?.pinned !== true) return res.status(404).json({ error: 'announcement_not_pinned' });
  const announcement = snapshot.data();
  const batch = db.batch();
  batch.update(ref, { pinned: false, pinnedAt: admin.firestore.FieldValue.delete(), updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  batch.set(db.collection('announcementAudit').doc(), auditPayload({ action: 'unpinned', announcementId: ref.id, announcement, uid: req.uid }));
  await batch.commit();
  res.json({ ok: true, id: ref.id, pinned: false });
});

router.post('/api/admin/announcements/:id/publish', verifyAuth, requirePulseAdmin, async (req, res) => {
  if (req.body?.confirmed !== true) return res.status(400).json({ error: 'publish_confirmation_required' });
  const ref = db.collection('announcements').doc(req.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.status !== 'draft') return res.status(404).json({ error: 'announcement_not_publishable' });
  const announcement = snapshot.data();
  const batch = db.batch();
  batch.update(ref, {
    status: 'published',
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    publishedAt: admin.firestore.FieldValue.serverTimestamp(),
    publishedBy: req.uid,
  });
  batch.set(db.collection('announcementAudit').doc(), auditPayload({ action: 'published', announcementId: ref.id, announcement, uid: req.uid }));
  await batch.commit();
  const result = await sendAnnouncementPush({ announcementId: snapshot.id, title: announcement.title, body: announcement.body, type: announcement.type, audience: announcement.audience || 'all' });
  res.json({ ok: true, ...result });
});

module.exports = router;
module.exports.announcementSortTime = announcementSortTime;
module.exports.sortAnnouncementResponses = sortAnnouncementResponses;
module.exports.normalizeAnnouncementImage = normalizeAnnouncementImage;
module.exports.normalizeAudience = normalizeAudience;
module.exports.canReceiveAnnouncement = canReceiveAnnouncement;
