const { messageExpiry, normalizeDays } = require('../src/historyRetention');

test('a later policy change does not change the stored expiration of an earlier message', () => {
  const sentAt = Date.parse('2026-01-01T10:00:00Z');
  const earlier = messageExpiry({ chatRetentionDays: 30 }, sentAt);
  const later = messageExpiry({ chatRetentionDays: 1 }, sentAt + 86400000);
  expect(earlier).toEqual({ chatRetentionDaysAtSend: 30, retentionExpiresAt: '2026-01-31T10:00:00.000Z' });
  expect(later).toEqual({ chatRetentionDaysAtSend: 1, retentionExpiresAt: '2026-01-03T10:00:00.000Z' });
});

test('unknown policies fall back to 30 days and zero remains zero', () => {
  expect(normalizeDays(undefined)).toBe(30);
  expect(normalizeDays(0)).toBe(0);
});
