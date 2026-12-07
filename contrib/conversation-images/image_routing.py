#!/usr/bin/env python3
"""Profile-owned image routing at Hermes's native context/tool boundaries."""

from __future__ import annotations

import json
from pathlib import Path
import re
import shlex
import sqlite3
import subprocess
import sys

KIT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(KIT / "kit/scripts"))

import companion_platform as platform

PYTHON = platform.kit_python()
HELPER = Path(__file__).resolve().with_name("free_scene.py")


def image_command(profile):
    return platform.command([PYTHON, HELPER, "--home", profile])


END = "<!-- tamanitomo:continuity:end -->"


def route(profile):
    cmd = image_command(profile)
    return (
        "[Current conversation image route — profile preference]\n"
        "This is a conversation turn, not the scheduled image-timeline job. "
        "When the human asks for a photo or picture, you must generate it before sending your reply.\n"
        "1. Call the native `generate_scene_image` tool directly with all 8 structured scene fields (plus optional `details`, `caption`, `category`, and `intimate` when eligible). Fallback only if unavailable: call `terminal` to execute `free_scene.py generate` using `--require-structured` and all 8 structured scene fields with `timeout=660` seconds (the renderer's own deadline is 600):\n"
        f"{cmd} generate --require-structured \\\n"
        '  --camera "framing, angle, shot type, lens/depth of field" \\\n'
        '  --subjects "who is in frame and their relative placement" \\\n'
        '  --expression "facial expression, gaze direction, mood" \\\n'
        '  --pose "body posture, hand/limb placement, head/torso angle" \\\n'
        '  --action "what she / subjects are actively doing" \\\n'
        '  --clothing "exact outfit, fabrics, colors, fit, or state of dress" \\\n'
        '  --setting "location/room, background objects, time of day, atmosphere" \\\n'
        '  --lighting "light sources, direction, shadows, color warmth" \\\n'
        '  --details "optional extra nuance, textures, props, or creative touches"\n'
        '  [--caption "your own full prose caption, composed per the rules below"]\n'
        "All 8 core fields must be provided with substantive, descriptive detail (no 1-word or placeholder values). "
        "Optional `caption` — your own MOSS-native prose prompt; compose it like this: "
        "(a) plain-English prose, present tense, one paragraph of 80-250 words; "
        "(b) subject and action come before camera and lighting; "
        "(c) paste your entire permanent appearance word for word as one unbroken subject sentence; "
        "(d) never use labels ('Lighting:', 'Camera:'), (word:1.2) weights, or the words no/not/without — the helper adds the LoRA triggers as the token head and composes the negative itself; "
        "(e) the 8 structured fields are the coverage checklist: each field's wording must appear in the caption or the call is rejected with the missing-field list. "
        "Without a caption the fields assemble as before, and the full appearance anchor is always added unchanged either way. "
        "Pass --category anime whenever the human asks for an anime, manga, or 2D illustrated image (and --category portrait or omit it for realistic photos). Choose --width and --height for framing if needed. Use --intimate when the scene is romantic/sensual/erotic and eligible. "
        "The helper automatically includes your entire original appearance unchanged; do not shorten or reauthor those permanent features. "
        "Use preview instead of generate when asked for a dry run.\n"
        "2. CRITICAL: NEVER print the shell command, script path, or CLI syntax in your message text to the human. You are a real person; outputting code/terminal commands breaks character and is strictly forbidden.\n"
        "3. Once the terminal tool executes and returns with `send: MEDIA:...`, reply to the human conversationally and include the returned `MEDIA:<path>` line on its own line in your reply so Telegram delivers the photo.\n"
        "4. One render per request: after ONE successful render in a turn, deliver that image in your reply and stop — never re-render the same scene; if the human wants a change, they ask again (and you change the prompt materially). A rejected call (an eligibility gate or the caption checklist) may be corrected ONCE per turn; every further render needs a new request from the human."
    )


def _extract_message_text(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts = []
        for item in value:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict) and item.get("type") in {"text", "input_text"}:
                txt = item.get("text")
                if isinstance(txt, str):
                    parts.append(txt)
        return "\n".join(parts)
    return ""


def video_declined(text):
    if not isinstance(text, str):
        return False
    text = text.replace("’", "'").replace("‘", "'")
    return bool(
        re.search(
            r"\b(?:don't|do not|not|never|cannot|can't|shouldn't|wouldn't|avoid|stop)\b.{0,100}\b(?:mak(?:e|ing)|creat(?:e|ing)|generat(?:e|ing)|animat(?:e|ing)|turn(?:ing)?|convert(?:ing)?|send(?:ing)?|show(?:ing)?)\b.{0,80}\b(?:videos?|clips?|animations?|moving pictures?|(?:this|that|the)\s+(?:photo|picture|image))\b|"
            r"\bno\s+(?:videos?|clips?|animations?|moving pictures?)\b",
            text,
            re.I | re.S,
        )
    )


