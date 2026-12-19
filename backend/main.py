import logging
import os
import sys
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Literal, Optional

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

# Ensure backend directory is importable whether started as `uvicorn main:app` or `backend.main:app`
_BACKEND_DIR = Path(__file__).resolve().parent
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

load_dotenv(".env.local")
load_dotenv()

from model_registry import DEFAULT_FIGHTER_MODEL, list_models_with_status
from platform_router import get_supported_platforms, route_urls
from profiler import PersonaProfiler, ProfileAggregator, ProfilerError
from security import DailyAIBudgetGuard, InMemoryRateLimiter, MatchBudgetGuard, is_valid_match_id
from services import (
    JudgeService,
    LLMService,
    MultiPlatformScraperService,
    ServiceConfigurationError,
    UpstreamAIError,
    VoiceService,
    is_mock_mode,
    is_production_env,
)

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
logger = logging.getLogger("koyak.api")

app = FastAPI(title="Koyak Kombat API", version="1.1.0")

# Services
scraper_service = MultiPlatformScraperService()
llm_service = LLMService()
voice_service = VoiceService()
judge_service = JudgeService()
profiler = PersonaProfiler()
rate_limiter = InMemoryRateLimiter()
match_guard = MatchBudgetGuard()
daily_ai_budget = DailyAIBudgetGuard()
MAX_TURNS_PER_MATCH = int(os.getenv("MAX_TURNS_PER_MATCH", "20"))

# Optional Redis Queue (never blocks startup or gameplay)
q = None
redis_status = "disabled"
try:
    from redis import Redis  # type: ignore
    from rq import Queue  # type: ignore

    redis_url = os.getenv("REDIS_URL")
    if redis_url:
        redis_conn = Redis.from_url(redis_url, socket_connect_timeout=1.5, socket_timeout=1.5)
        redis_conn.ping()
        q = Queue(connection=redis_conn)
        redis_status = "connected"
    else:
        redis_status = "not_configured"
except ImportError:
    redis_status = "not_installed"
except Exception as e:
    logger.info("[Redis] Unavailable (%s); background video jobs disabled", e)
    redis_status = "unavailable"

# CORS configuration (avoid invalid wildcard + allow_credentials=True)
raw_origins = os.getenv("ALLOWED_ORIGINS", "*").strip()
if raw_origins == "*":
    allowed_origins = ["*"]
    allow_credentials = False
else:
    allowed_origins = [o.strip() for o in raw_origins.split(",") if o.strip()]
    allow_credentials = True

# Fail fast if MOCK_MODE=true is accidentally enabled in a production environment
if (
    is_production_env()
    and os.getenv("MOCK_MODE", "").strip().lower() in ("1", "true", "yes", "on")
    and os.getenv("ALLOW_MOCK_IN_PROD", "").strip().lower() not in ("1", "true", "yes")
):
    logger.critical("[Startup] Refusing to start with MOCK_MODE=true in production.")
    raise RuntimeError("MOCK_MODE cannot be enabled in production without ALLOW_MOCK_IN_PROD=true.")

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=allow_credentials,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Request-ID"],
)


def error_response(status_code: int, code: str, message: str, request_id: Optional[str] = None) -> JSONResponse:
    headers = {"X-Request-ID": request_id} if request_id else {}
    return JSONResponse(
        status_code=status_code,
        content={
            "error": {"code": code, "message": message},
            "detail": message,
        },
        headers=headers,
    )


@app.middleware("http")
async def correlation_id_middleware(request: Request, call_next):
    request_id = request.headers.get("X-Request-ID") or str(uuid.uuid4())
    request.state.request_id = request_id
    start = time.perf_counter()
    try:
        response = await call_next(request)
    except Exception:
        logger.exception("[%s] Unhandled exception on %s %s", request_id, request.method, request.url.path)
        return error_response(500, "INTERNAL_ERROR", "Internal server error.", request_id)
    duration_ms = round((time.perf_counter() - start) * 1000, 1)
    response.headers["X-Request-ID"] = request_id
    logger.info(
        "[%s] %s %s -> %s (%.1fms)",
        request_id,
        request.method,
        request.url.path,
        response.status_code,
        duration_ms,
    )
    return response


