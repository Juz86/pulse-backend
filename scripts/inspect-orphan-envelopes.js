#!/usr/bin/env node
'use strict';

// Read-only inventory for conversations of one user. No message content,
// identifiers, or credentials are printed, and nothing is deleted.
const { db } = require('../src/firebase');

async function main() {
  const uid = process.env.PULSE_RETENTION_AUDIT_UID;
  if (!uid || String(process.env.FIREBASE_ENABLED).toLowerCase() !== 'true') {
    throw new Error('FIREBASE_ENABLED=true en PULSE_RETENTION_AUDIT_UID zijn vereist.');
  }
  const conversations = await db.collection('conversations').where('members', 'array-contains', uid).get();
  const result = { conversations: conversations.size, missingMessagesWithEnvelopes: 0, orphanEnvelopes: 0 };
  for (const conversation of conversations.docs) {
    const refs = await conversation.ref.collection('messages').listDocuments();
    for (let offset = 0; offset < refs.length; offset += 100) {
      const batch = refs.slice(offset, offset + 100);
      const snapshots = await db.getAll(...batch);
      for (let i = 0; i < snapshots.length; i++) {
        if (snapshots[i].exists) continue;
        const collections = await batch[i].listCollections();
        const envelopes = collections.find((collection) => collection.id === 'deviceEnvelopes');
        if (!envelopes) continue;
        const count = (await envelopes.count().get()).data().count;
        if (count > 0) {
          result.missingMessagesWithEnvelopes++;
          result.orphanEnvelopes += count;
        }
      }
    }
  }
  console.log(JSON.stringify(result));
}

main().catch((error) => {
  console.error(`Inventarisatie mislukt: ${error.message}`);
  process.exitCode = 1;
});
