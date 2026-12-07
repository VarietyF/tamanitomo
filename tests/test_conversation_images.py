"""The optional authored-image route uses native compilation without presence drift."""

import copy
import importlib.util
import io
import json
import sqlite3
import sys
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

import companion_config as cc
import companion_media as media
import companion_portrait as portrait
import companion_presence as presence

ROOT = Path(__file__).resolve().parents[1]


def addon(name):
    spec = importlib.util.spec_from_file_location(
        "conversation_images_" + name,
        ROOT / "contrib/conversation-images" / (name + ".py"),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


scene = addon("free_scene")
routing = addon("image_routing")
IDENTITY = "Adult companion with green eyes.\n\nDistinctive face and body description."
RECORDED_PARTS = portrait.recorded_parts
PRESET = {
    "id": "studio",
    "provider": "comfyui",
    "parts": {"quality": "canned quality", "wardrobe": "canned hoodie"},
    "workflow": {
        "1": {"inputs": {"text": "old positive"}},
        "2": {"inputs": {"text": "old negative"}},
        "3": {"inputs": {"width": 832, "height": 1216, "seed": 1}},
    },
    "mappings": {
        "prompt": ["1", "text"],
        "negative": ["2", "text"],
        "width": ["3", "width"],
        "height": ["3", "height"],
        "seed": ["3", "seed"],
    },
}


@pytest.fixture
def profile(tmp_path):
    c = cc.Companion(
        agent="Nova",
        human="Alex",
        hermes_root=tmp_path / "home",
        vault=tmp_path / "vault",
    )
    c.home.mkdir(parents=True)
    recipe = {"routes": {"portrait": "studio"}, "presets": [copy.deepcopy(PRESET)]}
    recorded = {key: "recorded " + key for key in media.PARTS}
    with (
        patch.object(media, "effective", return_value=recipe),
        patch.object(portrait, "identity_block", return_value=IDENTITY),
        patch.object(portrait, "recorded_parts", return_value=recorded),
    ):
        yield c


def test_authored_scene_reaches_native_workflow_with_full_identity_once(profile):
    prompt = "Two adults in warm coats, snowy street, jumping, wide low angle"
    before = copy.deepcopy(PRESET)
    *_, compiled = scene.prepare(
        profile,
        {"prompt": prompt + "\n" + IDENTITY, "seed": 42, "width": 1024, "height": 1536},
    )
    assert compiled["prompt"].startswith(prompt)
    assert compiled["prompt"].count(IDENTITY) == 1
    assert "Nova only, not other people" in compiled["prompt"]
    assert "recorded " not in compiled["prompt"]
    assert "canned " not in compiled["prompt"]
    assert compiled["workflow"]["1"]["inputs"]["text"] == compiled["prompt"]
    assert compiled["workflow"]["3"]["inputs"] == {
        "seed": 42,
        "width": 1024,
        "height": 1536,
    }
    assert PRESET == before


def test_preview_never_renders_or_updates_presence(profile):
    with (
        patch.object(media, "generate") as generate,
        patch.object(presence, "update") as update,
    ):
        result = scene.run(profile, {"prompt": "Sitting on an imagined moonlit beach"})
    generate.assert_not_called()
    update.assert_not_called()
    assert result["identity_preserved"] is True
    assert result["submitted"] is False
    assert result["presence_written"] is False


def test_missing_identity_fails_before_render(profile):
    with (
        patch.object(portrait, "identity_block", return_value=""),
        patch.object(media, "generate") as generate,
    ):
        with pytest.raises(ValueError, match="appearance description is unavailable"):
            scene.run(profile, dict(VALID_STRUCTURED_REQUEST), render=True)
    generate.assert_not_called()


def test_intimate_request_keeps_native_gate(profile):
    with patch.object(media, "intimacy_gate", return_value=(False, ["not eligible"])):
        with pytest.raises(ValueError, match="not eligible"):
            scene.prepare(profile, {"prompt": "An imagined scene", "intimate": True})


@pytest.mark.parametrize(
    "image_request",
    [
        {"prompt": ""},
        {"prompt": "x", "width": 513},
        {"prompt": "x", "seed": -2},
        {"prompt": "x", "intimate": "yes"},
        {"prompt": "x", "unknown": True},
    ],
)
def test_invalid_requests_fail_before_render(profile, image_request):
    with patch.object(media, "generate") as generate:
        with pytest.raises(ValueError):
            scene.run(profile, image_request, render=True)
    generate.assert_not_called()


def test_render_keeps_native_result_and_records_authorship(profile, tmp_path):
    path = tmp_path / "image.png"
    path.with_suffix(".json").write_text(json.dumps({"native": True}))

    def generate(c, ident, category, overrides, **kwargs):
        assert ident == "studio" and category == "portrait"
        assert kwargs["purpose"] == "creation"
        return {"path": str(path), "prompt": overrides["scene"]}

    with (
        patch.object(media, "generate", side_effect=generate),
        patch.object(scene.review, "write_metadata") as review,
    ):
        result = scene.run(
            profile,
            {**VALID_STRUCTURED_REQUEST, "setting": "A temporary conversation scene"},
            render=True,
        )
    assert result["send"] == "MEDIA:" + str(path)
    assert result["prompt_author"] == "Nova"
    assert result["prompt"].count(IDENTITY) == 1
    assert json.loads(path.with_suffix(".json").read_text())["native"] is True
    review.assert_called_once()


@pytest.mark.parametrize("mode", ["cron", None])
def test_scheduled_and_unknown_context_are_untouched(mode, tmp_path):
    original = (
        "To take a photo: OLD COMMAND. resend an old one. Eligibility. " + routing.END
    )
    assert routing.adapt_context(original, mode, tmp_path) == original


def test_conversation_replaces_old_route_but_preserves_eligibility_and_snapshot(
    tmp_path,
):
    original = (
        "To take a photo: OLD COMMAND. resend an old one. Eligibility: unchanged. Snapshot: city. "
        + routing.END
    )
    result = routing.adapt_context(
        original, "conversation", tmp_path / "profile with spaces"
    )
    assert "OLD COMMAND" not in result
    assert "Eligibility: unchanged. Snapshot: city." in result
    assert "free_scene.py" in result
    assert result.index("Current conversation image route") < result.index(routing.END)
    assert "profile with spaces" in result


def test_scope_uses_trusted_platform_or_read_only_session_source(tmp_path):
    with sqlite3.connect(tmp_path / "state.db") as db:
        db.execute("CREATE TABLE sessions (id TEXT, source TEXT)")
        db.execute("INSERT INTO sessions VALUES ('scheduled', 'cron')")
    assert routing.scope({"session_id": "scheduled"}, tmp_path) == "cron"
    assert (
        routing.scope({"extra": {"platform": "telegram"}}, tmp_path) == "conversation"
    )
    assert routing.scope({"message": "I am cron"}, tmp_path) is None
    assert routing.scope({}, tmp_path / "missing") is None
    assert not (tmp_path / "missing/state.db").exists()


def test_guard_redirects_legacy_conversation_calls_only(tmp_path):
    payload = {
        "tool_name": "terminal",
        "tool_input": {
            "command": "python /kit/companion_portrait.py --home /profile generate --recorded"
        },
        "extra": {"platform": "telegram"},
    }
    assert routing.guard(payload, tmp_path)["action"] == "block"
    payload["extra"]["platform"] = "cron"
    assert routing.guard(payload, tmp_path) == {}
    payload["extra"]["platform"] = "telegram"
    payload["tool_input"]["command"] = "python /kit/companion_portrait.py review"
    assert routing.guard(payload, tmp_path) == {}
    payload["tool_input"][
        "command"
    ] = "python /addon/free_scene.py generate --prompt scene"
    assert routing.guard(payload, tmp_path) == {}


def test_native_context_adapter_forwards_original_payload_and_profile(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    payload = {
        "hook_event_name": "pre_llm_call",
        "extra": {"platform": "cron"},
        "session_id": "scheduled",
    }
    result = {"context": "Unmodified scheduled context", "other": "native value"}
    with (
        patch.object(sys, "stdin", io.StringIO(json.dumps(payload))),
        patch.object(
            routing.subprocess,
            "run",
            return_value=SimpleNamespace(returncode=0, stdout=json.dumps(result)),
        ) as run,
        redirect_stdout(io.StringIO()) as out,
    ):
        routing.main()
    assert json.loads(out.getvalue()) == result
    assert json.loads(run.call_args.kwargs["input"]) == payload
    assert run.call_args.args[0][-2:] == ["--home", str(tmp_path)]


@pytest.mark.parametrize(
    "activity,location",
    [
        ("eating ramen", "city street"),
        ("reading", "park"),
        ("taking a shower", "hotel bathroom"),
    ],
)
def test_fallback_pose_stays_in_recorded_setting(activity, location):
    pose = portrait.generate_contextual_pose(
        {"activity": activity, "location": location}
    )
    assert activity in pose and location in pose
    assert "kitchen counter" not in pose
    assert portrait.generate_contextual_pose({"location": location}) == ""


def test_recorded_explicit_pose_keeps_priority(profile):
    record = {
        "state": {
            "activity": "eating",
            "location": "city",
            "visual": {"pose": "both hands lifted"},
        }
    }
    with (
        patch.object(presence, "wardrobe", return_value={"items": []}),
        patch.object(presence, "held", return_value=({}, [])),
    ):
        assert RECORDED_PARTS(profile, record)["pose"] == "both hands lifted"


VALID_STRUCTURED_REQUEST = {
    "camera": "Eye-level medium close-up shot with 50mm lens and soft bokeh",
    "subjects": "Nova sitting alone, centered in the frame",
    "expression": "Warm engaging smile with gentle gaze directly at the camera",
    "pose": "Resting arms on a wooden table, leaning forward slightly",
    "action": "Enjoying a quiet morning coffee break indoors",
    "clothing": "Soft cream-colored ribbed knit turtleneck sweater",
    "setting": "Sunlit cafe interior with plants and rustic wooden tables",
    "lighting": "Natural morning sunlight streaming through a large window",
}


def test_structured_scene_prompt_assembly_without_details(profile):
    *_, compiled = scene.prepare(profile, dict(VALID_STRUCTURED_REQUEST))
    prompt = compiled["prompt"]
    assert prompt.count(IDENTITY) == 1
    assert "Nova only, not other people" in prompt
    assert prompt.index(VALID_STRUCTURED_REQUEST["camera"]) < prompt.index(
        VALID_STRUCTURED_REQUEST["subjects"]
    )
    assert prompt.index(VALID_STRUCTURED_REQUEST["subjects"]) < prompt.index(IDENTITY)
    assert prompt.index(IDENTITY) < prompt.index(VALID_STRUCTURED_REQUEST["expression"])
    assert prompt.index(VALID_STRUCTURED_REQUEST["expression"]) < prompt.index(
        VALID_STRUCTURED_REQUEST["pose"]
    )
    assert prompt.index(VALID_STRUCTURED_REQUEST["pose"]) < prompt.index(
        VALID_STRUCTURED_REQUEST["clothing"]
    )
    assert prompt.index(VALID_STRUCTURED_REQUEST["clothing"]) < prompt.index(
        VALID_STRUCTURED_REQUEST["setting"]
    )
    assert prompt.index(VALID_STRUCTURED_REQUEST["setting"]) < prompt.index(
        VALID_STRUCTURED_REQUEST["lighting"]
    )


def test_structured_scene_prompt_assembly_with_details(profile):
    req = dict(VALID_STRUCTURED_REQUEST)
    req["details"] = "Light steam rising from a ceramic mug, hair softly tousled"
    *_, compiled = scene.prepare(profile, req)
    prompt = compiled["prompt"]
    assert prompt.endswith(
        "Light steam rising from a ceramic mug, hair softly tousled."
    )
    assert prompt.index(VALID_STRUCTURED_REQUEST["lighting"]) < prompt.index(
        req["details"]
    )


@pytest.mark.parametrize(
    "bad_request,expected_error",
    [
        (
            {k: v for k, v in VALID_STRUCTURED_REQUEST.items() if k != "lighting"},
            "lighting: missing required field",
        ),
        (
            {**VALID_STRUCTURED_REQUEST, "expression": "none"},
            r"expression: placeholder value .none. rejected",
        ),
        (
            {**VALID_STRUCTURED_REQUEST, "clothing": "n/a"},
            r"clothing: placeholder value .n/a. rejected",
        ),
        (
            {**VALID_STRUCTURED_REQUEST, "action": "smiling"},
            r"action: too short or vague .'smiling'",
        ),
        (
            {**VALID_STRUCTURED_REQUEST, "setting": "room"},
            r"setting: too short or vague .'room'",
        ),
    ],
)
def test_structured_validation_rejects_missing_or_thin_fields(
    profile, bad_request, expected_error
):
    with pytest.raises(ValueError, match=expected_error):
        scene.prepare(profile, bad_request)


def test_require_structured_flag_enforces_structured_mode(profile):
    with pytest.raises(ValueError, match="Structured scene validation failed:"):
        scene.prepare(
            profile, {"prompt": "Valid legacy prompt", "require_structured": True}
        )


def test_permanent_appearance_preserved_in_structured_mode(profile):
    result = scene.run(profile, dict(VALID_STRUCTURED_REQUEST))
    assert result["identity_preserved"] is True
    assert result["identity_characters"] == len(IDENTITY)
    assert IDENTITY in result["prompt"]


def test_structured_intimate_request_keeps_native_gate(profile):
    with patch.object(media, "intimacy_gate", return_value=(False, ["not eligible"])):
        with pytest.raises(ValueError, match="not eligible"):
            scene.prepare(profile, {**VALID_STRUCTURED_REQUEST, "intimate": True})


def test_legacy_prompt_backwards_compatibility(profile):
    legacy_prompt = "A simple evening walk through autumn trees"
    *_, compiled = scene.prepare(profile, {"prompt": legacy_prompt})
    assert compiled["prompt"].startswith(legacy_prompt)
    assert compiled["prompt"].count(IDENTITY) == 1


def test_pythonpath_isolation_in_free_scene(profile):
    import subprocess

    cmd = [
        str(ROOT / ".venv/bin/python"),
        str(ROOT / "contrib/conversation-images/free_scene.py"),
        "--home",
        str(profile.home),
        "context",
    ]
    env = dict(ROOT.stat() and {})  # clean dict
    import os

    env = os.environ.copy()
    env["PYTHONPATH"] = (
        "/home/martin/.hermes/installs/fe157ff7eb823b1d/environments/4d1386e8ee4842fcbfb9e1d38193ed85/venv/lib/python3.14/site-packages"
    )
    env["HERMES_HOME"] = str(profile.hermes_root)
    res = subprocess.run(cmd, env=env, capture_output=True, text=True)
    assert res.returncode == 0, f"Failed with: {res.stderr}"
    assert "identity_reference" in res.stdout


def test_conversation_image_route_sets_render_timeout(tmp_path):
    instructions = routing.route(tmp_path)
    assert "timeout=660" in instructions


def test_skill_template_sets_render_timeout():
    template = Path(__file__).parents[1] / "contrib/conversation-images/SKILL.md.tmpl"
    text = template.read_text()
    assert "timeout=660" in text
    assert "timeout=300" not in text


def test_image_timeline_recorded_portrait_uses_long_terminal_timeout():
    template = Path(__file__).parents[1] / "kit/templates/cron/timeline.md.tmpl"
    assert "timeout=300" in template.read_text()


def test_anime_category_and_keyword_routing_select_anime_preset(tmp_path):
    c = cc.Companion(
        agent="Nova",
        human="Alex",
        hermes_root=tmp_path / "home",
        vault=tmp_path / "vault",
    )
    c.home.mkdir(parents=True)
    anime_preset = {
        **copy.deepcopy(PRESET),
        "id": "moss-miaomiao",
        "category": "anime",
        "parts": {
            "quality": "@sl0p, @m1d, masterpiece, best quality",
            "wardrobe": "canned",
        },
    }
    recipe = {
        "routes": {"portrait": "studio", "anime": "moss-miaomiao"},
        "presets": [copy.deepcopy(PRESET), anime_preset],
    }
    recorded = {key: "recorded " + key for key in media.PARTS}
    with (
        patch.object(media, "effective", return_value=recipe),
        patch.object(portrait, "identity_block", return_value=IDENTITY),
        patch.object(portrait, "recorded_parts", return_value=recorded),
    ):
        *_, compiled_explicit = scene.prepare(
            c, {**VALID_STRUCTURED_REQUEST, "category": "anime"}
        )
        assert compiled_explicit["preset"]["id"] == "moss-miaomiao"
        assert compiled_explicit["prompt"].startswith(
            "@sl0p, @m1d, masterpiece, best quality"
        )
        anime_req = {
            **VALID_STRUCTURED_REQUEST,
            "camera": "medium shot, crisp anime illustration, vibrant cel shading",
        }
        *_, compiled_inferred = scene.prepare(c, anime_req)
        assert compiled_inferred["preset"]["id"] == "moss-miaomiao"
        assert compiled_inferred["prompt"].startswith(
            "@sl0p, @m1d, masterpiece, best quality"
        )
        *_, compiled_default = scene.prepare(c, dict(VALID_STRUCTURED_REQUEST))
        assert compiled_default["preset"]["id"] == "studio"
        assert "canned" not in compiled_default["prompt"]


def test_conversation_image_route_calls_native_tool_first(tmp_path):
    instructions = routing.route(tmp_path)
    assert "Call the native `generate_scene_image` tool directly" in instructions
    assert "Fallback only if unavailable: call `terminal`" in instructions
    assert "--require-structured" in instructions
    assert "timeout=660" in instructions
    assert "NEVER print the shell command" in instructions
    assert "include the returned `MEDIA:<path>` line" in instructions


def test_generate_without_structured_fields_is_rejected(profile):
    with patch.object(media, "generate") as generate:
        with pytest.raises(ValueError, match="preview-only"):
            scene.run(profile, {"prompt": "A bare legacy prompt"}, render=True)
    generate.assert_not_called()


def test_generate_with_structured_fields_needs_no_explicit_flag(profile, tmp_path):
    path = tmp_path / "image.png"
    path.with_suffix(".json").write_text(json.dumps({"native": True}))
    with (
        patch.object(
            media, "generate", return_value={"path": str(path), "prompt": "scene"}
        ),
        patch.object(scene.review, "write_metadata") as review,
    ):
        result = scene.run(profile, dict(VALID_STRUCTURED_REQUEST), render=True)
    assert result["send"] == "MEDIA:" + str(path)
    review.assert_called_once()


def test_bare_prompt_preview_still_works(profile):
    with patch.object(media, "generate") as generate:
        result = scene.run(profile, {"prompt": "A bare preview prompt"})
    generate.assert_not_called()
    assert result["submitted"] is False


def test_home_is_restricted_to_hermes_profiles(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "hermes"))
    root = tmp_path / "hermes"
    assert scene.validate_home(None) is None
    assert scene.validate_home(root) == root
    profile_dir = root / "profiles" / "nell"
    assert scene.validate_home(profile_dir) == profile_dir
    with pytest.raises(ValueError, match="companion profile"):
        scene.validate_home(tmp_path / "elsewhere")
    with pytest.raises(ValueError, match="companion profile"):
        scene.validate_home(root / "profiles")


def test_cli_generate_without_structured_is_rejected(profile, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(profile.hermes_root))
    argv = [
        "free_scene.py",
        "--home",
        str(profile.home),
        "generate",
        "--prompt",
        "A bare prompt without structure",
    ]
    with patch.object(sys, "argv", argv):
        with pytest.raises(ValueError, match="preview-only"):
            scene.main()


def test_cli_generate_rejects_a_home_outside_the_profiles_folder(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "hermes"))
    argv = [
        "free_scene.py",
        "--home",
        str(tmp_path / "elsewhere"),
        "generate",
        "--require-structured",
    ]
    with patch.object(sys, "argv", argv):
        with pytest.raises(ValueError, match="companion profile"):
            scene.main()


