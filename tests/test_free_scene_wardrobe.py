"""Wardrobe integration for free scenes: today's outfit as the clothing default.

Covers: default resolution (today present / absent / malformed), override
precedence (--clothing verbatim, --outfit categories, 'none'), the
undressed-state detector (triggers and innocent non-triggers), the intimate
gate requirement for undressed scenes, the negative flip both ways, and the
caption coverage checklist with injected clothing.
"""

import copy
import importlib.util
import json
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

import companion_config as cc
import companion_media as media
import companion_portrait as portrait
import companion_presence as presence

ROOT = Path(__file__).resolve().parents[1]


def addon(name):
    spec = importlib.util.spec_from_file_location(
        "free_scene_wardrobe_" + name,
        ROOT / "contrib/conversation-images" / (name + ".py"),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


scene = addon("free_scene")

def prepared(profile, request):
    """scene.prepare with the wardrobe info unpacked off the compiled dict."""
    *_, compiled = scene.prepare(profile, request)
    return compiled, compiled["wardrobe"]

IDENTITY = "Adult companion with green eyes.\n\nDistinctive face and body description."

PRESET = {
    "id": "studio",
    "provider": "comfyui",
    "parts": {"quality": "canned quality", "wardrobe": "canned hoodie"},
    "negative": "canned negative, lowres",
    "modesty_negative": "nude, topless, nsfw, explicit",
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

TODAY_OUTFIT = [
    {
        "id": "closet-casual-top-sage-drape",
        "description": (
            "sage green soft modal boatneck tee with draped drop shoulders"
        ),
    },
    {
        "id": "closet-casual-bottoms-olive-cargo",
        "description": (
            "olive green soft tencel-twill relaxed cargo pants with ankle ties"
        ),
    },
    {
        "id": "closet-lingerie-panties-cotton-bikini-navy",
        "description": (
            "midnight navy soft organic pima cotton bikini panties"
        ),
    },
    {
        "id": "closet-socks-1",
        "description": "slate grey soft cushioned cotton ankle socks",
    },
]

CLOSET = [
    {
        "id": "closet-casual-top-sage-drape",
        "description": "sage green soft modal boatneck tee with draped drop shoulders",
        "category": "day",
        "covers": "top",
        "condition": "wearing",
    },
    {
        "id": "closet-casual-bottoms-olive-cargo",
        "description": "olive green soft tencel-twill relaxed cargo pants with ankle ties",
        "category": "day",
        "covers": "bottom",
        "condition": "wearing",
    },
    {
        "id": "closet-lingerie-panties-cotton-bikini-navy",
        "description": "midnight navy soft organic pima cotton bikini panties",
        "category": "underwear",
        "covers": "none",
        "condition": "wearing",
    },
    {
        "id": "closet-socks-1",
        "description": "slate grey soft cushioned cotton ankle socks",
        "category": "day",
        "covers": "none",
        "condition": "wearing",
    },
    {
        "id": "closet-pajamas-1",
        "description": "slate grey soft modal camisole and matching cheeky sleep booty shorts",
        "category": "sleep",
        "covers": "full",
        "condition": "clean",
    },
]

BASE_REQUEST = {
    "camera": "Eye-level medium shot with 50mm lens and soft bokeh",
    "subjects": "Nova sitting alone, centered in the frame",
    "expression": "Warm engaging smile with gentle gaze directly at the camera",
    "pose": "Resting arms on a wooden table, leaning forward slightly",
    "action": "Enjoying a quiet morning coffee break indoors",
    "clothing": "Soft cream-colored ribbed knit turtleneck sweater",
    "setting": "Sunlit cafe interior with plants and rustic wooden tables",
    "lighting": "Natural morning sunlight streaming through a large window",
}

RECORDED_AT = "2026-12-07T12:00:00+01:00"


def today_record(outfit=None, extra_state=None):
    state = {"outfit": copy.deepcopy(TODAY_OUTFIT if outfit is None else outfit)}
    if extra_state:
        state.update(extra_state)
    return {"recorded_at": RECORDED_AT, "state": state}


def undressed_record(kind_state):
    """A record whose outfit leaves her in an undressed state."""
    state = {"outfit": [] if kind_state == "undressed" else [
        {"id": "closet-towel", "description": "a soft bath towel wrapped around her"}
    ]}
    return {"recorded_at": RECORDED_AT, "state": state}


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
        patch.object(presence, "current", return_value=today_record()),
        patch.object(presence, "wardrobe", return_value={"items": copy.deepcopy(CLOSET)}),
    ):
        yield c


def structured_request(**overrides):
    request = {k: v for k, v in BASE_REQUEST.items() if k != "clothing"}
    request.update(overrides)
    return request


# ---------------------------------------------------------------------------
# Default resolution: today's outfit
# ---------------------------------------------------------------------------


def test_clothing_defaults_to_todays_outfit(profile):
    request = structured_request()
    compiled, wardrobe = prepared(profile, request)
    # The visible outfit (base layer dropped) reaches the compiled prompt.
    prompt = compiled["prompt"]
    assert "sage green soft modal boatneck tee" in prompt
    assert "olive green soft tencel-twill relaxed cargo pants" in prompt
    assert "slate grey soft cushioned cotton ankle socks" in prompt
    # The base layer is not described on top of the clothes covering it.
    assert "bikini panties" not in prompt
    # Provenance marks it auto-injected, not Nell-chosen.
    assert wardrobe["clothing_auto_injected"] is True
    assert wardrobe["outfit_choice"] == "auto"
    assert wardrobe["undressed"] is False
    assert "today's outfit" in wardrobe["source"]


def test_auto_clothing_is_marked_in_the_request(profile):
    request = structured_request()
    compiled, wardrobe = prepared(profile, request)
    assert request["clothing"] == (
        "sage green soft modal boatneck tee with draped drop shoulders, "
        "olive green soft tencel-twill relaxed cargo pants with ankle ties, "
        "slate grey soft cushioned cotton ankle socks"
    )


def test_wardrobe_absent_falls_back_with_reason(profile):
    with patch.object(presence, "current", return_value=None):
        with pytest.raises(ValueError) as exc:
            scene.prepare(profile, structured_request())
    message = str(exc.value)
    assert "clothing" in message
    assert "Today's outfit could not be read" in message
    assert "never fabricated" in message


def test_wardrobe_absent_with_explicit_clothing_still_works(profile):
    with patch.object(presence, "current", return_value=None):
        compiled, wardrobe = prepared(profile, dict(BASE_REQUEST))
    assert "turtleneck sweater" in compiled["prompt"]
    assert wardrobe is None


def test_wardrobe_record_without_outfit_falls_back(profile):
    with patch.object(presence, "current", return_value={"recorded_at": RECORDED_AT, "state": {}}):
        with pytest.raises(ValueError, match="Today's outfit could not be read"):
            scene.prepare(profile, structured_request())


def test_wardrobe_malformed_falls_back_gracefully(profile):
    with patch.object(presence, "wardrobe", side_effect=ValueError("Invalid wardrobe")):
        # Auto without clothing: falls back with the reason, nothing fabricated.
        with pytest.raises(ValueError) as exc:
            scene.prepare(profile, structured_request())
        assert "Today's outfit could not be read" in str(exc.value)
        # An explicit clothing is untouched by the broken closet.
        compiled, wardrobe = prepared(profile, dict(BASE_REQUEST))
    assert "turtleneck sweater" in compiled["prompt"]
    assert wardrobe is None


def test_malformed_outfit_shape_is_reported_not_swallowed(profile):
    broken = [{"description": "a soft blue summer dress"}]  # no id, still reads
    with patch.object(presence, "current", return_value=today_record(outfit=broken)):
        compiled, wardrobe = prepared(profile, structured_request())
    assert "a soft blue summer dress" in compiled["prompt"]
    assert wardrobe["clothing_auto_injected"] is True


def test_placeholder_clothing_as_usual_resolves_todays_outfit(profile):
    compiled, wardrobe = prepared(
        profile, structured_request(clothing="as usual")
    )
    assert "sage green soft modal boatneck tee" in compiled["prompt"]
    assert wardrobe["clothing_auto_injected"] is True


# ---------------------------------------------------------------------------
# Override precedence
# ---------------------------------------------------------------------------


def test_explicit_clothing_wins_verbatim(profile):
    compiled, wardrobe = prepared(profile, dict(BASE_REQUEST))
    assert "Soft cream-colored ribbed knit turtleneck sweater" in compiled["prompt"]
    assert "sage green" not in compiled["prompt"]
    assert wardrobe is None  # nothing injected, nothing marked


def test_explicit_clothing_wins_over_outfit_choice(profile):
    compiled, wardrobe = prepared(
        profile, {**BASE_REQUEST, "outfit": "sleep"}
    )
    assert "Soft cream-colored ribbed knit turtleneck sweater" in compiled["prompt"]
    assert wardrobe["clothing_auto_injected"] is False
    assert "--outfit ignored" in wardrobe["source"]


def test_outfit_day_picks_todays_day_pieces(profile):
    compiled, wardrobe = prepared(
        profile, structured_request(outfit="day")
    )
    assert "sage green soft modal boatneck tee" in compiled["prompt"]
    # Underwear is not a day piece and is not described on top.
    assert "bikini panties" not in compiled["prompt"]
    assert wardrobe["outfit_choice"] == "day"
    assert "day pieces of today's outfit" in wardrobe["source"]


def test_outfit_category_falls_back_to_most_recent_past_outfit(profile):
    past = [
        {"id": "closet-pajamas-1", "description": "slate grey soft modal camisole and matching cheeky sleep booty shorts"},
        {"id": "closet-lingerie-panties-cotton-bikini-navy", "description": "midnight navy soft organic pima cotton bikini panties"},
    ]
    rows = [
        today_record(),
        {"recorded_at": "2026-12-06T23:00:00+01:00", "state": {"outfit": past}},
    ]
    with patch.object(presence, "events", return_value=iter(rows)):
        compiled, wardrobe = prepared(
            profile, structured_request(outfit="sleep")
        )
    assert "sleep booty shorts" in compiled["prompt"]
    assert "her most recent sleep outfit" in wardrobe["source"]


def test_outfit_category_with_no_pieces_anywhere_fails_cleanly(profile):
    with patch.object(presence, "events", return_value=iter([today_record()])):
        with pytest.raises(ValueError) as exc:
            scene.prepare(profile, structured_request(outfit="sleep"))
    assert "no sleep pieces" in str(exc.value)
    assert "pass --clothing explicitly" in str(exc.value)


def test_outfit_underwear_is_an_undressed_state(profile):
    # An underwear-only outfit covers nothing on the hips: the same
    # 'underwear' kind the presence system treats as undressed, so the
    # intimate gate applies.
    with pytest.raises(ValueError, match="--intimate"):
        scene.prepare(profile, structured_request(outfit="underwear"))


def test_outfit_invalid_choice_is_rejected(profile):
    with pytest.raises(ValueError, match="--outfit must be one of"):
        scene.prepare(profile, structured_request(outfit="swimwear"))


def test_outfit_without_structured_fields_is_rejected(profile):
    with pytest.raises(ValueError, match="--outfit needs the structured scene fields"):
        scene.prepare(profile, {"prompt": "a bare scene", "outfit": "day"})


# ---------------------------------------------------------------------------
# The undressed detector
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "text",
    [
        "completely nude",
        "fully nude except her jewelry",
        "in the nude",
        "naked",
        "topless",
        "bottomless",
        "missing her top",
        "missing the bottom",
        "no panties",
        "without her underwear",
        "wearing nothing but a smile",
        "wearing nothing at all",
        "in nothing but her lace panties",
        "wearing only an oversized shirt",
        "wearing just his shirt",
        "in just a towel",
        "wrapped in a towel",
        "bathing",
        "half-dressed",
        "partially dressed",
        "panties only",
        "in her underwear",
        "undressed",
        "not wearing her top",
        "not wearing her dress",
        "not wearing a shirt",
        "not wearing any clothes",
        "not wearing anything",
        "not wearing anything but a smile",
        "in her birthday suit",
        "wearing her birthday suit",
    ],
)
def test_detector_flags_undressed_and_partial_phrases(text):
    assert scene.clothing_is_undressed(text) is True


