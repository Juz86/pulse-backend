const firestoreIndexes = require('../firestore.indexes.json');

describe('Firestore index contract', () => {
  const expectIndex = (index) => expect(firestoreIndexes.indexes).toContainEqual(index);

  test('production composite indexes are tracked in source control', () => {
    expectIndex({
      collectionGroup: 'announcements',
      queryScope: 'COLLECTION',
      fields: [
        { fieldPath: 'status', order: 'ASCENDING' },
        { fieldPath: 'publishedAt', order: 'DESCENDING' },
        { fieldPath: '__name__', order: 'DESCENDING' },
      ],
    });
    expectIndex({
      collectionGroup: 'conversations',
      queryScope: 'COLLECTION',
      fields: [
        { fieldPath: 'members', arrayConfig: 'CONTAINS' },
        { fieldPath: 'updatedAt', order: 'DESCENDING' },
        { fieldPath: '__name__', order: 'DESCENDING' },
      ],
    });
    expectIndex({
      collectionGroup: 'messages',
      queryScope: 'COLLECTION',
      fields: [
        { fieldPath: 'conversationId', order: 'ASCENDING' },
        { fieldPath: 'createdAt', order: 'DESCENDING' },
        { fieldPath: '__name__', order: 'DESCENDING' },
      ],
    });
  });
});