# --- Models ---
class GenerateResponse(BaseModel):
    text: str
    audio_url: Optional[str] = None
    audio_error: Optional[str] = None
    duration_ms: float = 0.0
    model: Optional[str] = None
    provider: Optional[str] = None


class JudgeTurnRequest(BaseModel):
    match_id: str = Field(..., min_length=1, max_length=64)
    roast_text: str = Field(..., min_length=1, max_length=1000)
    opponent_name: str = Field(..., min_length=1, max_length=120)
    opponent_attack_vectors: list[str] = Field(default_factory=list, max_length=25)
    history: list[dict] = Field(default_factory=list, max_length=50)


class JudgeResponse(BaseModel):
    damage: int
    is_critical: bool
    is_repetition: bool = False
    specificity: int
    creativity: int
    accuracy: int
    reasoning: str
    duration_ms: float = 0.0


class FighterCreate(BaseModel):
    urls: list[str] = Field(..., min_length=1, max_length=5)
    voice_id: str = Field("adam", max_length=64)


class BatchFighterCreate(BaseModel):
    fighter1_urls: list[str] = Field(..., min_length=1, max_length=5)
    fighter2_urls: list[str] = Field(..., min_length=1, max_length=5)
    fighter1_voice_id: str = Field("adam", max_length=64)
    fighter2_voice_id: str = Field("charlie", max_length=64)


class MatchStart(BaseModel):
    fighter_1_id: str = Field(..., min_length=1, max_length=64)
    fighter_2_id: str = Field(..., min_length=1, max_length=64)


class MatchTurn(BaseModel):
    match_id: str = Field(..., min_length=1, max_length=64)
    history: list[dict] = Field(default_factory=list, max_length=50)
    fighter_1_name: str = Field(..., min_length=1, max_length=120)
    fighter_2_name: str = Field(..., min_length=1, max_length=120)
    fighter_1_model: str = Field(DEFAULT_FIGHTER_MODEL, max_length=120)
    fighter_2_model: str = Field(DEFAULT_FIGHTER_MODEL, max_length=120)
    fighter_1_persona: str = Field("You are a generic roast fighter.", max_length=8000)
    fighter_2_persona: str = Field("You are a generic roast fighter.", max_length=8000)
    fighter_1_attack_vectors: list[str] = Field(default_factory=list, max_length=25)
    fighter_2_attack_vectors: list[str] = Field(default_factory=list, max_length=25)
    fighter_1_voice_id: str = Field("adam", max_length=64)
    fighter_2_voice_id: str = Field("charlie", max_length=64)
    current_turn: Literal["fighter1", "fighter2"]


class FatalityGenerate(BaseModel):
    match_id: str
    fighter_1_id: str
    fighter_2_id: str
    fighter_1_name: str
    fighter_2_name: str
    fighter_1_persona: str
    fighter_2_persona: str
    history: list[dict] = Field(default_factory=list)


# --- Helpers ---
def _validate_and_route(urls: list[str], label: str) -> dict:
    cleaned = [u.strip() for u in urls if isinstance(u, str) and u.strip()]
    if not cleaned:
        raise HTTPException(status_code=400, detail=f"{label}: at least one profile URL is required.")

    routed = route_urls(cleaned)
    unknown = routed.pop("unknown", [])
    if unknown:
        bad_urls = ", ".join(info.original_url for info in unknown)
        supported = ", ".join(get_supported_platforms())
        raise HTTPException(
            status_code=400,
            detail=f"{label}: unsupported or invalid URL(s): {bad_urls}. Supported platforms: {supported}.",
        )
    if not routed:
        raise HTTPException(status_code=400, detail=f"{label}: no valid social profile URLs provided.")
    return routed


def _append_platform_data(target: dict, platform: str, data):
    if not data:
        return
    if platform not in target:
        target[platform] = data
    elif isinstance(target[platform], list) and platform != "twitter":
        target[platform].append(data)
    elif platform == "twitter":
        existing = target[platform]
        if existing and isinstance(existing[0], list):
            existing.append(data)
        else:
            target[platform] = [existing, data]
    else:
        target[platform] = [target[platform], data]


