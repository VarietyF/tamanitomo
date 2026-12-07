#!/usr/bin/env python3
"""Profile-owned free-prompt scenes using Tamanitomo's existing image renderer."""

from __future__ import annotations

import os
import sys
from pathlib import Path

# If executed under a foreign python (like Hermes python3.14 runner), re-exec using project venv
_VENV_PY = Path(__file__).resolve().parents[2] / ".venv/bin/python"
if _VENV_PY.is_file() and sys.executable != str(_VENV_PY):
    _clean_env = {
        k: v for k, v in os.environ.items() if k not in ("PYTHONPATH", "VIRTUAL_ENV")
    }
    _clean_env["PATH"] = f"{_VENV_PY.parent}:{_clean_env.get('PATH', '')}"
    os.execve(str(_VENV_PY), [str(_VENV_PY)] + sys.argv, _clean_env)

# Scrub foreign PYTHONPATH/VIRTUAL_ENV and foreign site-packages from sys.path
os.environ.pop("PYTHONPATH", None)
os.environ.pop("VIRTUAL_ENV", None)
_current_py = f"python{sys.version_info.major}.{sys.version_info.minor}"
sys.path = [p for p in sys.path if not ("site-packages" in p and _current_py not in p)]

import argparse
import copy
import difflib
import hashlib
import json
import re
import time

KIT = Path(__file__).resolve().parents[2] / "kit/scripts"
sys.path.insert(0, str(KIT))

import companion_config as cc
import companion_media as media
import companion_platform as platform
import comfy_canonical
import companion_media_review as review
import companion_portrait as portrait
from companion_platform import atomic_write, file_lock

STRUCTURED_FIELDS = (
    "subjects",
    "setting",
    "clothing",
    "action",
    "pose",
    "expression",
    "camera",
    "lighting",
)
OPTIONAL_FIELDS = ("details",)

FIELD_DESCRIPTIONS = {
    "subjects": "who is in frame and their relative placement",
    "setting": "location/room, background objects, time of day, atmosphere",
    "clothing": "exact outfit, fabrics, colors, fit, or state of dress",
    "action": "what she / subjects are actively doing",
    "pose": "body posture, hand/limb placement, head/torso angle",
    "expression": "facial expression, gaze direction, mood",
    "camera": "framing, shot type, angle, lens/POV/mirror/depth of field",
    "lighting": "light sources, direction, shadows, color warmth",
}

PLACEHOLDER_VALUES = {
    "none",
    "n/a",
    "na",
    "null",
    "nil",
    "-",
    "--",
    "?",
    "undefined",
    "nothing",
    "default",
    "same",
    "placeholder",
    "tbd",
    "unknown",
    "empty",
    "as usual",
    "normal",
}

# ---------------------------------------------------------------------------
# Wardrobe (today's outfit) auto-injection. Clothing defaults to whatever
# Nell's latest scene record says she is wearing — the same recorded state
# every other injected context reads — and an explicit --clothing always
# wins verbatim. --outfit picks a wardrobe category or 'none' (undressed).
# ---------------------------------------------------------------------------

OUTFIT_CHOICES = ("auto", "day", "active", "sleep", "underwear", "none")
# The wardrobe categories an --outfit pick may name (wardrobe.json's
# categories; 'outerwear' and 'footwear' are layers, not standalone outfits).
OUTFIT_WARDROBE_CATEGORIES = ("day", "active", "sleep", "underwear")

# Whole-field clothing values that read as a state of undress rather than as
# an outfit ("--clothing none" means she wears nothing, "as usual" means
# today's outfit). Anything else placeholder-like auto-resolves to today's
# outfit.
UNDRESSED_CLOTHING_VALUES = ("none", "nothing", "nude", "naked", "undressed")
# The fixed clothing text for an undressed scene: positive phrasing that
# survives the caption style rules (never no/not/without) and gives the
# coverage checklist something concrete to match.
UNDRESSED_CLOTHING_TEXT = "completely nude"

# Clothing descriptions that denote an undressed or partially dressed state.
# The detector only ever TIGHTENS gating — a scene it flags requires the
# intimate gate — it never approves anything and never edits text. It is
# deliberately phrase-based, not a bare garment list: 'panties', 'bra' and
# 'lingerie' appear in every everyday outfit as base layers, so those words
# alone never trigger; only undressed/partial constructions do ('in her
# underwear', 'panties only', 'wearing nothing but a smile' — an idiom that
# still describes a nude state, so it triggers, and that is decided here
# once and documented). 'sheer'/'see-through' are left out on purpose:
# revealing-but-dressed is the modesty-negative bucket's job, not the
# intimate gate's. The 'bathing suit' / 'towel' exceptions keep those words'
# everyday meanings.
_UNDRESSED_TEXT_PATTERNS = (
    # nude, nudes, nudity — 'fully nude', 'nude except her jewelry'. Not the
    # COLOR sense: 'a bra in a warm natural nude shade' is garment wording,
    # so a shade/tone/colour word right after marks it innocent.
    r"\bnud(?:e|es|ity)\b(?!(?:\s*[-\u2013\u2014]\s*|\s+)(?:shades?|tones?|toned|colou?rs?|lipstick|pink|beige)\b)",
    r"\bnaked\b",
    r"\bundressed\b",
    r"\bunclothed\b",
    r"\btopless\b",
    r"\bbottomless\b",
    r"\bshirtless\b",
    r"\bhalf[- ]?(?:naked|dressed|undressed)\b",
    r"\bpartially? (?:nude|naked|undressed|dressed)\b",
    r"\bno (?:top|bottom|bottoms|bra|panties|underwear|clothes|clothing|shirt|pants|skirt|dress)\b",
    r"\bmissing (?:her |his |the |my )?(?:top|bottom|bottoms|bra|panties|underwear|shirt|pants|skirt|dress)\b",
    r"\bwithout (?:her |his |the |my |any )?(?:top|bottom|bottoms|bra|panties|underwear|clothes|clothing)\b",
    r"\bwearing nothing\b",  # 'wearing nothing but a smile'
    r"\b(?:in|dressed in|left in) nothing but\b",
    # 'wearing only a t-shirt' is a top without bottoms; to describe a full
    # outfit with emphasis, drop the 'only/just'.
    r"\bwearing (?:only|just)\b",
    r"\b(?:in|dressed in|left in) (?:only|just)\b",
    r"\b(?:underwear|panties|bra|lingerie|stockings) only\b",
    r"\bin (?:just |only )?her (?:underwear|bra|panties|lingerie|stockings)\b",
    # Natural 'not wearing …' negations, same garment list as the 'no …'
    # rule: 'not wearing her top' says exactly what 'no top' says, and
    # 'not wearing anything (but …)' is the everyday phrasing of nudity.
    # Any other object stays innocent — 'not wearing her jacket', 'not
    # wearing her fuzzy socks', 'not wearing makeup' are not states of
    # undress — so, as everywhere above, the garment word list (never a
    # bare 'not wearing') is what keeps these patterns honest.
    r"\bnot wearing (?:her |his |the |my |any |a |an )?(?:top|bottom|bottoms|bra|panties|underwear|clothes|clothing|shirt|pants|skirt|dress)\b",
    r"\bnot wearing anything\b",
    # Fixed idiom for the same state: 'in her birthday suit'.
    r"\bbirthday suit\b",
    r"\btowel\b(?!\s*(?:suit|costume|top|bottoms|trunks|rack|bar))",
    r"\bbathing\b(?!\s*(?:suit|costume|top|bottoms|trunks))",
)
_UNDRESSED_TEXT_RES = tuple(
    re.compile(pattern, re.IGNORECASE) for pattern in _UNDRESSED_TEXT_PATTERNS
)


