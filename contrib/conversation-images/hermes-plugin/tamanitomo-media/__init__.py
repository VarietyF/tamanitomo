"""Native Hermes tools for Tamanitomo structured scene image and video generation."""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import tempfile
from typing import Any

KIT_DIR = Path("/home/martin/projects/tamanitomo")
KIT_PYTHON = KIT_DIR / ".venv/bin/python"
FREE_SCENE = KIT_DIR / "contrib/conversation-images/free_scene.py"
COMPANION_VIDEO = KIT_DIR / "contrib/conversation-images/companion_video.py"
DEFAULT_HOME = Path("/home/martin/.hermes/profiles/nell")

# companion_media's internal ComfyUI render deadline is 600s
# (media.image_timeout(c, comfyui=True)). The tool must wait longer than the
# renderer it spawned, or a queued render outlives the call and the completed
# image is stranded in ComfyUI's history. 660s = deadline + 60s margin for
# compile, submit and image download. COMPANION_IMAGE_TIMEOUT, when set,
# raises both ceilings together (mirrored here with the same margin).
IMAGE_TOOL_TIMEOUT = 660
IMAGE_TOOL_TIMEOUT_MARGIN = 60

# The one-render-per-request rule, kept byte-identical in all three instruction
# surfaces (this tool description, image_routing.py's conversation route and
# SKILL.md.tmpl) so no surface teaches a different discipline.
ONE_RENDER_RULE = (
    "One render per request: after ONE successful render in a turn, deliver "
    "that image in your reply and stop — never re-render the same scene; if the "
    "human wants a change, they ask again (and you change the prompt "
    "materially). A rejected call (an eligibility gate or the caption "
    "checklist) may be corrected ONCE per turn; every further render needs a "
    "new request from the human."
)


def _configured_image_timeout() -> int:
    """The companion's own render ceiling (companion.json image_timeout_seconds)."""
    try:
        config = json.loads(
            (_resolve_home() / "companion.json").read_text(encoding="utf-8")
        )
        value = int(config.get("image_timeout_seconds") or 0)
    except Exception:
        return 0
    return value if value > 0 else 0


def _image_tool_timeout() -> int:
    try:
        env = int(os.environ.get("COMPANION_IMAGE_TIMEOUT", "").strip())
    except ValueError:
        env = 0
    # Guard against the timeout relationship inverting again: without the env
    # var, a companion-config render ceiling (allowed up to 7200) would drive
    # media.image_timeout past this fixed tool ceiling, so the tool could die
    # before the renderer it spawned. The tool therefore waits at least as
    # long as whichever ceiling the renderer will use, plus this margin.
    config = _configured_image_timeout()
    return max(
        IMAGE_TOOL_TIMEOUT,
        env + IMAGE_TOOL_TIMEOUT_MARGIN,
        config + IMAGE_TOOL_TIMEOUT_MARGIN,
    )


def _resolve_home() -> Path:
    try:
        from hermes_constants import get_hermes_home

        home = get_hermes_home()
        if home:
            return Path(home)
    except Exception:
        pass
    return DEFAULT_HOME


def _loopguard_session_hint(kwargs: dict[str, Any]) -> str | None:
    """The conversation this tool call belongs to, for free_scene's repeat guard.

    Hermes hands plugin handlers the ``conversation_id`` (stable across
    compression rotation and shared with delegated children) alongside
    ``session_id``; the helper keys its per-session repeat-render guard on
    whichever it can see, so two conversations never block each other.
    """
    for name in ("conversation_id", "session_id"):
        value = (kwargs or {}).get(name)
        if isinstance(value, str):
            token = value.strip()
            if token and len(token) <= 128:
                return token
    return None


def _run_script(script: Path, subcommand: str, request: dict[str, Any], timeout: int) -> str:
    home = _resolve_home()
    fd, tmp_name = tempfile.mkstemp(prefix="tamanitomo-media-", suffix=".json")
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(request, handle, ensure_ascii=False)
        clean_env = {
            k: v for k, v in os.environ.items() if k not in ("PYTHONPATH", "VIRTUAL_ENV")
        }
        proc = subprocess.run(
            [
                str(KIT_PYTHON),
                str(script),
                "--home",
                str(home),
                subcommand,
                "--request",
                str(tmp_path),
            ],
            capture_output=True,
            text=True,
            timeout=timeout,
            env=clean_env,
        )
        stdout = (proc.stdout or "").strip()
        stderr = (proc.stderr or "").strip()
        if proc.returncode == 0 and stdout:
            return stdout
        # free_scene exits 1 with {"status": "failed", "error": "..."} on
        # stdout (a rejected render, a validation failure). Surface its own
        # message directly instead of double-encoding the JSON blob — the
        # loop guard's rejection text is the instruction, not an incident.
        error = stderr or stdout or f"{script.name} exited with code {proc.returncode}"
        try:
            parsed = json.loads(stdout)
            if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
                error = parsed["error"]
        except (ValueError, TypeError):
            pass
        return json.dumps(
            {
                "status": "error",
                "exit_code": proc.returncode,
                "error": error,
            },
            ensure_ascii=False,
        )
    except subprocess.TimeoutExpired:
        return json.dumps(
            {
                "status": "error",
                "error": f"{script.name} timed out after {timeout}s",
            },
            ensure_ascii=False,
        )
    finally:
        tmp_path.unlink(missing_ok=True)


