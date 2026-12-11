# Tamanitomo

A standalone companion workspace for fresh profiles, built on the Pi SDK. The rewrite
branch currently contains the local workspace, authenticated profile and conversation
creation, streamed chat, a persistent transcript and typed commitment and recall actions. It also has fact review,
a durable scheduler, journal, plain Markdown vault, and policy-checked outbound queue with a Telegram delivery adapter.

## Run locally

Requires Node.js 24.9 or newer.

```sh
npm ci
TAMANITOMO_PROVIDER=openai TAMANITOMO_MODEL=YOUR_MODEL npm start
```

Set `TAMANITOMO_API_KEY` or the Pi provider's supported credential variable before
starting. To connect a compatible endpoint, set `TAMANITOMO_BASE_URL` to its API
base URL, usually ending in `/v1`, and set `TAMANITOMO_MODEL` to its model ID.
The launcher prints the local URL and, unless supplied through `TAMANITOMO_TOKEN`,
a fresh access token. Data defaults to `./data`. Use `TAMANITOMO_DATA` to change it.

## Terminal and recovery

Set the workspace token in `TAMANITOMO_TOKEN` to use the local CLI.

```sh
npm run cli -- profiles
npm run cli -- chat PROFILE_ID CONVERSATION_ID "Hello"
npm run cli -- backup companion-backup.tgz
npm run cli -- restore companion-backup.tgz /new/directory/companion.sqlite
```

The backup contains the current database, including private conversation data. It does
not include provider credentials or a vault. Restore writes to a new file and starts
with schedules and outreach paused.

For a backup of the database and Markdown vault notes, stop the companion
service and run:

```sh
npm run cli -- backup-workspace companion-workspace.tgz
npm run cli -- restore-workspace companion-workspace.tgz /existing/parent
```

The restore command creates a new data directory under the parent. It preserves
the vault note versions and starts with automation paused. Provider credentials
and the vault’s local Git history stay outside this archive.


`TAMANITOMO_ROUTES` accepts an ordered JSON array of model routes. Use `credentialEnv`
to name each endpoint’s environment variable. The single-endpoint settings above still
work. Set `TAMANITOMO_ALLOW_REMOTE_FALLBACK=1` to allow a loopback route to fall back
to a hosted route.

Set `TAMANITOMO_MODEL_PLANS` to an object whose values are ordered route arrays.
The `default` plan can come from that object or the single-route settings above.
Under **Companion life → Companion models**, choose a plan for conversation and
a plan for background routines independently for each profile.
Use **Jobs → Model per routine** to override the background plan for individual
routines, such as a faster model for pulse and a deeper one for weekly reflection.
If a saved plan is removed, select another plan before the affected workload runs.

For a Telegram connection, set `TAMANITOMO_TELEGRAM_BOT_TOKEN`,
`TAMANITOMO_TELEGRAM_CHAT_ID`, and `TAMANITOMO_TELEGRAM_PROFILE`. To receive private
messages, also set `TAMANITOMO_TELEGRAM_OWNER_ID` and
`TAMANITOMO_TELEGRAM_WEBHOOK_SECRET`, and configure an HTTPS reverse proxy and
Telegram webhook at `/integrations/telegram` with that secret. A fresh profile’s
proactive outreach is disabled. Browser and Telegram conversations carry separate
threads with bounded handoff context.

Schedule **Conversation check-in** to suggest reviewable facts from settled
conversations. It waits until a conversation has been quiet for 20 minutes, and
its proposals only enter recall after acceptance in Memory. **Vault snapshot**
saves a local Git commit when Markdown notes change. Git must be installed for
that routine.

**Private chat** requires a loopback-only model plan. It retains activity counts
and timestamps and pauses proactive sends during an active private conversation.
You can explicitly keep one line per exchange in the private panel. The rest of
the exchange stays out of persistent history and model recall. **Health watch**
reports job failures, uncertain deliveries, and low disk space in Jobs. It also
samples older owner messages once a week to check recall, and you can run that
check on demand.

In **Photos**, configured generators create images asynchronously. Use
`TAMANITOMO_IMAGE_ENDPOINT` (the provider API base URL), `TAMANITOMO_IMAGE_MODEL`,
and `TAMANITOMO_IMAGE_API_KEY` for an OpenAI-compatible image endpoint that
returns embedded image bytes. For ComfyUI, set `TAMANITOMO_COMFY_WORKFLOW` to an
API-format workflow, set `TAMANITOMO_COMFY_PROMPT_NODE` and
`TAMANITOMO_COMFY_OUTPUT_NODE`, and optionally override the loopback address
via `TAMANITOMO_COMFY_URL`. Images stay unreviewed until approved in the gallery.