def _extract_display_name(platform: str, username: str, data, current_name: str, default_name: str) -> str:
    if current_name != default_name:
        return current_name
    if platform == "linkedin" and isinstance(data, dict):
        first = str(data.get("firstName") or "").strip()
        last = str(data.get("lastName") or "").strip()
        full = f"{first} {last}".strip()
        if full:
            return full
    if platform == "facebook" and isinstance(data, dict):
        fb_name = str(data.get("name") or data.get("title") or "").strip()
        if fb_name:
            return fb_name
    if platform == "instagram" and isinstance(data, dict):
        ig_name = str(data.get("fullName") or data.get("full_name") or "").strip()
        if ig_name:
            return ig_name
    if platform == "twitter" and isinstance(data, list) and data and isinstance(data[0], dict):
        tw_name = str(data[0].get("name") or "").strip()
        if tw_name:
            return tw_name
    return f"@{username}"


def _build_fighter_response(platform_data: dict, detected_name: str) -> dict:
    aggregated_context = ProfileAggregator.aggregate(platform_data)
    if not aggregated_context and not is_mock_mode():
        raise ProfilerError(f"Could not scrape usable profile data for {detected_name}.")

    persona = profiler.generate_persona(aggregated_context, detected_name)
    persona_dict = profiler.persona_to_dict(persona)

    insecurities = persona.psychological_insecurities[:2]
    summary = persona.speech_patterns.tone
    if insecurities:
        summary = f"{summary}. Insecurities: {', '.join(insecurities)}"

    return {
        "id": str(uuid.uuid4()),
        "name": persona.name,
        "summary": summary,
        "system_prompt": persona.system_prompt,
        "avatar_url": f"https://api.dicebear.com/9.x/pixel-art/svg?seed={persona.name}",
        "speech_patterns": persona_dict["speech_patterns"],
        "psychological_insecurities": persona_dict["psychological_insecurities"],
        "worldview": persona_dict["worldview"],
        "attack_vectors": persona_dict["attack_vectors"],
        "gender": persona_dict["gender"],
        "platforms_scraped": list(platform_data.keys()),
    }


def _enqueue_background_video(match_id: str, prompt: str):
    if q is None:
        return
    try:
        from worker import generate_background_video

        q.enqueue(generate_background_video, prompt, match_id)
    except Exception as e:
        logger.warning("[Redis] Failed to enqueue background video for match=%s: %s", match_id, e)


# --- Endpoints ---
@app.get("/health")
def health_check():
    mock = is_mock_mode()
    missing_required = []
    missing_optional = []

    if not mock:
        if not os.getenv("OPENROUTER_API_KEY"):
            missing_required.append("OPENROUTER_API_KEY")
        if not os.getenv("ELEVENLABS_API_KEY"):
            missing_optional.append("ELEVENLABS_API_KEY")
        if not os.getenv("GROQ_API_KEY"):
            missing_optional.append("GROQ_API_KEY")
        if not os.getenv("SOCIALDATA_API_KEY"):
            missing_optional.append("SOCIALDATA_API_KEY")
        if not os.getenv("APIFY_API_TOKEN"):
            missing_optional.append("APIFY_API_TOKEN")

    status = "ok" if (mock or not missing_required) else "degraded"
    return {
        "status": status,
        "mock_mode": mock,
        "production_env": is_production_env(),
        "env": "mock" if mock else ("loaded" if not missing_required else "missing_keys"),
        "missing": missing_required,
        "missing_optional": missing_optional,
        "services": {
            "redis": redis_status,
            "elevenlabs_sdk": voice_service.has_pkg,
            "groq_sdk": llm_service.has_groq_pkg,
            "apify_sdk": scraper_service.has_apify_pkg,
        },
        "models": {
            "default_fighter": llm_service.model,
            "profiler": profiler.model,
            "judge": judge_service.model,
        },
    }


