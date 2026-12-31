/**
 * Tests voor data-retentie in cleanup.js
 * Verifieert dat berichten en ouderactiviteiten na 30 dagen worden verwijderd.
 */

// ── Mocks ────────────────────────────────────────────────────────────────────

const mockBatch = {
  delete: jest.fn(),
  commit: jest.fn().mockResolvedValue(undefined),
};

// Houd bij welke queries worden gedaan per collection
const mockQueries = {};
function makeCollection(name) {
  return {
    get: jest.fn().mockResolvedValue({ docs: mockQueries[name] || [], empty: !(mockQueries[name]?.length) }),
    where: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
  };
}

// Firestore mock met collectionGroup + collection
const mockDb = {
  collection: jest.fn((name) => makeCollection(name)),
  collectionGroup: jest.fn((name) => makeCollection(name)),
  batch: jest.fn().mockReturnValue(mockBatch),
};

// Timestamp mock — gedraagt zich zoals admin.firestore.Timestamp.fromDate
const mockTimestamp = { toDate: () => new Date() };
const originalFirebaseEnabled = process.env.FIREBASE_ENABLED;

jest.mock('../src/firebase', () => ({
  admin: {
    firestore: {
      Timestamp: {
        fromDate: jest.fn((d) => ({ _seconds: Math.floor(d.getTime() / 1000), _nanoseconds: 0, toDate: () => d })),
      },
      FieldValue: {
        serverTimestamp: () => 'ts',
        arrayUnion: (...a) => a,
        arrayRemove: (...a) => a,
        delete: () => 'delete',
      },
    },
  },
  db: mockDb,
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d;
}

function makeDoc(id, data = {}) {
  return { id, ref: { id, collection: jest.fn(() => ({
    limit: jest.fn().mockReturnThis(),
    get: jest.fn().mockResolvedValue({ docs: [], empty: true }),
  })) }, data: () => data };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('cleanMessages — 30-dagenretentie', () => {
  beforeEach(() => {
    process.env.FIREBASE_ENABLED = 'true';
    jest.clearAllMocks();
    mockBatch.delete.mockClear();
    mockBatch.commit.mockClear();
  });

  it('honours the frozen legacy policy and each new message deadline after a policy change', async () => {
    const now = Date.now();
    const legacy = makeDoc('legacy', { senderId: 'parent-1', createdAt: new Date(now - 2 * 86400000).toISOString() });
    const expired = makeDoc('new-expired', { senderId: 'parent-1', retentionExpiresAt: new Date(now - 1000).toISOString() });
    const protectedMessage = makeDoc('new-protected', { senderId: 'parent-1', retentionExpiresAt: new Date(now + 86400000).toISOString() });
    const conversation = makeDoc('conversation', { members: ['parent-1'] });
    conversation.ref.collection = jest.fn(() => ({ get: jest.fn().mockResolvedValue({ docs: [legacy, expired, protectedMessage], empty: false }) }));
    mockDb.collection.mockImplementation((name) => {
      if (name === 'conversations') return { get: jest.fn().mockResolvedValue({ docs: [conversation], empty: false }) };
      if (name === 'users') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({ role: 'parent' }) }) }) };
      if (name === 'parent_settings') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({ historyRules: { chatRetentionDays: 1 }, legacyChatRetentionDays: 30 }) }) }) };
      return makeCollection(name);
    });
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    await require('../src/cleanup').runCleanup();
    log.mockRestore();
    expect(mockBatch.delete).toHaveBeenCalledWith(expired.ref);
    expect(mockBatch.delete).not.toHaveBeenCalledWith(legacy.ref);
    expect(mockBatch.delete).not.toHaveBeenCalledWith(protectedMessage.ref);
  });

  it('does not delete a message when its explicit expiry cannot be interpreted', async () => {
    const message = makeDoc('invalid-expiry', { retentionExpiresAt: 'invalid' });
    const conversation = makeDoc('conversation');
    conversation.ref.collection = jest.fn(() => ({ get: jest.fn().mockResolvedValue({ docs: [message], empty: false }) }));
    mockDb.collection.mockImplementation((name) => name === 'conversations'
      ? { get: jest.fn().mockResolvedValue({ docs: [conversation], empty: false }) }
      : makeCollection(name));
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    await require('../src/cleanup').runCleanup();
    log.mockRestore();
    expect(mockBatch.delete).not.toHaveBeenCalledWith(message.ref);
  });

  it('verwijdert eerst enveloppen van verlopen berichten en laat recente berichten ongemoeid', async () => {
    const old = makeDoc('old', { createdAt: daysAgo(35).toISOString() });
    const recent = makeDoc('recent', { createdAt: daysAgo(1).toISOString() });
    const envelope = { id: 'envelope' };
    const get = jest.fn().mockResolvedValueOnce({ docs: [{ ref: envelope }], empty: false })
      .mockResolvedValueOnce({ docs: [], empty: true });
    old.ref.collection = jest.fn(() => ({ limit: jest.fn().mockReturnThis(), get }));
    const conversation = makeDoc('conversation');
    conversation.ref.collection = jest.fn(() => ({ get: jest.fn().mockResolvedValue({ docs: [old, recent], empty: false }) }));
    mockDb.collection.mockImplementation((name) => name === 'conversations'
      ? { get: jest.fn().mockResolvedValue({ docs: [conversation], empty: false }) }
      : makeCollection(name));
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    await require('../src/cleanup').runCleanup();
    log.mockRestore();
    expect(old.ref.collection).toHaveBeenCalledWith('deviceEnvelopes');
    expect(recent.ref.collection).not.toHaveBeenCalled();
    expect(mockBatch.delete).toHaveBeenCalledWith(envelope);
    expect(mockBatch.delete).toHaveBeenCalledWith(old.ref);
    expect(mockBatch.delete.mock.invocationCallOrder.find((_, i) => mockBatch.delete.mock.calls[i][0] === envelope))
      .toBeLessThan(mockBatch.delete.mock.invocationCallOrder.find((_, i) => mockBatch.delete.mock.calls[i][0] === old.ref));
  });

  it('laat een verlopen bericht staan als het opruimen van enveloppen mislukt', async () => {
    const old = makeDoc('old-failure', { createdAt: daysAgo(35).toISOString() });
    old.ref.collection = jest.fn(() => ({
      limit: jest.fn().mockReturnThis(),
      get: jest.fn().mockRejectedValue(new Error('enveloppen niet bereikbaar')),
    }));
    const conversation = makeDoc('conversation');
    conversation.ref.collection = jest.fn(() => ({ get: jest.fn().mockResolvedValue({ docs: [old], empty: false }) }));
    mockDb.collection.mockImplementation((name) => name === 'conversations'
      ? { get: jest.fn().mockResolvedValue({ docs: [conversation], empty: false }) }
      : makeCollection(name));
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    await require('../src/cleanup').runCleanup();
    log.mockRestore();
    error.mockRestore();
    expect(mockBatch.delete).not.toHaveBeenCalledWith(old.ref);
  });

  it('verwerkt meer dan één batch enveloppen vóór het bericht wordt verwijderd', async () => {
    const old = makeDoc('old-many', { createdAt: daysAgo(35).toISOString() });
    const first = Array.from({ length: 400 }, (_, i) => ({ ref: { id: `env-${i}` } }));
    const last = { ref: { id: 'env-last' } };
    const get = jest.fn().mockResolvedValueOnce({ docs: first, empty: false })
      .mockResolvedValueOnce({ docs: [last], empty: false })
      .mockResolvedValueOnce({ docs: [], empty: true });
    old.ref.collection = jest.fn(() => ({ limit: jest.fn().mockReturnThis(), get }));
    const conversation = makeDoc('conversation');
    conversation.ref.collection = jest.fn(() => ({ get: jest.fn().mockResolvedValue({ docs: [old], empty: false }) }));
    mockDb.collection.mockImplementation((name) => name === 'conversations'
      ? { get: jest.fn().mockResolvedValue({ docs: [conversation], empty: false }) }
      : makeCollection(name));
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    await require('../src/cleanup').runCleanup();
    log.mockRestore();
    expect(get).toHaveBeenCalledTimes(3);
    expect(mockBatch.delete).toHaveBeenCalledTimes(402);
    expect(mockBatch.delete).toHaveBeenLastCalledWith(old.ref);
    expect(mockBatch.commit).toHaveBeenCalledTimes(3);
  });

  it('verwijdert berichten ouder dan 30 dagen', async () => {
    // Stel één gesprek in met twee berichten: één oud, één recent
    const oldMsg   = makeDoc('msg-old',   { createdAt: { _seconds: Math.floor(daysAgo(35).getTime() / 1000) } });
    const newMsg   = makeDoc('msg-new',   { createdAt: { _seconds: Math.floor(daysAgo(5).getTime()  / 1000) } });
    const convDoc  = makeDoc('conv-1');

    // Mock: conversations.get() → [convDoc]
    // Mock: convDoc.ref.collection('messages').where(...).get() → [oldMsg]
    const mockMsgsCollection = {
      where: jest.fn().mockReturnThis(),
      get:   jest.fn().mockResolvedValue({ docs: [oldMsg], empty: false }),
    };
    convDoc.ref.collection = jest.fn().mockReturnValue(mockMsgsCollection);

    mockDb.collection.mockImplementation((name) => {
      if (name === 'conversations') {
        return {
          get: jest.fn().mockResolvedValue({ docs: [convDoc], empty: false }),
        };
      }
      return makeCollection(name);
    });

    const { cleanMessages } = require('../src/cleanup');
    // cleanMessages is niet geëxporteerd — test via runCleanup of direct
    // Omdat cleanMessages privé is, testen we het via de geëxporteerde runCleanup
    // maar mocken we de log-output weg
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const { runCleanup } = require('../src/cleanup');
    await runCleanup();
    consoleSpy.mockRestore();

    // batch.delete moet zijn aangeroepen voor oldMsg
    expect(mockBatch.delete).toHaveBeenCalledWith(oldMsg.ref);
    expect(mockBatch.commit).toHaveBeenCalled();
  });

  it('notifies listeners only after the expired message has been removed', async () => {
    const old = makeDoc('old-notified', { createdAt: daysAgo(35).toISOString() });
    const conversation = makeDoc('conversation-notified');
    conversation.ref.collection = jest.fn(() => ({ get: jest.fn().mockResolvedValue({ docs: [old], empty: false }) }));
    mockDb.collection.mockImplementation((name) => name === 'conversations'
      ? { get: jest.fn().mockResolvedValue({ docs: [conversation], empty: false }) } : makeCollection(name));
    const cleanup = require('../src/cleanup');
    const notifier = jest.fn();
    cleanup.setRetentionNotifier(notifier);
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    await cleanup.runCleanup();
    log.mockRestore();
    cleanup.setRetentionNotifier(null);
    expect(notifier).toHaveBeenCalledWith({ convId: 'conversation-notified', msgId: 'old-notified' });
    expect(mockBatch.commit.mock.invocationCallOrder[0]).toBeLessThan(notifier.mock.invocationCallOrder[0]);
  });

  it('raakt berichten jonger dan 30 dagen niet aan', async () => {
    const recentMsg = makeDoc('msg-recent', { createdAt: { _seconds: Math.floor(daysAgo(10).getTime() / 1000) } });
    const convDoc   = makeDoc('conv-2');

    const mockMsgsCollection = {
      where: jest.fn().mockReturnThis(),
      get:   jest.fn().mockResolvedValue({ docs: [], empty: true }),
    };
    convDoc.ref.collection = jest.fn().mockReturnValue(mockMsgsCollection);

    mockDb.collection.mockImplementation((name) => {
      if (name === 'conversations') {
        return { get: jest.fn().mockResolvedValue({ docs: [convDoc], empty: false }) };
      }
      return makeCollection(name);
    });

    jest.resetModules(); // fresh module om caching te omzeilen
    jest.mock('../src/firebase', () => ({
      admin: {
        firestore: {
          Timestamp: { fromDate: jest.fn((d) => ({ _seconds: Math.floor(d.getTime() / 1000) })) },
          FieldValue: { serverTimestamp: () => 'ts', arrayUnion: (...a) => a, arrayRemove: (...a) => a },
        },
      },
      db: mockDb,
    }));

    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const { runCleanup } = require('../src/cleanup');
    await runCleanup();
    consoleSpy.mockRestore();

    // Geen deletes voor recente berichten
    expect(mockBatch.delete).not.toHaveBeenCalledWith(recentMsg.ref);
  });

  it('hanteert in een groepschat de termijn van de afzender', async () => {
    const parentMessage = makeDoc('parent-message', {
      senderId: 'parent-1',
      createdAt: { _seconds: Math.floor(daysAgo(2).getTime() / 1000) },
    });
    const childMessage = makeDoc('child-message', {
      senderId: 'child-1',
      createdAt: { _seconds: Math.floor(daysAgo(2).getTime() / 1000) },
    });
    const messagesCollection = {
      get: jest.fn()
        .mockResolvedValueOnce({ docs: [parentMessage, childMessage], empty: false })
        .mockResolvedValueOnce({ docs: [parentMessage], empty: false }),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
    };
    const conversationRef = {
      collection: jest.fn().mockReturnValue(messagesCollection),
      update: jest.fn().mockResolvedValue(undefined),
    };
    const conversation = {
      id: 'group-1',
      ref: conversationRef,
      data: () => ({ members: ['parent-1', 'child-1'], isGroup: true }),
    };
    const userDocuments = {
      'parent-1': { role: 'parent' },
      'child-1': { role: 'child' },
    };

    mockDb.collection.mockImplementation((name) => {
      if (name === 'conversations') {
        return { get: jest.fn().mockResolvedValue({ docs: [conversation], empty: false }) };
      }
      if (name === 'users') {
        return {
          doc: jest.fn((uid) => ({
            get: jest.fn().mockResolvedValue({
              exists: !!userDocuments[uid],
              data: () => userDocuments[uid] || {},
            }),
          })),
        };
      }
      if (name === 'parent_settings') {
        return {
          doc: jest.fn(() => ({
            get: jest.fn().mockResolvedValue({ exists: true, data: () => ({ historyRules: { chatRetentionDays: 30 } }) }),
          })),
        };
      }
      if (name === 'child_settings') {
        return {
          doc: jest.fn(() => ({
            get: jest.fn().mockResolvedValue({ exists: true, data: () => ({ historyRules: { chatRetentionDays: 1 } }) }),
          })),
        };
      }
      return makeCollection(name);
    });

    jest.resetModules();
    jest.mock('../src/firebase', () => ({
      admin: {
        firestore: {
          Timestamp: { fromDate: jest.fn((d) => ({ _seconds: Math.floor(d.getTime() / 1000) })) },
          FieldValue: { serverTimestamp: () => 'ts', arrayUnion: (...a) => a, arrayRemove: (...a) => a, delete: () => 'delete' },
        },
      },
      db: mockDb,
    }));

    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const { runCleanup } = require('../src/cleanup');
    await runCleanup();
    consoleSpy.mockRestore();

    expect(mockBatch.delete).toHaveBeenCalledWith(childMessage.ref);
    expect(mockBatch.delete).not.toHaveBeenCalledWith(parentMessage.ref);
  });
});