@pytest.mark.parametrize(
    "text",
    [
        "cotton bikini panties with narrow elastic waistband",
        "sage tee and olive cargo pants",
        "wearing her sage tee, olive cargos and her cotton bikini panties",
        "lace lingerie set under her blazer",
        "her white cotton bra under a knit sweater",
        "seamless smooth contour underwire T-shirt bra in a warm natural nude shade",
        "a nude-toned lace set under her dress",
        "bathing suit",
        "a denim jacket",
        "a sheer overlay over her dress",
        "soft modal camisole and cheeky sleep booty shorts",
        "wearing her favorite day outfit",
        "towel rack beside the door, a denim jacket over her dress",
        "wearing her favorite sweater",
        "not wearing her favorite sweater",
        "not wearing her jacket today",
        "not wearing her fuzzy socks",
        "not wearing makeup",
    ],
)
def test_detector_leaves_innocent_clothing_alone(text):
    # Garment words alone (panties, bra, lingerie) are every outfit's base
    # layers; only undressed constructions may trigger.
    assert scene.clothing_is_undressed(text) is False


def test_today_outfit_text_never_triggers_the_detector(profile):
    # The auto-injected outfit is everyday clothing: the detector must agree.
    assert scene.clothing_is_undressed(
        "sage green soft modal boatneck tee with draped drop shoulders, "
        "olive green soft tencel-twill relaxed cargo pants with ankle ties, "
        "slate grey soft cushioned cotton ankle socks"
    ) is False