@app.get("/ready")
def readiness_check():
    health = health_check()
    if health["status"] != "ok":
        return error_response(503, "NOT_READY", f"Missing required config: {', '.join(health['missing'])}")
    return {"status": "ready", "mock_mode": health["mock_mode"]}


@app.get("/api/v1/models")
def get_models(refresh: bool = False):
    mock = is_mock_mode()
    if refresh and not mock and os.getenv("OPENROUTER_API_KEY"):
        from model_registry import fetch_openrouter_available_ids
        fetch_openrouter_available_ids(force_refresh=True)
    return {
        "models": list_models_with_status(discover=not mock, mock_mode=mock),
        "default_model": DEFAULT_FIGHTER_MODEL,
        "mock_mode": mock,
    }


def _enforce_rate_limit(request: Request, req_id: str) -> Optional[JSONResponse]:
    if is_mock_mode() and os.getenv("ENFORCE_RATE_LIMIT_IN_MOCK", "").lower() not in ("1", "true"):
        return None
    client_ip = request.client.host if request.client else "unknown"
    allowed, retry_after = rate_limiter.check(client_ip)
    if not allowed:
        resp = error_response(429, "RATE_LIMITED", f"Too many requests. Retry in {retry_after}s.", req_id)
        resp.headers["Retry-After"] = str(retry_after)
        return resp
    return None


@app.post("/api/v1/fighters/create")
def create_fighter(fighter: FighterCreate, request: Request):
    req_id = getattr(request.state, "request_id", "-")
    limited = _enforce_rate_limit(request, req_id)
    if limited is not None:
        return limited
    try:
        routed = _validate_and_route(fighter.urls, "Fighter")
    except HTTPException as exc:
        return error_response(exc.status_code, "INVALID_URLS", str(exc.detail), req_id)

    scrape_tasks = [
        (platform, info.username, info.original_url)
        for platform, infos in routed.items()
        for info in infos
    ]

    platform_data: dict = {}
    warnings: list[str] = []
    detected_name = f"@{scrape_tasks[0][1]}" if scrape_tasks else "Digital Twin"

    with ThreadPoolExecutor(max_workers=4) as executor:
        futures = {
            executor.submit(
                scraper_service.scrape_platform,
                platform,
                url if platform == "linkedin" else username,
            ): (platform, username)
            for platform, username, url in scrape_tasks
        }
        for future in as_completed(futures):
            platform, username = futures[future]
            try:
                data = future.result()
                if data:
                    _append_platform_data(platform_data, platform, data)
                    detected_name = _extract_display_name(platform, username, data, detected_name, f"@{scrape_tasks[0][1]}")
                else:
                    warnings.append(f"No data returned for {platform} profile '{username}'.")
            except Exception as e:
                logger.warning("[%s] Scraper error %s/%s: %s", req_id, platform, username, e)
                warnings.append(f"Failed to scrape {platform} profile '{username}'.")

    try:
        response = _build_fighter_response(platform_data, detected_name)
        if warnings:
            response["warnings"] = warnings
        return response
    except ProfilerError as e:
        code = "MISSING_CONFIG" if "not configured" in str(e).lower() else "PROFILER_ERROR"
        status_code = 503 if code == "MISSING_CONFIG" else 502
        return error_response(status_code, code, str(e), req_id)