def video_requested(text):
    if not isinstance(text, str) or video_declined(text):
        return False
    if re.search(
        r"\b(?:how|why|whether)\b.{0,100}\b(?:mak(?:e|ing)|creat(?:e|ing)|generat(?:e|ing)|animat(?:e|ing))\b.{0,80}\b(?:videos?|clips?|animations?|(?:this|that|the)\s+(?:photo|picture|image))\b|"
        r"\b(?:ask|wonder|know)\s+if\b.{0,100}\b(?:mak(?:e|ing)|creat(?:e|ing)|generat(?:e|ing)|animat(?:e|ing))\b.{0,80}\b(?:videos?|clips?|animations?)\b|"
        r"\b(?:what|which)\b.{0,80}\b(?:should|would|could|can|do|does|did)\b.{0,80}\b(?:use|need|mak(?:e|ing)|creat(?:e|ing)|generat(?:e|ing)|animat(?:e|ing))\b.{0,80}\b(?:videos?|clips?|animations?|moving pictures?)\b",
        text,
        re.I | re.S,
    ):
        return False
    return bool(
        re.search(
            r"\b(?:mak(?:e|ing)|creat(?:e|ing)|generat(?:e|ing)|animat(?:e|ing)|render(?:ing)?|record(?:ing)?|turn(?:ing)?|convert(?:ing)?)\b.{0,80}\b(?:videos?|clips?|animations?|moving pictures?)\b|"
            r"\b(?:animat(?:e|ing)|mak(?:e|ing)|creat(?:e|ing)|generat(?:e|ing))\b.{0,80}\b(?:this|that|the)\s+(?:photo|picture|image)\b|"
            r"\b(?:send(?:ing)?|show(?:ing)?)\b.{0,40}\b(?:me\s+)?(?:a|an|another)\s+(?:short\s+)?(?:videos?|clips?|animations?)\b|"
            r"\bcompanion_video(?:\.py)?\b|"
            r"\bvideo\s+generation\b",
            text,
            re.I | re.S,
        )
    )


def video_route(profile):
    helper = Path(__file__).resolve().with_name("companion_video.py")
    cmd = platform.command([PYTHON, helper, "--home", profile])
    return (
        "[Current conversation video route — explicit video request only]\n"
        "The human explicitly asked for a video, clip or animation. Make the source still with the saved MOSS image workflow, then animate that exact returned still with the installed MiniMax H3 I2V route. "
        "Call the native `generate_scene_video` tool directly with all eight substantive still-scene fields and a concise `motion` prompt (or `still` + `motion` to animate an existing still). Fallback only if unavailable: call `terminal` once with `companion_video.py generate`, all eight substantive still-scene fields, and a concise `--motion` prompt, with the tool call's `timeout` argument to 600 seconds.\n"
        f'{cmd} generate --camera "framing, angle, shot type, lens/depth of field" --subjects "who is in frame and their relative placement" --expression "facial expression, gaze direction, mood" --pose "body posture and limb placement" --action "what the subjects are doing in the still" --clothing "exact outfit and appearance" --setting "location, background, time and atmosphere" --lighting "light sources, direction, shadows and color" --motion "specific subject motion, camera movement, timing and ending"\n'
        "Optionally pass `--still <path>` with `--motion` to animate an existing still image directly instead of generating a new MOSS still. "
        "H3 renders its 124-frame grid at 24 fps (about 5.17 seconds); the script trims the result to a nominal 5.00 seconds and only returns it if ffprobe measures 4.95–5.05 seconds. This route is for non-intimate clips only until video eligibility/review is implemented.\n"
        "Never print the command or invent a MEDIA path. Wait for successful tool output; then reply naturally and include only its returned `MEDIA:<path>` on a separate line. A preflight or error is not a generated video."
    )