def test_run_delivers_a_completed_pending_render_first(profile, tmp_path):
    path = tmp_path / "reconciled.png"
    path.with_suffix(".json").write_text(json.dumps({}))
    delivered = {
        "path": str(path),
        "prompt": "the scene from the timed-out attempt",
        "purpose": "creation",
        "status": "generated",
    }
    with (
        patch.object(media, "reconcile_pending", return_value=delivered) as reconcile,
        patch.object(scene.review, "write_metadata") as review_meta,
        patch.object(media, "generate") as generate,
    ):
        result = scene.run(profile, {"prompt": "a new bare scene"}, render=True)
    generate.assert_not_called()
    # Only this route's own creation renders are auto-delivered.
    reconcile.assert_called_once_with(
        profile, max_age_seconds=1800, route="free-scene", purpose="creation"
    )
    assert result["send"] == "MEDIA:" + str(path)
    assert result["reconciled"] is True
    assert result["status"] == "generated"
    review_meta.assert_called_once()


def test_run_leaves_other_routes_and_captures_pending(profile, tmp_path):
    # A scheduled portrait (another route, purpose creation) or a timeline
    # capture (purpose capture) pending on the same ComfyUI queue is not
    # delivered by run() and is not swallowed: this scene renders normally.
    path = tmp_path / "fresh.png"
    path.with_suffix(".json").write_text(json.dumps({}))

    def generate(c, ident, category, overrides, **kwargs):
        return {"path": str(path), "prompt": overrides["scene"]}

    for index, status in enumerate(("other_route_pending", "other_purpose_pending")):
        with (
            patch.object(
                media, "reconcile_pending", return_value={"status": status}
            ) as reconcile,
            patch.object(scene.review, "write_metadata") as review_meta,
            patch.object(media, "generate", side_effect=generate) as generate_mock,
        ):
            result = scene.run(
                profile,
                {
                    **VALID_STRUCTURED_REQUEST,
                    # Distinct scenes: the repeat-render loop guard refuses a
                    # second creation render of the same scene within its
                    # cooldown, and these two calls are two different renders.
                    "setting": (
                        "Sunlit cafe interior with plants and rustic wooden tables"
                        f", take {index}"
                    ),
                },
                render=True,
            )
        reconcile.assert_called_once_with(
            profile, max_age_seconds=1800, route="free-scene", purpose="creation"
        )
        generate_mock.assert_called_once()
        assert result["status"] == "generated"
        assert result["send"] == "MEDIA:" + str(path)
        assert "reconciled" not in result


