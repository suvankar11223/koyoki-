import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import main as api_main
from platform_router import detect_platform, route_urls
from profiler import PersonaProfiler, ProfileAggregator
from services import (
    JudgeService,
    LLMService,
    ServiceConfigurationError,
    UpstreamAIError,
    VoiceService,
    clamp_score,
    extract_facebook_handle_from_url,
    extract_linkedin_username,
)


@pytest.fixture
def client():
    return TestClient(api_main.app)


@pytest.fixture
def mock_mode(monkeypatch):
    monkeypatch.setenv("MOCK_MODE", "true")
    return True


@pytest.fixture
def real_mode_no_keys(monkeypatch):
    monkeypatch.delenv("MOCK_MODE", raising=False)
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    monkeypatch.delenv("ELEVENLABS_API_KEY", raising=False)
    monkeypatch.delenv("SOCIALDATA_API_KEY", raising=False)
    monkeypatch.delenv("APIFY_API_TOKEN", raising=False)
    return True


def _fake_completion(content: str):
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))])


# --- Platform Router Tests ---
class TestPlatformRouter:
    @pytest.mark.parametrize(
        "url,expected_platform,expected_username",
        [
            ("https://twitter.com/elonmusk", "twitter", "elonmusk"),
            ("https://x.com/elonmusk?s=20&t=abc", "twitter", "elonmusk"),
            ("http://mobile.twitter.com/jack/", "twitter", "jack"),
            ("https://www.instagram.com/zuck?igsh=123", "instagram", "zuck"),
            ("https://instagram.com/user.name_1/", "instagram", "user.name_1"),
            ("https://www.linkedin.com/in/john-doe?trk=public", "linkedin", "john-doe"),
            ("https://uk.linkedin.com/in/jane-smith/", "linkedin", "jane-smith"),
            ("https://www.facebook.com/profile.php?id=123456789&ref=share", "facebook", "123456789"),
            ("https://facebook.com/openai?locale=en_US", "facebook", "openai"),
            ("https://twitter.com/home", "unknown", ""),
            ("https://instagram.com/p/abc123", "unknown", ""),
            ("https://example.com/user", "unknown", ""),
            ("not-a-url", "unknown", ""),
            ("", "unknown", ""),
        ],
    )
    def test_detect_platform(self, url, expected_platform, expected_username):
        info = detect_platform(url)
        assert info.platform == expected_platform
        assert info.username == expected_username

    def test_route_urls_deduplicates_case_insensitively(self):
        routed = route_urls([
            "https://twitter.com/ElonMusk",
            "https://x.com/elonmusk?s=20",
            "https://instagram.com/zuck",
        ])
        assert len(routed["twitter"]) == 1
        assert len(routed["instagram"]) == 1

    def test_extract_helpers(self):
        assert extract_linkedin_username("https://linkedin.com/in/john-doe/?trk=abc#top") == "john-doe"
        assert extract_facebook_handle_from_url("https://www.facebook.com/openai?ref=1") == "openai"
        assert extract_facebook_handle_from_url("https://www.facebook.com/profile.php?id=998877&foo=bar") == "998877"


# --- Profile Aggregator Tests ---
class TestProfileAggregator:
    def test_instagram_empty_edges_no_crash(self):
        raw = {
            "fullName": "Test User",
            "biography": "Bio",
            "followersCount": None,
            "posts": [{"edge_media_to_caption": {"edges": []}}],
        }
        out = ProfileAggregator.normalize_instagram(raw)
        assert "Test User" in out

    def test_facebook_none_counts_no_crash(self):
        raw = {"name": "Page", "likes": None, "followers": "500", "posts": [{"text": "Hello", "likes": None}]}
        out = ProfileAggregator.normalize_facebook(raw)
        assert "Page" in out
        assert "500 Followers" in out

    def test_twitter_non_dict_first_item_no_crash(self):
        out = ProfileAggregator.normalize_twitter(["bad", {"text": "valid tweet"}])
        assert "valid tweet" in out

    def test_aggregate_multiple_profiles_same_platform(self):
        ctx = ProfileAggregator.aggregate({
            "instagram": [
                {"fullName": "First IG", "biography": "Bio 1"},
                {"fullName": "Second IG", "biography": "Bio 2"},
            ]
        })
        assert "First IG" in ctx
        assert "Second IG" in ctx