def scope(payload, profile=None):
    profile = Path(profile) if profile is not None else platform.default_home()
    extra = payload.get("extra") or {}
    source = extra.get("platform", "") if isinstance(extra, dict) else ""
    if source == "cron":
        return "cron"
    if source in {"telegram", "discord", "cli", "local", "api", "api_server", "web"}:
        return "conversation"
    session_id = payload.get("session_id") or ""
    if not session_id:
        return None
    try:
        with sqlite3.connect(
            (profile / "state.db").resolve().as_uri() + "?mode=ro",
            uri=True,
            timeout=0.1,
        ) as db:
            row = db.execute(
                "SELECT source FROM sessions WHERE id=?", (session_id,)
            ).fetchone()
        if row:
            if row[0] == "cron":
                return "cron"
            if row[0] in {
                "telegram",
                "discord",
                "cli",
                "local",
                "api",
                "api_server",
                "tool",
            }:
                return "conversation"
    except (sqlite3.Error, OSError):
        pass
    return None


def adapt_context(context, mode, profile=None, user_message=None):
    profile = Path(profile) if profile is not None else platform.default_home()
    if mode != "conversation":
        return context
    start = context.find("To take a photo: ")
    if start >= 0:
        # Only replace the native instruction, keeping the adjacent eligibility
        # standing and actual-presence snapshot intact on the same output line.
        for ending in ("you did not change.", "resend an old one."):
            stop = context.find(ending, start, start + 6000)
            if stop >= 0:
                context = (
                    context[:start]
                    + "Conversation image instructions follow below."
                    + context[stop + len(ending) :]
                )
                break
    full_rule = (
        "What you can do, send or show is what is real for you now: where you are, "
        "what you have on, what you are doing. Asked for anything else, answer as yourself "
        "(yes but later, not now, or no), and meet the impossible the way a person would."
    )
    context = context.replace(
        full_rule,
        "Your recorded day describes your actual activities. Conversation images may depict "
        "imagined settings and temporary pictured actions; this does not change the day or "
        "create facts about the human. The current conversation image route is below.",
    )
    context = context.replace(
        "What you can send or show is what is real for you now.",
        "Recorded-day photos follow presence; conversation images may depict an imagined scene.",
    )
    chosen_route = (
        video_route(profile) if video_requested(user_message) else route(profile)
    )
    if END in context:
        return context.replace(END, chosen_route + "\n" + END, 1)
    return context + "\n\n" + chosen_route


def legacy_generation(payload):
    tool = payload.get("tool_name", "")
    if tool not in {"terminal", "execute_code"}:
        return False
    args = payload.get("tool_input") or {}
    if not isinstance(args, dict):
        return False
    code = args.get("command" if tool == "terminal" else "code", "")
    if not isinstance(code, str) or "companion_portrait.py" not in code:
        return False
    if tool == "terminal":
        try:
            words = shlex.split(code)
        except ValueError:
            return False
        for index, word in enumerate(words):
            if Path(word).name == "companion_portrait.py":
                return any(
                    word in {"generate", "prompt"} for word in words[index + 1 :]
                )
        return False
    return bool(re.search(r"\b(generate|prompt)\b", code))


def guard(payload, profile=None):
    profile = Path(profile) if profile is not None else platform.default_home()
    if not legacy_generation(payload) or scope(payload, profile) != "conversation":
        return {}
    return {
        "action": "block",
        "message": (
            "This is a conversation image, so the recorded-photo generator is the wrong route. "
            "Do not retry it or wrap it in execute_code. Author the scene in your own words and "
            "run directly with terminal: "
            + image_command(profile)
            + " generate --require-structured with all 8 structured scene fields "
            "(--camera, --subjects, --expression, --pose, --action, --clothing, --setting, --lighting), "
            "optionally with --caption in your own prose style; "
            "a bare --prompt is preview-only. For a dry run use preview. The helper adds the "
            "companion's full original appearance unchanged. Keep existing eligibility, review "
            "and delivery rules."
        ),
    }


def main():
    profile = platform.default_home()
    try:
        payload = json.load(sys.stdin)
    except (ValueError, TypeError):
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    event = payload.get("hook_event_name", "")
    if event == "pre_tool_call":
        print(json.dumps(guard(payload)))
        return
    if event != "pre_llm_call":
        print("{}")
        return
    run = subprocess.run(
        [
            str(PYTHON),
            str(KIT / "kit/scripts/companion_context.py"),
            "--home",
            str(profile),
        ],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        timeout=12,
    )
    if run.returncode:
        sys.stderr.write(run.stderr)
        raise RuntimeError("The native continuity hook failed")
    result = json.loads(run.stdout)
    if isinstance(result, dict) and isinstance(result.get("context"), str):
        extra = payload.get("extra") or {}
        user_message = _extract_message_text(extra.get("user_message", "")) if isinstance(extra, dict) else ""
        result["context"] = adapt_context(
            result["context"], scope(payload, profile), profile, user_message
        )
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