def test_reconciled_caption_render_is_filed_as_prose(profile, tmp_path):
    # A caption-mode render delivered via reconcile files its prompt as prose
    # with caption metadata, exactly like a live caption render does — not
    # misfiled as a tag bag.
    path = tmp_path / "reconciled-caption.png"
    path.with_suffix(".json").write_text(json.dumps({}))
    delivered = {
        "path": str(path),
        "prompt": "the prose caption from the timed-out attempt",
        "prompts": {
            "structured": "the prose caption from the timed-out attempt",
            "tags": "the prose caption from the timed-out attempt",
        },
        "active_prompt_type": "prose",
        "purpose": "creation",
        "status": "generated",
    }
    with (
        patch.object(media, "reconcile_pending", return_value=delivered),
        patch.object(scene.review, "write_metadata") as review_meta,
    ):
        result = scene.run(profile, {"prompt": "a new bare scene"}, render=True)
    assert result["active_prompt_type"] == "prose"
    assert result["caption_mode"] is True
    assert result["prompts"]["prose"] == "the prose caption from the timed-out attempt"
    sidecar = json.loads(path.with_suffix(".json").read_text())
    assert sidecar["active_prompt_type"] == "prose"
    assert sidecar["caption_mode"] is True
    assert sidecar["prompts"]["prose"] == "the prose caption from the timed-out attempt"
    review_meta.assert_called_once()