@app.post("/api/v1/fighters/create-batch")
def create_fighters_batch(batch: BatchFighterCreate, request: Request):
    req_id = getattr(request.state, "request_id", "-")
    limited = _enforce_rate_limit(request, req_id)
    if limited is not None:
        return limited
    try:
        f1_routed = _validate_and_route(batch.fighter1_urls, "Fighter 1")
        f2_routed = _validate_and_route(batch.fighter2_urls, "Fighter 2")
    except HTTPException as exc:
        return error_response(exc.status_code, "INVALID_URLS", str(exc.detail), req_id)

    # Case-insensitive mapping -> list of fighter keys ('f1', 'f2') so duplicate/mirror handles never overwrite!
    def collect_platform(platform: str):
        ordered_items: list[tuple[str, str]] = []  # (username, original_url)
        user_to_fighters: dict[str, list[str]] = {}

        for fighter_key, routed_map in (("f1", f1_routed), ("f2", f2_routed)):
            for info in routed_map.get(platform, []):
                u_key = info.username.lower()
                if u_key not in user_to_fighters:
                    user_to_fighters[u_key] = []
                    ordered_items.append((info.username, info.original_url))
                if fighter_key not in user_to_fighters[u_key]:
                    user_to_fighters[u_key].append(fighter_key)
        return ordered_items, user_to_fighters

    ig_items, ig_map = collect_platform("instagram")
    fb_items, fb_map = collect_platform("facebook")
    tw_items, tw_map = collect_platform("twitter")
    li_items, li_map = collect_platform("linkedin")

    def scrape_linkedin_profiles(profiles: list[tuple[str, str]]) -> dict:
        results = {}
        if not profiles:
            return results

        def scrape_single(item: tuple[str, str]):
            username, url = item
            try:
                return username, scraper_service.scrape_linkedin(url)
            except Exception as e:
                logger.warning("[%s] LinkedIn batch error for %s: %s", req_id, username, e)
                return username, {}

        with ThreadPoolExecutor(max_workers=2) as ex:
            for username, data in ex.map(scrape_single, profiles):
                if data:
                    results[username] = data
        return results

    ig_results: dict = {}
    fb_results: dict = {}
    tw_results: dict = {}
    li_results: dict = {}

    with ThreadPoolExecutor(max_workers=4) as executor:
        ig_f = executor.submit(scraper_service.batch_scrape_instagram, [u for u, _ in ig_items]) if ig_items else None
        fb_f = executor.submit(scraper_service.batch_scrape_facebook, [u for u, _ in fb_items]) if fb_items else None
        tw_f = executor.submit(scraper_service.batch_scrape_twitter, [u for u, _ in tw_items]) if tw_items else None
        li_f = executor.submit(scrape_linkedin_profiles, li_items) if li_items else None

        if ig_f:
            ig_results = ig_f.result()
        if fb_f:
            fb_results = fb_f.result()
        if tw_f:
            tw_results = tw_f.result()
        if li_f:
            li_results = li_f.result()

    f1_data: dict = {}
    f2_data: dict = {}
    f1_name = "Digital Twin 1"
    f2_name = "Digital Twin 2"
    warnings: list[str] = []

    def distribute(platform: str, results: dict, items: list[tuple[str, str]], mapping: dict[str, list[str]]):
        nonlocal f1_name, f2_name
        lower_results = {k.lower(): (k, v) for k, v in results.items() if v}

        for username, _ in items:
            u_key = username.lower()
            owners = mapping.get(u_key, [])
            entry = lower_results.get(u_key)
            if not entry:
                warnings.append(f"No data returned for {platform} profile '{username}'.")
                continue
            orig_username, data = entry
            for owner in owners:
                if owner == "f1":
                    _append_platform_data(f1_data, platform, data)
                    f1_name = _extract_display_name(platform, orig_username, data, f1_name, "Digital Twin 1")
                elif owner == "f2":
                    _append_platform_data(f2_data, platform, data)
                    f2_name = _extract_display_name(platform, orig_username, data, f2_name, "Digital Twin 2")

    distribute("instagram", ig_results, ig_items, ig_map)
    distribute("facebook", fb_results, fb_items, fb_map)
    distribute("twitter", tw_results, tw_items, tw_map)
    distribute("linkedin", li_results, li_items, li_map)

    try:
        with ThreadPoolExecutor(max_workers=2) as executor:
            f1_future = executor.submit(_build_fighter_response, f1_data, f1_name)
            f2_future = executor.submit(_build_fighter_response, f2_data, f2_name)
            f1_response = f1_future.result()
            f2_response = f2_future.result()
    except ProfilerError as e:
        code = "MISSING_CONFIG" if "not configured" in str(e).lower() else "PROFILER_ERROR"
        status_code = 503 if code == "MISSING_CONFIG" else 502
        return error_response(status_code, code, str(e), req_id)

    payload = {"fighter1": f1_response, "fighter2": f2_response}
    if warnings:
        payload["warnings"] = warnings
    return payload


