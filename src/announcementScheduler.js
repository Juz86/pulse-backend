const { admin, db } = require('./firebase');
const { sendAnnouncementPush } = require('./push');

const RUN_INTERVAL_MS = 60 * 1000;

function auditEntry({ announcementId, announcement }) {
  return {
    action: 'scheduled_published',
    announcementId,
    type: announcement.type,
    title: announcement.title,
    actorUid: 'pulse-scheduler',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  };
}

// A transaction moves an item to "publishing" before FCM is contacted. This
// prevents duplicate sends when Railway briefly runs more than one instance.
async function claimScheduledAnnouncement(ref) {
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const announcement = snapshot.data();
    const scheduledAt = announcement?.scheduledAt?.toMillis?.() || 0;
    if (!snapshot.exists || announcement.status !== 'scheduled' || scheduledAt > Date.now()) return null;
    transaction.update(ref, {
      status: 'publishing',
      publishingStartedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return announcement;
  });
}

async function publishScheduledAnnouncements() {
  const now = admin.firestore.Timestamp.now();
  const snapshot = await db.collection('announcements')
    .where('status', '==', 'scheduled')
    .where('scheduledAt', '<=', now)
    .orderBy('scheduledAt', 'asc')
    .limit(25)
    .get();

  let published = 0;
  for (const doc of snapshot.docs) {
    const announcement = await claimScheduledAnnouncement(doc.ref);
    if (!announcement) continue;
    try {
      const push = await sendAnnouncementPush({
        announcementId: doc.id,
        title: announcement.title,
        body: announcement.body,
        type: announcement.type,
        audience: announcement.audience || 'all',
      });
      const batch = db.batch();
      batch.update(doc.ref, {
        status: 'published',
        publishedAt: admin.firestore.FieldValue.serverTimestamp(),
        publishedBy: 'pulse-scheduler',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        pushRecipientCount: push.recipientCount,
        pushSentCount: push.sentCount,
      });
      batch.set(db.collection('announcementAudit').doc(), auditEntry({ announcementId: doc.id, announcement }));
      await batch.commit();
      published += 1;
    } catch (error) {
      console.error(`[Announcements] Geplande publicatie ${doc.id} mislukt:`, error.message);
      await doc.ref.update({
        status: 'scheduled',
        lastPublishError: String(error.message || 'scheduled_publish_failed').slice(0, 240),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }).catch(() => {});
    }
  }
  return published;
}

function startAnnouncementScheduler() {
  if (String(process.env.FIREBASE_ENABLED || '').toLowerCase() !== 'true') return;
  const run = () => publishScheduledAnnouncements()
    .then((count) => { if (count) console.log(`[Announcements] ${count} ingeplande aankondiging(en) gepubliceerd`); })
    .catch((error) => console.error('[Announcements] Planner mislukt:', error.message));
  run();
  setInterval(run, RUN_INTERVAL_MS);
  console.log('[Announcements] Planner actief; controle elke minuut.');
}

module.exports = { publishScheduledAnnouncements, startAnnouncementScheduler };