IMAGE_SCHEMA: dict[str, Any] = {
    "name": "generate_scene_image",
    "description": (
        "Generate a conversation scene image (photo or anime) using Nell's saved ComfyUI MOSS "
        "workflow with permanent appearance preserved automatically. Clothing defaults to "
        "today's outfit automatically: leave `clothing` out and her recorded state dresses the "
        "scene (the result marks it auto-injected); say it explicitly with `clothing` when the "
        "scene dresses her differently, or set `outfit` to 'none' when she decides to wear "
        "nothing. An undressed or partially dressed scene (outfit 'none', or clothing wording "
        "like nude, topless, missing her top, not wearing her dress, in her birthday suit, "
        "wearing only his shirt) requires `intimate: true` "
        "— the same eligibility gate as every render, hard-failing with the reason when it does "
        "not allow it. Phrase undressed captions positively ('completely nude', 'wearing nothing "
        "but her lace panties'), never 'no top'. Optionally pass `caption`: "
        "your own MOSS-native prose prompt — plain present-tense English (one paragraph, 80-250 "
        "words), subject and action before camera and lighting, your entire permanent appearance "
        "pasted verbatim as one unbroken subject sentence, no labels ('Lighting:', 'Camera:'), no "
        "(word:1.2) weights, never the words no/not/without (the helper adds the LoRA triggers as "
        "the token head and composes the negative itself). The 8 structured fields are then the "
        "coverage checklist: each field's wording must appear in the caption or the call is "
        "rejected with the missing-field list — the auto-injected clothing wording counts like "
        "any field, so name today's outfit (or her undressed state) in the caption. The caption "
        "is never edited, it stands or the call fails. Without a caption the fields assemble as "
        "before. Returns JSON including `send: MEDIA:<path>` and an `image delivered: <path>` "
        "line; include that `MEDIA:<path>` on its own line in the reply. " + ONE_RENDER_RULE
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "camera": {"type": "string", "description": "Framing, angle, shot type, lens/depth of field."},
            "subjects": {"type": "string", "description": "Who is in frame and their relative placement."},
            "expression": {"type": "string", "description": "Facial expression, gaze direction, mood."},
            "pose": {"type": "string", "description": "Body posture, hand/limb placement, head/torso angle."},
            "action": {"type": "string", "description": "What the subject(s) are actively doing."},
            "clothing": {"type": "string", "description": "Optional. Exact outfit, fabrics, colors, fit, or state of dress. Leave out to dress her in today's outfit automatically."},
            "outfit": {
                "type": "string",
                "enum": ["auto", "day", "active", "sleep", "underwear", "none"],
                "description": "Optional wardrobe source for clothing: auto (default) uses today's outfit when clothing is omitted; day/active/sleep/underwear pick that category from her recorded outfit; none renders her undressed (requires intimate). An explicit clothing always wins verbatim.",
            },
            "setting": {"type": "string", "description": "Location/room, background objects, time of day, atmosphere."},
            "lighting": {"type": "string", "description": "Light sources, direction, shadows, color warmth."},
            "details": {"type": "string", "description": "Optional extra nuance, textures, props, or creative touches."},
            "caption": {
                "type": "string",
                "description": (
                    "Optional MOSS-native prose caption authored in full by you; it stands "
                    "verbatim or the call fails. The 8 structured fields remain required and "
                    "act as its coverage checklist."
                ),
            },
            "category": {
                "type": "string",
                "enum": ["portrait", "anime", "realistic", "landscape", "other"],
                "description": "Use 'anime' for anime/manga/2D illustrated requests; 'portrait' or omit for realistic photos.",
            },
            "preset": {"type": "string", "description": "Optional saved preset ID (e.g. 'moss-miaomiao')."},
            "intimate": {"type": "boolean", "description": "Set true only for eligible romantic/sensual/erotic scenes."},
            "width": {"type": "integer", "description": "Optional width (multiple of 64, 512..2048)."},
            "height": {"type": "integer", "description": "Optional height (multiple of 64, 512..2048)."},
            "seed": {"type": "integer", "description": "Optional seed (-1 for random)."},
            "preview": {"type": "boolean", "description": "If true, dry-run without rendering. Default false."},
        },
        "required": [
            "camera",
            "subjects",
            "expression",
            "pose",
            "action",
            "setting",
            "lighting",
        ],
        "additionalProperties": False,
    },
}

