// Use environment variable for production, fallback to localhost for development
const RAW_API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8000/api/v1';
export const API_BASE_URL = RAW_API_BASE_URL.replace(/\/+$/, '');

export const API_ORIGIN = API_BASE_URL.replace(/\/api\/v1$/, '');

const DEFAULT_TIMEOUT_MS = 45000;
const COLD_START_TIMEOUT_MS = 60000;
const SCRAPE_TIMEOUT_MS = 120000;

/**
 * Structured API error that preserves HTTP status, error code, and backend detail.
 */
export class ApiError extends Error {
  constructor(message, { status = 0, code = 'API_ERROR', detail = null, url = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.url = url;
  }
}

/**
 * Combine an external AbortSignal with a timeout AbortSignal.
 */
function createTimeoutSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal.reason || new DOMException('Request aborted', 'AbortError'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timeoutId);
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeoutId);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

/**
 * Extract a safe, human-readable error message from a parsed backend response.
 */
function extractErrorMessage(data, fallback) {
  if (!data) return fallback;
  if (typeof data === 'string') return data.slice(0, 300);
  if (typeof data.error?.message === 'string') return data.error.message;
  if (typeof data.detail === 'string') return data.detail;
  if (Array.isArray(data.detail)) {
    return data.detail
      .map((item) => {
        if (typeof item === 'string') return item;
        const loc = Array.isArray(item.loc) ? item.loc.join('.') : '';
        return loc ? `${loc}: ${item.msg || 'invalid'}` : (item.msg || 'Validation error');
      })
      .join('; ');
  }
  if (typeof data.message === 'string') return data.message;
  return fallback;
}

/**
 * Core HTTP JSON request wrapper with status validation, non-JSON handling,
 * timeouts, and abort support.
 */
async function requestJson(path, { method = 'GET', body, timeoutMs = DEFAULT_TIMEOUT_MS, signal, baseUrl = API_BASE_URL } = {}) {
  const url = `${baseUrl}${path}`;
  const { signal: combinedSignal, cleanup } = createTimeoutSignal(timeoutMs, signal);

  try {
    const fetchOptions = {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: combinedSignal,
    };

    if (body !== undefined) {
      fetchOptions.body = JSON.stringify(body);
    }

    const response = await fetch(url, fetchOptions);
    const contentType = response.headers.get('content-type') || '';
    const rawText = await response.text();

    let data = null;
    if (rawText) {
      if (contentType.includes('application/json')) {
        try {
          data = JSON.parse(rawText);
        } catch {
          throw new ApiError('Server returned malformed JSON.', {
            status: response.status,
            code: 'INVALID_JSON',
            detail: rawText.slice(0, 200),
            url,
          });
        }
      } else {
        try {
          data = JSON.parse(rawText);
        } catch {
          data = rawText;
        }
      }
    }

    if (!response.ok) {
      const code = (data && typeof data === 'object' && data.error?.code) || `HTTP_${response.status}`;
      const message = extractErrorMessage(data, `Request failed with status ${response.status}`);
      throw new ApiError(message, {
        status: response.status,
        code,
        detail: data,
        url,
      });
    }

    if (data === null || typeof data !== 'object') {
      throw new ApiError('Server returned an unexpected non-JSON response.', {
        status: response.status,
        code: 'INVALID_RESPONSE',
        detail: typeof data === 'string' ? data.slice(0, 200) : data,
        url,
      });
    }

    return data;
  } catch (error) {
    if (error instanceof ApiError) throw error;

    if (error?.name === 'AbortError' || combinedSignal.aborted) {
      const reason = combinedSignal.reason;
      const isTimeout = reason?.name === 'TimeoutError' || error?.name === 'TimeoutError';
      if (isTimeout) {
        throw new ApiError(`Request timed out after ${Math.round(timeoutMs / 1000)}s. Please try again.`, {
          status: 408,
          code: 'TIMEOUT',
          url,
        });
      }
      throw new ApiError('Request was cancelled.', {
        status: 0,
        code: 'ABORTED',
        url,
      });
    }

    throw new ApiError(
      error?.message || 'Unable to reach the game server. Check your connection and backend URL.',
      {
        status: 0,
        code: 'NETWORK_ERROR',
        detail: error?.message || null,
        url,
      }
    );
  } finally {
    cleanup();
  }
}

