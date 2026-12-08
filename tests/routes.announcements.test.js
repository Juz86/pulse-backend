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

  test('only accepts a user-owned storage image or the bundled test illustration', () => {
    expect(announcementsRouter.normalizeAnnouncementImage({
      imageUrl: 'https://firebasestorage.googleapis.com/v0/b/pulse/o/announcements%2Fuser-1%2Ftip.png?alt=media',
      imagePath: 'announcements/user-1/tip.png',
    }, 'user-1')).toEqual(expect.objectContaining({ imagePath: 'announcements/user-1/tip.png' }));
    expect(announcementsRouter.normalizeAnnouncementImage({
      imageUrl: '/announcements/online-veiligheid-ouders-test.png', imagePath: '',
    }, 'user-1')).toEqual({ imageUrl: '/announcements/online-veiligheid-ouders-test.png' });
    expect(announcementsRouter.normalizeAnnouncementImage({
      imageUrl: 'https://example.com/image.png', imagePath: 'announcements/other-user/image.png',
    }, 'user-1')).toBeNull();
  });
});
