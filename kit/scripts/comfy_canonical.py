#!/usr/bin/env python3
"""The canonical ComfyUI workflows, read from the ComfyUI host itself.

VM205's ComfyUI keeps exactly one copy of each workflow: a UI pair for a person
to open, an API twin for a lane to run, and a `_meta.title` on every node a lane
is allowed to touch. Nothing here keeps a graph of its own, so a change made on
the host reaches every consumer on its next render instead of being copied by
hand into each one.

Titles are the contract. A lane names a title, never a node ID, so the host can
re-wire or re-ID a node without touching a consumer.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import tempfile
import urllib.parse
import urllib.request
import uuid

DEFAULT_BASE = "http://192.168.100.20:8188"
CACHE_DIR = "cache/comfy-canonical"


def cache_path(home, name):
    return Path(home) / CACHE_DIR / name


def _write_cache(path, graph):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(graph, handle)
    os.replace(tmp, path)


def load(name, base=None, home=None, timeout=10):
    """Return the host's API-format graph for `name`.

    The host is the source of truth. Its last good copy is kept only so a
    preview still composes while ComfyUI is down; a render always re-reads.
    """
    if not name or "/" in name or name.startswith("."):
        raise ValueError("Name a workflow file, not a path")
    base = (base or DEFAULT_BASE).rstrip("/")
    url = base + "/api/userdata/" + urllib.parse.quote("workflows/" + name, safe="")
    failure = None
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            graph = json.load(response)
    except Exception as exc:  # unreachable host, missing file, bad JSON
        failure = exc
        graph = None
        if home:
            cached = cache_path(home, name)
            if cached.is_file():
                graph = json.loads(cached.read_text(encoding="utf-8"))
    if graph is None:
        raise ValueError(
            "Cannot read the canonical workflow " + name + " from " + base + ": " + str(failure)
        )
    if not isinstance(graph, dict) or not graph:
        raise ValueError("The canonical workflow " + name + " is empty")
    if "nodes" in graph:
        raise ValueError(
            "The canonical workflow " + name + " is the visual editor format; "
            "its API twin is the one a lane renders"
        )
    for nid, node in graph.items():
        if not isinstance(node, dict) or not isinstance(node.get("class_type"), str):
            raise ValueError("The canonical workflow " + name + " has an invalid node " + str(nid))
        if not isinstance(node.get("inputs"), dict):
            raise ValueError("The canonical workflow " + name + " has no inputs on node " + str(nid))
    if home and failure is None:
        try:
            _write_cache(cache_path(home, name), graph)
        except OSError:
            pass
    return graph


def title_node(graph, title):
    """The node ID carrying `title`, or a plain reason why there is not one."""
    found = [
        nid
        for nid, node in graph.items()
        if (node.get("_meta") or {}).get("title") == title
    ]
    if not found:
        raise ValueError(
            "The canonical workflow has no node titled " + str(title) + "; name an input the host exposes"
        )
    if len(found) > 1:
        raise ValueError("More than one node is titled " + str(title))
    return found[0]


def resolve(graph, ref):
    """A node ID from either a title or an ID, so older mappings keep working."""
    ref = str(ref)
    if ref in graph:
        return ref
    return title_node(graph, ref)


def inject(graph, updates):
    """Set inputs by title. `updates` maps (title, field) to a value."""
    for (title, field), value in updates.items():
        node_id = title_node(graph, title)
        if field not in graph[node_id]["inputs"]:
            raise ValueError(
                "The node titled " + str(title) + " has no input " + str(field)
            )
        graph[node_id]["inputs"][field] = value
    return graph


def new_prefix(prefix):
    """A fresh output name, so two runs never overwrite each other."""
    return str(prefix).rstrip("/") + "/" + uuid.uuid4().hex


def status(graph):
    """A short, human-readable inventory of what a lane may set."""
    rows = []
    for nid, node in graph.items():
        title = (node.get("_meta") or {}).get("title")
        if title:
            rows.append((title, node["class_type"], sorted(node["inputs"])))
    return rows