export const api = {
  async healthCheck({ signal } = {}) {
    return requestJson('/health', { method: 'GET', timeoutMs: 8000, signal, baseUrl: API_ORIGIN });
  },

  async getModels({ signal } = {}) {
    return requestJson('/models', { method: 'GET', timeoutMs: 8000, signal });
  },

  async startMatch(fighter1Id, fighter2Id, { signal } = {}) {
    const data = await requestJson('/match/start', {
      method: 'POST',
      body: {
        fighter_1_id: String(fighter1Id || 'fighter1'),
        fighter_2_id: String(fighter2Id || 'fighter2'),
      },
      timeoutMs: COLD_START_TIMEOUT_MS,
      signal,
    });

    if (!data.match_id || typeof data.match_id !== 'string') {
      throw new ApiError('Match start response is missing match_id.', {
        code: 'INVALID_CONTRACT',
        detail: data,
      });
    }
    return data;
  },

  async generateTurn(payload, { signal } = {}) {
    const data = await requestJson('/match/generate', {
      method: 'POST',
      body: payload,
      timeoutMs: 45000,
      signal,
    });

    if (typeof data.text !== 'string' || !data.text.trim()) {
      throw new ApiError('Roast generation returned empty text.', {
        code: 'INVALID_CONTRACT',
        detail: data,
      });
    }

    return {
      text: data.text.trim(),
      audio_url: typeof data.audio_url === 'string' ? data.audio_url : null,
      audio_error: typeof data.audio_error === 'string' ? data.audio_error : null,
      duration_ms: Number.isFinite(Number(data.duration_ms)) ? Number(data.duration_ms) : 0,
      model: typeof data.model === 'string' ? data.model : null,
      provider: typeof data.provider === 'string' ? data.provider : null,
    };
  },

  async judgeTurn(payload, { signal } = {}) {
    const data = await requestJson('/match/judge', {
      method: 'POST',
      body: payload,
      timeoutMs: 45000,
      signal,
    });

    const clampScore = (val) => {
      const num = Number(val);
      if (!Number.isFinite(num)) return null;
      return Math.max(0, Math.min(100, Math.round(num)));
    };

    const damage = clampScore(data.damage);
    if (damage === null) {
      throw new ApiError('Judge response returned an invalid damage score.', {
        code: 'INVALID_CONTRACT',
        detail: data,
      });
    }

    return {
      damage,
      is_critical: Boolean(data.is_critical),
      is_repetition: Boolean(data.is_repetition),
      specificity: clampScore(data.specificity) ?? 0,
      creativity: clampScore(data.creativity) ?? 0,
      accuracy: clampScore(data.accuracy) ?? 0,
      reasoning: typeof data.reasoning === 'string' ? data.reasoning : 'N/A',
      duration_ms: Number.isFinite(Number(data.duration_ms)) ? Number(data.duration_ms) : 0,
    };
  },

  /**
   * Create a fighter from multiple social media URLs.
   * @param {string[]} urls - Array of social media URLs (Twitter, Instagram, LinkedIn, Facebook)
   * @param {string} voiceId - ElevenLabs voice ID
   */
  async createFighter(urls, voiceId, { signal } = {}) {
    const data = await requestJson('/fighters/create', {
      method: 'POST',
      body: { urls, voice_id: voiceId },
      timeoutMs: SCRAPE_TIMEOUT_MS,
      signal,
    });

    if (!data.name || !data.system_prompt) {
      throw new ApiError('Fighter creation returned incomplete persona data.', {
        code: 'INVALID_CONTRACT',
        detail: data,
      });
    }
    return data;
  },

  /**
   * Create BOTH fighters in a single batch request for parallel scraping.
   * @param {string[]} fighter1Urls
   * @param {string[]} fighter2Urls
   * @param {string} fighter1VoiceId
   * @param {string} fighter2VoiceId
   * @returns {Promise<{fighter1: Object, fighter2: Object, warnings?: string[]}>}
   */
  async createFightersBatch(fighter1Urls, fighter2Urls, fighter1VoiceId, fighter2VoiceId, { signal } = {}) {
    const data = await requestJson('/fighters/create-batch', {
      method: 'POST',
      body: {
        fighter1_urls: fighter1Urls,
        fighter2_urls: fighter2Urls,
        fighter1_voice_id: fighter1VoiceId,
        fighter2_voice_id: fighter2VoiceId,
      },
      timeoutMs: SCRAPE_TIMEOUT_MS,
      signal,
    });

    if (!data.fighter1?.name || !data.fighter2?.name) {
      throw new ApiError('Batch fighter creation returned incomplete fighter data.', {
        code: 'INVALID_CONTRACT',
        detail: data,
      });
    }
    return data;
  },
};
