import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const SCREENSHOT_DIR = path.resolve('e2e-screenshots');
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

const API_URL = process.env.E2E_API_URL || 'http://127.0.0.1:8000/api/v1';

async function playUntilGameOver(page, { skipFinishing = true, capturePrefix = null } = {}) {
  let sawSpeech = false;
  let sawJudge = false;
  let sawRound2OrHigher = false;
  let sawHpDrop1 = false;
  let sawHpDrop2 = false;
  let sawFinishing = false;

  const deadline = Date.now() + 90_000;

  while (Date.now() < deadline) {
    const phase = await page.locator('.battle-arena').getAttribute('data-game-phase').catch(() => null);
    const round = Number(await page.locator('.battle-arena').getAttribute('data-round').catch(() => '1'));
    const hp1 = Number((await page.getByTestId('fighter1-health').textContent().catch(() => '100')) || '100');
    const hp2 = Number((await page.getByTestId('fighter2-health').textContent().catch(() => '100')) || '100');

    if (round >= 2) sawRound2OrHigher = true;
    if (hp1 < 100) sawHpDrop1 = true;
    if (hp2 < 100) sawHpDrop2 = true;

    if (!sawSpeech && (phase === 'STREAMING_TEXT' || phase === 'PLAYING_AUDIO')) {
      const b1 = await page.getByTestId('speech-bubble-fighter1').isVisible().catch(() => false);
      const b2 = await page.getByTestId('speech-bubble-fighter2').isVisible().catch(() => false);
      if (b1 || b2) {
        sawSpeech = true;
        if (capturePrefix) {
          await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${capturePrefix}-roast.png`) });
        }
      }
    }

    if (!sawJudge && (await page.getByTestId('judge-verdict').isVisible().catch(() => false))) {
      sawJudge = true;
      if (capturePrefix) {
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${capturePrefix}-judge.png`) });
      }
    }

    if (phase === 'FINISHING_MOVE' || (await page.getByTestId('finishing-move-drawer').isVisible().catch(() => false))) {
      sawFinishing = true;
      if (capturePrefix) {
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${capturePrefix}-finishing.png`) });
      }
      if (skipFinishing) {
        const skipBtn = page.getByTestId('skip-finishing-move');
        if (await skipBtn.isVisible().catch(() => false)) {
          await skipBtn.click();
        }
      }
    }

    if (phase === 'GAME_OVER' || (await page.getByTestId('game-over-screen').isVisible().catch(() => false))) {
      if (capturePrefix) {
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${capturePrefix}-gameover.png`) });
      }
      const winner = (await page.getByTestId('winner-name').textContent().catch(() => '')).trim();
      return { sawSpeech, sawJudge, sawRound2OrHigher, sawHpDrop1, sawHpDrop2, sawFinishing, round, hp1, hp2, winner };
    }

    if (phase === 'ERROR') {
      const errText = await page.getByTestId('battle-error-overlay').textContent().catch(() => 'Unknown error');
      throw new Error(`Unexpected battle error state: ${errText}`);
    }

    await page.waitForTimeout(200);
  }

  throw new Error('Timed out waiting for match to reach GAME_OVER');
}