def clothing_is_undressed(text):
    """Whether a clothing description denotes an undressed/partially dressed state.

    Used on explicit --clothing text only; recorded outfits are decided from
    their structure by `companion_presence.undress`, never from prose. When
    this returns True the scene is treated as undressed: it then requires
    --intimate, and the render is built only if the same intimate eligibility
    gate as every other render allows it.
    """
    value = str(text or "")
    return any(rx.search(value) for rx in _UNDRESSED_TEXT_RES)


# ---------------------------------------------------------------------------
# Caption mode (MOSS-native prose): optional `caption` field on structured
# scenes. The 8 structured fields stay required and become a coverage
# checklist over the caption; the caption itself is Nell's own prose prompt
# in the MOSS-Image native style (research card:
# homelab/cache/reports/moss-prompt-style-research-2026-12-07.md).
# The caption is never edited by code: it stands verbatim or the call fails
# with the reason.
# ---------------------------------------------------------------------------

# Comfortable target band. Inside: silent. Outside the soft band but inside
# the hard bounds: allowed with a warning returned in the result.
CAPTION_SOFT_WORD_RANGE = (80, 250)
# Hard reject bounds; configurable here at the top of the file.
CAPTION_HARD_WORD_RANGE = (60, 300)

# (word:1.2) and ((word)) weighting is ignored by the MOSS Qwen3.5 encoder,
# so it must not be in a prose caption. The unclosed form — '(soft:' with no
# closing paren — reaches the encoder just the same, so it is rejected too:
# the lookahead demands a colon with no ')' between it and the end, so a
# closed weight '(word:1.2)' matches only the first pattern, and a closed
# non-weight parenthetical '(a quiet smile)' matches neither.
_CAPTION_WEIGHT_SYNTAX_RE = re.compile(r"\([^()]*:[^()]*\)")
_CAPTION_UNCLOSED_WEIGHT_RE = re.compile(r"\((?=[^)]*:[^)]*$)[^()]*:")

# Label headers such as 'Lighting:' are tag-bag grammar, not prose grammar.
_CAPTION_LABEL_HEADERS = (
    "camera",
    "clothing",
    "details",
    "expression",
    "framing",
    "identity",
    "lighting",
    "mood",
    "negative",
    "palette",
    "pose",
    "prompt",
    "quality",
    "scene",
    "setting",
    "style",
    "subjects",
    "wardrobe",
)
_CAPTION_LABEL_HEADER_RE = re.compile(
    r"(?i)\b(" + "|".join(_CAPTION_LABEL_HEADERS) + r")\s*:"
)

# The positive caption describes only what is in the picture; negations
# belong in the negative prompt, which the helper composes itself.
_CAPTION_NEGATION_RE = re.compile(r"\b(no|not|without)\b", re.I)

# Negative terms added to the render in caption mode only: the official
# MOSS-Image minimal negative plus the community anatomy/mode terms from the
# style card. Added on top of the SAFETY_FLOOR additive behavior and the
# preset's own negatives; deduped against both (stemmed, so plural variants
# like 'jpeg artifacts' vs 'jpeg artifact' do not double up).
CAPTION_OFFICIAL_NEGATIVE = (
    "nsfw",
    "worst quality",
    "bad anatomy",
    "watermark",
    "jpeg artifact",
)
CAPTION_COMMUNITY_NEGATIVE = (
    "lowres",
    "blurry",
    "text",
    "logo",
    "signature",
    "artist name",
    "deformed hands",
    "extra fingers",
    "fused fingers",
    "missing fingers",
    "malformed anatomy",
    "extra limbs",
    "extra arms",
    "backwards hand",
    "extra hands",
    "plastic skin",
    "3d render",
    "photorealistic",
    "real person",
)


def _caption_words(text):
    return str(text or "").split()


def _normalize_loose(text):
    """Case/punctuation/whitespace-insensitive form for the coverage checklist."""
    return re.sub(r"[^a-z0-9]+", " ", str(text or "").lower()).strip()


def _normalize_ws(text):
    """Whitespace-normalized form for the verbatim appearance-anchor check."""
    return re.sub(r"\s+", " ", str(text or "")).strip()


def _negative_stem(term):
    """A negative term reduced for dedupe, folding trivial plural variants."""
    bare = media.bare_term(term)
    if len(bare) > 3 and bare.endswith("s"):
        return bare[:-1]
    return bare


def caption_trigger_head(preset):
    """The LoRA trigger tokens only, as the prompt's token head.

    Style/character LoRAs fire on their trigger token appearing in the
    positive prompt; the rest of the quality-tag stack adds nothing to a
    prose caption, so only the tokens are kept. Nothing is hardcoded: the
    triggers are read from the same preset quality prefix the fallback
    assembly would have prepended.
    """
    quality = str((preset or {}).get("parts", {}).get("quality", "") or "")
    triggers = []
    for token in re.findall(r"@\w+", quality):
        if token not in triggers:
            triggers.append(token)
    if not triggers:
        return ""
    return ", ".join(triggers) + ", "


def extend_caption_negative(draft):
    """Add the caption-mode official/community negatives to the draft preset.

    The SAFETY_FLOOR stays additive in `media.compile`; this only extends the
    preset-level negative buckets. Terms in the modesty bucket go to
    `modesty_negative`, so an eligible intimate render can still set the
    modesty negatives aside instead of gaining a new always-on block.
    """
    existing = {}
    for bucket in ("negative", "modesty_negative"):
        terms = media.split_terms(str(draft.get(bucket) or ""))
        existing[bucket] = {_negative_stem(t) for t in terms}
    always, modesty = [], []
    for term in CAPTION_OFFICIAL_NEGATIVE + CAPTION_COMMUNITY_NEGATIVE:
        stem = _negative_stem(term)
        if stem in existing["negative"] or stem in existing["modesty_negative"]:
            continue
        if media.bare_term(term) in media.MODESTY_TERMS:
            existing["modesty_negative"].add(stem)
            modesty.append(term)
        else:
            existing["negative"].add(stem)
            always.append(term)
    for bucket, additions in (("negative", always), ("modesty_negative", modesty)):
        if not additions:
            continue
        current = str(draft.get(bucket) or "").strip().rstrip(",")
        draft[bucket] = (current + ", " if current else "") + ", ".join(additions)
    return draft