@app.post("/api/v1/match/start")
def start_match(match: MatchStart, request: Request):
    req_id = getattr(request.state, "request_id", "-")
    limited = _enforce_rate_limit(request, req_id)
    if limited is not None:
        return limited
    match_id = str(uuid.uuid4())
    ok, budget_msg = match_guard.register_match(match_id)
    if not ok:
        return error_response(429, "MATCH_CAPACITY_EXCEEDED", budget_msg, req_id)
    logger.info(
        "[%s] Match started match_id=%s f1=%s f2=%s mock=%s",
        req_id,
        match_id,
        match.fighter_1_id,
        match.fighter_2_id,
        is_mock_mode(),
    )
    return {
        "match_id": match_id,
        "fighter_1_id": match.fighter_1_id,
        "fighter_2_id": match.fighter_2_id,
        "starting_health": 100,
        "round": 1,
        "status": "started",
        "background": "neutral",
    }


@app.post("/api/v1/match/generate")
def generate_turn(turn: MatchTurn, request: Request):
    req_id = getattr(request.state, "request_id", "-")
    limited = _enforce_rate_limit(request, req_id)
    if limited is not None:
        return limited
    if not is_valid_match_id(turn.match_id):
        return error_response(400, "INVALID_MATCH_ID", "Invalid match_id format.", req_id)
    if len(turn.history) >= MAX_TURNS_PER_MATCH:
        return error_response(400, "MATCH_TURN_LIMIT_REACHED", f"Match exceeded maximum {MAX_TURNS_PER_MATCH} turns.", req_id)
    if not is_mock_mode():
        ok_daily, _ = daily_ai_budget.consume()
        if not ok_daily:
            return error_response(429, "DAILY_BUDGET_EXCEEDED", "Daily AI usage limit reached. Please try again tomorrow.", req_id)
    ok, budget_msg = match_guard.record_turn_request(turn.match_id)
    if not ok:
        return error_response(429, "MATCH_BUDGET_EXCEEDED", budget_msg, req_id)

    if turn.current_turn == "fighter1":
        speaker_name = turn.fighter_1_name
        opponent_name = turn.fighter_2_name
        model_name = turn.fighter_1_model
        speaker_persona = turn.fighter_1_persona
        opponent_persona = turn.fighter_2_persona
        opponent_attack_vectors = turn.fighter_2_attack_vectors
        speaker_voice_id = turn.fighter_1_voice_id
    else:
        speaker_name = turn.fighter_2_name
        opponent_name = turn.fighter_1_name
        model_name = turn.fighter_2_model
        speaker_persona = turn.fighter_2_persona
        opponent_persona = turn.fighter_1_persona
        opponent_attack_vectors = turn.fighter_1_attack_vectors
        speaker_voice_id = turn.fighter_2_voice_id

    attack_vectors_text = (
        "\n".join(f"- {av}" for av in opponent_attack_vectors)
        if opponent_attack_vectors
        else "- No specific weaknesses known"
    )

    system_prompt = f"""
IDENTITY:
You are {speaker_name}.
{speaker_persona}

TARGET:
You are roasting {opponent_name}.
{opponent_persona}

AMMUNITION (use these SPECIFIC facts to attack them):
{attack_vectors_text}

CONSTRAINT:
Keep the roast under 20 words. This is a strict limit.
Reference at least ONE specific attack vector above.
"""

    try:
        start_time = time.perf_counter()
        roast_data = llm_service.generate_roast(system_prompt, turn.history, opponent_name, model_name)
        duration_ms = round((time.perf_counter() - start_time) * 1000, 1)
    except ServiceConfigurationError as e:
        logger.warning("[%s] Config error match=%s model=%s: %s", req_id, turn.match_id, model_name, e)
        return error_response(503, "MISSING_CONFIG", str(e), req_id)
    except UpstreamAIError as e:
        logger.error("[%s] AI error match=%s model=%s: %s", req_id, turn.match_id, model_name, e)
        return error_response(502, "AI_GENERATION_FAILED", str(e), req_id)

    roast_text = roast_data["text"]
    actual_model = roast_data.get("model", model_name)
    provider = roast_data.get("provider", "unknown")

    # Voice synthesis is optional — never fail the turn if TTS fails
    audio_url, audio_error = voice_service.generate_audio_with_status(roast_text, speaker_voice_id)

    logger.info(
        "[%s] Generate match=%s turn=%s speaker=%s provider=%s model=%s history_len=%d duration=%.1fms audio=%s",
        req_id,
        turn.match_id,
        turn.current_turn,
        speaker_name,
        provider,
        actual_model,
        len(turn.history),
        duration_ms,
        bool(audio_url),
    )

    return GenerateResponse(
        text=roast_text,
        audio_url=audio_url,
        audio_error=audio_error,
        duration_ms=duration_ms,
        model=actual_model,
        provider=provider,
    )