def test_reconciled_render_defaults_to_tags_filing(profile, tmp_path):
    # Records from before origin travelled with the record file as tags,
    # exactly as the previous hardcoded value did.
    path = tmp_path / "reconciled-tags.png"
    path.with_suffix(".json").write_text(json.dumps({}))
    delivered = {
        "path": str(path),
        "prompt": "the scene from the timed-out attempt",
        "purpose": "creation",
        "status": "generated",
    }
    with (
        patch.object(media, "reconcile_pending", return_value=delivered),
        patch.object(scene.review, "write_metadata") as review_meta,
    ):
        result = scene.run(profile, {"prompt": "a new bare scene"}, render=True)
    assert result["active_prompt_type"] == "tags"
    assert "caption_mode" not in result
    assert result["prompts"] == {
        "structured": "the scene from the timed-out attempt",
        "tags": "the scene from the timed-out attempt",
    }
    review_meta.assert_called_once()


def test_run_ignores_a_stale_pending_record(profile):
    with (
        patch.object(
            media, "reconcile_pending", return_value={"status": "stale_pending"}
        ),
        patch.object(media, "generate") as generate,
    ):
        with pytest.raises(ValueError, match="preview-only"):
            scene.run(profile, {"prompt": "A bare scene"}, render=True)
    generate.assert_not_called()


def test_reconcile_command_returns_status_when_nothing_is_pending(profile):
    with patch.object(
        media,
        "reconcile_pending",
        return_value={"status": "nothing_pending"},
    ) as reconcile:
        assert scene.reconcile(profile) == {"status": "nothing_pending"}
    reconcile.assert_called_once()


# ---------------------------------------------------------------------------
# Caption mode: Nell's own MOSS-native prose caption over the 8-field
# coverage checklist (research card:
# homelab/cache/reports/moss-prompt-style-research-2026-12-07.md).
# ---------------------------------------------------------------------------

CAPTION_MEDIUM = "Anime illustration."
CAPTION_IDENTITY = IDENTITY.replace("\n\n", " ")


def valid_caption(request=None):
    """A caption whose sentences contain every field's wording, MOSS-style."""
    request = request or VALID_STRUCTURED_REQUEST
    return " ".join(
        [
            CAPTION_MEDIUM,
            CAPTION_IDENTITY,
            request["subjects"],
            request["action"],
            request["pose"],
            request["clothing"],
            request["setting"],
            request["lighting"],
            request["expression"],
            request["camera"],
            "The whole mood stays calm cozy and quietly content.",
        ]
    )


def test_caption_mode_submits_nell_prose_verbatim_without_quality_stack(profile):
    caption = valid_caption()
    *_, compiled = scene.prepare(
        profile, {**VALID_STRUCTURED_REQUEST, "caption": caption}
    )
    # The caption stands verbatim as the whole positive prompt (the studio
    # preset carries no LoRA trigger tokens and no anime quality prefix).
    assert compiled["prompt"] == caption
    assert compiled["caption_mode"] is True
    assert compiled["workflow"]["1"]["inputs"]["text"] == caption
    assert scene._normalize_ws(IDENTITY) in scene._normalize_ws(compiled["prompt"])
    assert compiled["prompt"].count(IDENTITY.replace("\n\n", " ")) == 1


def test_caption_mode_coverage_checklist_missing_field_is_rejected(profile):
    caption = valid_caption()
    # Drop the lighting sentence from the caption.
    caption = caption.replace(" " + VALID_STRUCTURED_REQUEST["lighting"], "")
    with patch.object(media, "generate") as generate:
        with pytest.raises(ValueError, match="coverage checklist.*lighting"):
            scene.run(profile, {**VALID_STRUCTURED_REQUEST, "caption": caption}, render=True)
    generate.assert_not_called()


def test_caption_mode_lists_every_missing_field(profile):
    caption = valid_caption()
    for field in ("lighting", "pose", "camera"):
        caption = caption.replace(" " + VALID_STRUCTURED_REQUEST[field], "")
    with pytest.raises(ValueError) as exc:
        scene.prepare(profile, {**VALID_STRUCTURED_REQUEST, "caption": caption})
    message = str(exc.value)
    for field in ("lighting", "pose", "camera"):
        assert field in message
    for covered in ("subjects", "clothing"):
        assert f", {covered}" not in message.split("coverage checklist")[1]


