"""
Centralized AI Model Registry for Koyak Kombat.
Single source of truth for model capabilities, token budgets, timeouts,
cost tiers, and TTL-cached provider availability discovery.
"""
import logging
import os
import threading
import time
from dataclasses import asdict, dataclass
from typing import Optional

import requests

logger = logging.getLogger("koyak.models")


@dataclass(frozen=True)
class ModelSpec:
    id: str
    provider: str               # "openrouter" | "groq"
    display_name: str
    capabilities: tuple[str, ...]
    supports_json: bool
    is_reasoning: bool
    roast_max_tokens: int
    judge_max_tokens: int
    profiler_max_tokens: int
    timeout_s: float
    cost_tier: str              # "free" | "low" | "high"
    default_available: bool = True
    fallback_model_id: Optional[str] = None


# Canonical registry — never silently fall back to a higher cost tier.
MODEL_REGISTRY: dict[str, ModelSpec] = {
    "google/gemini-2.5-flash-lite": ModelSpec(
        id="google/gemini-2.5-flash-lite",
        provider="openrouter",
        display_name="Gemini 2.5 Flash Lite ($)",
        capabilities=("roast", "judge", "profiler"),
        supports_json=True,
        is_reasoning=False,
        roast_max_tokens=150,
        judge_max_tokens=250,
        profiler_max_tokens=2500,
        timeout_s=25.0,
        cost_tier="low",
        fallback_model_id="openai/gpt-4o-mini",
    ),
    "openai/gpt-4o-mini": ModelSpec(
        id="openai/gpt-4o-mini",
        provider="openrouter",
        display_name="GPT-4o Mini ($)",
        capabilities=("roast", "judge", "profiler"),
        supports_json=True,
        is_reasoning=False,
        roast_max_tokens=150,
        judge_max_tokens=250,
        profiler_max_tokens=2500,
        timeout_s=25.0,
        cost_tier="low",
        fallback_model_id="google/gemini-2.5-flash-lite",
    ),
    "openai/gpt-5-mini": ModelSpec(
        id="openai/gpt-5-mini",
        provider="openrouter",
        display_name="GPT-5 Mini (Reasoning, $$)",
        capabilities=("roast", "judge", "profiler"),
        supports_json=True,
        is_reasoning=True,
        # Reasoning models spend completion tokens on hidden thinking; budget accordingly.
        roast_max_tokens=1200,
        judge_max_tokens=1500,
        profiler_max_tokens=4000,
        timeout_s=35.0,
        cost_tier="low",
        fallback_model_id="openai/gpt-4o-mini",
    ),
    "openai/gpt-4o": ModelSpec(
        id="openai/gpt-4o",
        provider="openrouter",
        display_name="GPT-4o ($$$)",
        capabilities=("roast", "judge", "profiler"),
        supports_json=True,
        is_reasoning=False,
        roast_max_tokens=150,
        judge_max_tokens=250,
        profiler_max_tokens=2500,
        timeout_s=30.0,
        cost_tier="high",
        fallback_model_id="openai/gpt-4o-mini",
    ),
    "llama-3.1-8b-instant": ModelSpec(
        id="llama-3.1-8b-instant",
        provider="groq",
        display_name="Llama 3.1 8B (Groq Free)",
        capabilities=("roast",),
        supports_json=True,
        is_reasoning=False,
        roast_max_tokens=150,
        judge_max_tokens=250,
        profiler_max_tokens=2500,
        timeout_s=20.0,
        cost_tier="free",
        fallback_model_id=None,
    ),
    "llama-3.3-70b-versatile": ModelSpec(
        id="llama-3.3-70b-versatile",
        provider="groq",
        display_name="Llama 3.3 70B (Groq Free)",
        capabilities=("roast",),
        supports_json=True,
        is_reasoning=False,
        roast_max_tokens=150,
        judge_max_tokens=250,
        profiler_max_tokens=2500,
        timeout_s=25.0,
        cost_tier="free",
        fallback_model_id="llama-3.1-8b-instant",
    ),
}

DEFAULT_FIGHTER_MODEL = "google/gemini-2.5-flash-lite"
DEFAULT_JUDGE_MODEL = "openai/gpt-4o-mini"
DEFAULT_PROFILER_MODEL = "openai/gpt-4o-mini"

_DISCOVERY_TTL_S = float(os.getenv("MODEL_DISCOVERY_TTL_SECONDS", "600"))
_cache_lock = threading.Lock()
_openrouter_cache: dict = {"expires_at": 0.0, "ids": None, "error": None}


def get_model_spec(model_id: str) -> Optional[ModelSpec]:
    if not model_id:
        return None
    cleaned = model_id.strip()
    if cleaned in MODEL_REGISTRY:
        return MODEL_REGISTRY[cleaned]
    if cleaned.startswith("groq/"):
        base = cleaned.removeprefix("groq/")
        return MODEL_REGISTRY.get(base)
    return None


def fetch_openrouter_available_ids(force_refresh: bool = False) -> tuple[Optional[set[str]], Optional[str]]:
    """
    Fetch public OpenRouter model catalog with TTL caching.
    Never called per-turn; returns (set_of_ids | None, error_str | None).
    """
    now = time.time()
    with _cache_lock:
        if not force_refresh and _openrouter_cache["ids"] is not None and now < _openrouter_cache["expires_at"]:
            return _openrouter_cache["ids"], None

    try:
        resp = requests.get("https://openrouter.ai/api/v1/models", timeout=8)
        resp.raise_for_status()
        payload = resp.json()
        items = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(items, list):
            raise ValueError("Unexpected OpenRouter /models response shape")
        ids = {str(m["id"]) for m in items if isinstance(m, dict) and m.get("id")}
        with _cache_lock:
            _openrouter_cache["ids"] = ids
            _openrouter_cache["expires_at"] = now + _DISCOVERY_TTL_S
            _openrouter_cache["error"] = None
        return ids, None
    except Exception as e:
        logger.info("[ModelRegistry] OpenRouter discovery skipped/failed: %s", e)
        with _cache_lock:
            _openrouter_cache["error"] = str(e)
            return _openrouter_cache["ids"], str(e)


def list_models_with_status(discover: bool = True, mock_mode: bool = False) -> list[dict]:
    """Return all registered models enriched with live/configured availability status."""
    has_or_key = bool(os.getenv("OPENROUTER_API_KEY"))
    has_groq_key = bool(os.getenv("GROQ_API_KEY"))

    or_ids = None
    discovery_error = None
    if discover and not mock_mode and has_or_key:
        or_ids, discovery_error = fetch_openrouter_available_ids()

    result = []
    for spec in MODEL_REGISTRY.values():
        available = spec.default_available
        unavailable_reason = None

        if mock_mode:
            available = True
        elif spec.provider == "groq":
            if not has_groq_key:
                available = False
                unavailable_reason = "GROQ_API_KEY not configured on server"
        elif spec.provider == "openrouter":
            if not has_or_key:
                available = False
                unavailable_reason = "OPENROUTER_API_KEY not configured on server"
            elif or_ids is not None and spec.id not in or_ids:
                available = False
                unavailable_reason = "Model not currently listed on OpenRouter"

        item = asdict(spec)
        item["capabilities"] = list(spec.capabilities)
        item["available"] = available
        item["unavailable_reason"] = unavailable_reason
        if discovery_error and spec.provider == "openrouter" and available:
            item["discovery_warning"] = "Live catalog check unavailable; using registry status"
        result.append(item)

    return result
