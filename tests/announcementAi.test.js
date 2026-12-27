const { AnnouncementAiError, generateAnnouncementDraft } = require('../src/announcementAi');

describe('announcement AI drafts', () => {
  const previousApiKey = process.env.OPENAI_API_KEY;

  beforeEach(() => { process.env.OPENAI_API_KEY = 'test-key'; });
  afterAll(() => { process.env.OPENAI_API_KEY = previousApiKey; });

  test('sends only the announcement instruction and returns a validated draft', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ output_text: JSON.stringify({ title: 'Veilig online', body: 'Bespreek online veiligheid samen.' }) }),
    });
    const draft = await generateAnnouncementDraft({ type: 'veiligheid', prompt: 'maak een tip voor ouders' , fetchImpl });
    expect(draft).toEqual({ type: 'veiligheid', title: 'Veilig online', body: 'Bespreek online veiligheid samen.' });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.openai.com/v1/responses');
    expect(fetchImpl.mock.calls[0][1].body).toContain('maak een tip voor ouders');
  });

  test.each(['feature', 'nieuws'])('accepts the new %s announcement type', async (type) => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ output_text: JSON.stringify({ title: 'Pulse', body: 'Een aankondiging.' }) }),
    });
    const draft = await generateAnnouncementDraft({ type, prompt: 'Maak een aankondiging', fetchImpl });
    expect(draft.type).toBe(type);
  });

  test('rejects requests without a configured API key', async () => {
    delete process.env.OPENAI_API_KEY;
    await expect(generateAnnouncementDraft({ type: 'tip', prompt: 'maak een korte tip', fetchImpl: jest.fn() }))
      .rejects.toMatchObject({ code: 'ai_not_configured' });
  });

  test('rejects malformed model output', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ output_text: 'geen json' }) });
    await expect(generateAnnouncementDraft({ type: 'tip', prompt: 'maak een korte tip', fetchImpl }))
      .rejects.toBeInstanceOf(AnnouncementAiError);
  });
});
