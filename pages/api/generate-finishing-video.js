export const config = {
  api: {
    bodyParser: {
      sizeLimit: '6mb',
    },
  },
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' } });
  }

  // Vertex AI / Veo 3 video generation requires cloud credentials and project configuration.
  // Return an explicit 503 so the UI gracefully skips video playback and reaches Game Over.
  return res.status(503).json({
    videoUrl: null,
    error: {
      code: 'VIDEO_UNAVAILABLE',
      message: 'Vertex AI Veo 3 video generation is not configured in this environment.',
    },
  });
}
