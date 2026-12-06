const firestoreIndexes = require('../firestore.indexes.json');

describe('Firestore index contract', () => {
  test('the published announcements query has its required composite index', () => {
    expect(firestoreIndexes.indexes).toContainEqual({
      collectionGroup: 'announcements',
      queryScope: 'COLLECTION',
      fields: [
        { fieldPath: 'status', order: 'ASCENDING' },
        { fieldPath: 'publishedAt', order: 'DESCENDING' },
        { fieldPath: '__name__', order: 'DESCENDING' },
      ],
    });
  });
});
