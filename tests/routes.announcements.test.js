const announcementsRouter = require('../src/routes/announcements');
const { buildAnnouncementImagePrompt } = require('../src/announcementAi');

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

  test('only accepts a user-owned storage image', () => {
    expect(announcementsRouter.normalizeAnnouncementImage({
      imageUrl: 'https://firebasestorage.googleapis.com/v0/b/pulse/o/announcements%2Fuser-1%2Ftip.png?alt=media',
      imagePath: 'announcements/user-1/tip.png',
    }, 'user-1')).toEqual(expect.objectContaining({ imagePath: 'announcements/user-1/tip.png' }));
    expect(announcementsRouter.normalizeAnnouncementImage({
      imageUrl: 'https://example.com/image.png', imagePath: 'announcements/other-user/image.png',
    }, 'user-1')).toBeNull();
  });

  test('builds a text-free Pulse illustration prompt from the reviewed draft', () => {
    const prompt = buildAnnouncementImagePrompt({
      type: 'veiligheid',
      prompt: 'Maak een tip voor ouders over online veiligheid.',
      title: 'Veilig online samen',
      body: 'Praat samen over online gedrag en deel geen persoonsgegevens.',
    });
    expect(prompt).toContain('Veilig online samen');
    expect(prompt).toContain('No text, no words, no letters');
  });

  test('filters targeted announcements by the server-side account role', () => {
    expect(announcementsRouter.canReceiveAnnouncement({ audience: 'all' }, 'child')).toBe(true);
    expect(announcementsRouter.canReceiveAnnouncement({ audience: 'parent' }, 'parent')).toBe(true);
    expect(announcementsRouter.canReceiveAnnouncement({ audience: 'parent' }, 'child')).toBe(false);
    expect(announcementsRouter.canReceiveAnnouncement({ audience: 'child' }, 'parent')).toBe(false);
    expect(announcementsRouter.canReceiveAnnouncement({}, 'child')).toBe(true);
  });
});