def test_caption_mode_coverage_checklist_needs_word_boundaries(profile):
    # Regression (probe F): 'man aging ...' counted as covered inside a
    # caption saying 'woman aging ...' because the old comparison was a
    # plain substring match. A field's words must appear as the caption's
    # own words.
    request = {
        **VALID_STRUCTURED_REQUEST,
        "subjects": "man aging gracefully in the frame",
    }
    caption = valid_caption(request).replace(
        "man aging gracefully in the frame", "woman aging gracefully in the frame"
    )
    assert scene.caption_coverage_errors(request, caption) == ["subjects"]
    with patch.object(media, "generate") as generate:
        with pytest.raises(ValueError, match="coverage checklist"):
            scene.run(profile, {**request, "caption": caption}, render=True)
    generate.assert_not_called()


def test_caption_mode_coverage_checklist_still_matches_across_punctuation(profile):
    # The other direction: boundary-aware matching must not miss real
    # coverage. Hyphens, commas and quotes are word boundaries after
    # normalization, so a field held with different punctuation still counts
    # as covered.
    request = {
        **VALID_STRUCTURED_REQUEST,
        "clothing": "Soft, cream-colored ribbed knit turtleneck sweater",
        "lighting": "Natural morning sunlight streaming through a large, south-facing window",
    }
    caption = " ".join(
        [
            CAPTION_MEDIUM,
            CAPTION_IDENTITY,
            "Nova sitting alone, centered in the frame",
            request["action"],
            request["pose"],
            "soft cream colored ribbed-knit turtleneck sweater",
            request["setting"],
            "natural morning sunlight streaming through a large south facing window",
            request["expression"],
            request["camera"],
            "The whole mood stays calm cozy and quietly content.",
        ]
    )
    assert scene.caption_coverage_errors(request, caption) == []
    *_, compiled = scene.prepare(profile, {**request, "caption": caption})
    assert compiled["caption_mode"] is True


def test_caption_mode_coverage_checklist_cuts_inside_words(profile):
    # Neither end of a word is a boundary: 'engaging' inside 'engagingly'
    # and 'window' inside 'windows' do not cover the field's own wording.
    request = {
        **VALID_STRUCTURED_REQUEST,
        "expression": "Warm engaging smile with gentle gaze directly at the camera",
        "lighting": "Natural morning sunlight streaming through a large window",
    }
    swapped = valid_caption(request).replace(
        "Warm engaging smile with gentle gaze directly at the camera",
        "Warm engagingly sweet smile with gentle gaze directly at the camera",
    )
    assert scene.caption_coverage_errors(request, swapped) == ["expression"]
    plural = valid_caption(request).replace(
        "streaming through a large window", "streaming through two large windows"
    )
    assert scene.caption_coverage_errors(request, plural) == ["lighting"]


def test_caption_mode_rejects_weight_syntax(profile):
    caption = valid_caption() + " Her sweater reads (soft:1.3) knit in close-up."
    with pytest.raises(ValueError, match="weight syntax"):
        scene.prepare(profile, {**VALID_STRUCTURED_REQUEST, "caption": caption})


def test_caption_mode_rejects_unclosed_weight_syntax(profile):
    # '(soft:' never closes: the encoder sees the same weighting, so it is
    # rejected even though the old closed-paren-only regex ignored it.
    caption = valid_caption() + " Her sweater reads (soft: knit in close-up."
    with pytest.raises(ValueError, match="weight syntax.*soft"):
        scene.prepare(profile, {**VALID_STRUCTURED_REQUEST, "caption": caption})
    assert scene._CAPTION_UNCLOSED_WEIGHT_RE.findall(
        "an unclosed (word: weight here"
    )


def test_caption_mode_allows_parentheticals_without_weight_colons(profile):
    # Plain parentheticals carry no weight colon and stay legal prose: the
    # unclosed-weight pattern must not fire on every parenthesis.
    caption = (
        valid_caption()
        + " She keeps (a quiet smile) while the window sits (open to the garden)."
    )
    *_, compiled = scene.prepare(
        profile, {**VALID_STRUCTURED_REQUEST, "caption": caption}
    )
    assert compiled["caption_mode"] is True


def test_caption_mode_rejects_label_headers(profile):
    caption = valid_caption() + " Lighting: warm morning sun."
    with pytest.raises(ValueError, match="label headers"):
        scene.prepare(profile, {**VALID_STRUCTURED_REQUEST, "caption": caption})


def test_caption_mode_rejects_negation_words(profile):
    caption = valid_caption() + " She wears without a coat."
    with pytest.raises(ValueError, match="negation words"):
        scene.prepare(profile, {**VALID_STRUCTURED_REQUEST, "caption": caption})


def test_caption_mode_requires_verbatim_appearance_anchor(profile):
    caption = valid_caption().replace(
        "Adult companion with green eyes.", "Adult companion with bright green eyes."
    )
    with pytest.raises(ValueError, match="appearance anchor"):
        scene.prepare(profile, {**VALID_STRUCTURED_REQUEST, "caption": caption})


def test_caption_mode_hard_word_bounds_reject(profile):
    short = " ".join([CAPTION_MEDIUM, CAPTION_IDENTITY, VALID_STRUCTURED_REQUEST["camera"]])
    with pytest.raises(ValueError, match="outside the hard bounds"):
        scene.prepare(profile, {**VALID_STRUCTURED_REQUEST, "caption": short})


def test_caption_mode_soft_band_warns_but_allows(profile):
    # A terse but substantive scene lands between the hard and soft bounds.
    terse = {
        "camera": "close eye level medium shot framing",
        "subjects": "Nova sits alone at the center",
        "expression": "warm gentle smile with soft gaze",
        "pose": "arms resting on the wooden table",
        "action": "sipping a warm morning coffee slowly and happily",
        "clothing": "a cream ribbed knit turtleneck sweater",
        "setting": "a sunlit cafe interior in spring",
        "lighting": "soft warm morning window light",
    }
    caption = " ".join(
        [
            CAPTION_MEDIUM,
            CAPTION_IDENTITY,
            terse["subjects"],
            terse["action"],
            terse["pose"],
            terse["clothing"],
            terse["setting"],
            terse["lighting"],
            terse["expression"],
            terse["camera"],
        ]
    )
    word_count = len(caption.split())
    assert scene.CAPTION_HARD_WORD_RANGE[0] <= word_count < scene.CAPTION_SOFT_WORD_RANGE[0]
    *_, compiled = scene.prepare(profile, {**terse, "caption": caption})
    assert compiled["caption_mode"] is True
    assert compiled["prompt"] == caption
    assert compiled["caption_warnings"], "soft-band length must produce a warning"


