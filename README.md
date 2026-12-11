# Tamanitomo

A standalone companion workspace for fresh profiles, built on the Pi SDK. The rewrite
branch currently contains the local workspace, authenticated profile and conversation
creation, streamed chat, a persistent transcript and typed commitment and recall actions. It also has fact review,
a durable scheduler, and a policy-checked outbound queue with a Telegram delivery adapter.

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

## Verification

Run `npm test` and `npm run verify:runtime`. The app integration tests start a
loopback fake model provider and write only to temporary fixture folders. The runtime
comparison has a separate lockfile under `tools/runtime-comparison`. Its local
results and limitations are recorded under `verification/evidence/R00`.

The fork's behavioral reference and release gates are in `spec/`. The current
status and remaining checks are in `verification/agent-state.json`.

## License

[PolyForm Noncommercial 1.0.0](LICENSE). See [third-party notices](THIRD-PARTY-NOTICES.md)
for attribution retained from the upstream tree.