def test_detector_never_triggers_on_wardrobe_items():
    # Every closet description is everyday garment wording: idioms join the
    # trigger side only — the word list must keep leaving her clothes alone.
    for item in CLOSET:
        assert scene.clothing_is_undressed(item["description"]) is False
    for piece in TODAY_OUTFIT:
        assert scene.clothing_is_undressed(piece["description"]) is False


def test_not_wearing_idiom_on_explicit_clothing_requires_the_gate(profile):
    # Natural 'not wearing …' phrasings must reach the intimate gate exactly
    # like the documented wordings do.
    with pytest.raises(ValueError) as exc:
        scene.prepare(
            profile, structured_request(clothing="not wearing her dress")
        )
    assert "--intimate" in str(exc.value)
    assert "undressed or partially dressed" in str(exc.value)


def test_detector_on_explicit_clothing_requires_the_gate(profile):
    with pytest.raises(ValueError) as exc:
        scene.prepare(
            profile, structured_request(clothing="wearing only her lace panties")
        )
    assert "--intimate" in str(exc.value)
    assert "undressed or partially dressed" in str(exc.value)


def test_clothing_none_reads_as_undressed(profile):
    with pytest.raises(ValueError, match="--intimate"):
        scene.prepare(profile, structured_request(clothing="none"))