test('full gameplay lifecycle + rematch without refresh (steps 1-15)', async ({ page }) => {
  test.setTimeout(180_000);
  const consoleErrors = [];
  const pageErrors = [];
  const localRequestFailures = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('requestfailed', (req) => {
    const errText = req.failure()?.errorText || '';
    if (req.url().startsWith('http://127.0.0.1') && !(req.url().endsWith('.mp3') && errText.includes('ERR_ABORTED'))) {
      localRequestFailures.push(`${req.method()} ${req.url()}: ${errText}`);
    }
  });

  // Track API requests for history progression and duplicate detection
  const generateCalls = [];
  const startCalls = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/v1/match/start')) startCalls.push(req.postDataJSON());
    if (req.url().includes('/api/v1/match/generate')) generateCalls.push(req.postDataJSON());
  });

  // 1. Landing page loads
  await page.goto('/');
  await expect(page.getByText('KOYAK', { exact: true })).toBeVisible();
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-landing.png') });

  // 2. Navigate to character selection
  await page.getByRole('button', { name: /insert coin/i }).click();
  await expect(page).toHaveURL(/\/character/);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-character-select.png') });

  // 3. Enter fighters
  const urlInputs = page.locator('input[placeholder*="profile"]');
  await urlInputs.nth(0).fill('https://twitter.com/alice_e2e');
  await urlInputs.nth(1).fill('https://instagram.com/bob_e2e');

  // 4. Spawn fighters & enter arena
  await page.getByRole('button', { name: /enter the arena/i }).click();
  await expect(page).toHaveURL(/\/battle/, { timeout: 25_000 });
  await expect(page.getByTestId('fight-button')).toBeVisible();
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-arena-ready.png') });

  // Verify localStorage preserved both fighters with distinct names
  const stored = await page.evaluate(() => ({
    f1: JSON.parse(localStorage.getItem('fighter1')),
    f2: JSON.parse(localStorage.getItem('fighter2')),
  }));
  expect(stored.f1.name).toBeTruthy();
  expect(stored.f2.name).toBeTruthy();
  expect(stored.f1.id).not.toBe(stored.f2.id);

  // 5. Rapid triple-click FIGHT! in the same JS tick — must trigger ONLY ONE match/start request
  await page.evaluate(() => {
    const btn = document.querySelector('[data-testid="fight-button"]');
    if (!btn) throw new Error('fight-button not found');
    btn.click();
    btn.click();
    btn.click();
  });

  // 6-14. Complete Match 1 (roasts, judge, health drops, round 2+, KO, finishing move, game over)
  const m1 = await playUntilGameOver(page, { skipFinishing: true, capturePrefix: '04-match1' });
  expect(m1.sawSpeech).toBe(true);
  expect(m1.sawJudge).toBe(true);
  expect(m1.sawHpDrop1).toBe(true);
  expect(m1.sawHpDrop2).toBe(true);
  expect(m1.sawRound2OrHigher).toBe(true);
  expect(m1.sawFinishing).toBe(true);
  expect(m1.hp1 === 0 || m1.hp2 === 0).toBe(true);
  expect(m1.winner).toBeTruthy();
  expect(startCalls.length).toBe(1);

  // Verify history actually grew monotonically on Match 1 turns (NO stale closure!)
  const m1HistLens = generateCalls.map((c) => c.history.length);
  for (let i = 0; i < m1HistLens.length; i++) {
    expect(m1HistLens[i]).toBe(i);
  }
  expect(generateCalls.length).toBeGreaterThanOrEqual(3);

  // Verify alternating turns in Match 1
  for (let i = 1; i < generateCalls.length; i++) {
    expect(generateCalls[i].current_turn).not.toBe(generateCalls[i - 1].current_turn);
  }

  // 15. Start REMATCH without refreshing the page
  const match1GenCount = generateCalls.length;
  const navBefore = await page.evaluate(() => performance.timeOrigin);
  await page.getByTestId('rematch-button').click();

  // Wait for Match 2 to start cleanly with reset health (history length 0!)
  await expect.poll(() => startCalls.length, { timeout: 10_000 }).toBe(2);
  const m2 = await playUntilGameOver(page, { skipFinishing: true, capturePrefix: '05-match2' });
  const navAfter = await page.evaluate(() => performance.timeOrigin);

  expect(navAfter).toBe(navBefore); // Confirmed: NO full page refresh!
  expect(m2.sawFinishing).toBe(true);
  expect(m2.hp1 === 0 || m2.hp2 === 0).toBe(true);

  const m2Calls = generateCalls.slice(match1GenCount);
  expect(m2Calls[0].history.length).toBe(0); // History cleanly reset for rematch!
  expect(m2Calls.length).toBeGreaterThanOrEqual(3);

  // Assert zero uncaught app JS exceptions and zero local asset/API request failures
  // (tldraw external CDN icon fetches fail when running offline in sandbox)
  const appPageErrors = pageErrors.filter(
    (e) => !e.includes('The source image cannot be decoded') && !e.includes('Failed to fetch')
  );
  expect(appPageErrors).toEqual([]);
  expect(localRequestFailures).toEqual([]);
  const fatalConsole = consoleErrors.filter(
    (e) =>
      !e.includes('fonts.googleapis') &&
      !e.includes('fonts.gstatic') &&
      !e.includes('favicon') &&
      !e.includes('ERR_NAME_NOT_RESOLVED')
  );
  expect(fatalConsole).toEqual([]);
});

test('error recovery: failed AI generation shows error overlay and recovers on Try Again', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('fighter1', JSON.stringify({ id: 'e1', name: 'Alpha', model: 'google/gemini-2.0-flash-001', voiceId: 'adam', gender: 'male', system_prompt: 'p1', attack_vectors: ['v1'] }));
    localStorage.setItem('fighter2', JSON.stringify({ id: 'e2', name: 'Beta', model: 'google/gemini-2.0-flash-001', voiceId: 'charlie', gender: 'female', system_prompt: 'p2', attack_vectors: ['v2'] }));
  });

  let failOnce = true;
  await page.route(`${API_URL}/match/generate`, async (route) => {
    if (failOnce) {
      failOnce = false;
      await route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'AI_GENERATION_FAILED', message: 'Simulated upstream outage' }, detail: 'Simulated upstream outage' }),
      });
      return;
    }
    await route.continue();
  });

  await page.goto('/battle');
  await page.getByTestId('fight-button').click();

  await expect(page.getByTestId('battle-error-overlay')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('battle-error-overlay')).toContainText('Simulated upstream outage');
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '06-generate-error.png') });

  // Recover with Try Again (rematch) and finish the match
  await page.getByRole('button', { name: /try again/i }).click();
  const res = await playUntilGameOver(page, { skipFinishing: true });
  expect(res.hp1 === 0 || res.hp2 === 0).toBe(true);
});