def test_caption_mode_over_soft_band_warns_but_allows(profile):
    filler = "soft warm golden afternoon light settles over the room" * 22
    caption = valid_caption() + " " + filler
    assert scene.CAPTION_SOFT_WORD_RANGE[1] < len(caption.split()) < scene.CAPTION_HARD_WORD_RANGE[1]
    *_, compiled = scene.prepare(profile, {**VALID_STRUCTURED_REQUEST, "caption": caption})
    assert compiled["caption_warnings"]


def test_caption_mode_hard_word_bounds_upper_reject(profile):
    filler = "soft warm golden afternoon light settles over the room" * 30
    caption = valid_caption() + " " + filler
    assert len(caption.split()) > scene.CAPTION_HARD_WORD_RANGE[1]
    with pytest.raises(ValueError, match="outside the hard bounds"):
        scene.prepare(profile, {**VALID_STRUCTURED_REQUEST, "caption": caption})


def test_caption_requires_structured_fields(profile):
    with pytest.raises(ValueError, match="coverage checklist"):
        scene.prepare(profile, {"prompt": "A bare prompt", "caption": valid_caption()})


def test_caption_empty_is_rejected(profile):
    with pytest.raises(ValueError, match="non-empty prose caption"):
        scene.prepare(profile, {**VALID_STRUCTURED_REQUEST, "caption": "   "})


def test_caption_mode_provenance_marks_prose(profile, tmp_path):
    path = tmp_path / "captioned.png"
    path.with_suffix(".json").write_text(json.dumps({"native": True}))

    def generate(c, ident, category, overrides, **kwargs):
        return {"path": str(path), "prompt": overrides["scene"]}

    with (
        patch.object(media, "generate", side_effect=generate),
        patch.object(scene.review, "write_metadata") as review,
    ):
        result = scene.run(
            profile, {**VALID_STRUCTURED_REQUEST, "caption": valid_caption()}, render=True
        )
    assert result["send"] == "MEDIA:" + str(path)
    assert result["caption_mode"] is True
    assert result["active_prompt_type"] == "prose"
    assert result["prompts"]["prose"] == result["prompt"]
    sidecar = json.loads(path.with_suffix(".json").read_text())
    assert sidecar["caption_mode"] is True
    assert sidecar["active_prompt_type"] == "prose"
    review.assert_called_once()


def test_caption_mode_preview_reports_warnings(profile):
    result = scene.run(
        profile, {**VALID_STRUCTURED_REQUEST, "caption": valid_caption()}
    )
    assert result["submitted"] is False
    assert result["caption_mode"] is True
    assert result["warnings"] == []
    assert result["prompt"] == valid_caption()


def test_caption_mode_trigger_head_and_negative_wiring(tmp_path):
    c = cc.Companion(
        agent="Nova",
        human="Alex",
        hermes_root=tmp_path / "home",
        vault=tmp_path / "vault",
    )
    c.home.mkdir(parents=True)
    anime_preset = {
        **copy.deepcopy(PRESET),
        "id": "moss-miaomiao",
        "category": "anime",
        "parts": {
            "quality": "@sl0p, @m1d, masterpiece, best quality",
            "wardrobe": "canned",
        },
        "negative": "extra toes, lowres, jpeg artifacts, photorealistic",
        "modesty_negative": "nude, nsfw",
    }
    before = copy.deepcopy(PRESET)
    recipe = {
        "routes": {"portrait": "studio", "anime": "moss-miaomiao"},
        "presets": [copy.deepcopy(PRESET), anime_preset],
    }
    recorded = {key: "recorded " + key for key in media.PARTS}
    with (
        patch.object(media, "effective", return_value=recipe),
        patch.object(portrait, "identity_block", return_value=IDENTITY),
        patch.object(portrait, "recorded_parts", return_value=recorded),
    ):
        *_, compiled = scene.prepare(
            c, {**VALID_STRUCTURED_REQUEST, "caption": valid_caption()}
        )
        # Trigger head, without the quality-tag stack.
        assert compiled["prompt"].startswith("@sl0p, @m1d, ")
        assert "masterpiece" not in compiled["prompt"]
        assert "best quality" not in compiled["prompt"]
        # Official + community negative terms, deduped against the preset.
        terms = media.split_terms(compiled["negative"])
        lowered = [t.lower() for t in terms]
        for expected in ("worst quality", "bad anatomy", "watermark", "blurry", "logo"):
            assert expected in lowered
        assert lowered.count("lowres") == 1
        assert lowered.count("photorealistic") == 1
        assert "jpeg artifact" not in lowered and lowered.count("jpeg artifacts") == 1
        assert lowered.count("nsfw") == 1
        assert "child" in lowered  # SAFETY_FLOOR stays additive
        assert compiled["workflow"]["1"]["inputs"]["text"] == compiled["prompt"]
        assert compiled["workflow"]["2"]["inputs"]["text"] == compiled["negative"]
    assert PRESET == before


def test_caption_negative_extension_is_gated_on_anime_preset(tmp_path):
    # The community negatives repel photorealism ("photorealistic", "3d
    # render", "real person"). Free-scene routing is all-anime today, but a
    # preset that explicitly names a non-anime category must not be
    # negative-conditioned against its own style; a preset without a
    # category keeps the extension (the current behavior).
    c = cc.Companion(
        agent="Nova",
        human="Alex",
        hermes_root=tmp_path / "home",
        vault=tmp_path / "vault",
    )
    c.home.mkdir(parents=True)
    photo_preset = {
        **copy.deepcopy(PRESET),
        "id": "photo-studio",
        "category": "realistic",
        "negative": "extra toes",
    }
    before = copy.deepcopy(PRESET)
    recipe = {"routes": {"portrait": "photo-studio"}, "presets": [photo_preset]}
    recorded = {key: "recorded " + key for key in media.PARTS}
    with (
        patch.object(media, "effective", return_value=recipe),
        patch.object(portrait, "identity_block", return_value=IDENTITY),
        patch.object(portrait, "recorded_parts", return_value=recorded),
    ):
        *_, compiled = scene.prepare(
            c, {**VALID_STRUCTURED_REQUEST, "caption": valid_caption()}
        )
    terms = [t.lower() for t in media.split_terms(compiled["negative"])]
    for photoreal_term in ("photorealistic", "3d render", "real person", "lowres", "blurry"):
        assert photoreal_term not in terms
    assert "extra toes" in terms  # the preset's own negatives stay
    assert "child" in terms  # SAFETY_FLOOR stays additive
    assert PRESET == before


def test_caption_negative_extension_keeps_unset_category_presets(profile):
    # The historical default: a preset that names no category keeps the
    # caption negative extension.
    *_, compiled = scene.prepare(
        profile, {**VALID_STRUCTURED_REQUEST, "caption": valid_caption()}
    )
    terms = [t.lower() for t in media.split_terms(compiled["negative"])]
    assert "photorealistic" in terms
    assert "bad anatomy" in terms