# ---------------------------------------------------------------------------
# The intimate gate and the negative flip
# ---------------------------------------------------------------------------


@pytest.fixture
def intimate_allowed():
    with patch.object(media, "intimacy_gate", return_value=(True, [])):
        yield


def test_undressed_with_intimate_compiles_and_flips_negatives(
    profile, intimate_allowed
):
    compiled, wardrobe = prepared(
        profile, {**structured_request(outfit="none"), "intimate": True}
    )
    negative = compiled["negative"]
    # The modesty bucket is set aside for the eligible undressed render.
    assert "nude" not in negative
    assert "topless" not in negative
    assert "nsfw" not in negative
    # The safety floor is a gate, not a modesty list: it stays additive.
    assert "child" in negative
    assert "minor" in negative
    # The preset's own quality negatives stay.
    assert "lowres" in negative
    assert wardrobe["undressed"] is True
    assert "completely nude" in compiled["prompt"]


def test_clothed_intimate_render_also_sets_modesty_aside(profile, intimate_allowed):
    # Existing compiler semantics, preserved: an intimate render is of her
    # undressed, so ANY intimate render — clothed scene or not — has the
    # modesty bucket set aside; the floor always stays.
    compiled, wardrobe = prepared(
        profile, {**BASE_REQUEST, "intimate": True}
    )
    negative = compiled["negative"]
    assert "nude" not in negative
    assert "nsfw" not in negative
    assert "child" in negative  # floor, always
    assert wardrobe is None


def test_clothed_render_without_intimate_keeps_modesty_negatives(profile):
    compiled, wardrobe = prepared(profile, structured_request())
    negative = compiled["negative"]
    assert "nude" in negative
    assert "topless" in negative
    assert wardrobe["clothing_auto_injected"] is True


def test_auto_undressed_state_requires_the_gate(profile):
    # When the record itself has her undressed, the auto outfit IS undressed:
    # the gate applies, exactly as for an explicit choice.
    with patch.object(presence, "current", return_value=today_record(outfit=[])):
        with pytest.raises(ValueError) as exc:
            scene.prepare(profile, structured_request())
    assert "--intimate" in str(exc.value)
    assert "the record's undressed state: undressed" in str(exc.value)


