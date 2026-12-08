const announcementsRouter = require('../src/routes/announcements');

describe('announcement management sorting', () => {
  test('keeps older published announcements that do not have updatedAt', () => {
    const documents = [
      {
        id: 'legacy-published',
        data: () => ({
          title: 'Nieuw in Pulse',
          status: 'published',
          publishedAt: { seconds: 1733601240, nanoseconds: 0 },
        }),
      },
      {
        id: 'managed-draft',
        data: () => ({
          title: 'Nieuw concept',
          status: 'draft',
          updatedAt: { seconds: 1733514840, nanoseconds: 0 },
        }),
      },
    ];

    expect(announcementsRouter.sortAnnouncementResponses(documents)).toEqual([
      expect.objectContaining({ id: 'legacy-published', title: 'Nieuw in Pulse' }),
      expect.objectContaining({ id: 'managed-draft', title: 'Nieuw concept' }),
    ]);
  });
});
