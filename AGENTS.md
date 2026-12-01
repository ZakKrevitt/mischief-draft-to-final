# AGENTS.md

Notes for coding agents working in this repo or copying it into another project.

## What this repo is

A two-model workflow on OpenRouter's video API: cheap draft takes in tbc/mischief-1, then the starred take's start frame and motion prompt sent to Seedance for the final.

- `src/mischief.ts`: the shared client, copied unchanged from [mischief-template](https://github.com/ZakKrevitt/mischief-template). Do not edit it here; change it there and copy it out.
- `src/app/seedance.ts`: the final step. Builds the Seedance body, estimates cost, submits. Polling and download reuse `poll()` and `download()` from the shared client.
- `src/app/session.ts`: the session file `runs/<name>/session.json` and its states.
- `src/app/commands.ts`: `draftTakes`, `resumeTakes`, `finishTake`, `compare`.
- `src/app/cli.ts`: the `npm run` commands. `src/app/viewer.ts` and `viewer.html`: the local viewer.
- `src/app/shots.ts`: the default shots. `planShots(size, prompt)` picks each shot's zoom and crop; `cropStart` writes it with ffmpeg.
- `scripts/test-run.ts`: drafts `samples/<name>.txt`. One prompt line (plus an optional `focus: x,y`) makes the three shots; several prompt lines are drafted as given. 2 takes each by default.

## Shots

- One prompt becomes wide (zoom 1, the session image), medium (1.8x) and close-up (3x), cropped 16:9 around `--focus` and saved as `start-medium.jpg` and `start-close.jpg` (with `-2`, `-3` on later runs) in the session. Each take records `shot` and `image`; `finishTake` and the viewer use `take.image`, so the final starts from the starred take's own frame.
- Never upscale a crop. A crop keeps at least 1280x720 real pixels, the 720p final's frame (`MIN_CROP`). The zoom is capped at `min(width, height x 16/9) / 1280`. A shot whose zoom is under 1.3 times the previous shot's would look the same, so it starts from the previous shot's frame with a push-in camera line (`push` in `SHOTS`). Crop widths are multiples of 32, so crops are exactly 16:9. The draft logs the real crop sizes and any cap.
- Crops are written after `approve()`, never before, and never overwrite: `start-medium.jpg`, then `start-medium-2.jpg` and so on. A take keeps pointing at the exact frame it was drafted from.
- Why crops and not only camera words: mischief holds the first frame's framing, so "close-up" in the prompt over a wide frame mostly stays wide.

## The session state machine

Each take and the final has one `state`:

```text
(planned) --submit ok--> submitted --poll+download ok--> completed
    |                        |
    +--submit 4xx/5xx--> failed <--job failed/cancelled/expired--+
```

The job id and polling URL are written to `session.json` right after submit, before polling. So an interrupted run never pays twice: `finishTake` resumes a `submitted` final, `resumeTakes` resumes `submitted` takes. A poll or download error (`resumableJob(err)`) leaves the take or final `submitted` for that reason; only a refused submit or a job that ended `failed`, `cancelled` or `expired` becomes `failed`. Draft batches use `createBatchGuard`, so a bad key, no credits or a run of 5xx stops the batch instead of submitting the rest. Only a `completed` take can be starred, and the final needs a star (or `--take`).

## mischief (the drafts)

| Fact | Value | Source |
| --- | --- | --- |
| Model id | `tbc/mischief-1` (canonical `tbc/mischief-1-20261023`) | `GET /api/v1/videos/models` |
| Provider | Ambient | `GET /api/v1/models/tbc/mischief-1/endpoints` |
| Input | One image as `first_frame` and a text prompt. Both are required | models API, probe |
| Image formats | `data:` URLs and public https URLs both work | probe |
| Input shape | Any. Non-16:9 images (portrait, square) are center-cropped to 16:9, no bars | probe |
| Output shape | 16:9 only. `480p` is 832x480 (the metadata says 854x480), `720p` is 1280x720. H.264, 16 fps | probe |
| Duration | 3 or 5 seconds, which come back as 3.06 s or 5.06 s of video | models API, probe |
| Defaults | 3 s at 480p when `duration` and `resolution` are omitted | probe |
| Audio | None | models API |
| Seed | Accepted, but not deterministic: the same seed and inputs gave different clips | probe |
| Passthrough options | None | models API: `allowed_passthrough_parameters: []` |
| Price | 0.5 cents per output second at 480p, 1 cent at 720p | models API `pricing_skus` |
| Cost reporting | `usage.cost` is on the completed job and matches the price table | probe |
| Wall time | 16 to 27 s per clip, submit to download | probe |
| Output lifetime | Download URLs expire after 24 hours | probe |

So a 5 second clip costs $0.025 at 480p and $0.05 at 720p. A 3 second 480p draft costs $0.015.

What returns a 400 at submit, at no cost: a duration other than 3 or 5, any aspect ratio other than 16:9, a resolution other than 480p or 720p, a missing image, a missing prompt, and a `last_frame` image.

The completed job has these keys: `id`, `generation_id`, `polling_url`, `status`, `unsigned_urls`, `urls`, `usage`, `expires_at`. Statuses seen while polling: `pending`, `pending` with `queued_at_provider`, `in_progress` with `finalizing`, then `completed` (`generating` and `progress` were not seen). Two runs with seed 42 and the same inputs gave different files (PSNR 19 dB between them).

Probe run on 2026-11-30 with `npm run probe`. Rerun it when OpenRouter changes the model.

### The API flow

The video API is async. Three calls:

```text
POST /api/v1/videos                         -> { id, polling_url, status: "pending" }
GET  <polling_url>   (repeat every ~5 s)    -> status: pending -> in_progress -> completed
GET  /api/v1/videos/{id}/content?index=0    -> MP4 bytes
```

Request body the client sends:

```json
{
  "model": "tbc/mischief-1",
  "prompt": "Slow push in, steam rising from the cup",
  "duration": 5,
  "resolution": "480p",
  "aspect_ratio": "16:9",
  "seed": 7,
  "frame_images": [
    { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,..." }, "frame_type": "first_frame" }
  ]
}
```

Job fields worth knowing: `status_detail` (`submitting`, `queued_at_provider`, `generating`, `finalizing`), `progress` (0 to 100, only some providers), `unsigned_urls` (on openrouter.ai, need the API key), `urls` (signed, no key needed, valid until `expires_at`: treat them like secrets), `usage.cost` in USD once completed. Terminal states are `completed`, `failed`, `cancelled` and `expired`.

## Seedance (the final)

Facts from `GET /api/v1/videos/models` on 2026-12-01 and OpenRouter's model pages. The last row was confirmed by the first paid run from this repo.

| Fact | Value |
| --- | --- |
| Default model | `bytedance/seedance-2.0`. Others in the price table: `-2.0-fast`, `-2.0-mini`, `bytedance/seedance-2.5`, `-2.5-flash` |
| Input | `frame_images` with `first_frame` (and optionally `last_frame`), plus the prompt |
| Aspect ratios | 16:9 and others; this kit always sends 16:9 to match the draft |
| Resolution | 480p, 720p, 1080p (2.0 and 2.5); 480p and 720p only on fast, mini and 2.5-flash |
| Duration | 4 to 15 s (2.0 family), 4 to 30 s (2.5 family). No 3 s, so a 3 s draft finishes as at least 4 s |
| Audio | On by default (`generate_audio: true`), same price with or without |
| Billing | Video tokens: width x height x 24 x seconds / 1024. 2.0 is $0.000007 per token ($0.0000077 at 1080p), so 5 s at 720p is 108,000 tokens, about $0.76 |
| Passthrough | `watermark`, `req_key` (and `output_format` on 2.5), under `provider.options.seed`. Not used here |
| Confirmed 2026-12-01 | data: URL start frame accepted. `usage.cost` was $0.7623 against the $0.756 estimate (about 1 percent over). Wall time 146 s from submit to download for 5 s at 720p. Output 1280x720, 24 fps, 5.06 s |

Request body `submitFinal` sends:

```json
{
  "model": "bytedance/seedance-2.0",
  "prompt": "<the starred take's prompt, unchanged>",
  "duration": 5,
  "resolution": "720p",
  "aspect_ratio": "16:9",
  "frame_images": [
    { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,..." }, "frame_type": "first_frame" }
  ]
}
```

`generate_audio` is only sent when `--audio` or `--no-audio` is passed.

## Rules for code that calls mischief or Seedance

- Every submit is a paid generation. Never retry a submit automatically. Retry only polls and downloads, and only on 429, 5xx or a network error (the client does this: polls keep going through an outage until the timeout, downloads retry six times with backoff).
- Store `job.id` as soon as `submit()` returns (or take it from the error). After a poll or download error, `resumableJob(err)` returns the job: finish it with `resume(job)`, which never submits again. Only a clip with no job, or one that ended `failed`, `cancelled` or `expired`, needs a new submit.
- Stop a batch at the first error where `shouldStopBatch(err)` is true: a missing or bad key (401), no credits (402) or no access (403). Every later submit would fail the same way.
- In a batch, use `createBatchGuard()`: call `guard.succeeded()` after each clip, and stop the batch when `guard.failed(err)` returns true. It stops on any `shouldStopBatch` error; after 3 submits in a row that failed with a 5xx, a network error or a 429 (an outage or a rate-limit storm); and after 5 submit failures in the batch that may have been billed (5xx or network), so an on-and-off outage stops too. Other free failures (a 400, or a job that ended `failed`) neither count nor reset the run. With 3 clips in flight, expect up to 5 failed submits before the stop takes effect.
- Validate duration and resolution before submitting (`validateRequest`). The API would reject them anyway, but a local error is clearer.
- Show cost and wall time for every run. Use `usage.cost` when present, the price table otherwise.
- Kits that run many clips use `createBudget` (confirm above $5, hard stop at $20) and `mapWithConcurrency` with a limit of 3. Call `const batch = await approve(plannedTotal)` once before the batch, `reserve(estimate, batch)` before each submit, then `settle(cost)` when the clip finishes, and `batch.close()` when the batch ends (also when it stops early). `approve()` commits the whole batch at once, so overlapping batches are counted together and an approved clip is never refused later. `reserve()` without an approval refuses to cross the confirm line.
- When a clip fails, check `resumableJob(err)` first. If it returns a job, keep the hold open, call `resume(job)`, then `settle(result.costUsd)`. Call `fail(err)` only when there is nothing to resume; `fail()` closes the hold, so a later `settle()` is ignored. Once confirmed, the session is not asked again below the hard stop. The budget counts one process only, so the hard stop does not add up across reruns.
- `fail(err)` follows OpenRouter's billing rules (`billingOutcome(err)`): a 4xx on submit, an error before submit, or a job that ended `failed`, `cancelled` or `expired` releases the hold. A 5xx or network error on submit (the job may have started), a poll timeout or error, or a download error after completion keeps it. A failed job can still be charged in rare cases (moderation), so check https://openrouter.ai/activity before assuming a retry is free.
- The key comes from `OPENROUTER_API_KEY` in `.env`. The client sends it only to openrouter.ai and its https subdomains (regional hosts), never to signed storage URLs. If a host refuses it, polls fall back to `/api/v1/videos/{id}` and downloads to `/api/v1/videos/{id}/content`, then the signed `urls[0]`.
- Always send a prompt. The client refuses a request without one, because the API returns 400.
- Do not promise reproducible clips from a seed. To keep a take, keep the MP4.
- Download within 24 hours of completion, or keep the bytes yourself.
- Any image shape works as input, but mischief center-crops it to 16:9, so frame the subject in the middle. For a vertical or square result, generate 16:9 and crop afterwards with ffmpeg; mischief cannot output portrait.
- No start image yet? Make a still with a cheap image model first, then animate it.
- The final is one paid call of about $0.76: always ask first (`confirm`), and show the model, length, resolution and estimate in the question. `--yes` is the only way past it.
- Send the draft's start frame and its exact prompt. Do not rewrite the prompt between draft and final, or the comparison stops meaning anything.
- Save the job id before polling, so a crash or Ctrl-C can be resumed instead of paid for again.

## Extending

- Put kit code in `src/app/`. The viewer never calls OpenRouter; keep paid actions in the CLI, behind a confirmation.
- To add a final model, add it to `SEEDANCE_MODELS` with its durations, resolutions and per-token rates from `GET /api/v1/videos/models`. A model not in the table still works, with the cost shown as unknown until the job reports it.
- Run `npm test` (offline, fetch is faked, about 2 s) and `npm run typecheck` before pushing.

## What broke or surprised

- Takes finish in parallel and each saves the whole session, so `saveSession` writes each save to its own temp file before the rename. One shared temp name made concurrent renames fail.
- mischief is 16 fps, Seedance 24 fps. `compare` resamples both to 24 fps and holds the last frame of the shorter clip.
- The shots need a big start image. The Riviera sample was re-rendered at 4K with `google/gemini-3-pro-image-preview` (`image_size: "4K"`); `google/gemini-3-pro-image` refused 4K with a free 400.
- Homebrew ffmpeg has no drawtext, so `compare` draws its cost labels as PNGs (`src/app/label.ts`, a 5x7 bitmap font) and lays them on with `overlay`.