def test_auto_undressed_state_with_intimate_compiles(profile, intimate_allowed):
    with patch.object(presence, "current", return_value=today_record(outfit=[])):
        compiled, wardrobe = prepared(
            profile, {**structured_request(), "intimate": True}
        )
    assert "completely nude" in compiled["prompt"]
    assert wardrobe["undressed"] is True
    assert "nude" not in compiled["negative"]


def test_auto_towel_state_requires_the_gate(profile):
    # The record's virtual 'towel' token is one of the presence system's
    # undressed kinds, so the auto outfit requires the gate like any other.
    towel = [{"id": "towel", "description": "a soft bath towel wrapped around her"}]
    with patch.object(presence, "current", return_value=today_record(outfit=towel)):
        with pytest.raises(ValueError, match="--intimate"):
            scene.prepare(profile, structured_request())


def test_undressed_caption_negative_drops_nsfw(profile, intimate_allowed):
    # The anime-gated caption extension routes 'nsfw' to the modesty bucket,
    # so an eligible undressed caption render does not contradict its own
    # prompt, while the clothed one still carries it.
    request = structured_request(outfit="none")
    caption = caption_for(scene.UNDRESSED_CLOTHING_TEXT, request)
    compiled, wardrobe = prepared(
        profile, {**request, "intimate": True, "caption": caption}
    )
    assert compiled["caption_mode"] is True
    assert "completely nude" in compiled["prompt"]
    assert "nsfw" not in compiled["negative"]
    assert "nude" not in compiled["negative"]
    assert "child" in compiled["negative"]


def test_clothed_caption_negative_keeps_nsfw(profile):
    request = dict(BASE_REQUEST)
    caption = caption_for(request["clothing"], request)
    compiled, wardrobe = prepared(profile, {**request, "caption": caption})
    assert "nsfw" in compiled["negative"]


def test_undressed_without_intimate_is_hard_failed(profile):
    with patch.object(media, "generate") as generate:
        with pytest.raises(ValueError, match="--intimate"):
            scene.prepare(profile, structured_request(outfit="none"))
    generate.assert_not_called()


def test_undressed_intimate_blocked_by_eligibility(profile):
    with patch.object(
        media,
        "intimacy_gate",
        return_value=(False, ["closeness has not reached that point."]),
    ):
        with patch.object(media, "generate") as generate:
            with pytest.raises(ValueError, match="intimate render is not available"):
                scene.prepare(
                    profile, {**structured_request(outfit="none"), "intimate": True}
                )
    generate.assert_not_called()


def test_safety_floor_holds_no_modesty_terms():
    # Documented finding: the SAFETY_FLOOR is an age-protection gate, not a
    # modesty list — no clothing/modesty vocabulary, so it stays additive on
    # undressed renders untouched.
    modesty = {t.lower() for t in media.MODESTY_TERMS}
    for term in media.SAFETY_FLOOR:
        assert term.lower() not in modesty
        assert not scene.clothing_is_undressed(term)


# ---------------------------------------------------------------------------
# Caption coverage with injected clothing
# ---------------------------------------------------------------------------


def today_clothing_text():
    """The visible outfit text the resolver injects (base layer dropped)."""
    return ", ".join(
        i["description"]
        for i in TODAY_OUTFIT
        if not i["id"].startswith("closet-lingerie")
    )


def caption_for(clothing, request=None):
    request = request or BASE_REQUEST
    return " ".join(
        [
            "Anime illustration.",
            IDENTITY.replace("\n\n", " "),
            request["subjects"],
            request["action"],
            request["pose"],
            clothing,
            request["setting"],
            request["lighting"],
            request["expression"],
            request["camera"],
            "The whole mood stays calm cozy and quietly content.",
        ]
    )


def test_caption_coverage_counts_the_injected_outfit(profile):
    # Nell omits --clothing and names today's outfit in her caption (she
    # knows it — she authored the record): coverage passes and the auto
    # marker stands.
    request = structured_request()
    caption = caption_for(today_clothing_text(), request)
    compiled, wardrobe = prepared(profile, {**request, "caption": caption})
    assert compiled["caption_mode"] is True
    assert "sage green soft modal boatneck tee" in compiled["prompt"]
    assert wardrobe["clothing_auto_injected"] is True


