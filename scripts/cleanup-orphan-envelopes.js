#!/usr/bin/env node
'use strict';

// Scoped to conversations belonging to one user. Dry-run is the default.
// Message contents and identifiers are never printed.
async function cleanOrphanEnvelopes(db, uid, apply) {
  const conversations = await db.collection('conversations').where('members', 'array-contains', uid).get();
  const result = { conversations: conversations.size, candidateEnvelopes: 0, removed: 0, skipped: 0 };
  for (const conversation of conversations.docs) {
    const messages = await conversation.ref.collection('messages').listDocuments();
    for (const message of messages) {
      if ((await message.get()).exists) continue;
      const collections = await message.listCollections();
      const envelopes = collections.find((collection) => collection.id === 'deviceEnvelopes');
      if (!envelopes) continue;
      const envelopeDocs = await envelopes.listDocuments();
      for (const envelope of envelopeDocs) {
        // Do not discard any nested data, even if an envelope document is absent.
        if ((await envelope.listCollections()).length) { result.skipped++; continue; }
        if (!apply) {
          if ((await envelope.get()).exists) result.candidateEnvelopes++;
          continue;
        }
        const removed = await db.runTransaction(async (transaction) => {
          const [parent, child] = await Promise.all([transaction.get(message), transaction.get(envelope)]);
          if (parent.exists || !child.exists) return false;
          transaction.delete(envelope);
          return true;
        });
        if (removed) { result.candidateEnvelopes++; result.removed++; } else result.skipped++;
      }
    }
  }
  return result;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--apply') || args.length > 1) throw new Error('Gebruik zonder argumenten voor controle of met --apply voor opruimen.');
  const apply = args.includes('--apply');
  if (apply && process.env.PULSE_RETENTION_CONFIRM_PURGE !== 'DELETE_ORPHAN_ENVELOPES') {
    throw new Error('Voor opruimen is expliciete bevestiging vereist.');
  }
  const uid = process.env.PULSE_RETENTION_AUDIT_UID;
  if (!uid || String(process.env.FIREBASE_ENABLED).toLowerCase() !== 'true') {
    throw new Error('FIREBASE_ENABLED=true en PULSE_RETENTION_AUDIT_UID zijn vereist.');
  }
  const { db } = require('../src/firebase');
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', ...(await cleanOrphanEnvelopes(db, uid, apply)) }));
}

if (require.main === module) main().catch((error) => {
  console.error(`Opruimen mislukt: ${error.message}`);
  process.exitCode = 1;
});

module.exports = { cleanOrphanEnvelopes };