def caption_style_review(c, caption):
    """Review a prose caption against the MOSS-native style rules.

    Returns (errors, warnings). Errors are hard failures; warnings are
    advisory (word count outside the soft band but inside the hard bounds).
    The caption is never rewritten here.
    """
    errors, warnings = [], []
    if not isinstance(caption, str) or not caption.strip():
        return ["caption must be a non-empty prose caption"], warnings
    caption = caption.strip()

    identity = portrait.identity_block(c)
    if not identity.strip():
        raise ValueError(
            "The full appearance description is unavailable; no image was submitted"
        )
    if _normalize_ws(identity) not in _normalize_ws(caption):
        errors.append(
            "appearance anchor: the full permanent appearance must be pasted "
            "VERBATIM into the caption as one unbroken subject sentence "
            "(whitespace differences tolerated, wording not)"
        )
    weight_hits = list(
        dict.fromkeys(
            _CAPTION_WEIGHT_SYNTAX_RE.findall(caption)
            + _CAPTION_UNCLOSED_WEIGHT_RE.findall(caption)
        )
    )
    if weight_hits:
        errors.append(
            "weight syntax: the MOSS encoder ignores (word:1.2) weighting — "
            "found " + ", ".join(repr(h) for h in weight_hits[:5])
        )
    label_hits = sorted(
        {h.strip().title() for h in _CAPTION_LABEL_HEADER_RE.findall(caption)}
    )
    if label_hits:
        errors.append(
            "label headers: prose captions never use tag-bag labels — found "
            + ", ".join(h + ":" for h in label_hits)
        )
    negation_hits = sorted(
        {w.lower() for w in _CAPTION_NEGATION_RE.findall(caption)}
    )
    if negation_hits:
        errors.append(
            "negation words: every sentence must say what IS in the picture — "
            "found " + ", ".join(negation_hits) + " (negatives belong in the "
            "negative prompt, which the helper composes)"
        )

    word_count = len(_caption_words(caption))
    soft_low, soft_high = CAPTION_SOFT_WORD_RANGE
    hard_low, hard_high = CAPTION_HARD_WORD_RANGE
    if word_count < hard_low or word_count > hard_high:
        errors.append(
            f"length: {word_count} words is outside the hard bounds "
            f"{hard_low}-{hard_high} (soft target {soft_low}-{soft_high})"
        )
    elif word_count < soft_low:
        warnings.append(
            f"caption is {word_count} words; the comfortable MOSS prose band "
            f"is {soft_low}-{soft_high} words"
        )
    elif word_count > soft_high:
        warnings.append(
            f"caption is {word_count} words; the comfortable MOSS prose band "
            f"is {soft_low}-{soft_high} words"
        )
    return errors, warnings


def caption_coverage_errors(request, caption):
    """Which structured fields' content is missing from the caption.

    The 8 structured fields (plus optional details when provided) are the
    coverage checklist: each field's value must appear in the caption,
    compared case/whitespace/punctuation-tolerantly, so nothing Nell
    authored is forgotten in her own prose. The comparison is word-boundary
    aware — the field's words must appear as the caption's own words — so
    'man aging gracefully' is not counted as covered by a caption saying
    'woman aging gracefully' (a plain substring match used to count it).
    """
    fields = list(STRUCTURED_FIELDS)
    if isinstance(request.get("details"), str) and request["details"].strip():
        fields.append("details")
    # Normalization collapses every punctuation run to a single space, so
    # padding both sides with one space makes the comparison land on token
    # edges: hyphens, apostrophes, commas and quotes all end at boundaries
    # ('cream-colored' matches 'cream colored', 'soft, warm light' matches
    # 'soft warm light'), while a needle that starts or ends inside another
    # word ('man' inside 'woman') cannot match.
    loose_caption = f" {_normalize_loose(caption)} "
    missing = [
        field
        for field in fields
        if f" {_normalize_loose(request[field])} " not in loose_caption
    ]
    return missing


def validate_caption(c, request):
    """Full caption gate: style review + coverage checklist, itemized."""
    caption = request["caption"]
    style_errors, warnings = caption_style_review(c, caption)
    missing = caption_coverage_errors(request, caption)
    if missing:
        style_errors.append(
            "coverage checklist: these fields' content never appears in the "
            "caption — " + ", ".join(missing)
        )
    if style_errors:
        raise ValueError(
            "Caption validation failed:\n" + "\n".join(f"- {e}" for e in style_errors)
        )
    return warnings


def validate_structured_fields(request):
    """Validate that all 8 structured scene fields are present and substantive.

    Returns a list of error strings if invalid, or empty list if valid.
    """
    errors = []
    for field in STRUCTURED_FIELDS:
        if field not in request:
            errors.append(
                f"{field}: missing required field ({FIELD_DESCRIPTIONS[field]})"
            )
            continue
        val = request[field]
        if not isinstance(val, str) or not val.strip():
            errors.append(f"{field}: cannot be empty ({FIELD_DESCRIPTIONS[field]})")
            continue
        stripped = val.strip()
        lower = stripped.lower()
        if lower in PLACEHOLDER_VALUES:
            errors.append(
                f"{field}: placeholder value '{stripped}' rejected ({FIELD_DESCRIPTIONS[field]})"
            )
            continue
        words = stripped.split()
        if len(words) < 2 or len(stripped) < 8:
            errors.append(
                f"{field}: too short or vague ('{stripped}' - must provide substantive detail: {FIELD_DESCRIPTIONS[field]})"
            )
    return errors


def assemble_structured_prompt(c, request):
    """Assemble 8 structured fields + optional details into a cohesive Flux/Moss prompt.

    Order: Camera & Framing -> Subjects & Permanent Appearance -> Expression & Gaze
           -> Pose & Action -> Clothing -> Setting & Atmosphere -> Lighting -> Additional Details.
    Preserves Nell's full permanent SOUL.md appearance unchanged.
    """
    identity = portrait.identity_block(c)
    if not identity.strip():
        raise ValueError(
            "The full appearance description is unavailable; no image was submitted"
        )

    camera = request["camera"].strip().rstrip(".") + "."
    subjects = request["subjects"].strip().rstrip(".") + "."
    expression = request["expression"].strip().rstrip(".") + "."
    pose = request["pose"].strip().rstrip(".") + "."
    action = request["action"].strip().rstrip(".") + "."
    clothing = request["clothing"].strip().rstrip(".") + "."
    setting = request["setting"].strip().rstrip(".") + "."
    lighting = request["lighting"].strip().rstrip(".") + "."
    details = request.get("details")
    if isinstance(details, str) and details.strip():
        details = details.strip().rstrip(".") + "."
    else:
        details = ""

    subjects_with_identity = (
        f"{subjects}\n\n"
        f"The following permanent appearance describes {c.agent} only, not other people in the image:\n"
        f"{identity}\n\n"
        f"Keep {c.agent}'s permanent face, body, hair and physical features exactly as described. "
        "If scene wording conflicts with those permanent features, the permanent description wins. "
        "The scene determines this picture's clothing, pose, activity, temporary expression, gaze "
        "and camera, overriding only customary presentation details in the description."
    )

    parts = [
        camera,
        subjects_with_identity,
        expression,
        f"{pose} {action}",
        clothing,
        setting,
        lighting,
    ]
    if details:
        parts.append(details)

    submitted = "\n\n".join(parts)
    authored = f"{camera} {subjects} {expression} {pose} {action} {clothing} {setting} {lighting}"
    if details:
        authored += f" {details}"
    return identity, submitted, authored


def with_permanent_identity(c, authored_prompt):
    identity = portrait.identity_block(c)
    if not identity.strip():
        raise ValueError(
            "The full appearance description is unavailable; no image was submitted"
        )
    # The source description is never summarized, rewritten or model-authored.
    # Remove an exact pasted copy from the scene to avoid repeating the same block.
    scene = authored_prompt.replace(identity, "").strip()
    if not scene:
        raise ValueError(
            "Write the scene for this picture separately from the permanent appearance"
        )
    submitted = (
        scene
        + f"\n\nThe following permanent appearance describes {c.agent} only, not other people in the image:\n"
        + identity
        + f"\n\nKeep {c.agent}'s permanent face, body, hair and physical features exactly as described. "
        "If scene wording conflicts with those permanent features, the permanent description wins. "
        "The scene determines this picture's clothing, pose, activity, temporary expression, gaze "
        "and camera, overriding only customary presentation details in the description."
    )
    return identity, submitted