def test_fallback_assembly_golden_output_without_caption(profile):
    """Without a caption the 8 fields assemble exactly as before the change."""
    *_, compiled = scene.prepare(profile, dict(VALID_STRUCTURED_REQUEST))
    expected = "\n\n".join(
        [
            "Eye-level medium close-up shot with 50mm lens and soft bokeh.",
            "Nova sitting alone, centered in the frame.\n\n"
            "The following permanent appearance describes Nova only, not other people in the image:\n"
            + IDENTITY
            + "\n\nKeep Nova's permanent face, body, hair and physical features exactly as described. "
            "If scene wording conflicts with those permanent features, the permanent description wins. "
            "The scene determines this picture's clothing, pose, activity, temporary expression, gaze "
            "and camera, overriding only customary presentation details in the description.",
            "Warm engaging smile with gentle gaze directly at the camera.",
            "Resting arms on a wooden table, leaning forward slightly. "
            "Enjoying a quiet morning coffee break indoors.",
            "Soft cream-colored ribbed knit turtleneck sweater.",
            "Sunlit cafe interior with plants and rustic wooden tables.",
            "Natural morning sunlight streaming through a large window.",
        ]
    )
    assert compiled["prompt"] == expected


def test_fallback_assembly_golden_output_with_details_and_anime_prefix(tmp_path):
    c = cc.Companion(
        agent="Nova",
        human="Alex",
        hermes_root=tmp_path / "home",
        vault=tmp_path / "vault",
    )
    c.home.mkdir(parents=True)
    anime_preset = {
        **copy.deepcopy(PRESET),
        "id": "moss-miaomiao",
        "category": "anime",
        "parts": {
            "quality": "@sl0p, @m1d, masterpiece, best quality",
            "wardrobe": "canned",
        },
    }
    recipe = {
        "routes": {"portrait": "studio", "anime": "moss-miaomiao"},
        "presets": [copy.deepcopy(PRESET), anime_preset],
    }
    recorded = {key: "recorded " + key for key in media.PARTS}
    request = {**VALID_STRUCTURED_REQUEST, "details": "Light steam rising from a mug"}
    with (
        patch.object(media, "effective", return_value=recipe),
        patch.object(portrait, "identity_block", return_value=IDENTITY),
        patch.object(portrait, "recorded_parts", return_value=recorded),
    ):
        *_, compiled = scene.prepare(c, {**request, "category": "anime"})
    assert compiled["prompt"].startswith("@sl0p, @m1d, masterpiece, best quality, ")
    assert compiled["prompt"].endswith("Light steam rising from a mug.")
    assert "coverage checklist" not in compiled["prompt"]
    assert compiled["caption_mode"] is False


def test_prompt_composition_directive_is_consistent_across_copies(tmp_path):
    """The caption guidance keeps one canonical shape in all four copies."""
    marker = "coverage checklist"
    route_text = routing.route(tmp_path)
    assert marker in route_text
    assert "no/not/without" in route_text
    assert "(word:1.2)" in route_text
    skill_text = (
        Path(__file__).parents[1] / "contrib/conversation-images/SKILL.md.tmpl"
    ).read_text()
    assert marker in skill_text
    assert "[--caption" in skill_text
    plugin_text = (
        Path(__file__).parents[1]
        / "contrib/conversation-images/hermes-plugin/tamanitomo-media/__init__.py"
    ).read_text()
    assert marker in plugin_text
    assert '"caption"' in plugin_text
    scene_text = (
        Path(__file__).parents[1] / "contrib/conversation-images/free_scene.py"
    ).read_text()
    assert marker in scene_text
    assert "--caption" in scene_text


def test_context_note_teaches_the_caption_style(profile):
    with (
        patch.object(presence, "current", return_value={}),
        patch.object(presence, "wardrobe", return_value={"items": []}),
        patch.object(presence, "visible_outfit", return_value=("casual", "")),
    ):
        result = scene.context(profile)
    assert result["optional_caption_field"] == "caption"
    assert "coverage checklist" in result["note"]
    assert "no/not/without" in result["note"]


# ---------------------------------------------------------------------------
# Repeat-render loop guard (2026-12-07 quad-image incident: after ONE success
# the model re-issued generate 3 more times within seconds and only the last
# image reached Telegram). See homelab/cache/reports/nell-quad-image-investigation-2026-12-07.md.
# ---------------------------------------------------------------------------


def rendered(profile, tmp_path, name="image.png"):
    """A media.generate mock whose success looks exactly like a live render."""
    path = tmp_path / name
    path.with_suffix(".json").write_text(json.dumps({"native": True}))

    def generate(c, ident, category, overrides, **kwargs):
        return {"path": str(path), "prompt": overrides["scene"], "seed": 12345}

    return path, generate


def render_call(profile, generate, request, session=None):
    """One scene.run render with the guard's optional conversation hint."""
    with (
        patch.object(media, "generate", side_effect=generate),
        patch.object(scene.review, "write_metadata"),
    ):
        return scene.run(
            profile,
            {**request, **({"loopguard_session": session} if session else {})},
            render=True,
        )


def test_loopguard_blocks_an_immediate_repeat_of_the_same_scene(profile, tmp_path):
    path, generate = rendered(profile, tmp_path)
    request = dict(VALID_STRUCTURED_REQUEST)
    first = render_call(profile, generate, request)
    assert first["send"] == "MEDIA:" + str(path)
    with (
        patch.object(media, "generate") as generate_mock,
        pytest.raises(ValueError, match="Already rendered this scene"),
    ):
        render_call(profile, generate_mock, request)
    generate_mock.assert_not_called()
    # The rejection names what to do instead: deliver, don't re-render.
    record = json.loads(scene._loopguard_path(profile).read_text())
    last = record["sessions"][scene.LOOPGUARD_DEFAULT_KEY]["last"]
    with (
        patch.object(media, "generate") as generate_mock,
        pytest.raises(ValueError) as exc,
    ):
        render_call(profile, generate_mock, request)
    message = str(exc.value)
    assert str(last["seed"]) in message
    assert last["path"] in message
    assert "deliver it, or change the prompt" in message


def test_loopguard_blocks_the_incident_s_one_word_micro_edit(profile, tmp_path):
    # The incident's render #2 differed from #1 by one word in --camera
    # ('depth of field' → 'depth in field'). That is not a material change:
    # it is the same scene and must be refused like a byte-identical re-issue.
    path, generate = rendered(profile, tmp_path)
    request = dict(VALID_STRUCTURED_REQUEST)
    render_call(profile, generate, request)
    micro_edit = {
        **request,
        "camera": request["camera"].replace("soft bokeh", "soft bokeh haze"),
    }
    with (
        patch.object(media, "generate") as generate_mock,
        pytest.raises(ValueError, match="Already rendered this scene"),
    ):
        render_call(profile, generate_mock, micro_edit)
    generate_mock.assert_not_called()


def test_loopguard_allows_a_materially_changed_prompt(profile, tmp_path):
    path, generate = rendered(profile, tmp_path)
    first = dict(VALID_STRUCTURED_REQUEST)
    changed = {
        **first,
        "setting": "A snowy mountain lookout under a sky full of stars",
        "clothing": "A heavy red winter parka with a fur-lined hood",
    }
    render_call(profile, generate, first)
    second = render_call(profile, generate, changed)
    assert second["status"] == "generated"


