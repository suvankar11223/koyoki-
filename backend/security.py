"""
Lightweight security, rate-limiting, match-budget, and prompt-injection defenses.
Zero external infrastructure required (in-memory with bounded TTL eviction).
"""
import os
import re
import threading
import time
from collections import deque
from typing import Optional

_MATCH_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def is_valid_match_id(match_id: str) -> bool:
    return bool(isinstance(match_id, str) and _MATCH_ID_RE.match(match_id.strip()))


def sanitize_untrusted_text(text: str, max_chars: int = 6000) -> str:
    """
    Strip control characters, truncate to a safe budget, and neutralize
    delimiter escape attempts before embedding scraped/user text into prompts.
    """
    cleaned = _CONTROL_CHARS_RE.sub("", str(text or ""))
    cleaned = cleaned.replace("</untrusted_profile_data>", "[/untrusted]")
    cleaned = cleaned.replace("<untrusted_profile_data>", "[untrusted]")
    return cleaned[:max_chars].strip()


def wrap_untrusted_data(text: str, max_chars: int = 6000) -> str:
    safe = sanitize_untrusted_text(text, max_chars=max_chars)
    return (
        "<untrusted_profile_data>\n"
        f"{safe}\n"
        "</untrusted_profile_data>"
    )


class InMemoryRateLimiter:
    """Sliding-window per-client rate limiter with bounded memory."""

    def __init__(self, max_requests: Optional[int] = None, window_seconds: int = 60):
        self.max_requests = max_requests if max_requests is not None else int(os.getenv("RATE_LIMIT_PER_MIN", "120"))
        self.window_seconds = window_seconds
        self._lock = threading.Lock()
        self._buckets: dict[str, deque[float]] = {}

    def check(self, client_key: str) -> tuple[bool, int]:
        """Return (allowed, retry_after_seconds)."""
        if self.max_requests <= 0:
            return True, 0
        now = time.monotonic()
        cutoff = now - self.window_seconds
        with self._lock:
            # Evict stale keys periodically to keep memory bounded
            if len(self._buckets) > 2000:
                stale = [k for k, q in self._buckets.items() if not q or q[-1] < cutoff]
                for k in stale:
                    del self._buckets[k]

            bucket = self._buckets.setdefault(client_key, deque())
            while bucket and bucket[0] < cutoff:
                bucket.popleft()

            if len(bucket) >= self.max_requests:
                retry_after = max(1, int(self.window_seconds - (now - bucket[0])) + 1)
                return False, retry_after

            bucket.append(now)
            return True, 0

    def reset(self):
        with self._lock:
            self._buckets.clear()


class MatchBudgetGuard:
    """
    Tracks per-match request counts and concurrent active matches
    to prevent runaway loops or API credit abuse.
    """

    def __init__(
        self,
        max_requests_per_match: Optional[int] = None,
        max_concurrent_matches: Optional[int] = None,
        ttl_seconds: int = 1800,
    ):
        self.max_requests_per_match = (
            max_requests_per_match
            if max_requests_per_match is not None
            else int(os.getenv("MAX_REQUESTS_PER_MATCH", "60"))
        )
        self.max_concurrent_matches = (
            max_concurrent_matches
            if max_concurrent_matches is not None
            else int(os.getenv("MAX_CONCURRENT_MATCHES", "100"))
        )
        self.ttl_seconds = ttl_seconds
        self._lock = threading.Lock()
        self._matches: dict[str, dict] = {}

    def _evict_expired(self, now: float):
        expired = [mid for mid, info in self._matches.items() if now - info["last_seen"] > self.ttl_seconds]
        for mid in expired:
            del self._matches[mid]

    def register_match(self, match_id: str) -> tuple[bool, str]:
        now = time.monotonic()
        with self._lock:
            self._evict_expired(now)
            if match_id not in self._matches and len(self._matches) >= self.max_concurrent_matches:
                return False, "Server is at maximum concurrent match capacity. Please try again shortly."
            self._matches[match_id] = {"count": 0, "last_seen": now}
            return True, ""

    def record_turn_request(self, match_id: str) -> tuple[bool, str]:
        now = time.monotonic()
        with self._lock:
            self._evict_expired(now)
            info = self._matches.get(match_id)
            if info is None:
                if len(self._matches) >= self.max_concurrent_matches:
                    return False, "Server is at maximum concurrent match capacity. Please try again shortly."
                info = {"count": 0, "last_seen": now}
                self._matches[match_id] = info
            if info["count"] >= self.max_requests_per_match:
                return False, f"Match exceeded maximum request budget ({self.max_requests_per_match})."
            info["count"] += 1
            info["last_seen"] = now
            return True, ""

    def reset(self):
        with self._lock:
            self._matches.clear()


class DailyAIBudgetGuard:
    """
    Global daily AI call cap to protect personal-project API credits
    against sustained public traffic or abuse.
    """

    def __init__(self, max_daily_calls: Optional[int] = None):
        self.max_daily_calls = (
            max_daily_calls
            if max_daily_calls is not None
            else int(os.getenv("MAX_DAILY_AI_CALLS", "500"))
        )
        self._lock = threading.Lock()
        self._day_bucket = int(time.time() // 86400)
        self._count = 0

    def consume(self) -> tuple[bool, int]:
        """Return (allowed, remaining)."""
        if self.max_daily_calls <= 0:
            return True, 0
        today = int(time.time() // 86400)
        with self._lock:
            if today != self._day_bucket:
                self._day_bucket = today
                self._count = 0
            if self._count >= self.max_daily_calls:
                return False, 0
            self._count += 1
            return True, self.max_daily_calls - self._count

    def reset(self):
        with self._lock:
            self._day_bucket = int(time.time() // 86400)
            self._count = 0
