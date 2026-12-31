'use strict';

const OPTIONS = [0, 1, 7, 30];
const DEFAULT_DAYS = 30;
function normalizeDays(value) {
  const parsed = Number(value);
  return OPTIONS.includes(parsed) ? parsed : DEFAULT_DAYS;
}
function messageExpiry(rules, now = Date.now()) {
  const days = normalizeDays(rules?.chatRetentionDays);
  return { chatRetentionDaysAtSend: days, retentionExpiresAt: new Date(now + days * 86400000).toISOString() };
}
function settingsCollectionForRole(role) { return role === 'child' ? 'child_settings' : 'parent_settings'; }
async function getSenderRetentionInTransaction(database, transaction, uid, role) {
  const settings = await transaction.get(database.collection(settingsCollectionForRole(role)).doc(uid));
  return settings.exists ? (settings.data()?.historyRules || {}) : {};
}
async function storeMessageWithRetention(database, conversationRef, uid, message) {
  const messageRef = conversationRef.collection('messages').doc();
  await database.runTransaction(async (transaction) => {
    const user = await transaction.get(database.collection('users').doc(uid));
    const rules = await getSenderRetentionInTransaction(database, transaction, uid, user.data()?.role);
    transaction.set(messageRef, { ...message, ...messageExpiry(rules) });
  });
  return messageRef;
}
module.exports = { normalizeDays, messageExpiry, settingsCollectionForRole, getSenderRetentionInTransaction, storeMessageWithRetention };
