import { useState, useEffect, useRef, useCallback } from 'react';
import dynamic from 'next/dynamic';

// Dynamic import to avoid SSR issues (tldraw requires browser APIs)
const Tldraw = dynamic(
  async () => {
    const mod = await import('tldraw');
    return mod.Tldraw;
  },
  { ssr: false }
);

const MAX_EXPORT_DIM = 800;

/**
 * FinishingMoveDrawer Component
 * Displays after KO for winner to draw their finishing move.
 * Gracefully degrades if analysis or video generation is unavailable.
 */
export default function FinishingMoveDrawer({ winner, loser, battleScreenshot, onComplete }) {
  // Phases: intro -> drawing -> analyzing -> generating -> playing -> complete
  const [phase, setPhase] = useState('intro');
  const [timeLeft, setTimeLeft] = useState(30);
  const [analysisResult, setAnalysisResult] = useState(null);
  const [videoUrl, setVideoUrl] = useState(null);
  const [generationProgress, setGenerationProgress] = useState('');

  const editorRef = useRef(null);
  const videoRef = useRef(null);
  const drawingAudioRef = useRef(null);
  const isMountedRef = useRef(true);
  const isSubmittingRef = useRef(false);
  const hasCompletedRef = useRef(false);
  const abortControllerRef = useRef(null);
  const timeoutsRef = useRef(new Set());

  const stopDrawingMusic = useCallback(() => {
    if (drawingAudioRef.current) {
      try {
        drawingAudioRef.current.pause();
        drawingAudioRef.current.src = '';
      } catch {
        // Ignore cleanup errors
      }
      drawingAudioRef.current = null;
    }
  }, []);

  const clearTimers = useCallback(() => {
    for (const id of timeoutsRef.current) {
      clearTimeout(id);
    }
    timeoutsRef.current.clear();
  }, []);

  const finish = useCallback((result) => {
    if (hasCompletedRef.current) return;
    hasCompletedRef.current = true;
    clearTimers();
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    stopDrawingMusic();
    if (onComplete) {
      onComplete(result);
    }
  }, [clearTimers, onComplete, stopDrawingMusic]);

  const scheduleDelay = useCallback((ms) => {
    return new Promise((resolve) => {
      if (!isMountedRef.current || hasCompletedRef.current) {
        resolve(false);
        return;
      }
      const id = setTimeout(() => {
        timeoutsRef.current.delete(id);
        resolve(isMountedRef.current && !hasCompletedRef.current);
      }, ms);
      timeoutsRef.current.add(id);
    });
  }, []);

  // Mount / unmount cleanup & background drawing music
  useEffect(() => {
    isMountedRef.current = true;
    hasCompletedRef.current = false;
    isSubmittingRef.current = false;

    try {
      drawingAudioRef.current = new Audio('/music/drawingmusic.mp3');
      drawingAudioRef.current.loop = true;
      drawingAudioRef.current.volume = 0.5;
      drawingAudioRef.current.play().catch(() => {});
    } catch {
      // Optional audio
    }

    return () => {
      isMountedRef.current = false;
      hasCompletedRef.current = true;
      clearTimers();
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      stopDrawingMusic();
    };
  }, [clearTimers, stopDrawingMusic]);

  // Stop music when video starts playing
  useEffect(() => {
    if (phase === 'playing') {
      stopDrawingMusic();
    }
  }, [phase, stopDrawingMusic]);

  // Intro animation
  useEffect(() => {
    if (phase !== 'intro') return;
    const timers = timeoutsRef.current;
    const timer = setTimeout(() => {
      if (isMountedRef.current && !hasCompletedRef.current) {
        setPhase('drawing');
      }
    }, 2000);
    timers.add(timer);
    return () => {
      clearTimeout(timer);
      timers.delete(timer);
    };
  }, [phase]);

  const exportCanvasToPng = useCallback(async (editor) => {
    const shapeIds = editor.getCurrentPageShapeIds();
    if (!shapeIds || shapeIds.size === 0) return null;

    const shapes = Array.from(shapeIds).map((id) => editor.getShape(id)).filter(Boolean);
    const svgResult = await editor.getSvgString(shapes, { background: true, padding: 20 });
    if (!svgResult || !svgResult.svg) {
      throw new Error('Failed to export SVG from canvas');
    }

    const svgBlob = new Blob([svgResult.svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);

    return new Promise((resolve, reject) => {
      const img = new Image();
      const loadTimeout = setTimeout(() => {
        URL.revokeObjectURL(url);
        reject(new Error('SVG conversion timed out'));
      }, 5000);

      img.onload = () => {
        clearTimeout(loadTimeout);
        try {
          const origW = img.width || 800;
          const origH = img.height || 600;
          const scale = Math.min(1, MAX_EXPORT_DIM / Math.max(origW, origH));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(origW * scale));
          canvas.height = Math.max(1, Math.round(origH * scale));
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          URL.revokeObjectURL(url);
          resolve(canvas.toDataURL('image/png', 0.8));
        } catch (err) {
          URL.revokeObjectURL(url);
          reject(err);
        }
      };

      img.onerror = (e) => {
        clearTimeout(loadTimeout);
        URL.revokeObjectURL(url);
        reject(e);
      };

      img.src = url;
    });
  }, []);

  const handleComplete = useCallback(async () => {
    if (isSubmittingRef.current || hasCompletedRef.current) return;
    isSubmittingRef.current = true;

    const editor = editorRef.current;
    if (!editor) {
      finish({
        intent: 'INSTANT KO',
        description: `${winner?.name || 'Winner'} ends the match with brutal efficiency!`,
        style: 'arcade',
        damage_modifier: 1.0,
      });
      return;
    }

    if (isMountedRef.current) setPhase('analyzing');
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const base64Image = await exportCanvasToPng(editor);
      if (!isMountedRef.current || hasCompletedRef.current) return;

      if (!base64Image) {
        finish({
          intent: 'NO MOVE',
          description: `${winner?.name || 'Winner'} contemplates in silence... the ultimate psychological attack!`,
          style: 'psychic',
          damage_modifier: 1.0,
        });
        return;
      }

      const response = await fetch('/api/analyze-finishing-move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          image: base64Image,
          winner: winner?.name || 'Unknown',
          loser: loser?.name || 'Unknown',
        }),
      });

      let analysis;
      if (response.ok) {
        analysis = await response.json();
      } else {
        analysis = {
          intent: 'SKETCH FATALITY',
          description: `${winner?.name || 'Winner'} lands a devastating hand-drawn finishing move!`,
          style: 'arcade',
          damage_modifier: 1.2,
          fallback: true,
        };
      }

      if (!isMountedRef.current || hasCompletedRef.current) return;
      setAnalysisResult(analysis);

      if (battleScreenshot) {
        setPhase('generating');
        setGenerationProgress('Checking Veo 3 video generator...');

        try {
          const videoResponse = await fetch('/api/generate-finishing-video', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              screenshot: battleScreenshot,
              intent: analysis.intent,
              description: analysis.description,
              style: analysis.style,
              winner: winner?.name || 'Unknown',
              loser: loser?.name || 'Unknown',
            }),
          });

          if (!isMountedRef.current || hasCompletedRef.current) return;

          if (videoResponse.ok) {
            const videoData = await videoResponse.json();
            if (videoData?.videoUrl) {
              setVideoUrl(videoData.videoUrl);
              setPhase('playing');
              return;
            }
          }
          setGenerationProgress('Video unavailable — continuing to Game Over...');
          await scheduleDelay(1200);
        } catch (videoErr) {
          if (videoErr?.name === 'AbortError') return;
          setGenerationProgress('Video unavailable — continuing to Game Over...');
          await scheduleDelay(1200);
        }
      }

      finish(analysis);
    } catch (error) {
      if (error?.name === 'AbortError') return;
      console.warn('[FinishingMoveDrawer] Fallback triggered:', error?.message || error);
      finish({
        intent: 'MYSTERY STRIKE',
        description: `${winner?.name || 'Winner'} unleashes an incomprehensible but devastating attack!`,
        style: 'unknown',
        damage_modifier: 1.2,
        fallback: true,
      });
    }
  }, [battleScreenshot, exportCanvasToPng, finish, loser, scheduleDelay, winner]);

  // Countdown timer during drawing phase
  useEffect(() => {
    if (phase !== 'drawing') return;

    const interval = setInterval(() => {
      setTimeLeft((prev) => {
        if (prev <= 1) {
          clearInterval(interval);
          // Trigger completion asynchronously outside the state updater
          const timer = setTimeout(() => handleComplete(), 0);
          timeoutsRef.current.add(timer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [phase, handleComplete]);

  const handleMount = (editor) => {
    editorRef.current = editor;
    try {
      editor.setCurrentTool('draw');
    } catch {
      // Ignore if tool API differs
    }
  };

  const handleSkip = () => {
    finish(analysisResult || {
      intent: 'SKIPPED FATALITY',
      description: `${winner?.name || 'Winner'} claims victory without wasting another stroke!`,
      style: 'speed',
      damage_modifier: 1.0,
    });
  };

  const pronoun = winner?.gender?.toLowerCase() === 'female' ? 'HER' : 'HIM';

  return (
    <div className="fixed inset-0 z-[100] bg-black/95 backdrop-blur-md flex flex-col items-center justify-center font-['Press_Start_2P']" data-testid="finishing-move-drawer">
      {/* INTRO PHASE */}
      {phase === 'intro' && (
        <div className="flex flex-col items-center justify-center animate-in zoom-in duration-500">
          <div className="text-5xl md:text-7xl text-yellow-500 font-black uppercase tracking-widest text-center drop-shadow-[0_0_30px_rgba(234,179,8,0.8)] animate-bounce">
            FINISH {pronoun}!
          </div>
          <div className="mt-6 text-lg text-gray-400 uppercase tracking-widest text-center">
            {winner?.name} gets the final blow
          </div>
          <button
            onClick={handleSkip}
            data-testid="skip-finishing-move"
            className="mt-8 px-6 py-3 bg-gray-800 hover:bg-gray-700 border-2 border-white/40 text-white text-xs uppercase tracking-widest"
          >
            Skip
          </button>
        </div>
      )}

      {/* DRAWING PHASE */}
      {phase === 'drawing' && (
        <div className="w-full h-full flex flex-col animate-in fade-in duration-300">
          <div className="flex justify-between items-center p-4 bg-black/80 border-b-4 border-white/20 z-10 gap-4">
            <div className="flex flex-col">
              <span className="text-xs text-gray-500 uppercase tracking-widest">
                Draw Your Finishing Move
              </span>
              <span className="text-yellow-500 text-lg drop-shadow-[0_0_10px_rgba(234,179,8,0.6)]">
                {winner?.name}
              </span>
            </div>

            <div className={`text-4xl font-black ${timeLeft <= 5 ? 'text-red-500 animate-pulse' : 'text-white'}`}>
              {timeLeft}s
            </div>

            <div className="flex gap-3">
              <button
                onClick={handleSkip}
                data-testid="skip-finishing-move"
                className="px-4 py-3 bg-gray-800 hover:bg-gray-700 border-2 border-white/40 text-white text-xs uppercase tracking-widest"
              >
                Skip
              </button>
              <button
                onClick={handleComplete}
                data-testid="done-finishing-move"
                className="px-6 py-3 bg-red-500 hover:bg-red-600 border-4 border-white text-white text-sm uppercase tracking-widest hover:scale-105 transition-transform shadow-[4px_4px_0_rgba(0,0,0,0.5)]"
              >
                Done
              </button>
            </div>
          </div>

          <div className="flex-1 relative border-4 border-white/20 m-4 rounded-lg overflow-hidden shadow-[0_0_30px_rgba(255,255,255,0.1)]">
            <div className="absolute top-4 left-1/2 -translate-x-1/2 z-20 bg-black/70 px-4 py-2 rounded-full border border-white/30 backdrop-blur-sm">
              <span className="text-xs text-gray-400">Target: </span>
              <span className="text-red-400 font-bold">{loser?.name}</span>
            </div>
            <Tldraw hideUi onMount={handleMount} />
          </div>

          <div className="text-center pb-4 text-[10px] text-gray-600 uppercase tracking-widest">
            Draw your ultimate finishing move on {loser?.name}!
          </div>
        </div>
      )}

      {/* ANALYZING PHASE */}
      {phase === 'analyzing' && (
        <div className="flex flex-col items-center justify-center animate-in zoom-in duration-300">
          <div className="text-3xl md:text-5xl text-yellow-500 font-black uppercase tracking-widest text-center drop-shadow-[0_0_30px_rgba(234,179,8,0.8)] animate-pulse">
            ANALYZING...
          </div>
          <div className="mt-6 text-sm text-gray-400 uppercase tracking-widest">
            AI Deciphering Your Finishing Move
          </div>
          <button
            onClick={handleSkip}
            className="mt-8 px-6 py-3 bg-gray-800 hover:bg-gray-700 border-2 border-white/40 text-white text-xs uppercase tracking-widest"
          >
            Skip to Game Over
          </button>
        </div>
      )}

      {/* GENERATING PHASE */}
      {phase === 'generating' && (
        <div className="flex flex-col items-center justify-center animate-in fade-in duration-300 px-4">
          <div className="text-3xl md:text-5xl text-red-500 font-black uppercase tracking-widest text-center drop-shadow-[0_0_30px_rgba(239,68,68,0.8)] animate-pulse">
            GENERATING...
          </div>
          <div className="mt-4 text-2xl text-yellow-500 font-bold text-center">
            {analysisResult?.intent || 'FINISHING MOVE'}
          </div>
          <div className="mt-4 text-sm text-gray-400 uppercase tracking-widest text-center max-w-md font-sans">
            {analysisResult?.description || 'Rendering your ultimate attack...'}
          </div>
          <div className="mt-8 text-xs text-gray-400 uppercase tracking-widest text-center font-sans">
            {generationProgress || 'Veo 3 is generating your video...'}
          </div>
          <button
            onClick={handleSkip}
            className="mt-8 px-6 py-3 bg-gray-800 hover:bg-gray-700 border-2 border-white/40 text-white text-xs uppercase tracking-widest"
          >
            Skip Video
          </button>
        </div>
      )}

      {/* PLAYING PHASE */}
      {phase === 'playing' && videoUrl && (
        <div className="w-full h-full flex flex-col items-center justify-center animate-in zoom-in duration-500 px-4">
          <div className="text-2xl text-yellow-500 font-black uppercase tracking-widest mb-4 drop-shadow-[0_0_20px_rgba(234,179,8,0.8)]">
            {analysisResult?.intent || 'FINISHING MOVE'}
          </div>

          <div className="relative w-full max-w-4xl aspect-video border-4 border-white/40 rounded-lg overflow-hidden shadow-[0_0_50px_rgba(239,68,68,0.5)]">
            <video
              ref={videoRef}
              src={videoUrl}
              autoPlay
              loop
              muted={false}
              className="w-full h-full object-cover"
              onError={() => finish(analysisResult)}
            />
          </div>

          <button
            onClick={handleSkip}
            className="mt-6 px-6 py-3 bg-gray-800 hover:bg-gray-700 border-2 border-white/30 text-white text-xs uppercase tracking-widest opacity-80 hover:opacity-100 transition-opacity"
          >
            Skip Video
          </button>
        </div>
      )}
    </div>
  );
}
