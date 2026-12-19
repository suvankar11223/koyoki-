import { useState, useEffect, useRef, useCallback } from 'react';
import Head from 'next/head';
import { useRouter } from 'next/router';
import dynamic from 'next/dynamic';
import { toJpeg } from 'html-to-image';
import { api } from '../lib/api';
import { Skull, Scale, Gavel, VolumeX, RotateCcw, AlertTriangle } from 'lucide-react';

// Dynamic import for FinishingMoveDrawer (tldraw requires browser APIs)
const FinishingMoveDrawer = dynamic(
  () => import('../components/FinishingMoveDrawer'),
  { ssr: false }
);

export const GAME_STATES = {
  IDLE: 'IDLE',
  INITIALIZING: 'INITIALIZING',
  COIN_TOSS: 'COIN_TOSS',
  ROUND_START: 'ROUND_START',
  GENERATING_ROAST: 'GENERATING_ROAST',
  STREAMING_TEXT: 'STREAMING_TEXT',
  PLAYING_AUDIO: 'PLAYING_AUDIO',
  JUDGING: 'JUDGING',
  APPLYING_DAMAGE: 'APPLYING_DAMAGE',
  NEXT_TURN: 'NEXT_TURN',
  FINISHING_MOVE: 'FINISHING_MOVE',
  GAME_OVER: 'GAME_OVER',
  ERROR: 'ERROR',
};

const ALLOWED_TRANSITIONS = {
  [GAME_STATES.IDLE]: [GAME_STATES.INITIALIZING, GAME_STATES.ERROR],
  [GAME_STATES.INITIALIZING]: [GAME_STATES.COIN_TOSS, GAME_STATES.IDLE, GAME_STATES.ERROR],
  [GAME_STATES.COIN_TOSS]: [GAME_STATES.ROUND_START, GAME_STATES.IDLE, GAME_STATES.ERROR],
  [GAME_STATES.ROUND_START]: [GAME_STATES.GENERATING_ROAST, GAME_STATES.FINISHING_MOVE, GAME_STATES.GAME_OVER, GAME_STATES.IDLE, GAME_STATES.ERROR],
  [GAME_STATES.GENERATING_ROAST]: [GAME_STATES.STREAMING_TEXT, GAME_STATES.IDLE, GAME_STATES.ERROR],
  [GAME_STATES.STREAMING_TEXT]: [GAME_STATES.PLAYING_AUDIO, GAME_STATES.JUDGING, GAME_STATES.IDLE, GAME_STATES.ERROR],
  [GAME_STATES.PLAYING_AUDIO]: [GAME_STATES.JUDGING, GAME_STATES.IDLE, GAME_STATES.ERROR],
  [GAME_STATES.JUDGING]: [GAME_STATES.APPLYING_DAMAGE, GAME_STATES.IDLE, GAME_STATES.ERROR],
  [GAME_STATES.APPLYING_DAMAGE]: [GAME_STATES.NEXT_TURN, GAME_STATES.FINISHING_MOVE, GAME_STATES.GAME_OVER, GAME_STATES.IDLE, GAME_STATES.ERROR],
  [GAME_STATES.NEXT_TURN]: [GAME_STATES.ROUND_START, GAME_STATES.GENERATING_ROAST, GAME_STATES.FINISHING_MOVE, GAME_STATES.GAME_OVER, GAME_STATES.IDLE, GAME_STATES.ERROR],
  [GAME_STATES.FINISHING_MOVE]: [GAME_STATES.GAME_OVER, GAME_STATES.IDLE, GAME_STATES.ERROR],
  [GAME_STATES.GAME_OVER]: [GAME_STATES.INITIALIZING, GAME_STATES.IDLE],
  [GAME_STATES.ERROR]: [GAME_STATES.INITIALIZING, GAME_STATES.IDLE],
};

const FALLBACK_FIGHTER_1 = {
  id: 'fallback-elon',
  name: 'Elon',
  gender: 'male',
  model: 'google/gemini-2.5-flash-lite',
  voiceId: 'adam',
  system_prompt: 'You are Elon, a restless tech billionaire obsessed with rockets, memes, and efficiency.',
  attack_vectors: ['Overpromises timelines', 'Bought a social network impulsively', 'Sleeps at the office'],
};

const FALLBACK_FIGHTER_2 = {
  id: 'fallback-zuck',
  name: 'Zuck',
  gender: 'male',
  model: 'google/gemini-2.5-flash-lite',
  voiceId: 'charlie',
  system_prompt: 'You are Zuck, a competitive tech CEO obsessed with MMA, smoking meats, and the metaverse.',
  attack_vectors: ['Metaverse avatars had no legs', 'Wears the same gray shirt', 'Robotic stage mannerisms'],
};

function computeDealtDamage(rawJudgeDamage, roundTripTimeMs, isRepetition = false) {
  if (isRepetition) {
    return { dealtDamage: 0, speedBonus: null, speedMultiplier: 1.0, baseDamage: 0 };
  }

  const numericScore = Number(rawJudgeDamage);
  const safeScore = Number.isFinite(numericScore)
    ? Math.max(0, Math.min(100, numericScore))
    : 0;

  let speedMultiplier = 1.0;
  let speedBonus = null;
  if (roundTripTimeMs < 2000) {
    speedMultiplier = 1.15;
    speedBonus = '+15%';
  } else if (roundTripTimeMs < 3000) {
    speedMultiplier = 1.10;
    speedBonus = '+10%';
  } else if (roundTripTimeMs > 5000) {
    speedMultiplier = 0.90;
    speedBonus = '-10%';
  }

  const baseDamage = Math.floor(safeScore * 0.6);
  const dealtDamage = Math.max(0, Math.min(100, Math.floor(baseDamage * speedMultiplier)));
  return { dealtDamage, speedBonus, speedMultiplier, baseDamage };
}

function safeParseFighter(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.name) return fallback;
    return {
      ...fallback,
      ...parsed,
      id: parsed.id || fallback.id,
      name: String(parsed.name).trim() || fallback.name,
      model: parsed.model || fallback.model,
      voiceId: parsed.voiceId || fallback.voiceId,
      gender: parsed.gender || fallback.gender,
      system_prompt: parsed.system_prompt || fallback.system_prompt,
      attack_vectors: Array.isArray(parsed.attack_vectors) ? parsed.attack_vectors : fallback.attack_vectors,
    };
  } catch (err) {
    console.warn(`[Battle] Failed to parse ${key} from localStorage:`, err);
    return fallback;
  }
}