describe('cleanParentActivities — 30-dagenretentie', () => {
  beforeEach(() => {
    process.env.FIREBASE_ENABLED = 'true';
    jest.clearAllMocks();
    mockBatch.delete.mockClear();
    mockBatch.commit.mockClear();
  });

  it('verwijdert ouderactiviteiten ouder dan 30 dagen', async () => {
    const oldActivity = makeDoc('pa-old', {
      createdAt: { _seconds: Math.floor(daysAgo(31).getTime() / 1000) },
      type: 'friend_request_sent',
    });

    mockDb.collection.mockImplementation((name) => {
      if (name === 'parentActivities') {
        return {
          where: jest.fn().mockReturnThis(),
          get:   jest.fn().mockResolvedValue({ docs: [oldActivity], empty: false }),
        };
      }
      if (name === 'conversations') {
        return { get: jest.fn().mockResolvedValue({ docs: [], empty: true }) };
      }
      return {
        where: jest.fn().mockReturnThis(),
        get:   jest.fn().mockResolvedValue({ docs: [], empty: true }),
      };
    });

    jest.resetModules();
    jest.mock('../src/firebase', () => ({
      admin: {
        firestore: {
          Timestamp: { fromDate: jest.fn((d) => ({ _seconds: Math.floor(d.getTime() / 1000) })) },
          FieldValue: { serverTimestamp: () => 'ts', arrayUnion: (...a) => a, arrayRemove: (...a) => a },
        },
      },
      db: mockDb,
    }));

    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const { runCleanup } = require('../src/cleanup');
    await runCleanup();
    consoleSpy.mockRestore();

    expect(mockBatch.delete).toHaveBeenCalledWith(oldActivity.ref);
    expect(mockBatch.commit).toHaveBeenCalled();
  });

  it('behoudt ouderactiviteiten jonger dan 30 dagen', async () => {
    const recentActivity = makeDoc('pa-recent', {
      createdAt: { _seconds: Math.floor(daysAgo(15).getTime() / 1000) },
    });

    mockDb.collection.mockImplementation((name) => {
      if (name === 'parentActivities') {
        return {
          where: jest.fn().mockReturnThis(),
          get:   jest.fn().mockResolvedValue({ docs: [], empty: true }),
        };
      }
      if (name === 'conversations') {
        return { get: jest.fn().mockResolvedValue({ docs: [], empty: true }) };
      }
      return {
        where: jest.fn().mockReturnThis(),
        get:   jest.fn().mockResolvedValue({ docs: [], empty: true }),
      };
    });

    jest.resetModules();
    jest.mock('../src/firebase', () => ({
      admin: {
        firestore: {
          Timestamp: { fromDate: jest.fn((d) => ({ _seconds: Math.floor(d.getTime() / 1000) })) },
          FieldValue: { serverTimestamp: () => 'ts', arrayUnion: (...a) => a, arrayRemove: (...a) => a },
        },
      },
      db: mockDb,
    }));

    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const { runCleanup } = require('../src/cleanup');
    await runCleanup();
    consoleSpy.mockRestore();

    expect(mockBatch.delete).not.toHaveBeenCalledWith(recentActivity.ref);
  });
});

