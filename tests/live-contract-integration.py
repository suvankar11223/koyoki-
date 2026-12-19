"""Live HTTP contract integration test: boots FastAPI in MOCK_MODE=true and drives lib/api.js via Node."""
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PORT = 8017

NODE_SCRIPT = """
import { api, ApiError } from './lib/api.js';

const health = await api.healthCheck();
if (!health.mock_mode || health.status !== 'ok') {
  throw new Error('Unexpected health response: ' + JSON.stringify(health));
}

// Verify invalid URL returns structured 400 ApiError
let sawInvalidUrl = false;
try {
  await api.createFighter(['https://bad-site.example/nope'], 'adam');
} catch (err) {
  if (err instanceof ApiError && err.status === 400 && err.code === 'INVALID_URLS') {
    sawInvalidUrl = true;
  } else {
    throw err;
  }
}
if (!sawInvalidUrl) throw new Error('Expected 400 INVALID_URLS error');

// Create fighters in batch
const batch = await api.createFightersBatch(
  ['https://twitter.com/alice_qa'],
  ['https://instagram.com/bob_qa'],
  'adam',
  'charlie'
);
const { fighter1, fighter2 } = batch;

// Run 5 consecutive full matches (simulating rematches)
for (let m = 1; m <= 5; m++) {
  const start = await api.startMatch(fighter1.id, fighter2.id);
  let hp1 = 100;
  let hp2 = 100;
  let turn = m % 2 === 1 ? 'fighter1' : 'fighter2';
  const history = [];

  while (hp1 > 0 && hp2 > 0) {
    const gen = await api.generateTurn({
      match_id: start.match_id,
      history,
      fighter_1_name: fighter1.name,
      fighter_2_name: fighter2.name,
      fighter_1_persona: fighter1.system_prompt,
      fighter_2_persona: fighter2.system_prompt,
      fighter_1_attack_vectors: fighter1.attack_vectors,
      fighter_2_attack_vectors: fighter2.attack_vectors,
      current_turn: turn,
    });
    const opponent = turn === 'fighter1' ? fighter2 : fighter1;
    const speaker = turn === 'fighter1' ? fighter1 : fighter2;

    console.log('Calling judgeTurn m=' + m + ' t=' + (history.length + 1));
    const judge = await api.judgeTurn({
      match_id: start.match_id,
      roast_text: gen.text,
      opponent_name: opponent.name,
      opponent_attack_vectors: opponent.attack_vectors,
      history,
    });
    console.log('Got judgeTurn m=' + m + ' t=' + (history.length + 1) + ' dmg=' + judge.damage);
    if (judge.damage < 0 || judge.damage > 100) {
      throw new Error('Damage out of range: ' + judge.damage);
    }

    const dealt = Math.floor(Math.floor(judge.damage * 0.6));
    if (turn === 'fighter1') hp2 = Math.max(0, hp2 - dealt);
    else hp1 = Math.max(0, hp1 - dealt);

    history.push({ speaker: speaker.name, text: gen.text });
    turn = turn === 'fighter1' ? 'fighter2' : 'fighter1';
    if (history.length > 20) throw new Error('Match stalled past 20 turns');
  }

  // Verify exact repeat triggers 0 damage
  const repCheck = await api.judgeTurn({
    match_id: start.match_id,
    roast_text: history[0].text,
    opponent_name: fighter2.name,
    opponent_attack_vectors: fighter2.attack_vectors,
    history,
  });
  if (repCheck.damage !== 0 || !repCheck.is_repetition) {
    throw new Error('Expected repetition penalty, got: ' + JSON.stringify(repCheck));
  }

  console.log(JSON.stringify({
    match: m,
    match_id: start.match_id,
    turns: history.length,
    hp1,
    hp2,
    winner: hp1 > 0 ? fighter1.name : fighter2.name,
  }));
}
"""


def main():
    env = os.environ.copy()
    env["MOCK_MODE"] = "true"
    proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", str(PORT)],
        cwd=str(ROOT / "backend"),
        env=env,
    )
    try:
        ready = False
        for _ in range(40):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=2) as r:
                    if r.status == 200:
                        print("HEALTH:", r.read().decode())
                        ready = True
                        break
            except Exception:
                time.sleep(0.2)
        if not ready:
            raise RuntimeError("Server failed to start")

        node_env = os.environ.copy()
        node_env["NEXT_PUBLIC_API_URL"] = f"http://127.0.0.1:{PORT}/api/v1"
        res = subprocess.run(
            ["node", "--input-type=module", "-e", NODE_SCRIPT],
            cwd=str(ROOT),
            env=node_env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        print(res.stdout.strip())
        if res.returncode != 0:
            print("STDERR:", res.stderr, file=sys.stderr)
            sys.exit(res.returncode)
        print("LIVE_INTEGRATION_PASSED")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()


if __name__ == "__main__":
    main()
