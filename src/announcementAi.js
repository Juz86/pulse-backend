const ANNOUNCEMENT_TYPES = new Set(['tip', 'storing', 'veiligheid', 'update']);

class AnnouncementAiError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

function readOutputText(payload) {
  if (typeof payload?.output_text === 'string') return payload.output_text;
  const item = Array.isArray(payload?.output) ? payload.output.find((entry) => entry?.type === 'message') : null;
  const content = Array.isArray(item?.content) ? item.content.find((entry) => entry?.type === 'output_text') : null;
  return typeof content?.text === 'string' ? content.text : '';
}

function parseDraft(text, type) {
  const clean = String(text || '').trim().replace(/^```json\s*/i, '').replace(/```$/, '').trim();
  let value;
  try {
    value = JSON.parse(clean);
  } catch {
    throw new AnnouncementAiError('ai_invalid_response');
  }
  const title = typeof value?.title === 'string' ? value.title.trim() : '';
  const body = typeof value?.body === 'string' ? value.body.trim() : '';
  if (!title || title.length > 120 || !body || body.length > 2000) throw new AnnouncementAiError('ai_invalid_response');
  return { type, title, body };
}

function validRequest(value) {
  return value && ANNOUNCEMENT_TYPES.has(value.type)
    && typeof value.prompt === 'string'
    && value.prompt.trim().length >= 3
    && value.prompt.trim().length <= 700;
}

async function generateAnnouncementDraft({ type, prompt, fetchImpl = global.fetch }) {
  if (!validRequest({ type, prompt })) throw new AnnouncementAiError('invalid_generation_request');
  const apiKey = String(process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey) throw new AnnouncementAiError('ai_not_configured');
  if (typeof fetchImpl !== 'function') throw new AnnouncementAiError('ai_unavailable');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetchImpl('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: process.env.PULSE_OPENAI_MODEL || 'gpt-6.2-sol',
        instructions: 'Je bent de conceptassistent van Pulse Beheer. Schrijf uitsluitend in helder, vriendelijk Nederlands. Gebruik alleen de beheerdersinstructie hieronder; verzin geen feiten, deadlines of technische details. Maak een korte officiële aankondiging voor alle Pulse-gebruikers. Geef alleen geldige JSON terug met title en body. title is maximaal 120 tekens, body maximaal 2000 tekens. Voeg geen Markdown-codeblok toe.',
        input: `Type aankondiging: ${type}\nInstructie van beheerder: ${prompt.trim()}`,
        text: {
          format: {
            type: 'json_schema',
            name: 'pulse_announcement_draft',
            strict: true,
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['title', 'body'],
              properties: {
                title: { type: 'string', minLength: 1, maxLength: 120 },
                body: { type: 'string', minLength: 1, maxLength: 2000 },
              },
            },
          },
        },
      }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      console.warn(`[Pulse announcement AI] OpenAI request failed (${response.status}) request=${response.headers.get('x-request-id') || 'unknown'}`);
      throw new AnnouncementAiError('ai_generation_failed');
    }
    return parseDraft(readOutputText(payload), type);
  } catch (error) {
    if (error instanceof AnnouncementAiError) throw error;
    console.warn(`[Pulse announcement AI] Request unavailable: ${error?.name || 'unknown'}`);
    throw new AnnouncementAiError('ai_generation_failed');
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = { AnnouncementAiError, generateAnnouncementDraft, validRequest };