export default function Battle() {
  const router = useRouter();

  // Helper to get the correct image based on gender and side
  const getFighterImage = (fighter, side) => {
    if (!fighter) return null;
    const gender = fighter.gender?.toLowerCase();

    if (side === 'left') {
      if (gender === 'female') return '/characters/female_leftside.png';
      if (gender === 'male') return '/characters/male_leftside.png';
    } else {
      if (gender === 'female') return '/characters/female_rightside.png';
      if (gender === 'male') return '/characters/male_rightside.png';
    }

    if (fighter.image && fighter.image.startsWith('/characters/')) {
      return fighter.image;
    }

    return side === 'left' ? '/characters/male_leftside.png' : '/characters/male_rightside.png';
  };

  const [gamePhase, setGamePhase] = useState(GAME_STATES.IDLE);
  const [matchId, setMatchId] = useState(null);
  const [chatHistory, setChatHistory] = useState([]);
  const [turn, setTurn] = useState('fighter1');
  const [fighter1Health, setFighter1Health] = useState(100);
  const [fighter2Health, setFighter2Health] = useState(100);
  const [winnerSide, setWinnerSide] = useState(null); // 'fighter1' | 'fighter2' | null
  const [damageOverlay, setDamageOverlay] = useState(null);
  const [lastTurnStats, setLastTurnStats] = useState(null);
  const [fighter1, setFighter1] = useState(null);
  const [fighter2, setFighter2] = useState(null);
  const [battleBackground, setBattleBackground] = useState(null);
  const [battleScreenshot, setBattleScreenshot] = useState(null);
  const [isReady, setIsReady] = useState(false);

  const [round, setRound] = useState(1);
  const [roundOverlay, setRoundOverlay] = useState(null);
  const [koTarget, setKoTarget] = useState(null);
  const [judgeDecision, setJudgeDecision] = useState(null);
  const [highlightedFighter, setHighlightedFighter] = useState(null);
  const [showLogs, setShowLogs] = useState(false);
  const [displayedText, setDisplayedText] = useState('');
  const [errorState, setErrorState] = useState(null); // { message, code }
  const [audioWarning, setAudioWarning] = useState(null);
  const [finishingMoveSummary, setFinishingMoveSummary] = useState(null);
  const [matchEndReason, setMatchEndReason] = useState(null); // null (KO) or decision/stalemate explanation

  const MAX_TURNS = 20;
  const MAX_ROUNDS = 10;
  const MAX_CONSECUTIVE_ZERO_DAMAGE = 6;
  const MAX_MATCH_DURATION_MS = 300_000;

  // Authoritative refs to prevent stale closures in async game loop
  const isMountedRef = useRef(true);
  const gamePhaseRef = useRef(GAME_STATES.IDLE);
  const activeRunIdRef = useRef(0);
  const turnInFlightRef = useRef(false);
  const abortControllerRef = useRef(null);
  const timeoutsRef = useRef(new Set());
  const rafIdRef = useRef(null);

  const fighter1Ref = useRef(null);
  const fighter2Ref = useRef(null);
  const fighter1HealthRef = useRef(100);
  const fighter2HealthRef = useRef(100);
  const chatHistoryRef = useRef([]);
  const roundRef = useRef(1);
  const startingFighterRef = useRef(null);
  const matchIdRef = useRef(null);
  const winnerSideRef = useRef(null);
  const screenshotCapturedRef = useRef(false);

  // Audio refs
  const ttsAudioRef = useRef(null);
  const bgmRef = useRef(null);
  const victoryAudioRef = useRef(null);
  const chatEndRef = useRef(null);

  // Derived phase flags for UI readability
  const isFighting = ![GAME_STATES.IDLE, GAME_STATES.GAME_OVER, GAME_STATES.ERROR].includes(gamePhase);
  const gameOver = gamePhase === GAME_STATES.GAME_OVER;
  const showFinishingMove = gamePhase === GAME_STATES.FINISHING_MOVE;
  const isGenerating = gamePhase === GAME_STATES.GENERATING_ROAST;
  const isStreaming = gamePhase === GAME_STATES.STREAMING_TEXT || gamePhase === GAME_STATES.PLAYING_AUDIO;
  const isJudging = gamePhase === GAME_STATES.JUDGING;

  const winner = winnerSide === 'fighter1' ? fighter1 : winnerSide === 'fighter2' ? fighter2 : null;
  const loser = winnerSide === 'fighter1' ? fighter2 : winnerSide === 'fighter2' ? fighter1 : null;

  const transitionTo = useCallback((nextPhase, runId = activeRunIdRef.current) => {
    if (!isMountedRef.current || runId !== activeRunIdRef.current) return false;
    const current = gamePhaseRef.current;
    if (current === nextPhase) return true;
    const allowed = ALLOWED_TRANSITIONS[current] || [];
    if (!allowed.includes(nextPhase)) {
      console.warn(`[BattleFSM] Invalid transition blocked: ${current} -> ${nextPhase}`);
      return false;
    }
    gamePhaseRef.current = nextPhase;
    setGamePhase(nextPhase);
    return true;
  }, []);

  const stopTtsAudio = useCallback(() => {
    if (ttsAudioRef.current) {
      try {
        ttsAudioRef.current.pause();
        ttsAudioRef.current.src = '';
      } catch {
        // Ignore media cleanup errors
      }
      ttsAudioRef.current = null;
    }
  }, []);

  const stopVictoryAudio = useCallback(() => {
    if (victoryAudioRef.current) {
      try {
        victoryAudioRef.current.pause();
        victoryAudioRef.current.currentTime = 0;
      } catch {
        // Ignore media cleanup errors
      }
    }
  }, []);

  const stopBgm = useCallback((resetTime = false) => {
    if (bgmRef.current) {
      try {
        bgmRef.current.pause();
        if (resetTime) bgmRef.current.currentTime = 0;
      } catch {
        // Ignore media cleanup errors
      }
    }
  }, []);

  const clearScheduledWork = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    for (const id of timeoutsRef.current) {
      clearTimeout(id);
    }
    timeoutsRef.current.clear();
  }, []);

  const scheduleDelay = useCallback((ms, runId) => {
    return new Promise((resolve) => {
      if (!isMountedRef.current || runId !== activeRunIdRef.current) {
        resolve(false);
        return;
      }
      const id = setTimeout(() => {
        timeoutsRef.current.delete(id);
        resolve(isMountedRef.current && runId === activeRunIdRef.current);
      }, ms);
      timeoutsRef.current.add(id);
    });
  }, []);

  const scheduleTimeout = useCallback((fn, ms) => {
    const id = setTimeout(() => {
      timeoutsRef.current.delete(id);
      if (isMountedRef.current) fn();
    }, ms);
    timeoutsRef.current.add(id);
    return id;
  }, []);

  const resetMatchState = useCallback(() => {
    activeRunIdRef.current += 1;
    turnInFlightRef.current = false;
    clearScheduledWork();
    stopTtsAudio();
    stopVictoryAudio();

    gamePhaseRef.current = GAME_STATES.IDLE;
    setGamePhase(GAME_STATES.IDLE);

    matchIdRef.current = null;
    setMatchId(null);

    chatHistoryRef.current = [];
    setChatHistory([]);

    fighter1HealthRef.current = 100;
    fighter2HealthRef.current = 100;
    setFighter1Health(100);
    setFighter2Health(100);

    roundRef.current = 1;
    setRound(1);

    startingFighterRef.current = null;
    setTurn('fighter1');

    winnerSideRef.current = null;
    setWinnerSide(null);

    screenshotCapturedRef.current = false;
    setBattleScreenshot(null);

    setKoTarget(null);
    setRoundOverlay(null);
    setDamageOverlay(null);
    setJudgeDecision(null);
    setHighlightedFighter(null);
    setDisplayedText('');
    setLastTurnStats(null);
    setErrorState(null);
    setAudioWarning(null);
    setFinishingMoveSummary(null);
    setMatchEndReason(null);
    setShowLogs(false);
  }, [clearScheduledWork, stopTtsAudio, stopVictoryAudio]);

  // Mount / unmount lifecycle
  useEffect(() => {
    isMountedRef.current = true;
    resetMatchState();

    const f1 = safeParseFighter('fighter1', FALLBACK_FIGHTER_1);
    const f2 = safeParseFighter('fighter2', FALLBACK_FIGHTER_2);
    const bg = localStorage.getItem('battleBackground');

    if (bg) setBattleBackground(bg);
    fighter1Ref.current = f1;
    fighter2Ref.current = f2;
    setFighter1(f1);
    setFighter2(f2);
    setIsReady(true);

    // Start BGM on page load
    try {
      bgmRef.current = new Audio('/music/battle music.mp3');
      bgmRef.current.loop = true;
      bgmRef.current.volume = 0.4;
      bgmRef.current.play().catch(() => {
        console.info('[Battle] BGM autoplay blocked until user interaction.');
      });
    } catch (e) {
      console.warn('[Battle] BGM initialization failed:', e);
    }

    const unlockAudio = () => {
      if (bgmRef.current && bgmRef.current.paused && gamePhaseRef.current !== GAME_STATES.GAME_OVER && gamePhaseRef.current !== GAME_STATES.FINISHING_MOVE) {
        bgmRef.current.play().catch(() => {});
      }
      document.removeEventListener('click', unlockAudio);
      document.removeEventListener('keydown', unlockAudio);
    };

    document.addEventListener('click', unlockAudio);
    document.addEventListener('keydown', unlockAudio);

    return () => {
      isMountedRef.current = false;
      activeRunIdRef.current += 1;
      turnInFlightRef.current = false;
      clearScheduledWork();
      stopTtsAudio();
      stopVictoryAudio();
      document.removeEventListener('click', unlockAudio);
      document.removeEventListener('keydown', unlockAudio);
      if (bgmRef.current) {
        try {
          bgmRef.current.pause();
          bgmRef.current.src = '';
        } catch {
          // Ignore
        }
        bgmRef.current = null;
      }
      if (victoryAudioRef.current) {
        try {
          victoryAudioRef.current.pause();
          victoryAudioRef.current.src = '';
        } catch {
          // Ignore
        }
        victoryAudioRef.current = null;
      }
    };
  }, [clearScheduledWork, resetMatchState, stopTtsAudio, stopVictoryAudio]);

  // Dynamic BGM volume control
  useEffect(() => {
    if (!bgmRef.current) return;
    if (isGenerating || isStreaming || isJudging) {
      bgmRef.current.volume = 0.15;
    } else {
      bgmRef.current.volume = 0.4;
    }
  }, [isGenerating, isStreaming, isJudging]);

  // Capture Round 1 screenshot once per match
  useEffect(() => {
    if (isGenerating && !screenshotCapturedRef.current && chatHistoryRef.current.length === 0) {
      screenshotCapturedRef.current = true;
      scheduleTimeout(async () => {
        try {
          const battleArena = document.querySelector('.battle-arena');
          if (!battleArena || !isMountedRef.current) return;
          const screenshotData = await toJpeg(battleArena, {
            quality: 0.75,
            backgroundColor: '#000000',
            skipFonts: true,
            filter: (node) => !node.classList?.contains('no-capture'),
          });
          if (isMountedRef.current) {
            setBattleScreenshot(screenshotData);
          }
        } catch (e) {
          console.warn('[Battle] Screenshot capture skipped:', e?.message || e);
        }
      }, 400);
    }
  }, [isGenerating, scheduleTimeout]);

  // Auto-scroll battle logs when opened or updated
  useEffect(() => {
    if (showLogs) {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [showLogs, chatHistory.length]);

  const handleFatalError = useCallback((err, runId, contextLabel) => {
    if (!isMountedRef.current || runId !== activeRunIdRef.current) return;
    if (err?.code === 'ABORTED') return;

    const message = err?.message || `Unexpected error during ${contextLabel}.`;
    const code = err?.code || 'BATTLE_ERROR';
    console.error(`[Battle] Error during ${contextLabel} [${code}]:`, err);

    stopTtsAudio();
    stopBgm(false);
    setRoundOverlay(null);
    setJudgeDecision(null);
    setHighlightedFighter(null);
    setErrorState({ message, code, stage: contextLabel });
    turnInFlightRef.current = false;
    transitionTo(GAME_STATES.ERROR, runId);
  }, [stopBgm, stopTtsAudio, transitionTo]);

  const streamTextSmoothly = useCallback((fullText, durationMs, runId) => {
    return new Promise((resolve) => {
      const startTime = performance.now();
      let settled = false;

      const finishStream = (completed) => {
        if (settled) return;
        settled = true;
        clearTimeout(fallbackTimer);
        if (rafIdRef.current !== null) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
        timeoutsRef.current.delete(fallbackTimer);
        if (completed && isMountedRef.current && runId === activeRunIdRef.current) {
          setDisplayedText(fullText);
        }
        resolve(completed);
      };

      // Safety fallback in case requestAnimationFrame is throttled (e.g., background tabs)
      const fallbackTimer = setTimeout(() => {
        finishStream(isMountedRef.current && runId === activeRunIdRef.current);
      }, durationMs + 250);
      timeoutsRef.current.add(fallbackTimer);

      const animate = (now) => {
        if (settled) return;
        if (!isMountedRef.current || runId !== activeRunIdRef.current) {
          finishStream(false);
          return;
        }
        const elapsed = Math.max(0, now - startTime);
        const progress = Math.min(elapsed / durationMs, 1);
        const easedProgress = 1 - Math.pow(1 - progress, 3);
        const charCount = Math.floor(easedProgress * fullText.length);
        setDisplayedText(fullText.slice(0, charCount));

        if (progress < 1) {
          rafIdRef.current = requestAnimationFrame(animate);
        } else {
          finishStream(true);
        }
      };

      rafIdRef.current = requestAnimationFrame(animate);
    });
  }, []);

  const resolveDecisionTermination = useCallback((runId, reason) => {
    const hp1 = fighter1HealthRef.current;
    const hp2 = fighter2HealthRef.current;
    stopTtsAudio();
    stopBgm(true);
    turnInFlightRef.current = false;

    if (hp1 === hp2) {
      winnerSideRef.current = null;
      setWinnerSide(null);
      setMatchEndReason(`${reason} — Tied at ${hp1} HP (Draw).`);
      transitionTo(GAME_STATES.GAME_OVER, runId);
      return;
    }

    const wSide = hp1 > hp2 ? 'fighter1' : 'fighter2';
    winnerSideRef.current = wSide;
    setWinnerSide(wSide);
    setMatchEndReason(`${reason} — Judge decision by remaining HP (${Math.max(hp1, hp2)} vs ${Math.min(hp1, hp2)}).`);
    transitionTo(GAME_STATES.FINISHING_MOVE, runId);
  }, [stopBgm, stopTtsAudio, transitionTo]);

  const runBattleLoop = useCallback(async (runId, currentMatchId, startingSide) => {
    let currentTurn = startingSide;
    let turnCount = 0;
    let consecutiveZeroDamage = 0;
    const matchStartedAt = Date.now();

    while (isMountedRef.current && runId === activeRunIdRef.current) {
      const f1 = fighter1Ref.current;
      const f2 = fighter2Ref.current;
      if (!f1 || !f2) {
        handleFatalError(new Error('Fighter data is missing.'), runId, 'turn initialization');
        return;
      }

      // Check KO before starting turn
      if (fighter1HealthRef.current <= 0 || fighter2HealthRef.current <= 0) {
        const wSide = fighter1HealthRef.current > 0 ? 'fighter1' : 'fighter2';
        winnerSideRef.current = wSide;
        setWinnerSide(wSide);
        stopTtsAudio();
        stopBgm(true);
        turnInFlightRef.current = false;
        transitionTo(GAME_STATES.FINISHING_MOVE, runId);
        return;
      }

      if (turnCount >= MAX_TURNS) {
        resolveDecisionTermination(runId, `Turn limit (${MAX_TURNS} turns) reached`);
        return;
      }
      if (roundRef.current > MAX_ROUNDS) {
        resolveDecisionTermination(runId, `Round limit (${MAX_ROUNDS} rounds) reached`);
        return;
      }
      if (consecutiveZeroDamage >= MAX_CONSECUTIVE_ZERO_DAMAGE) {
        resolveDecisionTermination(runId, `Stalemate after ${MAX_CONSECUTIVE_ZERO_DAMAGE} consecutive zero-damage turns`);
        return;
      }
      if (Date.now() - matchStartedAt >= MAX_MATCH_DURATION_MS) {
        resolveDecisionTermination(runId, 'Match time limit reached');
        return;
      }

      turnCount += 1;
      const signal = abortControllerRef.current?.signal;
      const speaker = currentTurn === 'fighter1' ? f1 : f2;
      const opponent = currentTurn === 'fighter1' ? f2 : f1;
      const targetSide = currentTurn === 'fighter1' ? 'fighter2' : 'fighter1';

      // Snapshot previous history BEFORE this turn's roast is added
      const previousHistoryPayload = chatHistoryRef.current.map((msg) => ({
        speaker: msg.sender,
        text: msg.text,
      }));

      setTurn(currentTurn);
      setAudioWarning(null);
      setDisplayedText('');
      if (!transitionTo(GAME_STATES.GENERATING_ROAST, runId)) return;

      const genPayload = {
        match_id: currentMatchId,
        history: previousHistoryPayload,
        fighter_1_name: f1.name,
        fighter_2_name: f2.name,
        fighter_1_model: f1.model || 'google/gemini-2.5-flash-lite',
        fighter_2_model: f2.model || 'google/gemini-2.5-flash-lite',
        fighter_1_persona: f1.system_prompt || 'You are a generic roast fighter.',
        fighter_2_persona: f2.system_prompt || 'You are a generic roast fighter.',
        fighter_1_attack_vectors: f1.attack_vectors || [],
        fighter_2_attack_vectors: f2.attack_vectors || [],
        fighter_1_voice_id: f1.voiceId || 'adam',
        fighter_2_voice_id: f2.voiceId || 'charlie',
        current_turn: currentTurn,
      };

      let genResponse;
      let roundTripTime = 0;
      try {
        const t0 = performance.now();
        genResponse = await api.generateTurn(genPayload, { signal });
        roundTripTime = Math.round(performance.now() - t0);
      } catch (err) {
        handleFatalError(err, runId, 'roast generation');
        return;
      }

      if (!isMountedRef.current || runId !== activeRunIdRef.current) return;

      const modelTime = Math.round(genResponse.duration_ms || 0);
      setLastTurnStats({
        model: genResponse.model || speaker.model,
        roundTripTime,
        modelTime,
        round: roundRef.current,
      });

      const turnEntryId = `${currentMatchId}-${turnCount}`;
      const newMessage = {
        id: turnEntryId,
        sender: speaker.name,
        senderSide: currentTurn,
        round: roundRef.current,
        text: genResponse.text,
        damage: null,
        speedBonus: null,
        isCritical: false,
        reasoning: null,
        audioUrl: genResponse.audio_url || null,
      };

      // Update ref AND React state atomically and immutably
      const nextHistory = [...chatHistoryRef.current, newMessage];
      chatHistoryRef.current = nextHistory;
      setChatHistory(nextHistory);

      // Stream text + optional TTS playback
      setHighlightedFighter(currentTurn);
      if (!transitionTo(GAME_STATES.STREAMING_TEXT, runId)) return;

      stopTtsAudio();
      if (genResponse.audio_url) {
        try {
          const ttsAudio = new Audio(genResponse.audio_url);
          ttsAudio.volume = 1.0;
          ttsAudioRef.current = ttsAudio;
          transitionTo(GAME_STATES.PLAYING_AUDIO, runId);
          ttsAudio.play().catch((e) => {
            if (isMountedRef.current && runId === activeRunIdRef.current) {
              console.info('[TTS] Playback blocked or failed:', e?.message || e);
              setAudioWarning('Voice playback blocked by browser — match continues.');
            }
          });
        } catch (e) {
          console.info('[TTS] Audio init failed:', e?.message || e);
          setAudioWarning('Voice unavailable — match continues.');
        }
      } else if (genResponse.audio_error) {
        setAudioWarning(genResponse.audio_error);
      }

      const streamDuration = Math.max(800, Math.min(3500, genResponse.text.length * 40));
      const finishedStreaming = await streamTextSmoothly(genResponse.text, streamDuration, runId);
      if (!finishedStreaming) return;

      // Judge Phase
      if (!transitionTo(GAME_STATES.JUDGING, runId)) return;
      if (!(await scheduleDelay(400, runId))) return;

      const judgePayload = {
        match_id: currentMatchId,
        roast_text: genResponse.text,
        opponent_name: opponent.name,
        opponent_attack_vectors: opponent.attack_vectors || [],
        // Pass strictly prior history so judge checks repetition against previous roasts
        history: previousHistoryPayload,
      };

      let judgeResponse;
      try {
        judgeResponse = await api.judgeTurn(judgePayload, { signal });
      } catch (err) {
        handleFatalError(err, runId, 'AI judging');
        return;
      }

      if (!isMountedRef.current || runId !== activeRunIdRef.current) return;

      // Applying Damage Phase
      if (!transitionTo(GAME_STATES.APPLYING_DAMAGE, runId)) return;

      const { dealtDamage, speedBonus } = computeDealtDamage(
        judgeResponse.damage,
        roundTripTime,
        judgeResponse.is_repetition
      );
      if (dealtDamage === 0) {
        consecutiveZeroDamage += 1;
      } else {
        consecutiveZeroDamage = 0;
      }
      const isCritical = Boolean(judgeResponse.is_critical && dealtDamage > 0 && !judgeResponse.is_repetition);

      setJudgeDecision({
        damage: dealtDamage,
        isCritical,
        isRepetition: judgeResponse.is_repetition,
        specificity: judgeResponse.specificity,
        creativity: judgeResponse.creativity,
        accuracy: judgeResponse.accuracy,
        reasoning: judgeResponse.reasoning,
      });

      if (!(await scheduleDelay(1600, runId))) return;
      setJudgeDecision(null);

      // Immutably update the message record in both ref and state
      const updatedHistory = chatHistoryRef.current.map((msg) =>
        msg.id === turnEntryId
          ? {
              ...msg,
              damage: dealtDamage,
              speedBonus,
              isCritical,
              reasoning: judgeResponse.reasoning,
            }
          : msg
      );
      chatHistoryRef.current = updatedHistory;
      setChatHistory(updatedHistory);

      // Show damage overlay
      setDamageOverlay({ amount: dealtDamage, target: targetSide, isCritical, isRepetition: judgeResponse.is_repetition });
      scheduleTimeout(() => {
        if (runId !== activeRunIdRef.current) return;
        setDamageOverlay(null);
        setHighlightedFighter(null);
      }, 950);

      // Apply health update using authoritative refs
      if (targetSide === 'fighter2') {
        const nextHp = Math.max(0, fighter2HealthRef.current - dealtDamage);
        fighter2HealthRef.current = nextHp;
        setFighter2Health(nextHp);
        if (nextHp <= 0) setKoTarget('fighter2');
      } else {
        const nextHp = Math.max(0, fighter1HealthRef.current - dealtDamage);
        fighter1HealthRef.current = nextHp;
        setFighter1Health(nextHp);
        if (nextHp <= 0) setKoTarget('fighter1');
      }

      if (!(await scheduleDelay(1500, runId))) return;

      // KO Check
      if (fighter1HealthRef.current <= 0 || fighter2HealthRef.current <= 0) {
        const wSide = fighter1HealthRef.current > 0 ? 'fighter1' : 'fighter2';
        winnerSideRef.current = wSide;
        setWinnerSide(wSide);
        stopTtsAudio();
        stopBgm(true);
        turnInFlightRef.current = false;
        transitionTo(GAME_STATES.FINISHING_MOVE, runId);
        return;
      }

      // Advance Turn
      if (!transitionTo(GAME_STATES.NEXT_TURN, runId)) return;
      const nextTurn = currentTurn === 'fighter1' ? 'fighter2' : 'fighter1';

      if (nextTurn === startingFighterRef.current) {
        const nextRound = roundRef.current + 1;
        roundRef.current = nextRound;
        setRound(nextRound);
        if (!transitionTo(GAME_STATES.ROUND_START, runId)) return;

        setRoundOverlay(`ROUND ${nextRound}`);
        if (!(await scheduleDelay(1400, runId))) return;

        const starterName = nextTurn === 'fighter1' ? f1.name : f2.name;
        setRoundOverlay(`${starterName.toUpperCase()} STARTS!`);
        if (!(await scheduleDelay(1000, runId))) return;
        setRoundOverlay(null);
      }

      currentTurn = nextTurn;
    }
  }, [handleFatalError, resolveDecisionTermination, scheduleDelay, scheduleTimeout, stopBgm, stopTtsAudio, streamTextSmoothly, transitionTo]);

  const handleStartFight = useCallback(async () => {
    if (!isReady || turnInFlightRef.current) return;
    const f1 = fighter1Ref.current;
    const f2 = fighter2Ref.current;
    if (!f1 || !f2) return;

    resetMatchState();
    turnInFlightRef.current = true;
    const runId = activeRunIdRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;

    if (!transitionTo(GAME_STATES.INITIALIZING, runId)) {
      turnInFlightRef.current = false;
      return;
    }

    // Resume BGM if available
    if (bgmRef.current && bgmRef.current.paused) {
      bgmRef.current.play().catch(() => {});
    }

    let match;
    try {
      match = await api.startMatch(f1.id || 'fighter1', f2.id || 'fighter2', {
        signal: controller.signal,
      });
    } catch (err) {
      handleFatalError(err, runId, 'match initialization');
      return;
    }

    if (!isMountedRef.current || runId !== activeRunIdRef.current) return;

    matchIdRef.current = match.match_id;
    setMatchId(match.match_id);

    // Coin toss
    if (!transitionTo(GAME_STATES.COIN_TOSS, runId)) return;
    const starter = Math.random() < 0.5 ? 'fighter1' : 'fighter2';
    startingFighterRef.current = starter;
    setTurn(starter);

    const names = [f1.name, f2.name];
    for (let i = 0; i < 8; i++) {
      setRoundOverlay(names[i % 2].toUpperCase());
      if (!(await scheduleDelay(90 + i * 18, runId))) return;
    }

    const starterName = starter === 'fighter1' ? f1.name : f2.name;
    setRoundOverlay(`${starterName.toUpperCase()} STARTS!`);
    if (!(await scheduleDelay(1100, runId))) return;

    if (!transitionTo(GAME_STATES.ROUND_START, runId)) return;
    setRoundOverlay('ROUND 1');
    if (!(await scheduleDelay(1200, runId))) return;
    setRoundOverlay(null);

    await runBattleLoop(runId, match.match_id, starter);
  }, [handleFatalError, isReady, resetMatchState, runBattleLoop, scheduleDelay, transitionTo]);

  const handleFinishingMoveComplete = useCallback((analysis) => {
    if (!isMountedRef.current) return;
    if (analysis) {
      setFinishingMoveSummary(analysis);
    }
    transitionTo(GAME_STATES.GAME_OVER);

    try {
      if (!victoryAudioRef.current) {
        victoryAudioRef.current = new Audio('/music/victorysong.mp3');
        victoryAudioRef.current.volume = 0.3;
      }
      victoryAudioRef.current.currentTime = 0;
      victoryAudioRef.current.play().catch(() => {});
    } catch {
      // Optional audio
    }
  }, [transitionTo]);

  const handleRematch = useCallback(() => {
    resetMatchState();
    // Defer one tick so UI resets cleanly before starting the next match
    scheduleTimeout(() => {
      handleStartFight();
    }, 50);
  }, [handleStartFight, resetMatchState, scheduleTimeout]);

  const handleChangeFighters = useCallback(() => {
    resetMatchState();
    router.push('/character');
  }, [resetMatchState, router]);

  const lastMessage = chatHistory.length > 0 ? chatHistory[chatHistory.length - 1] : null;

  return (
    <div className="battle-arena min-h-screen font-['Press_Start_2P'] text-white flex flex-col overflow-hidden relative bg-neutral-950" data-game-phase={gamePhase} data-round={round} data-match-id={matchId || ''}>
      <Head>
        <title>Koyak Kombat - Battle</title>
      </Head>

      {/* Background */}
      <div className="fixed inset-0 z-0">
        {battleBackground ? (
          <>
            <div
              className="absolute inset-0 min-h-screen"
              style={{
                backgroundImage: `url(${battleBackground})`,
                backgroundSize: 'cover',
                backgroundPosition: 'center',
                backgroundRepeat: 'no-repeat',
              }}
            />
            <div className="absolute inset-0 bg-black/30" />
          </>
        ) : (
          <div className="absolute inset-0 min-h-screen bg-[radial-gradient(circle_at_center,_var(--tw-gradient-stops))] from-neutral-800 via-neutral-950 to-black" />
        )}
        <div className="absolute inset-0 bg-black/20" />
      </div>

      {/* Round / Coin Toss Overlay */}
      {roundOverlay && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/80 animate-in fade-in duration-300" data-testid="round-overlay">
          <div className="text-5xl md:text-8xl font-black text-yellow-500 italic tracking-tighter drop-shadow-[0_0_30px_rgba(234,179,8,0.8)] animate-bounce text-center px-4">
            {roundOverlay}
          </div>
        </div>
      )}

      {/* Optional Audio Warning Badge */}
      {audioWarning && !gameOver && !errorState && (
        <div className="no-capture fixed top-20 left-1/2 -translate-x-1/2 z-40 px-3 py-1.5 bg-black/80 border border-yellow-600/70 rounded text-[9px] text-yellow-300 flex items-center gap-2 font-sans">
          <VolumeX className="w-3.5 h-3.5 shrink-0" />
          <span>{audioWarning}</span>
        </div>
      )}

      {/* Header / Health Bars */}
      <div className="absolute top-0 left-0 right-0 z-20 p-4 flex justify-between items-start gap-8">
        {/* Fighter 1 Health */}
        <div className="flex-1 max-w-md overflow-hidden">
          <div className="flex items-center gap-2 text-xs mb-1 text-blue-400 whitespace-nowrap">
            <span className="font-bold truncate flex-1 text-left" title={fighter1?.name}>{fighter1?.name || 'FIGHTER 1'}</span>
            <span className="text-[10px] text-zinc-500 shrink-0">({fighter1?.model?.split('/').pop()})</span>
            <span className="font-mono shrink-0" data-testid="fighter1-health">{Math.round(fighter1Health)}</span>
          </div>
          <div className="h-6 bg-neutral-900 border-2 border-white/50 relative skew-x-[-10deg]">
            <div
              className="h-full bg-gradient-to-r from-blue-600 to-blue-400 transition-all duration-500"
              style={{ width: `${Math.max(0, Math.min(100, fighter1Health))}%` }}
            />
          </div>
        </div>

        {/* VS Logo & Round Badge */}
        <div className="absolute top-16 left-0 right-0 flex flex-col items-center z-30 pointer-events-none">
          <div className="text-[10px] text-yellow-300/90 uppercase tracking-widest mb-1" data-testid="round-badge">
            Round {round}
          </div>
          <div className="text-6xl md:text-8xl font-black text-yellow-500 drop-shadow-[0_0_20px_rgba(234,179,8,0.8)] animate-pulse italic transform -skew-x-12 select-none">
            VS
          </div>
        </div>

        {/* Fighter 2 Health */}
        <div className="flex-1 max-w-md overflow-hidden">
          <div className="flex items-center gap-2 text-xs mb-1 text-red-400 whitespace-nowrap justify-end">
            <span className="font-mono shrink-0" data-testid="fighter2-health">{Math.round(fighter2Health)}</span>
            <span className="text-[10px] text-zinc-500 shrink-0">({fighter2?.model?.split('/').pop()})</span>
            <span className="font-bold truncate flex-1 text-right" title={fighter2?.name}>{fighter2?.name || 'FIGHTER 2'}</span>
          </div>
          <div className="h-6 bg-neutral-900 border-2 border-white/50 relative skew-x-[10deg]">
            <div
              className="h-full bg-gradient-to-l from-red-600 to-red-400 transition-all duration-500 float-right"
              style={{ width: `${Math.max(0, Math.min(100, fighter2Health))}%` }}
            />
          </div>
        </div>
      </div>

      {/* Main Battle Area */}
      <div className="flex-1 flex relative z-10 mt-16">
        {/* Fighter 1 Section */}
        <div className={`flex-1 flex flex-col justify-end items-center relative transition-all duration-300 
          ${(gameOver && winnerSide !== 'fighter1') || koTarget === 'fighter1' ? 'grayscale opacity-50 scale-90' : ''}
          ${!gameOver && !koTarget ? (
            highlightedFighter === 'fighter1'
              ? 'grayscale-0 scale-110 z-30 drop-shadow-[0_0_15px_rgba(255,255,255,0.8)] translate-y-12'
              : (highlightedFighter ? 'grayscale-[50%] scale-95 z-0 translate-y-12' : 'grayscale-0 scale-100 z-10 translate-y-12')
          ) : ''}
        `}>
          {((gameOver && winnerSide !== 'fighter1') || koTarget === 'fighter1') && (
            <div className="absolute top-1/3 left-1/2 -translate-x-1/2 z-50 animate-bounce" data-testid="ko-fighter1">
              <Skull className="w-32 h-32 text-red-600 drop-shadow-[0_0_20px_rgba(220,38,38,0.8)]" />
              <div className="text-4xl font-black text-red-600 text-center mt-2">KO</div>
            </div>
          )}

          {damageOverlay?.target === 'fighter1' && (
            <div className="absolute top-1/4 left-1/2 -translate-x-1/2 text-6xl font-black text-red-500 animate-bounce drop-shadow-[4px_4px_0_black] z-50">
              {damageOverlay.isRepetition ? '0' : `-${damageOverlay.amount}`}
              {damageOverlay.isCritical && <div className="text-xl text-yellow-400 mt-2">CRITICAL!</div>}
              {damageOverlay.isRepetition && <div className="text-sm text-orange-300 mt-2">REPEATED!</div>}
            </div>
          )}

          {((lastMessage && lastMessage.senderSide === 'fighter1' && !isGenerating) || (isGenerating && turn === 'fighter1')) && !gameOver && !roundOverlay && !errorState && (
            <div className="absolute top-20 left-1/2 -translate-x-1/2 w-64 md:w-80 bg-white text-black p-6 rounded-2xl border-4 border-black shadow-[8px_8px_0_rgba(0,0,0,0.5)] z-40 animate-in fade-in slide-in-from-bottom-4 duration-300" data-testid="speech-bubble-fighter1">
              <div className="text-[10px] leading-relaxed font-sans font-bold uppercase">
                {isGenerating ? (
                  <span className="animate-pulse">THINKING...</span>
                ) : (
                  <>
                    &ldquo;{isStreaming ? displayedText : lastMessage.text}&rdquo;
                    {isStreaming && <span className="animate-pulse">|</span>}
                  </>
                )}
              </div>
              <div className="absolute -bottom-4 left-1/2 -translate-x-1/2 w-0 h-0 border-l-[10px] border-l-transparent border-r-[10px] border-r-transparent border-t-[16px] border-t-black"></div>
              <div className="absolute -bottom-[10px] left-1/2 -translate-x-1/2 w-0 h-0 border-l-[6px] border-l-transparent border-r-[6px] border-r-transparent border-t-[12px] border-t-white"></div>
            </div>
          )}

          <div className={`relative w-full h-full max-h-[75vh] flex items-end justify-center translate-y-12 ${damageOverlay?.target === 'fighter1' ? 'animate-shake' : ''}`}>
            {fighter1 && (
              <img
                src={getFighterImage(fighter1, 'left')}
                alt={fighter1.name}
                className="h-full object-contain drop-shadow-[0_0_20px_rgba(59,130,246,0.5)] animate-idle-bob"
                style={{ imageRendering: 'pixelated' }}
              />
            )}
          </div>
        </div>

        {/* Fighter 2 Section */}
        <div className={`flex-1 flex flex-col justify-end items-center relative transition-all duration-300 
          ${(gameOver && winnerSide !== 'fighter2') || koTarget === 'fighter2' ? 'grayscale opacity-50 scale-90' : ''}
          ${!gameOver && !koTarget ? (
            highlightedFighter === 'fighter2'
              ? 'grayscale-0 scale-110 z-30 drop-shadow-[0_0_15px_rgba(255,255,255,0.8)] translate-y-12'
              : (highlightedFighter ? 'grayscale-[50%] scale-95 z-0 translate-y-12' : 'grayscale-0 scale-100 z-10 translate-y-12')
          ) : ''}
        `}>
          {((gameOver && winnerSide !== 'fighter2') || koTarget === 'fighter2') && (
            <div className="absolute top-1/3 left-1/2 -translate-x-1/2 z-50 animate-bounce" data-testid="ko-fighter2">
              <Skull className="w-32 h-32 text-red-600 drop-shadow-[0_0_20px_rgba(220,38,38,0.8)]" />
              <div className="text-4xl font-black text-red-600 text-center mt-2">KO</div>
            </div>
          )}

          {damageOverlay?.target === 'fighter2' && (
            <div className="absolute top-1/4 left-1/2 -translate-x-1/2 text-6xl font-black text-red-500 animate-bounce drop-shadow-[4px_4px_0_black] z-50">
              {damageOverlay.isRepetition ? '0' : `-${damageOverlay.amount}`}
              {damageOverlay.isCritical && <div className="text-xl text-yellow-400 mt-2">CRITICAL!</div>}
              {damageOverlay.isRepetition && <div className="text-sm text-orange-300 mt-2">REPEATED!</div>}
            </div>
          )}

          {((lastMessage && lastMessage.senderSide === 'fighter2' && !isGenerating) || (isGenerating && turn === 'fighter2')) && !gameOver && !roundOverlay && !errorState && (
            <div className="absolute top-20 left-1/2 -translate-x-1/2 w-64 md:w-80 bg-white text-black p-6 rounded-2xl border-4 border-black shadow-[8px_8px_0_rgba(0,0,0,0.5)] z-40 animate-in fade-in slide-in-from-bottom-4 duration-300" data-testid="speech-bubble-fighter2">
              <div className="text-[10px] leading-relaxed font-sans font-bold uppercase">
                {isGenerating ? (
                  <span className="animate-pulse">THINKING...</span>
                ) : (
                  <>
                    &ldquo;{isStreaming ? displayedText : lastMessage.text}&rdquo;
                    {isStreaming && <span className="animate-pulse">|</span>}
                  </>
                )}
              </div>
              <div className="absolute -bottom-4 left-1/2 -translate-x-1/2 w-0 h-0 border-l-[10px] border-l-transparent border-r-[10px] border-r-transparent border-t-[16px] border-t-black"></div>
              <div className="absolute -bottom-[10px] left-1/2 -translate-x-1/2 w-0 h-0 border-l-[6px] border-l-transparent border-r-[6px] border-r-transparent border-t-[12px] border-t-white"></div>
            </div>
          )}

          <div className={`relative w-full h-full max-h-[75vh] flex items-end justify-center translate-y-12 ${damageOverlay?.target === 'fighter2' ? 'animate-shake' : ''}`}>
            {fighter2 && (
              <img
                src={getFighterImage(fighter2, 'right')}
                alt={fighter2.name}
                className={`h-full object-contain drop-shadow-[0_0_20px_rgba(239,68,68,0.5)] animate-idle-bob ${
                  !getFighterImage(fighter2, 'right')?.includes('/characters/') ? 'transform scale-x-[-1]' : ''
                }`}
                style={{ imageRendering: 'pixelated', animationDelay: '0.5s' }}
              />
            )}
          </div>
        </div>
      </div>

      {/* Judge AI Thinking Overlay */}
      {isJudging && (
        <div className="absolute inset-0 z-40 flex flex-col items-center justify-center pointer-events-none">
          <div className="bg-black/80 backdrop-blur-md p-6 rounded-xl border-2 border-yellow-500 shadow-[0_0_20px_rgba(234,179,8,0.4)] animate-pulse flex flex-col items-center transform scale-75 md:scale-100">
            <Scale className="w-12 h-12 text-yellow-500 mb-2" />
            <div className="text-xl md:text-2xl text-yellow-400 font-bold uppercase tracking-widest text-center">
              AI JUDGE<br />IS DECIDING...
            </div>
            <div className="mt-3 flex gap-2">
              <div className="w-2 h-2 bg-yellow-400 rounded-full animate-bounce" style={{ animationDelay: '0ms' }}></div>
              <div className="w-2 h-2 bg-yellow-400 rounded-full animate-bounce" style={{ animationDelay: '150ms' }}></div>
              <div className="w-2 h-2 bg-yellow-400 rounded-full animate-bounce" style={{ animationDelay: '300ms' }}></div>
            </div>
          </div>
        </div>
      )}

      {/* Judge Decision Overlay */}
      {judgeDecision && (
        <div className="absolute inset-0 z-50 flex flex-col items-center justify-center pointer-events-none animate-in zoom-in duration-300" data-testid="judge-verdict">
          <div className="bg-black/90 backdrop-blur-xl p-8 rounded-2xl border-4 border-white shadow-[0_0_50px_rgba(255,255,255,0.3)] flex flex-col items-center max-w-md mx-4">
            <Gavel className="w-12 h-12 text-yellow-500 mb-3" />
            <div className="text-xl text-white font-bold uppercase tracking-widest mb-2">
              {judgeDecision.isRepetition ? 'REPEATED!' : 'VERDICT'}
            </div>
            <div className="text-5xl font-black text-yellow-400 drop-shadow-[0_0_10px_rgba(234,179,8,0.8)]">
              {judgeDecision.damage}
            </div>
            <div className="text-xs text-gray-400 mt-1 uppercase tracking-wider">EMOTIONAL DAMAGE</div>

            <div className="mt-4 pt-4 border-t border-gray-700 w-full">
              <div className="grid grid-cols-3 gap-4 text-center">
                <div>
                  <div className="text-lg font-bold text-blue-400">{judgeDecision.specificity}</div>
                  <div className="text-[8px] text-gray-500 uppercase">Specific</div>
                </div>
                <div>
                  <div className="text-lg font-bold text-purple-400">{judgeDecision.creativity}</div>
                  <div className="text-[8px] text-gray-500 uppercase">Creative</div>
                </div>
                <div>
                  <div className="text-lg font-bold text-green-400">{judgeDecision.accuracy}</div>
                  <div className="text-[8px] text-gray-500 uppercase">Accurate</div>
                </div>
              </div>
              {judgeDecision.reasoning && (
                <p className="mt-3 text-[10px] text-gray-300 font-sans text-center">
                  {judgeDecision.reasoning}
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Finishing Move Drawing Screen */}
      {showFinishingMove && (
        <FinishingMoveDrawer
          winner={winner}
          loser={loser}
          battleScreenshot={battleScreenshot}
          onComplete={handleFinishingMoveComplete}
        />
      )}

      {/* Start / Error / Game Over Overlay */}
      {(!isFighting || gameOver || errorState) && !showFinishingMove && (
        <div className="absolute inset-0 z-50 bg-black/80 backdrop-blur-sm flex flex-col items-center justify-center px-4">
          {errorState ? (
            <div className="max-w-lg w-full bg-black/95 border-4 border-red-600 p-6 text-center space-y-5 shadow-[0_0_30px_rgba(220,38,38,0.4)]" data-testid="battle-error-overlay">
              <div className="flex items-center justify-center gap-3 text-red-500">
                <AlertTriangle className="w-8 h-8" />
                <h2 className="text-lg md:text-xl uppercase tracking-wider">Match Error</h2>
              </div>
              <p className="text-[11px] text-gray-300 font-sans leading-relaxed">
                {errorState.message}
              </p>
              <div className="text-[9px] text-gray-500 font-mono uppercase">
                Stage: {errorState.stage} • Code: {errorState.code}
              </div>
              <div className="flex flex-col sm:flex-row gap-3 justify-center pt-2">
                <button
                  onClick={handleRematch}
                  className="px-6 py-3 bg-red-600 hover:bg-red-700 text-white border-2 border-white text-xs uppercase flex items-center justify-center gap-2"
                >
                  <RotateCcw className="w-4 h-4" />
                  Try Again
                </button>
                <button
                  onClick={handleChangeFighters}
                  className="px-6 py-3 bg-gray-800 hover:bg-gray-700 text-white border-2 border-gray-500 text-xs uppercase"
                >
                  Change Fighters
                </button>
              </div>
            </div>
          ) : !isFighting && !gameOver ? (
            <div className="flex flex-col gap-4 items-center">
              <button
                onClick={handleStartFight}
                disabled={!isReady}
                data-testid="fight-button"
                className="px-12 py-6 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-2xl md:text-4xl border-4 border-white shadow-[0_0_20px_rgba(220,38,38,0.6)] hover:scale-110 transition-transform uppercase tracking-widest animate-pulse"
              >
                FIGHT!
              </button>
            </div>
          ) : (
            <div className="text-center space-y-6 animate-in zoom-in duration-500" data-testid="game-over-screen">
              <div className="text-6xl md:text-8xl text-yellow-500 font-black drop-shadow-[4px_4px_0_red]">
                GAME OVER
              </div>
              <div className="text-2xl md:text-4xl text-white">
                {winner ? (
                  <>
                    WINNER: <span className="text-green-400 drop-shadow-[0_0_10px_rgba(74,222,128,0.8)]" data-testid="winner-name">{winner.name}</span>
                  </>
                ) : (
                  <span className="text-yellow-300" data-testid="winner-name">DRAW</span>
                )}
              </div>
              {matchEndReason && (
                <div className="max-w-md mx-auto bg-black/70 border border-gray-700 px-4 py-2 text-[10px] font-sans text-gray-300" data-testid="match-end-reason">
                  {matchEndReason}
                </div>
              )}
              {finishingMoveSummary?.intent && (
                <div className="max-w-md mx-auto bg-black/70 border border-yellow-600/60 px-4 py-3 text-[10px] font-sans text-yellow-200">
                  <div className="font-bold uppercase tracking-wider text-yellow-400 mb-1">
                    Finishing Move: {finishingMoveSummary.intent}
                  </div>
                  <div>{finishingMoveSummary.description}</div>
                </div>
              )}
              <div className="flex flex-col sm:flex-row gap-4 justify-center pt-4">
                <button
                  onClick={handleRematch}
                  data-testid="rematch-button"
                  className="px-8 py-4 bg-red-600 hover:bg-red-700 text-white border-4 border-white uppercase flex items-center justify-center gap-2"
                >
                  <RotateCcw className="w-5 h-5" />
                  Rematch
                </button>
                <button
                  onClick={handleChangeFighters}
                  data-testid="play-again-button"
                  className="px-8 py-4 bg-blue-600 hover:bg-blue-700 text-white border-4 border-white uppercase"
                >
                  Change Fighters
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* CSS for Shake Animation */}
      <style jsx global>{`
        @keyframes shake {
          0%, 100% { transform: translateX(0); }
          25% { transform: translateX(-5px) rotate(-5deg); }
          75% { transform: translateX(5px) rotate(5deg); }
        }
        .animate-shake {
          animation: shake 0.5s cubic-bezier(.36,.07,.19,.97) both;
        }
      `}</style>

      {/* Performance Stats */}
      {lastTurnStats && !gameOver && !roundOverlay && !isGenerating && !errorState && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 bg-zinc-900/90 border border-zinc-800 p-3 rounded-lg text-xs font-mono text-zinc-400 flex gap-6 backdrop-blur-sm z-50">
          <div className="flex flex-col items-center">
            <span className="text-zinc-600 uppercase tracking-wider text-[10px]">Model</span>
            <span className="text-white font-bold">{lastTurnStats.model?.split('/').pop()}</span>
          </div>
          <div className="w-px bg-zinc-800" />
          <div className="flex flex-col items-center">
            <span className="text-zinc-600 uppercase tracking-wider text-[10px]">Latency (Total)</span>
            <span className="text-yellow-400">{lastTurnStats.roundTripTime}ms</span>
          </div>
          <div className="w-px bg-zinc-800" />
          <div className="flex flex-col items-center">
            <span className="text-zinc-600 uppercase tracking-wider text-[10px]">Generation (AI)</span>
            <span className="text-green-400">{lastTurnStats.modelTime}ms</span>
          </div>
        </div>
      )}

      {/* View Logs Button */}
      <div className="absolute bottom-4 right-4 z-[60]">
        <button
          onClick={() => setShowLogs(true)}
          className="no-capture px-4 py-2 bg-gray-900/90 hover:bg-gray-800 backdrop-blur-md rounded border border-gray-600 hover:border-yellow-500 transition-all hover:scale-105 shadow-lg flex items-center gap-2"
          title="View Battle Logs"
        >
          <span className="text-[10px] font-bold text-gray-400 hover:text-yellow-400 tracking-widest uppercase">
            VIEW LOGS
          </span>
        </button>
      </div>

      {/* Chat Logs Modal */}
      {showLogs && (
        <div className="fixed inset-0 z-[200] bg-black/95 backdrop-blur-xl flex flex-col items-center justify-center p-4 animate-in fade-in duration-200">
          <div className="w-full max-w-2xl h-[80vh] bg-gray-900/50 rounded-2xl border border-gray-800 flex flex-col shadow-2xl overflow-hidden relative">
            <div className="absolute inset-0 opacity-20 pointer-events-none" style={{ backgroundImage: 'radial-gradient(circle at center, #333 1px, transparent 1px)', backgroundSize: '20px 20px' }}></div>

            <div className="p-4 bg-gray-900/80 border-b border-gray-800 flex justify-between items-center backdrop-blur-sm z-10">
              <h2 className="text-2xl font-bold text-white uppercase tracking-wider">Battle Logs</h2>
              <button
                onClick={() => setShowLogs(false)}
                className="text-gray-400 hover:text-white text-2xl font-bold hover:scale-110 transition-transform"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-4 font-mono text-sm">
              {chatHistory.length === 0 ? (
                <div className="text-center text-gray-500 italic mt-10">No roasts yet...</div>
              ) : (
                chatHistory.map((msg, idx) => (
                  <div key={msg.id || idx} className={`p-3 rounded-lg border-l-4 ${msg.senderSide === 'fighter1' ? 'bg-blue-900/20 border-blue-500' : 'bg-red-900/20 border-red-500'}`}>
                    <div className="flex justify-between items-baseline mb-1">
                      <span className={`font-bold ${msg.senderSide === 'fighter1' ? 'text-blue-400' : 'text-red-400'}`}>
                        {msg.sender} <span className="text-[10px] text-gray-500">R{msg.round || 1}</span>
                      </span>
                      {msg.damage !== null && (
                        <span className="text-yellow-500 font-bold">
                          {msg.damage} DMG {msg.isCritical && '🔥'}
                        </span>
                      )}
                    </div>
                    <div className="text-gray-300 leading-relaxed">&ldquo;{msg.text}&rdquo;</div>
                    {msg.speedBonus && (
                      <div className="text-xs text-green-400 mt-1">Speed Bonus: {msg.speedBonus}</div>
                    )}
                    {msg.reasoning && (
                      <div className="text-xs text-gray-500 mt-1">{msg.reasoning}</div>
                    )}
                  </div>
                ))
              )}
              <div ref={chatEndRef} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