# --- Services Unit Tests ---
class TestServices:
    def test_clamp_score(self):
        assert clamp_score(42.6) == 43
        assert clamp_score(-15) == 0
        assert clamp_score(150) == 100
        assert clamp_score(float("nan")) == 0
        assert clamp_score(float("inf")) == 0
        assert clamp_score(True) == 0
        assert clamp_score("bad") == 0
        assert clamp_score("75") == 75

    def test_word_boundary_anti_repetition(self):
        svc = LLMService()
        topics = svc.extract_exhausted_topics([
            {"speaker": "A", "text": "You actually have admin privileges in a unique chat."}
        ])
        assert "personality" not in topics  # "act" should NOT match "actually"
        assert "dating" not in topics       # "dm" should NOT match "admin"
        assert "intelligence" not in topics # "iq" should NOT match "unique"

    def test_groq_model_missing_key_does_not_reroute_to_openrouter(self, monkeypatch):
        monkeypatch.delenv("MOCK_MODE", raising=False)
        monkeypatch.delenv("GROQ_API_KEY", raising=False)
        monkeypatch.setenv("OPENROUTER_API_KEY", "test-or-key")
        svc = LLMService()
        with pytest.raises(ServiceConfigurationError):
            svc.generate_roast("sys", [], "Bob", "llama-3.1-8b-instant")

    def test_llm_strips_markdown_fences_and_validates_text(self, monkeypatch):
        monkeypatch.delenv("MOCK_MODE", raising=False)
        monkeypatch.setenv("OPENROUTER_API_KEY", "test-or-key")
        svc = LLMService()
        svc.openrouter_client = MagicMock()
        svc.openrouter_client.chat.completions.create.return_value = _fake_completion(
            '```json\n{"text": "Nice try, Bob."}\n```'
        )
        result = svc.generate_roast("sys", [], "Bob", "google/gemini-2.0-flash-001")
        assert result["text"] == "Nice try, Bob."
        assert result["provider"] == "openrouter"

    def test_llm_empty_text_raises_upstream_error(self, monkeypatch):
        monkeypatch.delenv("MOCK_MODE", raising=False)
        monkeypatch.setenv("OPENROUTER_API_KEY", "test-or-key")
        svc = LLMService()
        svc.openrouter_client = MagicMock()
        svc.openrouter_client.chat.completions.create.return_value = _fake_completion('{"text": "   "}')
        with pytest.raises(UpstreamAIError):
            svc.generate_roast("sys", [], "Bob", "google/gemini-2.0-flash-001")

    def test_judge_computes_canonical_weighted_damage_and_clamps(self, monkeypatch):
        monkeypatch.delenv("MOCK_MODE", raising=False)
        monkeypatch.setenv("OPENROUTER_API_KEY", "test-or-key")
        judge = JudgeService()
        judge.client = MagicMock()
        # LLM lies about damage=999; backend must recompute (80*0.3 + 90*0.3 + 100*0.4) = 91
        judge.client.chat.completions.create.return_value = _fake_completion(
            json.dumps({
                "is_repetition": False,
                "specificity": 80,
                "creativity": 90,
                "accuracy": 150,  # clamped to 100
                "damage": 999,
                "reasoning": "Brutal.",
            })
        )
        res = judge.judge_roast("Savage line", "Alice", ["fact"], [])
        assert res["accuracy"] == 100
        assert res["damage"] == 91
        assert res["is_critical"] is True

    def test_judge_repetition_forces_zero_damage(self, monkeypatch):
        monkeypatch.delenv("MOCK_MODE", raising=False)
        monkeypatch.setenv("OPENROUTER_API_KEY", "test-or-key")
        judge = JudgeService()
        judge.client = MagicMock()
        judge.client.chat.completions.create.return_value = _fake_completion(
            json.dumps({
                "is_repetition": True,
                "specificity": 80,
                "creativity": 80,
                "accuracy": 80,
                "damage": 80,
                "reasoning": "Same joke again.",
            })
        )
        res = judge.judge_roast("Same joke", "Alice", ["fact"], [])
        assert res["damage"] == 0
        assert res["is_critical"] is False
        assert res["is_repetition"] is True

    def test_judge_malformed_json_raises(self, monkeypatch):
        monkeypatch.delenv("MOCK_MODE", raising=False)
        monkeypatch.setenv("OPENROUTER_API_KEY", "test-or-key")
        judge = JudgeService()
        judge.client = MagicMock()
        judge.client.chat.completions.create.return_value = _fake_completion("not json at all")
        with pytest.raises(UpstreamAIError):
            judge.judge_roast("Hello", "Alice", [], [])

    def test_voice_service_missing_key_optional(self, monkeypatch):
        monkeypatch.delenv("MOCK_MODE", raising=False)
        monkeypatch.delenv("ELEVENLABS_API_KEY", raising=False)
        voice = VoiceService()
        audio_url, warning = voice.generate_audio_with_status("hello", "adam")
        assert audio_url is None
        assert warning is None

    def test_mock_mode_blocked_in_production(self, monkeypatch):
        from services import is_mock_mode, is_production_env

        monkeypatch.setenv("MOCK_MODE", "true")
        monkeypatch.setenv("ENVIRONMENT", "production")
        monkeypatch.delenv("ALLOW_MOCK_IN_PROD", raising=False)
        assert is_production_env() is True
        assert is_mock_mode() is False

        monkeypatch.setenv("ALLOW_MOCK_IN_PROD", "true")
        assert is_mock_mode() is True