_ANIME_STYLE_RE = re.compile(
    r"\b(anime|manga|cel[- ]?shad\w*|2d\s+(?:art|illustration|drawing))\b",
    re.I,
)
_PHOTO_STYLE_RE = re.compile(
    r"\b(photorealistic|35mm|film\s+photo\w*|live[- ]action|dslr|photograph)\b",
    re.I,
)


def infer_category(request, recipe):
    """Select anime route for explicit category/preset or anime scene prompts."""
    explicit = request.get("category")
    if explicit is not None:
        if explicit not in media.CATEGORIES:
            raise ValueError("Choose an image category")
        return explicit
    preset_id = request.get("preset")
    if preset_id:
        match = next(
            (p for p in recipe.get("presets", []) if p.get("id") == preset_id),
            None,
        )
        if match and match.get("category") in media.CATEGORIES:
            return match["category"]
        return "portrait"
    routes = recipe.get("routes", {})
    if "anime" in routes:
        chunks = [str(request.get("prompt", "")), str(request.get("caption", ""))]
        chunks.extend(
            str(request.get(field, ""))
            for field in STRUCTURED_FIELDS + OPTIONAL_FIELDS
            if request.get(field)
        )
        combined = " ".join(chunks)
        if _ANIME_STYLE_RE.search(combined) and not _PHOTO_STYLE_RE.search(combined):
            return "anime"
    return "portrait"


def _closet_items(c):
    """The closet for category/coverage lookups, via the context command's read."""
    import companion_presence as presence

    items = presence.wardrobe(c).get("items", [])
    return items if isinstance(items, list) else []


def resolve_wardrobe_outfit(c, choice="auto"):
    """Resolve today's outfit from Nell's recorded scene state, read-only.

    Today's outfit is whatever her latest episode record wears:
    `presence.current(c)['state']['outfit']` — the same source the context
    command reports and every other injected state reads. Nothing here writes
    the record, wardrobe.json or the daily preset values.

    Returns (kind, text, source): kind is '' when she is dressed, or an
    undressed kind ('undressed'|'bathing'|'towel'|'underwear') when the
    record says so; text is the clothing description to inject — the fixed
    UNDRESSED_CLOTHING_TEXT when the record has her bare undressed, which
    names no garments. source is provenance for the result and metadata.
    Raises ValueError when the outfit cannot be resolved: the caller then
    falls back to requiring explicit clothing and never fabricates one.
    """
    import companion_presence as presence

    try:
        record = presence.current(c) or {}
        state = record.get("state") or {}
        items = state.get("outfit")
        if not isinstance(items, list):
            raise ValueError("the latest scene record carries no outfit list")
        closet = _closet_items(c)
    except ValueError as exc:
        raise ValueError(f"Today's outfit could not be read: {exc}") from exc
    except Exception as exc:  # malformed jsonl, unreadable vault, ...
        raise ValueError(f"Today's outfit could not be read: {exc}") from exc

    def described(chosen):
        text = ", ".join(
            str(i["description"]).strip()
            for i in chosen
            if isinstance(i, dict) and str(i.get("description") or "").strip()
        )
        if not text:
            raise ValueError("the outfit pieces carry no descriptions")
        return text

    if choice == "none":
        return "undressed", UNDRESSED_CLOTHING_TEXT, "--outfit none: she wears nothing"

    if choice == "auto":
        kind, text = presence.visible_outfit(state, closet)
        if kind in presence.UNDRESSED_KINDS:
            if not text.strip():
                text = UNDRESSED_CLOTHING_TEXT
            return (
                kind,
                text,
                "today's outfit (the record's undressed state: " + kind + ")",
            )
        if not text.strip():
            raise ValueError("today's outfit is recorded but describes no pieces")
        return "", text, "today's outfit (the record's state)"

    # A named category: today's pieces of that category, else the most recent
    # past outfit that had one — real pieces she owns and wore, never an
    # invented combination.
    known = {i.get("id"): i for i in closet if isinstance(i, dict)}

    def category_of(item):
        if not isinstance(item, dict):
            return None
        in_closet = known.get(item.get("id")) or {}
        category = item.get("category") or in_closet.get("category")
        return category if category in OUTFIT_WARDROBE_CATEGORIES else None

    def pick_from(chosen, from_today):
        matched = [i for i in chosen if category_of(i) == choice]
        if not matched:
            return None
        kind, _ = presence.undress({"outfit": matched}, closet)
        return (
            kind or "",
            described(matched),
            (choice + " pieces of today's outfit")
            if from_today
            else ("her most recent " + choice + " outfit"),
        )

    picked = pick_from(items, from_today=True)
    if picked:
        return picked
    for row in presence.events(c):
        past = (row.get("state") or {}).get("outfit")
        if not isinstance(past, list) or not past:
            continue
        picked = pick_from(past, from_today=False)
        if picked:
            return picked
    raise ValueError(
        f"no {choice} pieces in today's outfit or recent episodes; "
        "pass --clothing explicitly"
    )


def validate_home(home):
    """A conversation helper may only open a Hermes companion profile.

    These commands run on model-authored arguments; an unrestricted --home
    would let the intimacy, adult-content and review gates be evaluated
    against an arbitrary copy of a config directory instead of this profile.
    The root Hermes home itself and any directory under its profiles/ folder
    stay valid; everything else is rejected.
    """
    if home is None:
        return None
    resolved = Path(home).expanduser().resolve()
    root = platform.default_home().expanduser().resolve()
    if resolved == root:
        return home
    profiles = (root / "profiles").resolve()
    try:
        relative = resolved.relative_to(profiles)
    except ValueError:
        raise ValueError(
            "--home must be a Hermes companion profile under " + str(profiles)
        )
    if not relative.parts:
        raise ValueError(
            "--home must name a companion profile, not the profiles folder itself"
        )
    return home