VIDEO_SCHEMA: dict[str, Any] = {
    "name": "generate_scene_video",
    "description": (
        "Generate a 5-second non-intimate video clip via the two-stage MOSS still + MiniMax H3 "
        "I2V ComfyUI workflow (or animate an existing still image when `still` is provided). "
        "Returns JSON including `send: MEDIA:<path>`; include only that returned `MEDIA:<path>` "
        "on its own line in the reply."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "motion": {
                "type": "string",
                "description": "Specific subject movement, camera movement, timing, and ending.",
            },
            "camera": {"type": "string", "description": "Framing, angle, shot type, lens/depth of field."},
            "subjects": {"type": "string", "description": "Who is in frame and their relative placement."},
            "expression": {"type": "string", "description": "Facial expression, gaze direction, mood."},
            "pose": {"type": "string", "description": "Body posture, hand/limb placement, head/torso angle."},
            "action": {"type": "string", "description": "What the subject(s) are doing in the still."},
            "clothing": {"type": "string", "description": "Exact outfit, fabrics, colors, fit."},
            "setting": {"type": "string", "description": "Location/room, background objects, time of day, atmosphere."},
            "lighting": {"type": "string", "description": "Light sources, direction, shadows, color warmth."},
            "details": {"type": "string", "description": "Optional extra nuance, textures, props."},
            "still": {
                "type": "string",
                "description": "Optional absolute path to an existing local still image to animate directly.",
            },
            "seed": {"type": "integer", "description": "Optional seed (-1 for random)."},
            "width": {"type": "integer", "description": "Optional still width."},
            "height": {"type": "integer", "description": "Optional still height."},
            "preview": {"type": "boolean", "description": "If true, dry-run without rendering. Default false."},
        },
        "required": ["motion"],
        "additionalProperties": False,
    },
}


_DROPPED_IMAGE_RESULT_KEYS = frozenset(
    {"prompt", "prompts", "authored_prompt", "structured_fields"}
)


def _trim_image_tool_result(raw_stdout: str) -> str:
    """Drop redundant prompt blobs from the LLM-facing generate_scene_image JSON.

    Full prompt provenance remains persisted in the on-disk `.json` and
    `.png.companion.json` sidecar files written by `free_scene.py`.
    """
    try:
        payload = json.loads(raw_stdout)
    except Exception:
        return raw_stdout
    if not isinstance(payload, dict):
        return raw_stdout
    trimmed = {
        k: v for k, v in payload.items() if k not in _DROPPED_IMAGE_RESULT_KEYS
    }
    return json.dumps(trimmed, ensure_ascii=False, separators=(",", ":"))


def handle_generate_scene_image(args: dict[str, Any], **_kw) -> str:
    if not isinstance(args, dict):
        return json.dumps({"status": "error", "error": "Tool arguments must be a JSON object"})
    preview = bool(args.get("preview", False))
    request = {k: v for k, v in args.items() if k != "preview" and v is not None}
    request["require_structured"] = True
    hint = _loopguard_session_hint(_kw)
    if hint:
        request["loopguard_session"] = hint
    raw = _run_script(
        FREE_SCENE, "preview" if preview else "generate", request, timeout=_image_tool_timeout()
    )
    return raw if preview else _trim_image_tool_result(raw)


def handle_generate_scene_video(args: dict[str, Any], **_kw) -> str:
    if not isinstance(args, dict):
        return json.dumps({"status": "error", "error": "Tool arguments must be a JSON object"})
    preview = bool(args.get("preview", False))
    request = {k: v for k, v in args.items() if k != "preview" and v is not None}
    return _run_script(COMPANION_VIDEO, "preview" if preview else "generate", request, timeout=600)


def register(ctx) -> None:
    ctx.register_tool(
        name="generate_scene_image",
        toolset="tamanitomo_media",
        schema=IMAGE_SCHEMA,
        handler=handle_generate_scene_image,
        description=IMAGE_SCHEMA["description"],
        emoji="🖼️",
    )
    ctx.register_tool(
        name="generate_scene_video",
        toolset="tamanitomo_media",
        schema=VIDEO_SCHEMA,
        handler=handle_generate_scene_video,
        description=VIDEO_SCHEMA["description"],
        emoji="🎬",
    )