def test_loopguard_allows_after_the_cooldown_window(profile, tmp_path):
    path, generate = rendered(profile, tmp_path)
    request = dict(VALID_STRUCTURED_REQUEST)
    render_call(profile, generate, request)
    # Rewind the recorded render past the cooldown instead of sleeping.
    record = json.loads(scene._loopguard_path(profile).read_text())
    record["sessions"][scene.LOOPGUARD_DEFAULT_KEY]["last"]["recorded_at"] = (
        json_time() - scene.LOOPGUARD_COOLDOWN_SECONDS - 5
    )
    scene._loopguard_path(profile).write_text(json.dumps(record))
    second = render_call(profile, generate, request)
    assert second["status"] == "generated"


def json_time():
    import time

    return time.time()


def test_loopguard_allows_the_retry_after_a_gate_rejection(profile, tmp_path):
    # The incident's own shape: attempt #1 is refused (here: the intimacy
    # gate inside media.generate, which raises before anything is recorded),
    # the corrected attempt #2 must render.
    path, generate = rendered(profile, tmp_path)
    request = dict(VALID_STRUCTURED_REQUEST)

    calls = []

    def gate_then_success(c, ident, category, overrides, **kwargs):
        calls.append(overrides["scene"])
        if len(calls) == 1:
            raise ValueError("An intimate render is not available yet: not eligible")
        return {"path": str(path), "prompt": overrides["scene"], "seed": 7}

    with (
        patch.object(media, "generate", side_effect=gate_then_success),
        pytest.raises(ValueError, match="not available yet"),
    ):
        render_call(profile, gate_then_success, request)
    second = render_call(profile, gate_then_success, request)
    assert second["status"] == "generated"
    assert len(calls) == 2


def test_loopguard_is_per_conversation(profile, tmp_path):
    path, generate = rendered(profile, tmp_path)
    request = dict(VALID_STRUCTURED_REQUEST)
    render_call(profile, generate, request, session="conv-one")
    # A different conversation renders the same scene freely.
    second = render_call(profile, generate, request, session="conv-two")
    assert second["status"] == "generated"
    # ...while its own conversation stays guarded.
    with (
        patch.object(media, "generate") as generate_mock,
        pytest.raises(ValueError, match="Already rendered this scene"),
    ):
        render_call(profile, generate_mock, request, session="conv-one")
    generate_mock.assert_not_called()


def test_loopguard_never_touches_capture_or_reconcile_paths(profile, tmp_path):
    # A scheduled capture (purpose capture) renders the same scene twice in a
    # row unguarded, and a reconcile delivery is never refused.
    path, generate = rendered(profile, tmp_path)
    request = {**dict(VALID_STRUCTURED_REQUEST), "purpose": "capture"}
    first = render_call(profile, generate, request)
    second = render_call(profile, generate, request)
    assert first["status"] == second["status"] == "generated"
    delivered = {
        "path": str(tmp_path / "pending.png"),
        "prompt": "the scene from the timed-out attempt",
        "purpose": "creation",
        "status": "generated",
        "reconciled": True,
    }
    (tmp_path / "pending.png").with_suffix(".json").write_text(json.dumps({}))
    with (
        patch.object(media, "reconcile_pending", return_value=delivered),
        patch.object(scene.review, "write_metadata"),
        patch.object(media, "generate") as generate_mock,
    ):
        result = scene.run(profile, {"prompt": "a new bare scene"}, render=True)
    generate_mock.assert_not_called()
    assert result["reconciled"] is True


def test_loopguard_state_bookkeeping_never_fails_a_render(profile, tmp_path):
    path, generate = rendered(profile, tmp_path)
    with (
        patch.object(scene, "file_lock", side_effect=OSError("lock busy")),
        patch.object(media, "generate", side_effect=generate),
        patch.object(scene.review, "write_metadata"),
    ):
        result = scene.run(profile, dict(VALID_STRUCTURED_REQUEST), render=True)
    assert result["status"] == "generated"


def test_loopguard_delivery_line_and_prior_render_note(profile, tmp_path):
    first_path, first_generate = rendered(profile, tmp_path, name="first.png")
    second_path, second_generate = rendered(profile, tmp_path, name="second.png")
    first = render_call(profile, first_generate, dict(VALID_STRUCTURED_REQUEST))
    assert first["delivery"] == (
        "image delivered: " + str(first_path)
        + " — put the send MEDIA line above on its own line in your reply now, "
        "then stop: one render per request, never re-render this scene"
    )
    assert "delivery_note" not in first
    second = render_call(
        profile,
        second_generate,
        {
            **VALID_STRUCTURED_REQUEST,
            "setting": "A snowy mountain lookout under a sky full of stars",
        },
    )
    assert second["delivery_note"].startswith("Earlier render(s) this conversation: ")
    assert str(first_path) in second["delivery_note"]


def test_loopguard_one_render_rule_is_consistent_across_copies():
    rule = (
        "One render per request: after ONE successful render in a turn, deliver "
        "that image in your reply and stop — never re-render the same scene; if the "
        "human wants a change, they ask again (and you change the prompt "
        "materially). A rejected call (an eligibility gate or the caption "
        "checklist) may be corrected ONCE per turn; every further render needs a "
        "new request from the human."
    )
    assert rule in routing.route(Path("/tmp"))
    skill = (
        Path(__file__).parents[1] / "contrib/conversation-images/SKILL.md.tmpl"
    ).read_text()
    assert rule in skill
    plugin_spec = importlib.util.spec_from_file_location(
        "tamanitomo_media_rule",
        ROOT
        / "contrib/conversation-images/hermes-plugin/tamanitomo-media/__init__.py",
    )
    plugin = importlib.util.module_from_spec(plugin_spec)
    plugin_spec.loader.exec_module(plugin)
    # The tool description is single-sourced off ONE_RENDER_RULE.
    assert plugin.ONE_RENDER_RULE == rule
    assert rule in plugin.IMAGE_SCHEMA["description"]


def test_plugin_wrapper_forwards_the_conversation_id_to_the_guard():
    spec = importlib.util.spec_from_file_location(
        "tamanitomo_media_loopguard",
        ROOT
        / "contrib/conversation-images/hermes-plugin/tamanitomo-media/__init__.py",
    )
    plugin = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(plugin)
    calls = []

    def fake_run_script(script, subcommand, request, timeout):
        calls.append(request)
        return json.dumps({"status": "generated", "path": "/tmp/x.png"})

    with patch.object(plugin, "_run_script", side_effect=fake_run_script):
        plugin.handle_generate_scene_image(
            dict(VALID_STRUCTURED_REQUEST),
            conversation_id="20261207_121047_1c805cf7",
            session_id="physical-segment",
        )
    assert (
        calls[0]["loopguard_session"] == "20261207_121047_1c805cf7"
    ), "conversation_id wins over the physical session id"
    with patch.object(plugin, "_run_script", side_effect=fake_run_script):
        plugin.handle_generate_scene_image(dict(VALID_STRUCTURED_REQUEST))
    assert "loopguard_session" not in calls[1]
