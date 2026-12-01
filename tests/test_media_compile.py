"""Which moment each structured box describes when a picture is compiled."""

import copy
import io
import json
import pathlib
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

import companion_config as cc
import companion_media as media
import companion_portrait as portrait

RECORDED = {
    "identity": "adult woman, curly grey hair",
    "scene": "repotting a fern at the potting bench",
    "wardrobe": "a navy work apron",
    "feeling": "pleased with the new pot",
    "lighting": "a bare bulb over the potting bench",
    "camera": "low angle from beside the bench",
}
DRAFT = {
    "id": "draft",
    "provider": "comfyui",
    "endpoint": "http://127.0.0.1:8188",
    "parts": {"quality": "best quality"},
    "workflow": {},
    "mappings": {},
}


class CompileTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = pathlib.Path(self.tmp.name)
        self.c = cc.Companion(
            agent="Nova", human="Alex", hermes_root=root / "home", vault=root / "vault"
        )
        self.c.home.mkdir(parents=True, exist_ok=True)
        patcher = patch.object(portrait, "recorded_parts", return_value=dict(RECORDED))
        patcher.start()
        self.addCleanup(patcher.stop)

    def parts(self, overrides=None):
        return media.compile(self.c, overrides=overrides, draft=dict(DRAFT))["parts"]

    def test_a_requested_scene_does_not_inherit_the_recorded_light_framing_or_mood(
        self,
    ):
        parts = self.parts({"scene": "on the back steps at dawn with coffee"})
        self.assertEqual(parts["scene"], "on the back steps at dawn with coffee")
        self.assertEqual(
            [parts.get(k, "") for k in ("lighting", "camera", "feeling")], ["", "", ""]
        )

    def test_she_is_still_wearing_what_she_has_on(self):
        self.assertEqual(
            self.parts({"scene": "on the back steps"})["wardrobe"], "a navy work apron"
        )

    def test_boxes_passed_with_the_scene_fill_their_own_nodes(self):
        parts = self.parts(
            {
                "scene": "on the back steps",
                "lighting": "cool dawn light",
                "camera": "wide shot",
                "wardrobe": "jeans",
            }
        )
        self.assertEqual(
            (parts["lighting"], parts["camera"], parts["wardrobe"]),
            ("cool dawn light", "wide shot", "jeans"),
        )

    def test_without_a_requested_scene_the_recorded_moment_fills_every_box(self):
        parts = self.parts()
        for key in ("scene", "wardrobe", "feeling", "lighting", "camera"):
            self.assertEqual(parts[key], RECORDED[key])

    def test_a_photo_comes_back_with_the_line_that_sends_it(self):
        # Left to write the MEDIA line herself, a companion once sent a path to a
        # file that never existed and the reply arrived as bare alt text.
        made = {"path": "/vault/creations/image-studio/a.png", "file": "a.png"}
        argv = [
            "companion_portrait.py",
            "--home",
            str(self.c.home),
            "generate",
            "--scene",
            "on the back steps",
        ]
        out = io.StringIO()
        with (
            patch.object(sys, "argv", argv),
            patch.object(cc, "load", return_value=self.c),
            patch.object(media, "generate", return_value=dict(made)),
            redirect_stdout(out),
        ):
            portrait.main()
        result = json.loads(out.getvalue())
        self.assertEqual(next(iter(result)), "send")
        self.assertEqual(result["send"], "MEDIA:/vault/creations/image-studio/a.png")
        self.assertEqual(result["path"], made["path"])

    def test_what_she_has_on_beats_the_presets_default_outfit(self):
        # A preset's wardrobe dressed every picture in the same outfit, over the one
        # she had on.
        draft = dict(
            DRAFT, parts={"quality": "best quality", "wardrobe": "grey hoodie"}
        )
        parts = media.compile(
            self.c, overrides={"scene": "on the back steps"}, draft=draft
        )["parts"]
        self.assertEqual(parts["wardrobe"], "a navy work apron")
        with patch.object(
            portrait, "recorded_parts", return_value=dict(RECORDED, wardrobe="")
        ):
            parts = media.compile(
                self.c, overrides={"scene": "on the back steps"}, draft=draft
            )["parts"]
        self.assertEqual(parts["wardrobe"], "grey hoodie")

    def test_an_intimate_render_never_borrows_the_presets_outfit(self):
        # An empty recorded outfit used to take the preset's, so an intimate capture
        # came back in the preset's clothes.
        draft = dict(
            DRAFT,
            parts={"quality": "best quality", "wardrobe": "grey hoodie"},
            mappings={"negative": ["201", "text"]},
            workflow={"201": {"inputs": {"text": ""}}},
        )
        with (
            patch.object(
                portrait, "recorded_parts", return_value=dict(RECORDED, wardrobe="")
            ),
            patch.object(media, "intimacy_gate", return_value=(True, [])),
        ):
            parts = media.compile(self.c, draft=draft, intimate=True)["parts"]
        self.assertEqual(parts["wardrobe"], "")

    def test_an_intimate_render_takes_the_intimate_route_and_an_everyday_one_does_not(
        self,
    ):
        everyday = dict(DRAFT, id="everyday", category="anime")
        close = dict(DRAFT, id="close", category="realistic", mappings={"negative": ["201", "text"]},
                     workflow={"201": {"inputs": {"text": ""}}})  # fmt: skip
        (self.c.home / media.CONFIG).write_text(
            json.dumps({"version": 1, "presets": [everyday, close], "default_preset": "everyday",
                        "routes": {"portrait": "everyday", "intimate": "close"}}),
            encoding="utf-8",
        )  # fmt: skip
        self.assertEqual(
            media.compile(self.c, category="portrait")["preset"]["id"], "everyday"
        )
        with patch.object(media, "intimacy_gate", return_value=(True, [])):
            chosen = media.compile(self.c, category="portrait", intimate=True)[
                "preset"
            ]["id"]
        self.assertEqual(chosen, "close")

    def test_the_intimate_route_must_name_a_saved_preset(self):
        hosted = {"id": "everyday", "name": "Everyday", "category": "anime", "provider": "hermes",
                  "hermes_provider": "openai-codex", "parts": {}}  # fmt: skip
        saved = {"version": 1, "presets": [hosted]}
        media.validate(
            {**saved, "routes": {"intimate": "everyday"}}
        )  # a saved one: fine
        with self.assertRaisesRegex(ValueError, "routes must reference saved presets"):
            media.validate({**saved, "routes": {"intimate": "nobody"}})

    def test_a_preset_nobody_saved_is_named_with_the_ones_that_were(self):
        (self.c.home / media.CONFIG).write_text(
            json.dumps({"version": 1, "presets": [dict(DRAFT, id="studio")]}),
            encoding="utf-8",
        )
        with self.assertRaisesRegex(
            ValueError, r"no image preset called 'nightlight'.*studio"
        ):
            media.compile(self.c, "nightlight")

    def test_modesty_words_sort_into_the_bucket_she_may_set_aside(self):
        always, modesty = media.sort_negative(
            "blurry, child, nude, cleavage, provocative pose"
        )
        self.assertEqual(always, "blurry")
        self.assertEqual(modesty, "nude, cleavage, provocative pose")


