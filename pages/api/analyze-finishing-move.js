export const config = {
  api: {
    bodyParser: {
      sizeLimit: '4mb',
    },
  },
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' } });
  }

  const { image, winner = 'Winner', loser = 'Loser' } = req.body || {};

  if (!image || typeof image !== 'string' || !image.startsWith('data:image/')) {
    return res.status(400).json({
      error: { code: 'INVALID_IMAGE', message: 'A valid base64 data URL image is required.' },
    });
  }

  // Optional real vision analysis via OpenRouter if API key is configured server-side
  const isProd = process.env.NODE_ENV === 'production';
  const mockAllowed =
    process.env.MOCK_MODE === 'true' && (!isProd || process.env.ALLOW_MOCK_IN_PROD === 'true');
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  if (openRouterKey && !mockAllowed) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${openRouterKey}`,
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: process.env.FINISHING_MOVE_MODEL || 'google/gemini-2.5-flash-lite',
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: `Interpret this arcade finishing-move sketch drawn by ${winner} against ${loser}. Return JSON only: {"intent":"SHORT ALL-CAPS NAME","description":"One punchy dramatic sentence","style":"fire|lightning|ice|psychic|physical|meme","damage_modifier":1.0-1.5}`,
                },
                {
                  type: 'image_url',
                  image_url: { url: image },
                },
              ],
            },
          ],
          response_format: { type: 'json_object' },
        }),
      });
      clearTimeout(timeout);

      if (response.ok) {
        const data = await response.json();
        const raw = data?.choices?.[0]?.message?.content || '';
        const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        const parsed = JSON.parse(cleaned);
        return res.status(200).json({
          intent: String(parsed.intent || 'ULTIMATE STRIKE').toUpperCase().slice(0, 40),
          description: String(parsed.description || `${winner} lands a legendary finishing blow on ${loser}!`).slice(0, 220),
          style: String(parsed.style || 'arcade'),
          damage_modifier: Math.max(1.0, Math.min(2.0, Number(parsed.damage_modifier) || 1.2)),
        });
      }
    } catch (err) {
      console.warn('[analyze-finishing-move] Falling back to arcade description:', err?.message || err);
    }
  }

  return res.status(200).json({
    intent: 'SKETCH FATALITY',
    description: `${winner} unleashes a hand-drawn knockout strike that sends ${loser} flying out of the arena!`,
    style: 'arcade',
    damage_modifier: 1.25,
    fallback: true,
  });
}