test('error recovery: failed judge request shows error overlay and recovers', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('fighter1', JSON.stringify({ id: 'j1', name: 'Gamma', model: 'google/gemini-2.0-flash-001', voiceId: 'adam', gender: 'male', system_prompt: 'p1', attack_vectors: ['v1'] }));
    localStorage.setItem('fighter2', JSON.stringify({ id: 'j2', name: 'Delta', model: 'google/gemini-2.0-flash-001', voiceId: 'charlie', gender: 'male', system_prompt: 'p2', attack_vectors: ['v2'] }));
  });

  let failJudgeOnce = true;
  await page.route(`${API_URL}/match/judge`, async (route) => {
    if (failJudgeOnce) {
      failJudgeOnce = false;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'MISSING_CONFIG', message: 'Simulated judge offline' }, detail: 'Simulated judge offline' }),
      });
      return;
    }
    await route.continue();
  });

  await page.goto('/battle');
  await page.getByTestId('fight-button').click();

  await expect(page.getByTestId('battle-error-overlay')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('battle-error-overlay')).toContainText('Simulated judge offline');

  await page.getByRole('button', { name: /try again/i }).click();
  const res = await playUntilGameOver(page, { skipFinishing: true });
  expect(res.hp1 === 0 || res.hp2 === 0).toBe(true);
});

test('missing audio warning + slow network + page refresh resilience', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('fighter1', JSON.stringify({ id: 's1', name: 'SlowOne', model: 'google/gemini-2.0-flash-001', voiceId: 'adam', gender: 'male', system_prompt: 'p1', attack_vectors: ['v1'] }));
    localStorage.setItem('fighter2', JSON.stringify({ id: 's2', name: 'SlowTwo', model: 'google/gemini-2.0-flash-001', voiceId: 'charlie', gender: 'female', system_prompt: 'p2', attack_vectors: ['v2'] }));
  });

  // Delay generate slightly and inject an audio_error warning
  await page.route(`${API_URL}/match/generate`, async (route) => {
    await new Promise((r) => setTimeout(r, 600));
    const response = await route.fetch();
    const body = await response.json();
    body.audio_url = null;
    body.audio_error = 'Voice unavailable (simulated)';
    await route.fulfill({ response, json: body });
  });

  await page.goto('/battle');
  await page.getByTestId('fight-button').click();

  // Wait until at least one turn is active, then confirm audio warning does NOT freeze gameplay
  await expect(page.getByText(/Voice unavailable/i)).toBeVisible({ timeout: 20_000 });

  // Refresh mid-match and verify clean reset to IDLE with Fight button
  await page.reload();
  await expect(page.getByTestId('fight-button')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('fighter1-health')).toHaveText('100');
  await expect(page.getByTestId('fighter2-health')).toHaveText('100');
  await expect(page.locator('.battle-arena')).toHaveAttribute('data-game-phase', 'IDLE');
});

test('stalemate termination: 6 consecutive zero-damage turns end fairly in DRAW without hanging', async ({ page }) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    localStorage.setItem('fighter1', JSON.stringify({ id: 'z1', name: 'ZeroA', model: 'google/gemini-2.5-flash-lite', voiceId: 'adam', gender: 'male', system_prompt: 'p1', attack_vectors: ['v1'] }));
    localStorage.setItem('fighter2', JSON.stringify({ id: 'z2', name: 'ZeroB', model: 'google/gemini-2.5-flash-lite', voiceId: 'charlie', gender: 'female', system_prompt: 'p2', attack_vectors: ['v2'] }));
  });

  await page.route(`${API_URL}/match/judge`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        damage: 0,
        is_critical: false,
        is_repetition: true,
        specificity: 10,
        creativity: 10,
        accuracy: 10,
        reasoning: 'Zero damage stalemate test.',
      }),
    });
  });

  await page.goto('/battle');
  await page.getByTestId('fight-button').click();

  await expect(page.getByTestId('game-over-screen')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByTestId('winner-name')).toHaveText('DRAW');
  await expect(page.getByTestId('match-end-reason')).toContainText('Stalemate after 6 consecutive zero-damage turns');
});

test('about page loads with valid icon asset (no 404 logo)', async ({ page }) => {
  const notFoundUrls = [];
  page.on('response', (res) => {
    if (res.status() === 404 && !res.url().includes('favicon')) {
      notFoundUrls.push(res.url());
    }
  });
  await page.goto('/about');
  await expect(page.getByText(/What is Koyak Kombat/i)).toBeVisible();
  expect(notFoundUrls).toEqual([]);
});