def prepare(c, request):
    if not isinstance(request, dict):
        raise ValueError("The request must be a JSON object")
    permitted = {
        "prompt",
        "preset",
        "category",
        "intimate",
        "outfit",
        "seed",
        "width",
        "height",
        "purpose",
        "require_structured",
        "caption",
        "subjects",
        "setting",
        "clothing",
        "action",
        "pose",
        "expression",
        "camera",
        "lighting",
        "details",
    }
    unknown = set(request) - permitted
    if unknown:
        raise ValueError("Unknown request fields: " + ", ".join(sorted(unknown)))
    if "outfit" in request and not (
        isinstance(request["outfit"], str) and request["outfit"] in OUTFIT_CHOICES
    ):
        raise ValueError("--outfit must be one of: " + ", ".join(OUTFIT_CHOICES))

    is_structured = request.get("require_structured", False) or any(
        k in request for k in STRUCTURED_FIELDS
    )
    if "outfit" in request and not is_structured:
        raise ValueError(
            "--outfit needs the structured scene fields; it cannot edit a free --prompt"
        )
    # Wardrobe default: when the scene carries no explicit clothing (omitted,
    # empty, or a placeholder like 'as usual'), today's outfit is resolved
    # from the recorded state and injected exactly like the appearance is.
    # An explicit --clothing value always wins verbatim; --outfit picks a
    # wardrobe category or 'none' (undressed) when clothing is not explicit.
    # Resolution failure is remembered and reported — never fabricated over.
    wardrobe_info = None
    wardrobe_failure = None
    undressed = False
    if is_structured:
        clothing_value = request.get("clothing")
        explicit = isinstance(clothing_value, str) and bool(clothing_value.strip())
        choice = request.get("outfit") or "auto"
        if explicit and clothing_value.strip().lower() in PLACEHOLDER_VALUES:
            if clothing_value.strip().lower() in UNDRESSED_CLOTHING_VALUES:
                # '--clothing none' reads as her wearing nothing, not as a
                # blank to fill: switch to the undressed path.
                request["clothing"] = UNDRESSED_CLOTHING_TEXT
                wardrobe_info = {
                    "clothing_auto_injected": True,
                    "outfit_choice": "none",
                    "source": (
                        "--clothing '" + clothing_value.strip()
                        + "' reads as a state of undress"
                    ),
                    "undressed": True,
                }
                undressed = True
            else:
                explicit = False
        if explicit:
            if choice != "auto":
                wardrobe_info = {
                    "clothing_auto_injected": False,
                    "outfit_choice": choice,
                    "source": "explicit clothing wins verbatim; --outfit ignored",
                }
            undressed = clothing_is_undressed(request["clothing"])
        else:
            try:
                kind, text, source = resolve_wardrobe_outfit(c, choice)
            except ValueError as exc:
                if choice != "auto":
                    raise
                wardrobe_failure = str(exc)
            else:
                request["clothing"] = text
                undressed = bool(kind)
                wardrobe_info = {
                    "clothing_auto_injected": True,
                    "outfit_choice": choice,
                    "source": source,
                    "undressed": undressed,
                }
    if "caption" in request and not is_structured:
        raise ValueError(
            "caption requires --require-structured with all 8 structured scene "
            "fields: those fields are the coverage checklist the caption must "
            "cover"
        )
    caption_mode = False
    caption_warnings = []
    if is_structured:
        errors = validate_structured_fields(request)
        if errors and wardrobe_failure:
            errors.append(
                "clothing: " + wardrobe_failure
                + " — pass --clothing explicitly (today's outfit is never fabricated)"
            )
        if errors:
            raise ValueError(
                "Structured scene validation failed:\n"
                + "\n".join(f"- {e}" for e in errors)
                + "\nAll 8 core fields (subjects, setting, clothing, action, pose, expression, camera, lighting) must be substantively detailed."
            )
        caption = request.get("caption")
        if "caption" in request and (
            not isinstance(caption, str) or not caption.strip()
        ):
            raise ValueError("caption must be a non-empty prose caption")
        if isinstance(caption, str) and caption.strip():
            # Caption mode: the structured fields stay required and become a
            # coverage checklist over Nell's own MOSS-native prose caption.
            # The caption is validated, never edited, and stands as authored.
            caption_mode = True
            caption_warnings = validate_caption(c, request)
            submitted_prompt = caption.strip()
            prompt = submitted_prompt
        else:
            identity, submitted_prompt, authored_prompt = assemble_structured_prompt(
                c, request
            )
            prompt = authored_prompt
    else:
        prompt = request.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError(
                "Write the complete image prompt in prompt or use structured scene fields"
            )
        # This is the normalization performed by the native comma-join compiler.
        prompt = prompt.strip().rstrip(",")
        if not prompt or len(prompt) > 24000:
            raise ValueError("The image prompt must contain 1 to 24000 characters")
        identity, submitted_prompt = with_permanent_identity(c, prompt)

    intimate = request.get("intimate", False)
    if not isinstance(intimate, bool):
        raise ValueError("intimate must be true or false")
    if undressed and not intimate:
        # The detector and the recorded state only ever tighten gating: an
        # undressed or partially dressed scene is an intimate render, so it
        # goes through the same eligibility gate as every other one and is
        # hard-failed here when the request does not ask for it.
        where = f" ({wardrobe_info['source']})" if wardrobe_info else ""
        raise ValueError(
            "This scene shows her undressed or partially dressed" + where
            + ". An undressed render requires --intimate: it is built only "
            "when the same intimate eligibility gate as every other render "
            "allows it, and only then are the modesty negatives set aside. "
            "Pass --intimate on an eligible scene, or dress the scene."
        )
    purpose = request.get("purpose", "creation")
    if purpose not in ("creation", "capture"):
        raise ValueError("purpose must be creation or capture")
    recipe = media.effective(c)
    category = infer_category(request, recipe)
    ident = (
        request.get("preset")
        or recipe.get("routes", {}).get(category)
        or recipe.get("default_preset")
    )
    if not isinstance(ident, str):
        raise ValueError("preset must name a saved preset")
    preset = next((p for p in recipe.get("presets", []) if p.get("id") == ident), None)
    if preset is None:
        raise ValueError("Choose a saved image preset first")
    if preset.get("provider") != "comfyui" or not preset.get("mappings", {}).get(
        "prompt"
    ):
        raise ValueError(
            "Free scenes need a saved ComfyUI preset with a complete prompt mapping"
        )
    draft = copy.deepcopy(preset)
    for key in ("width", "height"):
        if key in request:
            value = request[key]
            if type(value) is not int or value < 512 or value > 2048 or value % 64:
                raise ValueError(key + " must be a multiple of 64 between 512 and 2048")
            if key not in draft.get("mappings", {}):
                raise ValueError("This preset has no " + key + " mapping")
            draft[key] = value
    # Explicit blanks override native presence and preset fallbacks in every box.
    # The authored scene and full permanent identity reach positive conditioning.
    # No canned scene, pose, wardrobe or saved preset is edited or added.
    overrides = {part: "" for part in media.PARTS}
    if caption_mode:
        # Prose caption: only the LoRA trigger tokens go ahead of the caption
        # as its token head; the quality-tag stack is dropped (the MOSS
        # encoder reads prose, and the triggers are what fire the LoRAs).
        submitted_prompt = caption_trigger_head(preset) + submitted_prompt
        # The caption negative extension carries community terms that repel
        # photorealism ("photorealistic", "3d render", "real person").
        # Free-scene routing is intentionally all-anime right now (every
        # saved route targets the anime MOSS preset), so the extension is
        # gated on the preset actually being that style: only a preset that
        # explicitly names a non-anime category skips it. A preset that names
        # no category — the historical default — keeps the extension, the
        # current behavior.
        if preset.get("category", "anime") == "anime":
            extend_caption_negative(draft)
    else:
        anime_quality = (
            preset.get("parts", {}).get("quality", "").strip().rstrip(",")
            if preset.get("category") == "anime"
            else ""
        )
        if anime_quality and not submitted_prompt.startswith(anime_quality):
            submitted_prompt = f"{anime_quality}, {submitted_prompt}"
    overrides["scene"] = submitted_prompt
    if "seed" in request:
        seed = request["seed"]
        if type(seed) is not int or seed < -1 or seed >= 2**63:
            raise ValueError("seed must be -1 or a nonnegative 63-bit integer")
        overrides["seed"] = seed
    compiled = media.compile(c, ident, category, overrides, draft, intimate)
    if compiled["reference_image"]:
        raise ValueError(
            "This preset uses a reference image; choose a text-to-image preset for a free scene"
        )
    if compiled["prompt"] != submitted_prompt:
        raise ValueError(
            "The installed compiler changed the scene/identity prompt; nothing was submitted"
        )
    node, field = draft["mappings"]["prompt"]
    node_id = comfy_canonical.resolve(compiled["workflow"], node)
    if compiled["workflow"][node_id]["inputs"][field] != submitted_prompt:
        raise ValueError(
            "The scene and permanent identity did not reach the workflow input"
        )
    compiled["caption_warnings"] = caption_warnings
    compiled["caption_mode"] = caption_mode
    # Wardrobe provenance rides on the compiled dict (no return-shape change):
    # the preview reports it and the render files it with the metadata.
    compiled["wardrobe"] = wardrobe_info
    return prompt, ident, draft, overrides, intimate, compiled


