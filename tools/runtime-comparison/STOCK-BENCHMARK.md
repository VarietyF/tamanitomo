# Stock Tamanitomo versus Pi on loopback

The comparison starts the stock Hermes gateway and the Pi service on random
loopback ports. Both accept the same 50 turns over Chat Completions and use their
own durable session identifiers. Both call one scripted provider. The script
alternates backend order on every pair. It reports one JSON line per completed
turn. Stock title generation stays enabled and its separate provider calls are
counted on stderr.

Use a disposable benchmark directory on macOS or Linux. Its `reference/`
subdirectory should contain the pinned Hermes source and installed
`reference/.venv/bin/hermes`. Prepare the pinned dependencies with Python 3.14
and `uv sync --locked --no-dev`. Install PyYAML for the stock scaffold and
`aiohttp==3.14.3` for the pinned gateway in the same environment.

Create `stock-profile/` with the pinned Tamanitomo CLI's normal `init` command.
Point `--home` and `HERMES_HOME` at that directory and use a disposable
`--vault`. These answers keep the fixture reproducible and pause model jobs.

```json
{"agent":"Lark","human_names":"Sam","pronoun_set":"they","boundary":"creative-partner","cron_active":false}
```

The benchmark configures the disposable stock profile to use the local
fixture provider and a private loopback gateway. It enables the generated
companion hooks in that profile. Use the source revisions listed
in `spec/pi-fork-agent-plan.json` and run the benchmark from the rewrite root
after installing its Node dependencies.

```sh
node tools/runtime-comparison/stock-mock.mjs /path/to/benchmark > paired-samples.jsonl
```

Body, message, and tool sizes are serialized UTF-8 bytes. The mock returns
fixed replies without selecting tools or reporting provider token usage. See
`verification/evidence/R02/stock-versus-pi-loopback.json` for the recorded run.