For voice transcription and playback, configure `TAMANITOMO_SPEECH_ENDPOINT`,
and, if required, `TAMANITOMO_SPEECH_API_KEY`. Enable each capability separately
with `TAMANITOMO_TRANSCRIPTION_MODEL` or `TAMANITOMO_SPEECH_MODEL` and
`TAMANITOMO_SPEECH_VOICE`. The chat microphone records on localhost or HTTPS.
Review the transcription before sending it as a chat message.

**Home** shows the recorded fictional presence and wardrobe. Configure pulse,
wake, and wind-down in Jobs. Automatic photos require a timeline policy, a
configured generator, and an enabled Timeline photos job. They use a recent
public, awake episode. Enable Timeline cleanup to enforce the policy’s age and
storage limits on automatic photos. Approved photos can be copied into an album.
Album copies survive timeline cleanup. You can also upload a PNG, JPEG, or WebP
image to an album without invoking a generator.

In **Jobs → Add companion routines**, install the default schedules in one step.
Choose whether to enable model-based routines. Image schedules are added paused.
Previously configured schedules keep their settings. The default wake, wind-down,
and rollover clocks follow the profile’s quiet hours until manually rescheduled.
Fictional characters can recur across episodes. Add them under **Companion
life**, or let an independent work window introduce one. Pulse sees at most
three relevant characters, and an episode records whom the companion met.

The fictional calendar under **Companion life** shows seven local days. Weekly
commitments cannot overlap. When one becomes due, a pulse can create a matching
episode or record why the companion deferred.

When an episode has an expected duration, the pulse confirms it locally until
that time arrives. Use **Companion life → Record current activity** to set an
episode and its timing.


Schedule weekly and monthly reflections or story chapters in Jobs. Journal
shows their dated entries. Chapters use closed months and carry sparse material
forward. **Learn quiet hours** uses a profile’s recent owner activity to adjust
the quiet window when enabled. **Ambient sensors** record local date, moon,
season and contact, plus external weather only if opted in with a location.
Opt-in sleep reports can hold proactive messages and lift quiet hours shortly
before the usual wake time. Reports expire after 30 minutes. Use the Home form
or an authenticated client to submit them.
**Relationship meters** track contact, owner-recorded experiences, and expected
absences. Choose temperament and pace, or record a repair or correction, under
Companion life. **Independent work windows** can answer a queued question using
up to three owner-selected vault notes. Pi reads bounded excerpts through a
typed tool. A new mission pins the selected note versions at submission, and
results with verifiable source versions appear in Journal. **Autonomy** records private thoughts or fictional activities
and usually skips unchanged state. With proactive outreach enabled and a
Telegram recipient configured for that profile, an autonomy run can queue one
short-lived text. Dispatch applies quiet hours, activity holds, and daily caps. **Archive maintenance** files older journal
entries and activities by month while keeping the original records retrievable.

Vault can search note titles, paths, and content. Backlinks show confirmed links,
ambiguous names, and plain-text mentions. Wiki aliases and relative Markdown
links both resolve within the selected profile. Move a saved Markdown note
or select a folder and move it with its contents. Confirmed inbound and relative
note links are updated, and ambiguous links are reported for review. Interrupted
moves resume on startup when the affected versions still match. If a move needs
attention, Vault lists it with a **Resume move** action. Complete unfinished
moves before exporting a workspace backup.

Create folders, duplicate saved notes, and move notes to **Trash** from Vault.
Restore a trashed note to its original path after freeing that path if another
note occupies it. Copies and restored notes are private. **Download saved note**
exports a Markdown file. **Export vault ZIP** includes the selected profile’s
live Markdown notes, up to 2,000 files and 64 MiB of uncompressed note content.
Use a workspace backup to preserve empty folders and trash along with the rest
of the profile state.

Vault notes are private by default. From Vault, share a saved version to make it
available to the chat model on request. Saving changed content ends sharing for
that version. A move ends sharing for the moved note and for notes it rewrites. Note tools are absent from profiles without shared notes and read
bounded excerpts on demand.

With a loopback-only plan configured, an independent window can periodically
use a private notebook for the companion’s fictional wishes and frustrations.
Notebook entries stay outside chat, outreach, and owner-facing journal activity.

Start ongoing companion projects under **Journal → Companion projects**.
Scheduled work can add one step per local day with a result, obstacle, and next
action. Projects can read selected versions of vault notes through a scoped Pi
tool. Approve an updated version from the project before the next read.

Weekly reflection can propose a companion perspective with an interpretation,
reasons, uncertainty, and links to the encounter that informed it. Under
**Memory → Companion perspectives**, you can inspect revisions and mark evidence
corrected. Unsupported perspectives stay in history and drop out of chat recall.

Under **Journal → Investigations**, track owner follow-ups, independent
research, or making work. The companion can link an investigation to a
perspective, cite selected notes it read, and leave an obstacle when a source
changes. Making work can leave a downloadable Markdown artifact.

