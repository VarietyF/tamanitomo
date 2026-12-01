"""Non-delivering coverage for Nell's explicit two-stage video route."""

import copy
import importlib.util
from pathlib import Path
from unittest.mock import patch

import pytest

ROOT = Path(__file__).resolve().parents[1]


def load(name):
    path = ROOT / "contrib/conversation-images" / f"{name}.py"
    spec = importlib.util.spec_from_file_location("conversation_video_" + name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


video = load("companion_video")
routing = load("image_routing")


HOST_GRAPH = {
    "1": {"class_type": "UNETLoader", "inputs": {"unet_name": video.MODEL}},
    "5": {
        "class_type": "LoadImage",
        "inputs": {"image": "template.png"},
        "_meta": {"title": "INPUT_IMAGE"},
    },
    "6": {
        "class_type": "MiniMaxH3ImageToVideo",
        "inputs": {
            "first_frame": ["5", 0],
            "prompt": "",
            "width": 512,
            "height": 640,
            "length": 124,
        },
        "_meta": {"title": "MOTION"},
    },
    "7": {
        "class_type": "RandomNoise",
        "inputs": {"noise_seed": 1},
        "_meta": {"title": "SEED"},
    },
    "14": {
        "class_type": "CreateVideo",
        "inputs": {"images": ["12", 0], "fps": 24, "codec": "h264"},
        "_meta": {"title": "VIDEO_OUT"},
    },
    "15": {
        "class_type": "SaveVideo",
        "inputs": {
            "video": ["14", 0],
            "filename_prefix": "template",
            "format": "mp4",
            "format.codec": "h264",
        },
        "_meta": {"title": "FILENAME_PREFIX"},
    },
}


def titled(graph):
    return {
        node["_meta"]["title"]: node["inputs"]
        for node in graph.values()
        if node.get("_meta")
    }


def test_each_video_input_lands_on_the_node_the_host_titled():
    with patch.object(
        video.comfy_canonical, "load", return_value=copy.deepcopy(HOST_GRAPH)
    ) as load:
        graph = video.workflow(
            "still.png", "A slow pan, hair and curtains move gently.", seed=7
        )
    assert load.call_args.args[0] == video.CANONICAL
    assert load.call_args.kwargs["base"] == video.COMFY
    nodes = titled(graph)
    assert nodes["INPUT_IMAGE"]["image"] == "still.png"
    assert nodes["MOTION"]["prompt"] == "A slow pan, hair and curtains move gently."
    assert nodes["MOTION"]["length"] == 124
    assert nodes["SEED"]["noise_seed"] == 7
    assert nodes["VIDEO_OUT"]["fps"] == 24
    assert nodes["FILENAME_PREFIX"]["filename_prefix"].startswith(
        "tamanitomo/nell/video/"
    )
    assert not any(
        node["class_type"] == "LoraLoaderModelOnly" for node in graph.values()
    )


def test_the_host_serves_the_canonical_h3_pair():
    base = video.COMFY
    try:
        graph = video.comfy_canonical.load(video.CANONICAL, base=base, timeout=5)
    except Exception as exc:
        pytest.skip("ComfyUI host unreachable: " + str(exc))
    nodes = {node["class_type"]: node["inputs"] for node in graph.values()}
    assert nodes["UNETLoader"]["unet_name"] == video.MODEL
    assert nodes["CLIPLoader"]["clip_name"] == video.CLIP
    assert nodes["MiniMaxH3ImageToVideo"]["first_frame"] == ["5", 0]
    assert nodes["MiniMaxH3ImageToVideo"]["length"] == 124
    assert nodes["CreateVideo"]["fps"] == 24
    assert nodes["SaveVideo"]["format"] == "mp4"
    assert nodes["SaveVideo"]["format.codec"] == "h264"
    assert {"INPUT_IMAGE", "MOTION", "SEED", "VIDEO_OUT", "FILENAME_PREFIX"} <= {
        node["_meta"]["title"] for node in graph.values() if node.get("_meta")
    }


def test_graph_preflight_is_read_only_and_rejects_missing_nodes():
    with patch.object(
        video, "api_json", side_effect=[{}, {"queue_running": [], "queue_pending": []}]
    ) as api:
        try:
            video.preflight()
        except ValueError as exc:
            assert "lacks required node" in str(exc)
        else:
            raise AssertionError("missing node schema was accepted")
    assert api.call_count == 2
    assert [call.args[0] for call in api.call_args_list] == ["/object_info", "/queue"]


def test_explicit_video_intent_selects_video_route_only_for_conversations(tmp_path):
    assert routing.video_requested("Please make a 5 second video from this scene")
    assert routing.video_requested("Animate this picture gently")
    assert not routing.video_requested("Please make a portrait")
    assert not routing.video_requested("Please don't create a video")
    assert not routing.video_requested("I do not want you to make a clip")
    assert not routing.video_requested("Don't animate this picture")
    assert not routing.video_requested("How do I make a video?")
    assert not routing.video_requested("What should I use to make a video?")
    assert not routing.video_requested("Please don’t create a video")
    assert "companion_video.py generate" in routing.video_route(tmp_path)
    context = (
        "To take a photo: OLD COMMAND. resend an old one. Eligibility unchanged."
        + routing.END
    )
    video_context = routing.adapt_context(
        context, "conversation", tmp_path, "make a 5 second video"
    )
    refused_context = routing.adapt_context(
        context, "conversation", tmp_path, "Please don't create a video"
    )
    refused_image_context = routing.adapt_context(
        context, "conversation", tmp_path, "Don't animate this picture"
    )
    tutorial_context = routing.adapt_context(
        context, "conversation", tmp_path, "What should I use to make a video?"
    )
    curly_refusal_context = routing.adapt_context(
        context, "conversation", tmp_path, "Please don’t create a video"
    )
    still_context = routing.adapt_context(
        context, "conversation", tmp_path, "make a portrait"
    )
    cron_context = routing.adapt_context(context, "cron", tmp_path, "make a video")
    assert "companion_video.py generate" in video_context
    assert "companion_video.py generate" not in refused_context
    assert "companion_video.py generate" not in refused_image_context
    assert "companion_video.py generate" not in tutorial_context
    assert "companion_video.py generate" not in curly_refusal_context
    assert "free_scene.py generate" in still_context
    assert cron_context == context


def test_video_intent_cannot_fabricate_media_path_in_instructions(tmp_path):
    instructions = routing.video_route(tmp_path)
    assert "include only its returned `MEDIA:<path>`" in instructions
    assert "Never print the command" in instructions
    assert "timeout` argument to 600" in instructions
    assert "124-frame grid at 24 fps (about 5.17 seconds)" in instructions
    assert "only returns it if ffprobe measures 4.95–5.05 seconds" in instructions
    assert "non-intimate clips only" in instructions


def test_video_still_stage_defaults_to_saved_dirty_moss_preset():
    request = {
        key: "detailed value"
        for key in (
            "subjects",
            "setting",
            "clothing",
            "action",
            "pose",
            "expression",
            "camera",
            "lighting",
        )
    }
    request["preset"] = "moss-miaomiao"
    still = video.still_request_for(request, request.keys())
    assert still["preset"] == "moss-realistic"
    assert still["require_structured"] is True


def test_video_review_preference_fails_closed_before_preflight():
    import companion_media_review as review

    with (
        patch.object(
            review, "preferences", return_value={"review_before_delivery": True}
        ),
        patch.object(video, "preflight") as preflight,
    ):
        try:
            video.generate(object(), valid_request())
        except ValueError as exc:
            assert "no video-aware review" in str(exc)
        else:
            raise AssertionError("review-enabled profile proceeded")
    preflight.assert_not_called()


def test_intimate_video_fails_closed_before_preflight():
    import companion_media_review as review

    with (
        patch.object(
            review, "preferences", return_value={"review_before_delivery": False}
        ),
        patch.object(video, "preflight") as preflight,
    ):
        try:
            request = valid_request()
            request["intimate"] = True
            video.generate(object(), request)
        except ValueError as exc:
            assert "Intimate video generation is disabled" in str(exc)
        else:
            raise AssertionError("intimate video proceeded without video review")
    preflight.assert_not_called()


def valid_request():
    return {
        "subjects": "An adult woman stands by a window",
        "setting": "A quiet apartment at dusk",
        "clothing": "A dark green wool sweater and black trousers",
        "action": "She turns toward the viewer",
        "pose": "Relaxed upright posture, one hand near the sill",
        "expression": "A calm and gentle smile",
        "camera": "Medium framing at eye level",
        "lighting": "Warm lamps and cool window light",
        "motion": "A slow camera push-in as she turns toward the viewer",
    }


def test_intimate_text_in_any_content_field_fails_before_preflight():
    import companion_media_review as review

    with (
        patch.object(
            review, "preferences", return_value={"review_before_delivery": False}
        ),
        patch.object(video, "preflight") as preflight,
    ):
        for key in video.CONTENT_FIELDS:
            for phrase in (
                "A nude and explicit scene",
                "A sexy pose",
                "A sexualized scene",
            ):
                unsafe = valid_request()
                unsafe[key] = phrase
                try:
                    video.generate(object(), unsafe)
                except ValueError as exc:
                    assert "Intimate video content is disabled" in str(exc)
                else:
                    raise AssertionError(
                        f"intimate content in {key} bypassed validation: {phrase}"
                    )
    preflight.assert_not_called()


def test_video_request_cannot_override_the_moss_still_preset():
    import companion_media_review as review

    with (
        patch.object(
            review, "preferences", return_value={"review_before_delivery": False}
        ),
        patch.object(video, "preflight") as preflight,
    ):
        request = valid_request()
        request["preset"] = "moss-miaomiao"
        try:
            video.generate(object(), request)
        except ValueError as exc:
            assert "preset" in str(exc).lower()
        else:
            raise AssertionError("JSON preset override was accepted")
    preflight.assert_not_called()


def test_non_text_content_field_is_rejected_before_preflight():
    import companion_media_review as review

    with (
        patch.object(
            review, "preferences", return_value={"review_before_delivery": False}
        ),
        patch.object(video, "preflight") as preflight,
    ):
        request = valid_request()
        request["details"] = ["nude scene"]
        try:
            video.generate(object(), request)
        except ValueError as exc:
            assert "details must be text" in str(exc)
        else:
            raise AssertionError("non-text details bypassed content validation")
    preflight.assert_not_called()


def test_post_response_timeout_cancels_client_supplied_prompt_uuid():
    calls = []

    def api(path, data=None, timeout=15):
        calls.append((path, data, timeout))
        if path == "/prompt":
            raise TimeoutError("simulated lost enqueue response")
        return {"cancelled": True}

    with patch.object(video, "api_json", side_effect=api):
        try:
            video.submit_video({"test": {"class_type": "Test", "inputs": {}}})
        except RuntimeError as exc:
            assert "targeted cancellation confirmed" in str(exc)
        else:
            raise AssertionError("lost POST response was accepted")
    posted_id = calls[0][1]["prompt_id"]
    assert calls[1][0] == f"/api/jobs/{posted_id}/cancel"
    assert calls[1][1] == {}
    assert calls[1][2] == 10
    import uuid

    uuid.UUID(posted_id)


def test_poll_transport_failure_cancels_the_known_job():
    with (
        patch.object(
            video, "wait_video", side_effect=OSError("simulated history timeout")
        ),
        patch.object(video, "api_json", return_value={"cancelled": True}) as api,
    ):
        try:
            video.run_with_cancel(
                "our-known-prompt", lambda: video.wait_video("our-known-prompt", 10)
            )
        except RuntimeError as exc:
            assert "targeted cancellation confirmed" in str(exc)
        else:
            raise AssertionError("poll transport failure escaped without cancellation")
    api.assert_called_once_with("/api/jobs/our-known-prompt/cancel", {}, timeout=10)


def test_video_timeout_raises_for_outer_prompt_scoped_cancellation():
    with (
        patch.object(video.time, "monotonic", side_effect=[0, 2]),
        patch.object(video, "api_json") as api,
    ):
        try:
            video.wait_video("our-prompt", 1)
        except TimeoutError as exc:
            assert "per-job deadline" in str(exc)
        else:
            raise AssertionError("expired H3 job did not time out")
    api.assert_called_once_with("/history/our-prompt", timeout=15)


def test_video_output_is_trimmed_to_five_seconds_and_120_frames():
    command = video.trim_command("input.mp4", "output.mp4")
    assert command[command.index("-t") + 1] == "5.000"
    assert command[command.index("-frames:v") + 1] == "120"
    assert command[command.index("-map", command.index("-map") + 1) + 1] == "0:a?"


def test_wait_video_reads_core_savevideo_images_output():
    history = {
        "p1": {
            "outputs": {
                "15": {
                    "images": [
                        {
                            "filename": "clip_00001_.mp4",
                            "subfolder": "tamanitomo/nell/video",
                            "type": "output",
                        }
                    ]
                }
            }
        }
    }
    with patch.object(video, "api_json", return_value=history):
        item = video.wait_video("p1", video.time.monotonic() + 5)
    assert item["filename"] == "clip_00001_.mp4"
    assert item["subfolder"] == "tamanitomo/nell/video"


def test_send_me_a_video_phrasing_selects_the_video_route():
    assert routing.video_requested("Send me a video of you dancing")
    assert routing.video_requested("can you show me a short clip of the rain")
    assert not routing.video_requested("Please don't send a video")
    assert not routing.video_requested("Send me that video from yesterday")


def test_martin_video_phrasings_select_video_route():
    assert routing.video_requested(
        "i just added a tool for you to work with, you should be able to generate small, 5 seconds videos too, not just pictures. can you try it for me please?"
    )
    assert routing.video_requested(
        "but, if my calculations are right, now you can really generate videos if you want"
    )
    assert routing.video_requested(
        "ok, take your time, but try it, generating whatever video you want"
    )
    assert routing.video_requested(
        "you should have access to a script named companion_video.py, if my informations are correct you need to use that to create videos(first a starting picture, than the 5 second video from it)"
    )
    assert routing.video_requested(
        "yes, definitely, call that script directly ... I just hope we can work out this video generation"
    )
    assert not routing.video_requested("Please don't generate videos")
    assert not routing.video_requested("I wonder if making a video is hard")


def test_video_cli_accepts_require_structured_seed_and_still(tmp_path):
    still = tmp_path / "still.png"
    still.write_bytes(b"fake-png")
    req = {
        "still": str(still),
        "motion": "Gentle hair movement and slow warm smile.",
        "seed": 42,
    }
    assert video.validate_video_request(req) == "Gentle hair movement and slow warm smile."
    bad_still = {"still": str(tmp_path / "missing.png"), "motion": "Gentle hair movement."}
    try:
        video.validate_video_request(bad_still)
    except ValueError as exc:
        assert "does not exist" in str(exc)
    else:
        raise AssertionError("missing --still was accepted")
