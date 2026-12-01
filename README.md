# mischief-draft-to-final

Try a shot cheaply in [tbc/mischief-1](https://openrouter.ai/tbc/mischief-1), star the take you like, then send that same start frame and motion prompt to [Seedance](https://openrouter.ai/bytedance/seedance-2.0) for the final. A CLI does the paid steps; a small local viewer shows the takes, the star, and the draft beside the final with both costs.

![Draft in mischief vs final in Seedance](media/riviera-draft-vs-final.gif)

Real run: 6 drafts in mischief for $0.15 (the starred take 6 was $0.025), then one Seedance 2.0 final at 720p for $0.76 in 146 s. $0.91 in all.

## Copy for AI

```text
Add a draft-then-final video workflow to this project using OpenRouter's video API.
Use https://github.com/ZakKrevitt/mischief-draft-to-final as the reference implementation,
especially src/mischief.ts (copy it in as-is), src/app/seedance.ts and AGENTS.md.
Drafts: tbc/mischief-1, image to video only. It needs a start image and a prompt, returns
16:9 clips of 3 or 5 seconds at 480p or 720p, 16 fps, no audio, for $0.005 to $0.01 a second.
Make several takes of one start image, save each job id before polling, and let the user star one.
Final: send the starred take's start image (frame_images, first_frame) and its exact prompt to
bytedance/seedance-2.0 at 16:9, 720p, 5 s. Seedance bills width x height x 24 x seconds / 1024
video tokens at $0.000007 each, so 720p for 5 s is about $0.76. Ask before every final.
The API is async: POST /api/v1/videos, poll the polling_url until completed, then download
/api/v1/videos/{id}/content?index=0 straight away (outputs expire after 24 hours).
Read the key from OPENROUTER_API_KEY in .env and never hardcode it.
Show the cost (usage.cost on the completed job) and wall time of every draft and final.
Never retry a submit automatically: each submit is a paid generation.
```

## Quickstart

Needs Node 20.12 or newer, and ffmpeg for the side-by-side clip.

```bash
git clone https://github.com/ZakKrevitt/mischief-draft-to-final && cd mischief-draft-to-final
npm install
cp .env.example .env        # then paste your key from openrouter.ai/settings/keys
```

Then the three steps:

```bash
# 1. Draft: 4 takes of one start image, 5 s at 480p, $0.10
npm run draft -- samples/riviera.jpg --prompt "the convertible drives down the coast road, slow pan following the car"

# 2. Pick: open the viewer, watch the takes, press Star on the best one
npm run view                # http://localhost:4173

# 3. Finish: same start frame, same prompt, Seedance 2.0 at 720p, about $0.76 (it asks first)
npm run final -- riviera
npm run compare -- riviera  # media/riviera-draft-vs-final.gif and .mp4
```

## Commands

| Command | What it does | Costs |
| --- | --- | --- |
| `npm run draft -- <image> --prompt "..."` | Starts a session (named after the image) and makes `--takes` drafts per prompt. Repeat `--prompt` to try several motions. `--duration 3` or `5`, `--resolution 480p` or `720p` | $0.025 per 5 s take at 480p |
| `npm run draft -- --session <name> --prompt "..."` | More takes on an existing session | same |
| `npm run draft -- --session <name> --resume` | Finishes takes an interrupted run left behind, without paying again | nothing |
| `npm run star -- <session> <take>` | Stars a take (the viewer does the same) | nothing |
| `npm run final -- <session>` | Sends the starred take to Seedance after a yes. `--model`, `--duration 4` to `15`, `--resolution 480p`, `720p` or `1080p`, `--no-audio`, `--yes` to skip the question, `--again` for a second final (earlier finals stay counted), `--max-usd` for a model with no price on file | about $0.76 at the defaults |
| `npm run compare -- <session>` | Writes the draft and final side by side, labelled with both costs, to `media/` | nothing |
| `npm run sessions` | Lists sessions with their totals | nothing |
| `npm run view` | The viewer on http://localhost:4173. It never calls OpenRouter, so nothing on the page spends money | nothing |

The spend guard ($5 question, $20 hard stop) counts one command at a time, not a session or a day. Every final asks first and is held to the same $20 stop; a model with no price on file needs `--max-usd`. That cap is the kit's own: it limits what the kit budgets and counts, not what OpenRouter bills, because the video API has no max-price field.

Sessions live in `runs/<name>/` (git ignores it): the start frame, every take, the final and `session.json`. If a run is cut off, the job ids are already saved: `final` resumes its job on the next run, and `draft --resume` finishes open takes.

## What it costs

| Step | Model | Settings | Cost |
| --- | --- | --- | --- |
| One draft take | tbc/mischief-1 | 5 s, 480p | $0.025 |
| One draft take | tbc/mischief-1 | 5 s, 720p | $0.05 |
| Final | bytedance/seedance-2.0 | 5 s, 720p | about $0.76 |
| Final | bytedance/seedance-2.0 | 5 s, 1080p | about $1.87 |
| Final | bytedance/seedance-2.0-fast | 5 s, 720p | about $0.60 |

So 4 drafts plus one final is about $0.86, and a draft is about 30 times cheaper than a final. That gap is the point: spend the cheap seconds finding the motion, then pay once. Every run prints the reported cost and wall time; `compare` appends the pair to `media/runs.jsonl`.

## What to expect

- Drafts take about 16 to 27 s each, 3 at a time. A Seedance final takes a few minutes.
- The final starts from the same frame and prompt, not from the draft clip. Seedance is a different model, so the motion is a re-performance of the prompt, not an upscale of the take. Pick the take whose prompt works, not the one lucky frame.
- mischief's seed does not repeat a clip. To keep a take, keep its MP4 (the session does).
- Seedance adds audio by default at no extra cost; `--no-audio` turns it off. The side-by-side clip has no sound.

## When not to use it

When you already know the motion and only need one clip, go straight to Seedance. When you need portrait output, mischief cannot draft it (it is 16:9 only); draft 16:9 and crop, or skip drafts. mischief has no text-to-video: no start image means making a still first.

## Layout

```text
src/mischief.ts          the shared client, copied unchanged from mischief-template
src/app/seedance.ts      the Seedance final: request body, price table, submit
src/app/session.ts       runs/<name>/session.json: takes, star, final, totals
src/app/commands.ts      draft, final and compare
src/app/cli.ts           the npm run commands
src/app/viewer.ts        the local viewer server; viewer.html is the page
scripts/test-run.ts      drafts every prompt in samples/<name>.txt for the sample image
scripts/check-keys.sh    key check, also the pre-push hook
samples/                 the start image, its motion prompts and how it was made
media/                   side-by-side clips and the cost log from test runs
AGENTS.md                API facts and rules for coding agents
PROMPT.md                the Copy for AI prompt
```

## Keys

The key lives only in `.env`, which git ignores. `npm install` turns on a pre-push hook that refuses to push anything that looks like a key, in the files or in history. Run it by hand with `npm run check-keys`.

## License

MIT