Search past owner messages in **Memory** using distinctive words. Matches with
all query words rank above more recent partial matches. The companion can use
the same search on request and gets verbatim excerpts with message IDs.

Open loops live under **Memory**. Record an unfinished thread and when it is
appropriate to bring it up. A companion can save a loop from an explicit owner
request with a verbatim quote. Paused and closed records stay in history. Chat
receives only a bounded selection of relevant or due open loops.

The conversation view reports time to first streamed text, total reply time,
provider-reported token counts, estimated request text size, and tool errors.
Pi checks each chat request against an 8,192-unit estimate that includes the
prompt, tool definitions, dialogue, and tool results. The estimate uses UTF-8
bytes and lives alongside provider-reported usage. If needed, Pi drops older
complete dialogue pairs from the request while keeping them in the transcript.
A current turn that still exceeds the text budget fails with a message explaining
how to make it smaller. Image processing and usage are separate.
The service persists the first
stream fragment immediately, then batches later fragments in 25 ms windows. The
service wakes connected streams when new events are saved.

### Chat attachments

Use a conversation plan whose routes all accept images. For a custom endpoint,
set `vision: true` in its route entry or `TAMANITOMO_VISION=1` for the
single-endpoint settings. Attach up to three PNG, JPEG, or WebP images when
sending a message. The saved images stay accessible in that conversation and
their bytes only reach the model when explicitly attached. The verified private
Telegram chat accepts photos up to 3 MiB with or without a caption.

### OpenAI-compatible clients

Use `http://127.0.0.1:8770/v1` as the base URL and the workspace access token as
the bearer credential. `GET /v1/models` lists companion IDs. Use one as the model
for `POST /v1/chat/completions` or `POST /v1/responses`. Both accept streaming
requests and use the same Pi runtime and durable conversation history as the
workspace. Send one new owner turn, or include an exact tail from the selected
conversation. Use `X-Tamanitomo-Conversation` to select an existing conversation,
or use `X-Hermes-Session-Key` to name a profile-scoped chat shared by Chat
Completions, Responses, and Runs. An explicit conversation or previous response
takes precedence over a name. Omit these choices to use the default API chat
for Chat Completions and Responses. Send a stable `Idempotency-Key` for retries.
With a vision-capable plan, include inline data URLs alongside text using
`image_url` in Chat Completions or `input_image` in Responses. You can also send
previously uploaded image IDs in `tamanitomo_attachments`. Remote images and
provider file IDs are unsupported.

### Asynchronous API runs

Submit `POST /v1/runs` with the companion ID as `model` and the owner turn as
`input`. The response returns a `run_id` immediately. Send the `session_id` from
a previous run's status to continue that conversation. A fresh request without
an explicit or named session gets its own conversation. Reuse an `Idempotency-Key` to retrieve a
previous admission without submitting another turn.

Poll `GET /v1/runs/{run_id}` for status and output, or stream
`GET /v1/runs/{run_id}/events`. Reconnect with the last SSE ID as
`Last-Event-ID` or `last_seq`. Tool events report names and outcomes. Use
`POST /v1/runs/{run_id}/stop` to cancel an active run. A service restart
preserves the history and records any unfinished run as interrupted.
Use `POST /v1/runs/{run_id}/steer` with `input` to queue guidance for the
next model request in an active run. Reuse an `Idempotency-Key` on retries.
The event stream records when Pi applies the guidance. If the run ends first,
its final status reports the pending text. Applied guidance is shown next to
the original message in the transcript.

### Review companion writes

Enable **Tool approvals** in Chat to review saved commitments, open loops, and
investigation answers. Requests show the proposed arguments for the selected
profile. **Approve once** permits that call, and **Deny** returns a refusal to
the model. The review setting is off on fresh profiles. Pending approvals
expire after two minutes or end when their run stops.

For asynchronous runs, watch for `approval.request` or read the run status.
Submit `POST /v1/runs/{run_id}/approval` with that `request_id` and `choice` set
to `once` or `deny`.

## Verification

Run `npm test` and `npm run verify:runtime`. With Chrome installed, run
`npm run verify:browser` to exercise a fresh profile in the browser against a
loopback model. Set `TAMANITOMO_CHROME` to use a different Chrome executable. The strict `npm run verify:parity`
gate reports outstanding release work and currently exits nonzero. The app integration tests start a
loopback fake model provider and write only to temporary fixture folders. The runtime
comparison has a separate lockfile under `tools/runtime-comparison`. Its local
results and limitations are recorded under `verification/evidence/R00`. Run
`node tools/probe-companion.mjs` to measure the native HTTP and SQLite path over
50 scripted turns.

The fork's behavioral reference and release gates are in `spec/`. The current
status and remaining checks are in `verification/agent-state.json`.

## License

[PolyForm Noncommercial 1.0.0](LICENSE). See [third-party notices](THIRD-PARTY-NOTICES.md)
for attribution retained from the upstream tree.