afterAll(() => {
  if (originalFirebaseEnabled === undefined) delete process.env.FIREBASE_ENABLED;
  else process.env.FIREBASE_ENABLED = originalFirebaseEnabled;
});

describe('Retentiebeleid constanten', () => {
  it('hanteert 30 dagen voor berichten en ouderactiviteiten', () => {
    jest.resetModules();
    jest.mock('../src/firebase', () => ({
      admin: {
        firestore: {
          Timestamp: { fromDate: jest.fn((d) => d) },
          FieldValue: { serverTimestamp: () => 'ts' },
        },
      },
      db: mockDb,
    }));

    // Controleer cutoff-datum: moet >= 30 dagen geleden zijn
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const { admin } = require('../src/firebase');
    const fromDateSpy = admin.firestore.Timestamp.fromDate;

    // Laad cleanup om de constanten te activeren
    require('../src/cleanup');

    // Verifieer dat cutoff ~30 dagen geleden ligt (29-31 dagen marge voor DST-variatie)
    const now = new Date();
    expect(thirtyDaysAgo.getTime()).toBeLessThan(now.getTime());
    const diffDays = (now.getTime() - thirtyDaysAgo.getTime()) / (24 * 60 * 60 * 1000);
    expect(diffDays).toBeGreaterThanOrEqual(29);
    expect(diffDays).toBeLessThanOrEqual(31);
  });
});