@app.post("/api/v1/match/judge")
def judge_turn(req: JudgeTurnRequest, request: Request):
    req_id = getattr(request.state, "request_id", "-")
    limited = _enforce_rate_limit(request, req_id)
    if limited is not None:
        return limited
    if not is_valid_match_id(req.match_id):
        return error_response(400, "INVALID_MATCH_ID", "Invalid match_id format.", req_id)
    if len(req.history) >= MAX_TURNS_PER_MATCH:
        return error_response(400, "MATCH_TURN_LIMIT_REACHED", f"Match exceeded maximum {MAX_TURNS_PER_MATCH} turns.", req_id)
    if not is_mock_mode():
        ok_daily, _ = daily_ai_budget.consume()
        if not ok_daily:
            return error_response(429, "DAILY_BUDGET_EXCEEDED", "Daily AI usage limit reached. Please try again tomorrow.", req_id)
    ok, budget_msg = match_guard.record_turn_request(req.match_id)
    if not ok:
        return error_response(429, "MATCH_BUDGET_EXCEEDED", budget_msg, req_id)

    try:
        start_time = time.perf_counter()
        judge_result = judge_service.judge_roast(
            roast_text=req.roast_text,
            opponent_name=req.opponent_name,
            opponent_attack_vectors=req.opponent_attack_vectors,
            match_history=req.history,
        )
        duration_ms = round((time.perf_counter() - start_time) * 1000, 1)
    except ServiceConfigurationError as e:
        logger.warning("[%s] Judge config error match=%s: %s", req_id, req.match_id, e)
        return error_response(503, "MISSING_CONFIG", str(e), req_id)
    except UpstreamAIError as e:
        logger.error("[%s] Judge error match=%s: %s", req_id, req.match_id, e)
        return error_response(502, "JUDGE_FAILED", str(e), req_id)

    damage = int(judge_result["damage"])
    is_critical = bool(judge_result.get("is_critical", False))

    if is_critical:
        _enqueue_background_video(req.match_id, "Burning dojo, pixel art style, intense fire")

    logger.info(
        "[%s] Judge match=%s target=%s dmg=%d crit=%s rep=%s spec=%d crea=%d acc=%d duration=%.1fms",
        req_id,
        req.match_id,
        req.opponent_name,
        damage,
        is_critical,
        judge_result.get("is_repetition", False),
        judge_result.get("specificity", 0),
        judge_result.get("creativity", 0),
        judge_result.get("accuracy", 0),
        duration_ms,
    )

    return JudgeResponse(
        damage=damage,
        is_critical=is_critical,
        is_repetition=bool(judge_result.get("is_repetition", False)),
        specificity=int(judge_result.get("specificity", 0)),
        creativity=int(judge_result.get("creativity", 0)),
        accuracy=int(judge_result.get("accuracy", 0)),
        reasoning=str(judge_result.get("reasoning", "N/A")),
        duration_ms=duration_ms,
    )


@app.post("/api/v1/fatality/generate")
def generate_fatality(fatality: FatalityGenerate):
    return {
        "video_url": None,
        "status": "unavailable",
        "message": "Video fatality generation requires Vertex AI configuration.",
    }