# ---------------------------------------------------------------------------
# Repeat-render loop guard. The 2026-12-07 quad-image incident: after ONE
# successful render the model re-issued generate_scene_image within seconds
# (two 1-word micro-edits, one byte-identical re-issue) and three renders
# never reached Telegram. Instructions alone could not stop it, so a
# successful creation render is remembered per conversation for a short
# cooldown, and a new generate of the same (or trivially-edited) scene inside
# that window is rejected with delivery guidance instead of queueing a GPU
# job. The guard never touches preview, capture renders, or the
# reconcile-delivery path (which submits nothing) — it only refuses
# redundant new submissions.
# ---------------------------------------------------------------------------

LOOPGUARD_FILE = "scene-loopguard.json"
# Renders take ~54 s, so a same-scene generate arriving within this window is
# always the loop case, never a new request worth a render.
LOOPGUARD_COOLDOWN_SECONDS = 90.0
# "Differs only trivially" — the same normalization the caption coverage
# checklist uses (case/punctuation/whitespace-insensitive), then a similarity
# ratio: the incident's 1-word micro-edits sit at ~0.999, a genuinely changed
# scene falls far below. A change must move at least 2% of the normalized
# scene text to count as material.
LOOPGUARD_SIMILARITY = 0.98
LOOPGUARD_HISTORY_SECONDS = 1800.0
LOOPGUARD_STATE_TTL_SECONDS = 3600.0
LOOPGUARD_MAX_SESSIONS = 64
LOOPGUARD_HISTORY_LEN = 5
# The session key used when no conversation id reaches the script (the
# terminal-fallback route has none): one guard bucket per companion home.
LOOPGUARD_DEFAULT_KEY = "default"


def _loopguard_key(hint):
    """A conversation's bucket name, from the wrapper's conversation id."""
    if isinstance(hint, str):
        token = hint.strip()
        if token and len(token) <= 128 and re.fullmatch(r"[\w.:@-]+", token):
            return token
    return LOOPGUARD_DEFAULT_KEY


def _loopguard_scene_text(compiled_prompt):
    """The checklist's own normalization of the submitted scene prompt."""
    return _normalize_loose(compiled_prompt)


def _loopguard_hash(scene_text):
    return hashlib.sha256(scene_text.encode("utf-8")).hexdigest()


def _loopguard_path(c):
    return c.data / LOOPGUARD_FILE