SHOWERING = {"state": {"activity": "taking a shower", "outfit": [{"id": "bathing"}]}}
TOWEL = {
    "state": {
        "activity": "drying off",
        "outfit": [{"id": "towel", "description": "wrapped in a bath towel"}],
    }
}
DRESSED = {
    "state": {"activity": "reading", "outfit": [{"id": "x", "description": "jeans"}]}
}
NOT_YET = (False, "you are not there with Alex yet")


class UndressedPhotoTests(unittest.TestCase):
    """Asked for a photo while the record says she is undressed."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = pathlib.Path(tmp.name)
        self.c = cc.Companion(
            agent="Nova", human="Alex", hermes_root=root / "home", vault=root / "vault"
        )
        self.c.home.mkdir(parents=True, exist_ok=True)

    def run_generate(self, *flags, now=SHOWERING, allowed=NOT_YET):
        import companion_presence as presence

        argv = [
            "companion_portrait.py",
            "--home",
            str(self.c.home),
            "generate",
            "--scene",
            "after a shower",
            *flags,
        ]
        made = {"path": "/vault/a.png", "file": "a.png"}
        with (
            patch.object(sys, "argv", argv),
            patch.object(cc, "load", return_value=self.c),
            patch.object(presence, "current", return_value=now),
            patch.object(presence, "wardrobe", return_value={"items": []}),
            patch.object(
                portrait,
                "undressed_render_allowed",
                **(
                    {"side_effect": allowed}
                    if callable(allowed)
                    else {"return_value": allowed}
                ),
            ),
            patch.object(media, "generate", return_value=made) as generate,
            redirect_stdout(io.StringIO()),
        ):
            portrait.main()
        return generate.call_args

    def test_not_yet_is_said_rather_than_painted_over_with_clothes(self):
        with self.assertRaisesRegex(
            ValueError,
            "in the bath or shower.*not a photo you are ready to send Alex: you are not there with Alex yet",
        ):
            self.run_generate()

    def test_the_refusal_is_hers_to_say_never_a_setting(self):
        with self.assertRaisesRegex(
            ValueError, "never explain it as a setting, a filter or a model"
        ):
            self.run_generate()

    def test_it_offers_only_what_she_could_really_send(self):
        with self.assertRaisesRegex(ValueError, "one once you are dressed"):
            self.run_generate()
        towel_only = lambda c, kind=None: (True, "") if kind == "towel" else NOT_YET
        with self.assertRaisesRegex(
            ValueError, "one wrapped in a towel once you are out.*promise"
        ):
            self.run_generate(allowed=towel_only)

    def test_once_it_is_hers_to_choose_the_refusal_names_how(self):
        with self.assertRaisesRegex(ValueError, "--intimate"):
            self.run_generate(allowed=(True, ""))

    def test_a_towel_she_is_ready_to_send_is_photographed_as_it_is(self):
        towel_only = lambda c, kind=None: (True, "") if kind == "towel" else NOT_YET
        call = self.run_generate(now=TOWEL, allowed=towel_only)
        self.assertFalse(call.kwargs["intimate"])

    def test_a_towel_she_is_not_ready_to_send_is_refused(self):
        with self.assertRaisesRegex(
            ValueError, "in a towel right now.*not a photo you are ready to send"
        ):
            self.run_generate(now=TOWEL)

    def test_a_photo_cannot_dress_her_in_something_she_does_not_have_on(self):
        # A flag that dressed her for the picture could show a dress she does not have on.
        with self.assertRaisesRegex(
            ValueError, "A photo shows what you have on: jeans.*change first"
        ):
            self.run_generate("--wardrobe", "the white dress", now=DRESSED)
        with self.assertRaisesRegex(
            ValueError, "what you have on: in the bath or shower"
        ):
            self.run_generate("--wardrobe", "a striped beach towel")

    def test_with_nothing_recorded_the_wardrobe_still_describes_her(self):
        call = self.run_generate("--wardrobe", "a yellow raincoat", now=None)
        self.assertEqual(call.args[3]["wardrobe"], "a yellow raincoat")

    def test_an_intimate_photo_she_chose_has_no_wardrobe_box(self):
        call = self.run_generate("--intimate", allowed=(True, ""))
        self.assertTrue(call.kwargs["intimate"])
        self.assertEqual(call.args[3]["wardrobe"], "")

    def test_an_intimate_photo_is_refused_before_anything_renders_when_not_allowed(
        self,
    ):
        with self.assertRaisesRegex(
            ValueError, "not a photo you are ready to send Alex"
        ):
            self.run_generate("--intimate", now=DRESSED)

    def test_no_record_at_all_is_not_undressed(self):
        call = self.run_generate(now=None)
        self.assertFalse(call.kwargs["intimate"])

    def test_dirty_moss_lora_stack_stays_enabled_for_every_scene(self):
        expected = {
            "Moss/ultra_real_moss_v3.safetensors": (0.5, True),
            "Moss/agrip_v1-MOSS.safetensors": (0.7, True),
            "Moss/anal_assitant_V1.safetensors": (0.4, True),
            "PornMaster_Moss_Insertion_V1.safetensors": (0.4, True),
            "Moss/moss_cumonface_60epoc-k3nk.safetensors": (0.6, True),
            "Moss/influencergram_v35.safetensors": (1.0, True),
        }
        loras = [
            {"name": name, "strength": weight, "enabled": enabled, "triggers": ""}
            for name, (weight, enabled) in expected.items()
        ]
        draft = {
            "id": "draft",
            "provider": "comfyui",
            "endpoint": "http://127.0.0.1:8188",
            "parts": {"quality": "best quality"},
            "mappings": {"negative": ["1", "text"]},
            "workflow": {
                "1": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
                "11": {
                    "class_type": "AUSBOSS_NODES_LoraLoader",
                    "inputs": {"loras": json.dumps(loras), "on_missing": "skip"},
                },
            },
        }

        def compiled_stack(*, intimate=False):
            result = media.compile(self.c, draft=draft, intimate=intimate)
            self.assertEqual(result["workflow"]["11"]["inputs"]["on_missing"], "skip")
            loaded = json.loads(result["workflow"]["11"]["inputs"]["loras"])
            return {row["name"]: (row["strength"], row["enabled"]) for row in loaded}

        self.assertEqual(compiled_stack(), expected)
        with patch.object(media, "intimacy_gate", return_value=(True, [])):
            self.assertEqual(compiled_stack(intimate=True), expected)

    def test_moss_anime_only_harem_routing(self):
        base_wf = {"1": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}}}
        cfg = {
            "version": 1,
            "presets": [
                {
                    "id": "moss-realistic",
                    "name": "Dirty Moss v2",
                    "provider": "comfyui",
                    "endpoint": "http://127.0.0.1:8188",
                    "category": "realistic",
                    "parts": {},
                    "workflow": base_wf,
                    "mappings": {"prompt": ["1", "text"]},
                },
                {
                    "id": "moss-miaomiao",
                    "name": "MiaoMiao Harem MOSS",
                    "provider": "comfyui",
                    "endpoint": "http://127.0.0.1:8188",
                    "category": "anime",
                    "parts": {},
                    "workflow": base_wf,
                    "mappings": {"prompt": ["1", "text"]},
                },
            ],
            "routes": {
                "portrait": "moss-realistic",
                "realistic": "moss-realistic",
                "anime": "moss-miaomiao",
                "landscape": "moss-realistic",
                "other": "moss-realistic",
            },
            "default_preset": "moss-realistic",
        }
        media.save(self.c, cfg, media.revision(self.c))
        for cat in ("portrait", "realistic", "landscape", "other"):
            self.assertEqual(
                media.compile(self.c, category=cat)["preset"]["id"], "moss-realistic"
            )
        self.assertEqual(
            media.compile(self.c, category="anime")["preset"]["id"], "moss-miaomiao"
        )

    def test_miaomiao_workflow_uses_auraflow_not_sd3_shift(self):
        wf_path = (
            pathlib.Path(__file__).resolve().parents[1]
            / "contrib/conversation-images/miaomiao_harem_moss_workflow.json"
        )
        preset = json.loads(wf_path.read_text())
        self.assertEqual(preset["cfg"], 4.0)
        wf = preset["workflow"]
        classes = {n["class_type"] for n in wf.values()}
        self.assertNotIn("ModelSamplingSD3", classes)
        self.assertEqual(wf["shift"]["class_type"], "ModelSamplingAuraFlow")
        self.assertEqual(wf["shift"]["inputs"]["shift"], 5.0)
        self.assertEqual(wf["shift"]["inputs"]["sampling"], "flow")
        self.assertEqual(wf["shift"]["inputs"]["model"], ["slg", 0])
        self.assertEqual(wf["slg"]["inputs"]["model"], ["11", 0])
        self.assertEqual(wf["11"]["class_type"], "AUSBOSS_NODES_LoraLoader")
        self.assertEqual(wf["11"]["inputs"]["model"], ["10", 0])
        self.assertEqual(wf["39_29"]["inputs"]["cfg"], 4.0)
        self.assertEqual(
            wf["10"]["inputs"]["unet_name"],
            "Moss/OneObsession_MOSS_SFT_v1-INT8.safetensors",
        )
        self.assertEqual(wf["39_29"]["inputs"]["steps"], 40)
        self.assertEqual(wf["39_29"]["inputs"]["sampler_name"], "euler")
        self.assertEqual(wf["39_29"]["inputs"]["scheduler"], "simple")
        loras = json.loads(wf["11"]["inputs"]["loras"])
        self.assertEqual(
            [item["name"] for item in loras],
            [
                "Moss/SKP_mossv2.safetensors",
                "Moss/SKP_MOS_Dv1.safetensors",
                "Moss/BunnySlop_MOSS.safetensors",
                "Moss/BunnyMid_MOSS.safetensors",
            ],
        )
        self.assertEqual([item["strength"] for item in loras], [0.25, 0.25, 0.65, 0.75])
        self.assertEqual(
            [item["triggers"] for item in loras], ["", "", "@sl0p", "@m1d"]
        )
        self.assertTrue(all(item["enabled"] for item in loras))
        self.assertIn("2D anime illustration", preset["parts"]["quality"])
        self.assertIn("photorealistic", preset["negative"])
        self.assertIn("2D anime illustration", wf["41_17"]["inputs"]["text"])
        self.assertIn("2D anime illustration", wf["41_19"]["inputs"]["text"])
        compiled = media.compile(self.c, draft=preset)
        compiled_loras = json.loads(compiled["workflow"]["11"]["inputs"]["loras"])
        self.assertEqual(len(compiled_loras), 4)
        self.assertTrue(all(item["enabled"] for item in compiled_loras))


if __name__ == "__main__":
    unittest.main()


class WaitingRenderTests(unittest.TestCase):
    """A render someone is waiting for (an intimate one, mid-exchange) says so to ComfyUI in extra_data, so a switch
    in front of several machines can keep it off the slowest; an everyday one is a plain prompt.
    """

    def test_an_everyday_render_is_a_plain_prompt(self):
        self.assertEqual(
            media.prompt_payload({"1": {}}, "c1"),
            {"prompt": {"1": {}}, "client_id": "c1"},
        )

    def test_a_waited_for_render_says_so(self):
        body = media.prompt_payload({"1": {}}, "c1", waiting=True)
        self.assertEqual(body["extra_data"], {"tamanitomo": {"waiting": True}})
        self.assertEqual((body["prompt"], body["client_id"]), ({"1": {}}, "c1"))


class CanonicalPresetTests(unittest.TestCase):
    """A preset with no nodes of its own renders the host's copy of the graph."""

    HOST_GRAPH = {
        "3": {
            "class_type": "AUSBOSS_NODES_Text",
            "inputs": {"text": ""},
            "_meta": {"title": "PROMPT_POS"},
        },
        "39_77": {
            "class_type": "AUSBOSS_NODES_Text",
            "inputs": {"text": ""},
            "_meta": {"title": "PROMPT_NEG"},
        },
        "4": {
            "class_type": "AUSBOSS_NODES_Seed",
            "inputs": {"seed": 1},
            "_meta": {"title": "SEED"},
        },
        "5": {
            "class_type": "AUSBOSS_NODES_Resolution",
            "inputs": {"width": 832, "height": 1216},
            "_meta": {"title": "RESOLUTION"},
        },
        "39_29": {
            "class_type": "KSampler",
            "inputs": {"steps": 18, "cfg": 5, "denoise": 1, "seed": ["4", 0]},
            "_meta": {"title": "SAMPLER"},
        },
    }

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = pathlib.Path(self.tmp.name)
        self.c = cc.Companion(
            agent="Nova", human="Alex", hermes_root=root / "home", vault=root / "vault"
        )
        self.c.home.mkdir(parents=True, exist_ok=True)
        patcher = patch.object(portrait, "recorded_parts", return_value=dict(RECORDED))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.preset = {
            "id": "moss",
            "name": "Moss",
            "category": "realistic",
            "provider": "comfyui",
            "endpoint": "http://192.168.100.20:8188",
            "canonical": "dirty-moss_api.json",
            "parts": {"quality": "best quality"},
            "mappings": {
                "prompt": ["PROMPT_POS", "text"],
                "negative": ["PROMPT_NEG", "text"],
                "seed": ["SEED", "seed"],
                "width": ["RESOLUTION", "width"],
                "height": ["RESOLUTION", "height"],
                "steps": ["SAMPLER", "steps"],
            },
        }

    def test_the_preset_holds_no_nodes_of_its_own_when_it_names_the_hosts_copy(self):
        with patch.object(
            media.comfy_canonical,
            "load",
            return_value=copy.deepcopy(self.HOST_GRAPH),
        ) as load:
            result = media.compile(self.c, draft=dict(self.preset))
        self.assertEqual(load.call_args.args[0], "dirty-moss_api.json")
        self.assertEqual(load.call_args.kwargs["base"], "http://192.168.100.20:8188")
        self.assertNotIn("workflow", self.preset)

    def test_each_input_lands_on_the_node_the_host_titled(self):
        preset = {**self.preset, "width": 1024, "height": 1536, "steps": 30}
        with patch.object(
            media.comfy_canonical,
            "load",
            return_value=copy.deepcopy(self.HOST_GRAPH),
        ):
            compiled = media.compile(self.c, draft=preset)
        titled = {
            node["_meta"]["title"]: node["inputs"]
            for node in compiled["workflow"].values()
            if node.get("_meta")
        }
        self.assertEqual(titled["PROMPT_POS"]["text"], compiled["prompt"])
        self.assertEqual(titled["RESOLUTION"]["width"], 1024)
        self.assertEqual(titled["RESOLUTION"]["height"], 1536)
        self.assertEqual(titled["SAMPLER"]["steps"], 30)
        self.assertTrue(titled["PROMPT_NEG"]["text"])

    def test_a_title_the_host_does_not_expose_is_refused_before_anything_renders(self):
        preset = {
            **self.preset,
            "mappings": {"prompt": ["PROMPT_POSITIVE", "text"]},
        }
        with patch.object(
            media.comfy_canonical,
            "load",
            return_value=copy.deepcopy(self.HOST_GRAPH),
        ):
            with self.assertRaises(ValueError) as caught:
                media.compile(self.c, draft=preset)
        self.assertIn("PROMPT_POSITIVE", str(caught.exception))

    def test_a_canonical_preset_is_valid_without_a_graph_and_refuses_a_path(self):
        media.validate(
            {
                "version": 1,
                "presets": [dict(self.preset)],
                "routes": {},
                "default_preset": "moss",
            }
        )
        with self.assertRaises(ValueError):
            media.validate(
                {
                    "version": 1,
                    "presets": [{**self.preset, "canonical": "../etc/passwd_api.json"}],
                    "routes": {},
                    "default_preset": "moss",
                }
            )