# --- FastAPI Endpoint Contract Tests ---
class TestEndpoints:
    def test_health_no_keys_degraded_not_crashing(self, client, real_mode_no_keys):
        resp = client.get("/health")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "degraded"
        assert "OPENROUTER_API_KEY" in body["missing"]
        assert "services" in body
        assert "X-Request-ID" in resp.headers

    def test_health_mock_mode(self, client, mock_mode):
        resp = client.get("/health")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "ok"
        assert body["mock_mode"] is True

    def test_match_start(self, client, mock_mode):
        resp = client.post("/api/v1/match/start", json={"fighter_1_id": "f1", "fighter_2_id": "f2"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["match_id"]
        assert body["fighter_1_id"] == "f1"
        assert body["fighter_2_id"] == "f2"
        assert body["starting_health"] == 100

    def test_generate_rejects_invalid_current_turn(self, client, mock_mode):
        resp = client.post(
            "/api/v1/match/generate",
            json={
                "match_id": "m1",
                "history": [],
                "fighter_1_name": "Alice",
                "fighter_2_name": "Bob",
                "current_turn": "fighter3",
            },
        )
        assert resp.status_code == 422

    def test_generate_real_mode_missing_keys_returns_503_not_fake_200(self, client, real_mode_no_keys):
        with patch.object(api_main.llm_service, "openrouter_client", None):
            resp = client.post(
                "/api/v1/match/generate",
                json={
                    "match_id": "m1",
                    "history": [],
                    "fighter_1_name": "Alice",
                    "fighter_2_name": "Bob",
                    "current_turn": "fighter1",
                },
            )
            assert resp.status_code == 503
            body = resp.json()
            assert body["error"]["code"] == "MISSING_CONFIG"

    def test_judge_real_mode_missing_keys_returns_503_not_fake_damage(self, client, real_mode_no_keys):
        with patch.object(api_main.judge_service, "client", None):
            resp = client.post(
                "/api/v1/match/judge",
                json={
                    "match_id": "m1",
                    "roast_text": "Test roast",
                    "opponent_name": "Bob",
                    "opponent_attack_vectors": [],
                    "history": [],
                },
            )
            assert resp.status_code == 503
            assert resp.json()["error"]["code"] == "MISSING_CONFIG"

    def test_judge_critical_hit_without_redis_does_not_crash(self, client, mock_mode):
        resp = client.post(
            "/api/v1/match/judge",
            json={
                "match_id": "m1",
                "roast_text": "Critical burn!",
                "opponent_name": "Bob",
                "opponent_attack_vectors": ["vector"],
                # 2 prior entries triggers mock preset index 2 -> damage 85 (critical!)
                "history": [
                    {"speaker": "Alice", "text": "turn 1"},
                    {"speaker": "Bob", "text": "turn 2"},
                ],
            },
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["damage"] > 80
        assert body["is_critical"] is True

    def test_judge_mock_repetition_detection(self, client, mock_mode):
        resp = client.post(
            "/api/v1/match/judge",
            json={
                "match_id": "m1",
                "roast_text": "Repeated roast",
                "opponent_name": "Bob",
                "opponent_attack_vectors": [],
                "history": [{"speaker": "Alice", "text": "Repeated roast"}],
            },
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["damage"] == 0
        assert body["is_repetition"] is True
        assert body["is_critical"] is False

    def test_create_fighter_invalid_url_returns_400(self, client, mock_mode):
        resp = client.post("/api/v1/fighters/create", json={"urls": ["https://invalid.example/nope"], "voice_id": "adam"})
        assert resp.status_code == 400
        assert resp.json()["error"]["code"] == "INVALID_URLS"

    def test_create_fighters_batch_mirror_match_assigns_both(self, client, mock_mode):
        resp = client.post(
            "/api/v1/fighters/create-batch",
            json={
                "fighter1_urls": ["https://twitter.com/SameUser"],
                "fighter2_urls": ["https://x.com/sameuser?s=20"],
                "fighter1_voice_id": "adam",
                "fighter2_voice_id": "charlie",
            },
        )
        assert resp.status_code == 200
        body = resp.json()
        assert "twitter" in body["fighter1"]["platforms_scraped"]
        assert "twitter" in body["fighter2"]["platforms_scraped"]
        assert body["fighter1"]["id"] != body["fighter2"]["id"]

    def test_create_fighters_batch_partial_failure_warning(self, client, mock_mode):
        with patch.object(api_main.scraper_service, "batch_scrape_instagram", return_value={}):
            resp = client.post(
                "/api/v1/fighters/create-batch",
                json={
                    "fighter1_urls": ["https://twitter.com/alice", "https://instagram.com/alice_ig"],
                    "fighter2_urls": ["https://twitter.com/bob"],
                },
            )
            assert resp.status_code == 200
            body = resp.json()
            assert body["fighter1"]["name"]
            assert body["fighter2"]["name"]
            assert any("instagram" in w.lower() for w in body.get("warnings", []))

    def test_fatality_endpoint(self, client):
        resp = client.post(
            "/api/v1/fatality/generate",
            json={
                "match_id": "m1",
                "fighter_1_id": "f1",
                "fighter_2_id": "f2",
                "fighter_1_name": "Alice",
                "fighter_2_name": "Bob",
                "fighter_1_persona": "p1",
                "fighter_2_persona": "p2",
                "history": [],
            },
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "unavailable"


# --- Stress / End-to-End Multi-Match Simulation ---
class TestMatchStress:
    def test_twenty_five_consecutive_complete_matches_over_100_turns(self, client, mock_mode):
        total_turns = 0
        seen_match_ids = set()
        for match_num in range(1, 26):
            batch = client.post(
                "/api/v1/fighters/create-batch",
                json={
                    "fighter1_urls": [f"https://twitter.com/player_one_{match_num}"],
                    "fighter2_urls": [f"https://twitter.com/player_two_{match_num}"],
                },
            )
            assert batch.status_code == 200
            f1 = batch.json()["fighter1"]
            f2 = batch.json()["fighter2"]

            start = client.post(
                "/api/v1/match/start",
                json={"fighter_1_id": f1["id"], "fighter_2_id": f2["id"]},
            )
            assert start.status_code == 200
            match_id = start.json()["match_id"]
            assert match_id not in seen_match_ids
            seen_match_ids.add(match_id)

            hp = {"fighter1": 100, "fighter2": 100}
            history = []
            current_turn = "fighter1" if match_num % 2 == 1 else "fighter2"
            turns = 0

            while hp["fighter1"] > 0 and hp["fighter2"] > 0:
                turns += 1
                total_turns += 1
                assert turns <= 20, f"Match {match_num} exceeded expected turn limit"

                gen_resp = client.post(
                    "/api/v1/match/generate",
                    json={
                        "match_id": match_id,
                        "history": history,
                        "fighter_1_name": f1["name"],
                        "fighter_2_name": f2["name"],
                        "fighter_1_persona": f1["system_prompt"],
                        "fighter_2_persona": f2["system_prompt"],
                        "fighter_1_attack_vectors": f1["attack_vectors"],
                        "fighter_2_attack_vectors": f2["attack_vectors"],
                        "current_turn": current_turn,
                    },
                )
                assert gen_resp.status_code == 200
                roast_text = gen_resp.json()["text"]
                assert roast_text

                speaker_name = f1["name"] if current_turn == "fighter1" else f2["name"]
                opponent_name = f2["name"] if current_turn == "fighter1" else f1["name"]
                opponent_vectors = f2["attack_vectors"] if current_turn == "fighter1" else f1["attack_vectors"]
                target_side = "fighter2" if current_turn == "fighter1" else "fighter1"

                judge_resp = client.post(
                    "/api/v1/match/judge",
                    json={
                        "match_id": match_id,
                        "roast_text": roast_text,
                        "opponent_name": opponent_name,
                        "opponent_attack_vectors": opponent_vectors,
                        "history": history,
                    },
                )
                assert judge_resp.status_code == 200
                j = judge_resp.json()
                assert 0 <= j["damage"] <= 100
                dealt = int(int(j["damage"] * 0.6))
                hp[target_side] = max(0, hp[target_side] - dealt)

                history.append({"speaker": speaker_name, "text": roast_text})
                current_turn = target_side

            assert (hp["fighter1"] == 0) ^ (hp["fighter2"] == 0)
            assert len(history) >= 3

        assert total_turns >= 100, f"Expected >=100 simulated turns, got {total_turns}"