def _loopguard_load(c):
    try:
        record = json.loads(_loopguard_path(c).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return record if isinstance(record, dict) else {}


def _loopguard_save(c, state):
    # Same bookkeeping discipline as comfy-pending.json: the state must
    # never fail a render, and a concurrent save must not clobber another.
    try:
        with file_lock(_loopguard_path(c).with_suffix(".json.lock")):
            atomic_write(_loopguard_path(c), json.dumps(state, indent=2))
    except OSError:
        pass


def _loopguard_reject(c, key, scene_text):
    """Why this generate must not render again, or None when it may."""
    sessions = _loopguard_load(c).get("sessions")
    record = sessions.get(key) if isinstance(sessions, dict) else None
    last = record.get("last") if isinstance(record, dict) else None
    if not isinstance(last, dict):
        return None
    age = time.time() - float(last.get("recorded_at") or 0)
    if age < 0 or age > LOOPGUARD_COOLDOWN_SECONDS:
        return None
    previous = str(last.get("normalized") or "")
    if not previous:
        return None
    if last.get("hash") != _loopguard_hash(scene_text) and difflib.SequenceMatcher(
        None, previous, scene_text
    ).ratio() < LOOPGUARD_SIMILARITY:
        # A materially different scene: the cooldown resets for it.
        return None
    return (
        f"Already rendered this scene {int(age)}s ago (seed {last.get('seed')}, "
        f"path {last.get('path')}) — deliver it, or change the prompt to "
        "re-render. One successful render per request: reply with the MEDIA "
        "line and stop; never re-render the same scene. This request was "
        f"refused without a new render; wait {int(LOOPGUARD_COOLDOWN_SECONDS)}s "
        "or change the prompt materially."
    )


def _loopguard_prior(c, key, current_path):
    """Guidance about earlier renders this conversation may not have delivered."""
    sessions = _loopguard_load(c).get("sessions")
    record = sessions.get(key) if isinstance(sessions, dict) else None
    history = record.get("history") if isinstance(record, dict) else None
    if not isinstance(history, list):
        return None
    now = time.time()
    earlier = [
        entry
        for entry in history
        if isinstance(entry, dict)
        and entry.get("path")
        and entry.get("path") != str(current_path)
        and 0 <= now - float(entry.get("recorded_at") or 0)
        <= LOOPGUARD_HISTORY_SECONDS
    ]
    if not earlier:
        return None
    listed = ", ".join(
        f"{entry['path']} (seed {entry.get('seed')}, "
        f"{int(now - float(entry['recorded_at']))}s ago)"
        for entry in earlier
    )
    return (
        "Earlier render(s) this conversation: " + listed
        + ". Every image rendered for the human this turn must reach the "
        "reply — the mid-turn tool results are not delivered by themselves, "
        "only your final message is; do not leave one behind."
    )


def _loopguard_record(c, key, scene_text, seed, path):
    try:
        now = time.time()
        entry = {
            "recorded_at": now,
            "hash": _loopguard_hash(scene_text),
            "seed": seed,
            "path": str(path),
        }
        sessions = _loopguard_load(c).get("sessions")
        sessions = sessions if isinstance(sessions, dict) else {}
        old = sessions.get(key)
        history = old.get("history") if isinstance(old, dict) else None
        history = [
            item
            for item in (history or [])
            if isinstance(item, dict)
            and now - float(item.get("recorded_at") or 0)
            <= LOOPGUARD_HISTORY_SECONDS
            and item.get("path") != entry["path"]
        ]
        history.append(entry)
        sessions = {
            name: kept
            for name, kept in sessions.items()
            if isinstance(kept, dict)
            and isinstance(kept.get("last"), dict)
            and now - float(kept["last"].get("recorded_at") or 0)
            <= LOOPGUARD_STATE_TTL_SECONDS
        }
        sessions[key] = {
            "last": {**entry, "normalized": scene_text},
            "history": history[-LOOPGUARD_HISTORY_LEN:],
        }
        while len(sessions) > LOOPGUARD_MAX_SESSIONS:
            oldest = min(
                sessions,
                key=lambda name: float(
                    sessions[name].get("last", {}).get("recorded_at") or 0
                ),
            )
            del sessions[oldest]
        _loopguard_save(c, {"sessions": sessions})
    except (OSError, ValueError):
        pass


def _reconciled(c, delivered, guard_key=LOOPGUARD_DEFAULT_KEY):
    """Apply free-scene provenance to a pending render reconcile_pending fetched."""
    prompt = delivered.get("prompt", "")
    path = Path(delivered["path"])
    # How the prompt is filed travels with the pending record, so a
    # caption-mode render is filed as prose exactly like a live caption
    # render; records from before origin was recorded file as tags.
    prompt_type = str(delivered.get("active_prompt_type") or "tags")
    prompts = dict(
        delivered.get("prompts")
        or {"structured": prompt, "tags": prompt}
    )
    if prompt_type == "prose":
        prompts.setdefault("prose", prompt)
    provenance = {
        "image_mode": "conversation-scene-reconcile",
        "prompt_author": c.agent,
        "authored_prompt": prompt,
        "prompt": prompt,
        "prompts": prompts,
        "active_prompt_type": prompt_type,
        "presence_written": False,
        "identity_preserved": True,
        "reconciled": True,
    }
    if prompt_type == "prose":
        provenance["caption_mode"] = True
    metadata_path = path.with_suffix(".json")
    if metadata_path.is_file():
        original = json.loads(metadata_path.read_text())
        atomic_write(metadata_path, json.dumps({**original, **provenance}, indent=2))
    review.write_metadata(path, provenance)
    result = {**delivered, **provenance, "status": "generated", "submitted": True}
    if delivered.get("purpose", "creation") == "creation":
        result["send"] = "MEDIA:" + str(path)
        # The delivered render counts for the loop guard too: it is exactly
        # the scene the repeated generate would otherwise queue again.
        _loopguard_record(
            c,
            guard_key,
            _loopguard_scene_text(prompt),
            delivered.get("seed"),
            path,
        )
    return result


def reconcile(c):
    """Fetch and deliver a render whose client timed out or disconnected.

    ComfyUI kept rendering after the caller gave up; its prompt_id was recorded
    at submission, so the finished image is delivered here instead of being
    lost or re-rendered. Never submits anything new.
    """
    delivered = media.reconcile_pending(c)
    if not delivered.get("path"):
        return delivered
    return _reconciled(c, delivered)


def run(c, request, render=False):
    # The native tool wrapper forwards the conversation id when it has one, so
    # the guard below is per conversation; without it (the terminal-fallback
    # route) every generate in this companion home shares one bucket.
    guard_key = _loopguard_key(request.pop("loopguard_session", None))
    if render:
        # A previous submission may have finished after its client gave up.
        # Delivering it beats queueing a duplicate render of the same scene.
        # Only this route's own creation renders are delivered here: a
        # scheduled portrait (another route, purpose creation) or a timeline
        # capture (purpose capture) pending on the same ComfyUI queue stays
        # pending for its own path — or an explicit reconcile — to fetch.
        delivered = media.reconcile_pending(
            c, max_age_seconds=1800, route="free-scene", purpose="creation"
        )
        if delivered.get("path"):
            return _reconciled(c, delivered, guard_key)
        if not request.get("require_structured") and not any(
            k in request for k in STRUCTURED_FIELDS
        ):
            raise ValueError(
                "Generate needs --require-structured with all 8 structured scene "
                "fields (subjects, setting, clothing, action, pose, expression, "
                "camera, lighting); a bare --prompt is preview-only."
            )
    prompt, ident, draft, overrides, intimate, compiled = prepare(c, request)
    wardrobe_info = compiled.get("wardrobe")
    if not render:
        result = {
            "status": "preview",
            "authored_prompt": prompt,
            "prompt": compiled["prompt"],
            "negative_prompt": compiled["negative"],
            "preset": ident,
            "identity_preserved": True,
            "identity_characters": len(portrait.identity_block(c)),
            "seed": compiled["seed"],
            "intimate": intimate,
            "width": draft.get("width"),
            "height": draft.get("height"),
            "presence_written": False,
            "submitted": False,
        }
        if compiled.get("caption_mode"):
            result["caption_mode"] = True
            result["warnings"] = compiled.get("caption_warnings") or []
        if wardrobe_info:
            result["wardrobe"] = wardrobe_info
        return result
    purpose = request.get("purpose", "creation")
    guard_scene = None
    guard_prior = None
    if purpose == "creation":
        # The repeat-render loop guard: a creation render of the same (or
        # trivially-edited) scene this conversation already delivered moments
        # ago is refused here, before anything is queued. Scheduled captures
        # keep their own submission semantics and are never guarded.
        guard_scene = _loopguard_scene_text(compiled["prompt"])
        refusal = _loopguard_reject(c, guard_key, guard_scene)
        if refusal:
            raise ValueError(refusal)
        guard_prior = _loopguard_prior(c, guard_key, None)
    # Rendering, normal eligibility checks, review preferences, file validation
    # and any existing held-image retry remain owned by the official renderer.
    # The pending record is tagged with this route (and the prompt filing), so
    # a reconcile can tell this submission apart from a scheduled portrait or
    # a timeline capture on the same ComfyUI queue.
    origin = {
        "route": "free-scene",
        "active_prompt_type": "prose" if compiled["caption_mode"] else "tags",
    }
    result = media.generate(
        c,
        ident,
        "portrait",
        overrides,
        draft=draft,
        intimate=intimate,
        purpose=purpose,
        origin=origin,
    )
    path = Path(result["path"])
    if guard_scene is not None:
        _loopguard_record(
            c, guard_key, guard_scene, result.get("seed"), path
        )
    actual = result["prompt"]
    if "caption" in request:
        # Caption mode: the submitted prompt is Nell's prose caption (plus the
        # LoRA trigger head), so it is filed as prose, not as a tag bag.
        prompts = {"structured": actual, "tags": actual, "prose": actual}
        prompt_type = "prose"
    else:
        prompts = {"structured": actual, "tags": actual}
        prompt_type = "tags"
    provenance = {
        "image_mode": "conversation-scene",
        "prompt_author": c.agent,
        "authored_prompt": prompt,
        "prompt": actual,
        "prompts": prompts,
        "active_prompt_type": prompt_type,
        "presence_written": False,
        "identity_preserved": True,
        "identity_characters": len(portrait.identity_block(c)),
    }
    if "caption" in request:
        provenance["caption_mode"] = True
        if compiled.get("caption_warnings"):
            provenance["caption_warnings"] = compiled["caption_warnings"]
    if any(k in request for k in STRUCTURED_FIELDS):
        provenance["structured_fields"] = {
            k: request[k] for k in STRUCTURED_FIELDS if k in request
        }
        if request.get("details"):
            provenance["structured_fields"]["details"] = request["details"]
    if wardrobe_info:
        # Marks clothing that was auto-injected from today's outfit rather
        # than chosen in the scene; never set for an explicit --clothing.
        provenance["wardrobe"] = wardrobe_info
    metadata_path = path.with_suffix(".json")
    original = json.loads(metadata_path.read_text())
    atomic_write(metadata_path, json.dumps({**original, **provenance}, indent=2))
    review.write_metadata(path, provenance)
    # No messaging client or outbox call: the caller decides whether to share.
    # The delivery line is spelled out in words too: mid-turn tool results are
    # not delivered by themselves, and the 2026-12-07 incident showed a model
    # dropping all but the last render's MEDIA line from its final message.
    reply_fields = {}
    if purpose == "creation":
        reply_fields["send"] = "MEDIA:" + str(path)
        reply_fields["delivery"] = (
            "image delivered: " + str(path)
            + " — put the send MEDIA line above on its own line in your reply "
            "now, then stop: one render per request, never re-render this scene"
        )
        if guard_prior:
            reply_fields["delivery_note"] = guard_prior
    return {
        **reply_fields,
        **result,
        **provenance,
        "status": "generated",
        "submitted": True,
    }


def context(c, capture_id=None):
    import companion_presence as presence

    if capture_id:
        import re
        import companion_timeline as timeline

        if not re.fullmatch(r"[a-f0-9]{24}", capture_id):
            raise ValueError("Invalid capture ID")
        record = json.loads(timeline.capture_path(c, capture_id).read_text())["scene"]
    else:
        record = presence.current(c) or {}
    state = record.get("state", {})
    closet = presence.wardrobe(c).get("items", [])
    kind, worn = presence.visible_outfit(state, closet)
    appearance = portrait.identity_block(c)
    return {
        "identity_reference": appearance,
        "identity_added_automatically": True,
        "recorded_context_is_optional_for_imagined_images": True,
        "recorded": {
            "at": record.get("recorded_at"),
            "activity": state.get("activity"),
            "location": state.get("location"),
            "visible_clothing": worn,
            "clothing_kind": kind,
            "visual": state.get("visual", {}),
        },
        "image_style": c.image_style,
        "adult_images_ready": media.adult_ready(c)[0],
        "structured_scene_fields": list(STRUCTURED_FIELDS),
        "optional_fields": list(OPTIONAL_FIELDS),
        "optional_caption_field": "caption",
        "note": (
            "Author the scene using the structured builder flags: --require-structured "
            "--camera, --subjects, --expression, --pose, --action, --clothing, --setting, --lighting, "
            "and optional --details. The full original appearance is added automatically and must not "
            "be shortened or changed. Do not invent real facts about the human. "
            "Clothing: leave --clothing out and today's outfit is injected automatically from the "
            "recorded state (the result marks it auto-injected); pass --clothing when the scene "
            "dresses her differently, or --outfit none when she decides to wear nothing. "
            "An undressed or partially dressed scene (--outfit none, or clothing wording like "
            "nude, topless, missing her top, not wearing her dress, in her birthday suit, wearing only his shirt) requires --intimate: the same "
            "intimate eligibility gate as every render, hard-failing with the reason when it does "
            "not allow it; only then are the modesty negatives set aside. Phrase undressed states "
            "positively in captions — 'completely nude', 'wearing nothing but her lace panties', "
            "'topless' — never 'no top', which the caption style rejects. "
            "Optionally pass --caption with your own MOSS-native prose caption (plain sentences, "
            "present tense, subject/action before camera/lighting, your full permanent appearance "
            "pasted verbatim as one unbroken sentence, no labels, no (word:1.2) weights, no "
            "no/not/without, 80-250 words). The 8 structured fields are then the coverage checklist: "
            "each field's wording must appear in the caption or the call is rejected with the "
            "missing list — the auto-injected clothing wording counts like any field, so name "
            "today's outfit (or her undressed state) in the caption. Without a caption the "
            "structured fields assemble as before."
        ),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, default=None)
    parser.add_argument(
        "command", choices=["context", "preview", "generate", "reconcile"]
    )
    parser.add_argument(
        "--request",
        type=Path,
        help="JSON file containing a complete prompt or structured fields and optional settings",
    )
    parser.add_argument(
        "--prompt",
        help="Complete authored prompt; legacy mode or JSON file for longer text",
    )
    parser.add_argument(
        "--require-structured",
        action="store_true",
        help="Require all 8 structured scene fields and validate them",
    )
    parser.add_argument(
        "--subjects", help="Who is in frame and their relative placement"
    )
    parser.add_argument(
        "--setting", help="Location/room, background objects, time of day, atmosphere"
    )
    parser.add_argument(
        "--clothing",
        help=(
            "Exact outfit, fabrics, colors, fit, or state of dress. Leave it "
            "out and today's outfit is injected automatically from the "
            "recorded state; an explicit value always wins verbatim."
        ),
    )
    parser.add_argument(
        "--outfit",
        choices=OUTFIT_CHOICES,
        default=None,
        help=(
            "Optional wardrobe source for clothing: auto (default) uses "
            "today's outfit when --clothing is not given; day/active/sleep/"
            "underwear pick that category from her recorded outfit; none "
            "renders her undressed (requires --intimate). An explicit "
            "--clothing always wins verbatim."
        ),
    )
    parser.add_argument("--action", help="What she / subjects are actively doing")
    parser.add_argument(
        "--pose", help="Body posture, hand/limb placement, head/torso angle"
    )
    parser.add_argument("--expression", help="Facial expression, gaze direction, mood")
    parser.add_argument(
        "--camera", help="Framing, shot type, angle, lens/POV/mirror/depth of field"
    )
    parser.add_argument(
        "--lighting", help="Light sources, direction, shadows, color warmth"
    )
    parser.add_argument(
        "--details",
        help="Optional extra nuance, props, textures, hair state, or creative touches",
    )
    parser.add_argument(
        "--caption",
        help=(
            "Optional MOSS-native prose caption, authored in full by the model "
            "itself: it stands verbatim or the call fails. The 8 structured "
            "fields remain required and act as its coverage checklist."
        ),
    )

    parser.add_argument(
        "--intimate",
        action="store_true",
        help="Choose an intimate image using existing eligibility checks",
    )
    parser.add_argument("--preset")
    parser.add_argument("--category", choices=media.CATEGORIES)
    parser.add_argument("--width", type=int)
    parser.add_argument("--height", type=int)
    parser.add_argument("--seed", type=int)
    parser.add_argument(
        "--capture",
        action="store_true",
        help="Render a scheduled capture without adding a creation or a send instruction",
    )
    parser.add_argument(
        "--capture-id", help="Read the frozen scene of a prepared capture in context"
    )
    args = parser.parse_args()
    c = cc.load(validate_home(args.home))
    if args.command == "reconcile":
        result = reconcile(c)
    elif args.command == "context":
        result = context(c, args.capture_id)
    else:
        if args.request:
            if args.request.stat().st_size > 150000:
                raise ValueError("The request file is too large")
            request = json.loads(args.request.read_text())
        else:
            request = {}
            if args.prompt:
                request["prompt"] = args.prompt

        if args.require_structured:
            request["require_structured"] = True

        for field in STRUCTURED_FIELDS + OPTIONAL_FIELDS:
            val = getattr(args, field, None)
            if val is not None:
                request[field] = val
        if args.outfit is not None:
            request["outfit"] = args.outfit
        if args.caption is not None:
            request["caption"] = args.caption

        if (
            not request.get("prompt")
            and not any(k in request for k in STRUCTURED_FIELDS)
            and not args.request
        ):
            raise ValueError("Provide structured scene fields, --prompt, or --request")

        if args.intimate:
            if not isinstance(request, dict):
                raise ValueError("The request must be a JSON object")
            request["intimate"] = True
        for key in ("preset", "category", "width", "height", "seed"):
            if getattr(args, key) is not None:
                request[key] = getattr(args, key)
        if args.capture:
            request["purpose"] = "capture"
        result = run(c, request, render=args.command == "generate")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"status": "failed", "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)
