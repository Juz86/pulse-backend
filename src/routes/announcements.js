const router = require('express').Router();
const { admin, db } = require('../firebase');
const { verifyAuth } = require('../middleware');
const { sendAnnouncementPush } = require('../push');
const { AnnouncementAiError, generateAnnouncementDraft } = require('../announcementAi');

function adminEmails() {
  return new Set(String(process.env.PULSE_ADMIN_EMAILS || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean));
}
function requirePulseAdmin(req, res, next) {
  if (!adminEmails().has(String(req.auth?.email || '').toLowerCase())) return res.status(403).json({ error: 'pulse_admin_required' });
  next();
}
function validAnnouncement(value) {
  return value && ['tip', 'storing', 'veiligheid', 'update'].includes(value.type)
    && typeof value.title === 'string' && value.title.trim().length > 0 && value.title.trim().length <= 120
    && typeof value.body === 'string' && value.body.trim().length > 0 && value.body.trim().length <= 2000;
}

router.get('/api/announcements', verifyAuth, async (_req, res) => {
  const snapshot = await db.collection('announcements').where('status', '==', 'published').orderBy('publishedAt', 'desc').limit(100).get();
  res.json({ announcements: snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })) });
});

router.get('/api/admin/announcements/access', verifyAuth, (req, res) => {
  res.json({ isPulseAdmin: adminEmails().has(String(req.auth?.email || '').toLowerCase()) });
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

router.post('/api/admin/announcements', verifyAuth, requirePulseAdmin, async (req, res) => {
  const value = req.body || {};
  if (!validAnnouncement(value)) return res.status(400).json({ error: 'invalid_announcement' });
  const now = admin.firestore.FieldValue.serverTimestamp();
  const doc = await db.collection('announcements').add({
    type: value.type, title: value.title.trim(), body: value.body.trim(), audience: 'all',
    status: 'draft', createdBy: req.uid, createdAt: now, updatedAt: now,
  });
  res.status(201).json({ ok: true, id: doc.id, status: 'draft' });
});

router.post('/api/admin/announcements/:id/publish', verifyAuth, requirePulseAdmin, async (req, res) => {
  const ref = db.collection('announcements').doc(req.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.status !== 'draft') return res.status(404).json({ error: 'announcement_not_publishable' });
  const announcement = snapshot.data();
  await ref.update({ status: 'published', publishedAt: admin.firestore.FieldValue.serverTimestamp(), publishedBy: req.uid });
  const result = await sendAnnouncementPush({ announcementId: snapshot.id, title: announcement.title, body: announcement.body, type: announcement.type });
  res.json({ ok: true, ...result });
});

module.exports = router;
