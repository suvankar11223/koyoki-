"""
Platform Router: Regex-based URL routing to identify social media platforms.
Deterministic pattern matching for Twitter/X, Instagram, LinkedIn, and Facebook.
"""
import re
from dataclasses import dataclass


@dataclass
class PlatformInfo:
    """Result of platform detection."""
    platform: str           # 'twitter', 'instagram', 'linkedin', 'facebook', or 'unknown'
    username: str           # Extracted username/handle
    original_url: str       # Original URL for reference


# Regex patterns for each supported platform.
# Allow optional trailing slash, subpaths, query strings (?...), and fragments (#...).
PLATFORM_PATTERNS = {
    "twitter": re.compile(
        r"^(?:https?://)?(?:www\.|mobile\.)?(?:twitter\.com|x\.com)/([a-zA-Z0-9_]+)(?:[/?#].*)?$",
        re.IGNORECASE,
    ),
    "instagram": re.compile(
        r"^(?:https?://)?(?:www\.|m\.)?instagram\.com/([a-zA-Z0-9_.]+)(?:[/?#].*)?$",
        re.IGNORECASE,
    ),
    "linkedin": re.compile(
        r"^(?:https?://)?(?:[a-z]{2,3}\.)?linkedin\.com/in/([a-zA-Z0-9_%-]+)(?:[/?#].*)?$",
        re.IGNORECASE,
    ),
    "facebook": re.compile(
        r"^(?:https?://)?(?:www\.|m\.)?facebook\.com/(?:profile\.php\?(?:[^#]*&)?id=(\d+)(?:&[^#]*)?(?:#.*)?$|([a-zA-Z0-9.]+)(?:[/?#].*)?$)",
        re.IGNORECASE,
    ),
}

RESERVED_USERNAMES = {
    "twitter": {"home", "explore", "notifications", "messages", "search", "settings", "i", "intent", "share"},
    "instagram": {"p", "reel", "reels", "stories", "explore", "accounts", "direct"},
    "facebook": {"pages", "groups", "events", "watch", "marketplace", "gaming", "sharer", "share"},
}


def detect_platform(url: str) -> PlatformInfo:
    """Detect which social media platform a URL belongs to."""
    if not isinstance(url, str):
        return PlatformInfo(platform="unknown", username="", original_url="")

    cleaned = url.strip()
    if not cleaned:
        return PlatformInfo(platform="unknown", username="", original_url=cleaned)

    for platform, pattern in PLATFORM_PATTERNS.items():
        match = pattern.match(cleaned)
        if match:
            if platform == "facebook":
                extracted = match.group(1) or match.group(2) or ""
            else:
                extracted = match.group(1) or ""

            if not extracted or extracted.lower() in RESERVED_USERNAMES.get(platform, set()):
                return PlatformInfo(platform="unknown", username="", original_url=cleaned)

            return PlatformInfo(
                platform=platform,
                username=extracted,
                original_url=cleaned,
            )

    return PlatformInfo(platform="unknown", username="", original_url=cleaned)


def route_urls(urls: list[str]) -> dict[str, list[PlatformInfo]]:
    """Route multiple URLs to their respective platforms, preserving order and deduplicating per platform."""
    result: dict[str, list[PlatformInfo]] = {}
    seen: set[tuple[str, str]] = set()

    for url in urls:
        info = detect_platform(url)
        key = (info.platform, info.username.lower() if info.platform != "unknown" else info.original_url.lower())
        if info.platform != "unknown" and key in seen:
            continue
        seen.add(key)
        result.setdefault(info.platform, []).append(info)

    return result


def get_supported_platforms() -> list[str]:
    """Return list of supported platform names."""
    return list(PLATFORM_PATTERNS.keys())