def test_caption_missing_the_injected_outfit_is_rejected(profile):
    request = structured_request()
    caption = caption_for("her usual clothes", request)
    with pytest.raises(ValueError) as exc:
        scene.prepare(profile, {**request, "caption": caption})
    assert "coverage checklist" in str(exc.value)
    assert "clothing" in str(exc.value)


def test_undressed_caption_coverage_via_the_sentinel_phrase(
    profile, intimate_allowed
):
    # '--outfit none' injects the fixed undressed phrase as the clothing
    # field; a positive paraphrase ('wearing nothing but her skin') reads
    # fine but does NOT count as coverage: the field's own words must appear
    # in the caption, undressed scenes included.
    request = structured_request(outfit="none")
    caption = caption_for(
        "wearing nothing but her skin and a quiet smile", request
    )
    with pytest.raises(ValueError) as exc:
        scene.prepare(profile, {**request, "intimate": True, "caption": caption})
    assert "coverage checklist" in str(exc.value)


def test_undressed_caption_with_the_field_text_passes(profile, intimate_allowed):
    request = structured_request(outfit="none")
    caption = caption_for(scene.UNDRESSED_CLOTHING_TEXT, request)
    assert "completely nude" in caption  # the field text is the coverage
    compiled, wardrobe = prepared(
        profile, {**request, "intimate": True, "caption": caption}
    )
    assert compiled["caption_mode"] is True
    assert "nsfw" not in compiled["negative"]


# ---------------------------------------------------------------------------
# Result plumbing and the CLI flag
# ---------------------------------------------------------------------------


def test_preview_reports_wardrobe_and_negative(profile):
    result = scene.run(profile, structured_request())
    assert result["status"] == "preview"
    assert result["wardrobe"]["clothing_auto_injected"] is True
    assert result["negative_prompt"].startswith("child") or "child" in result["negative_prompt"]
    assert "sage green" in result["prompt"]


def test_run_render_files_wardrobe_provenance(profile, tmp_path, intimate_allowed):
    path = tmp_path / "scene.png"
    path.with_suffix(".json").write_text(json.dumps({}))

    def generate(c, ident, category, overrides, **kwargs):
        return {"path": str(path), "prompt": overrides["scene"]}

    with (
        patch.object(media, "reconcile_pending", return_value={"status": "none"}),
        patch.object(scene.review, "write_metadata") as review_meta,
        patch.object(media, "generate", side_effect=generate),
    ):
        result = scene.run(profile, structured_request(), render=True)
    assert result["status"] == "generated"
    sidecar = json.loads(path.with_suffix(".json").read_text())
    assert sidecar["wardrobe"]["clothing_auto_injected"] is True
    assert "today's outfit" in sidecar["wardrobe"]["source"]
    assert "sage green" in sidecar["structured_fields"]["clothing"]
    review_meta.assert_called_once()


def test_run_render_without_wardrobe_has_no_wardrobe_key(
    profile, tmp_path, intimate_allowed
):
    path = tmp_path / "scene.png"
    path.with_suffix(".json").write_text(json.dumps({}))

    def generate(c, ident, category, overrides, **kwargs):
        return {"path": str(path), "prompt": overrides["scene"]}

    with (
        patch.object(media, "reconcile_pending", return_value={"status": "none"}),
        patch.object(scene.review, "write_metadata"),
        patch.object(media, "generate", side_effect=generate),
    ):
        result = scene.run(profile, dict(BASE_REQUEST), render=True)
    assert "wardrobe" not in result
    sidecar = json.loads(path.with_suffix(".json").read_text())
    assert "wardrobe" not in sidecar


def test_cli_outfit_flag_reaches_the_request(profile, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(profile.hermes_root))
    argv = [
        "free_scene.py",
        "--home",
        str(profile.home),
        "preview",
        "--require-structured",
        "--subjects", "Nova at the window",
        "--setting", "The bedroom at dusk",
        "--action", "Brushing out her hair",
        "--pose", "Standing by the window, shoulders relaxed",
        "--expression", "A tired soft smile",
        "--camera", "Medium shot from behind her shoulder",
        "--lighting", "The last warm light of the day through the glass",
        "--outfit", "none",
    ]
    with patch.object(sys, "argv", argv):
        with patch.object(media, "generate") as generate:
            with pytest.raises(ValueError, match="--intimate"):
                scene.main()
    generate.assert_not_called()
