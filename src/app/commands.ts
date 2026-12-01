/**
 * The three steps, shared by the CLI and the test-run script:
 *   draftTakes()  several mischief takes of one start frame (cheap, fast)
 *   finishTake()  the starred take's start frame and prompt, sent to Seedance
 *   compare()     the draft and the final side by side, with both costs
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createBatchGuard,
  createBudget,
  resumableJob,
  download,
  estimateCostUsd,
  mapWithConcurrency,
  poll,
  submit,
  MISCHIEF_MODEL,
  type ClientOptions,
  type Duration,
  type Resolution,
  type VideoJob,
} from "../mischief.ts";
import { labelPng } from "./label.ts";
import { cropStart, imageSize, planShots, shotLabel, type ShotName, type Size } from "./shots.ts";
import {
  DEFAULT_FINAL_MODEL,
  estimateFinalCostUsd,
  submitFinal,
  validateFinal,
  type FinalResolution,
} from "./seedance.ts";
import {
  clipCost,
  saveSession,
  sessionDir,
  totals,
  type Clip,
  type Final,
  type Session,
  type Take,
} from "./session.ts";

export type Confirm = (question: string) => Promise<boolean>;
export type Log = (line: string) => void;

export interface DraftOptions {
  prompts: string[];
  /** Takes per prompt, or per shot. */
  takes: number;
  /**
   * Expand the one prompt into wide, medium and close-up shots, each from its own
   * crop of the start image around focus (x,y fractions). Leave out to use the prompts as given.
   */
  shots?: { focus: [number, number] };
  duration: Duration;
  resolution: Resolution;
  confirm: Confirm;
  log: Log;
  client?: ClientOptions;
}

const usd = (n: number | null | undefined) => (n === null || n === undefined ? "unknown" : `$${n.toFixed(n < 0.1 ? 3 : 2)}`);

/** Runs prompts x takes mischief drafts, 3 at a time, inside the spend guard. */
export async function draftTakes(session: Session, opts: DraftOptions): Promise<Take[]> {
  const prompts = opts.prompts.map((p) => p.trim()).filter(Boolean);
  if (prompts.length === 0) throw new Error("mischief needs a motion prompt. Pass --prompt \"slow push in, leaves drifting\".");
  if (!Number.isInteger(opts.takes) || opts.takes < 1) throw new Error("--takes must be a whole number, 1 or more.");
  if (opts.shots && prompts.length !== 1) throw new Error("Shots expand one prompt into wide, medium and close-up. Pass one --prompt, or --shots none to use several.");

  // What to draft: one variant per shot (its own start frame and camera line), or each prompt as given.
  const dir = sessionDir(session.name);
  // What to draft: one variant per shot (its own start frame and camera line), or each prompt as given.
  // Crops are planned here but written only after the spend is approved, each under a new name,
  // so a declined run or a second run with another --focus never changes the frame of an earlier take.
  let variants: { prompt: string; image: string; shot?: ShotName }[] = prompts.map((prompt) => ({ prompt, image: session.image }));
  const crops: { file: string; crop: Size }[] = [];
  if (opts.shots) {
    const { plans, notes } = planShots(imageSize(join(dir, session.image)), prompts[0]!);
    notes.forEach((n) => opts.log(n));
    const files = new Map<ShotName, string>();
    for (const p of plans) {
      if (p.frame !== p.shot.name) continue;
      if (p.zoom === 1) files.set(p.shot.name, session.image);
      else {
        const file = freshName(dir, `start-${p.shot.name}`);
        files.set(p.shot.name, file);
        crops.push({ file, crop: p.crop });
        opts.log(`${p.shot.label}: ${p.zoom}x crop, ${p.crop.width}x${p.crop.height} real pixels`);
      }
    }
    variants = plans.map((p) => ({ prompt: p.prompt, image: files.get(p.frame)!, shot: p.shot.name }));
  }

  const each = estimateCostUsd(opts.duration, opts.resolution);
  const count = variants.length * opts.takes;
  const budget = createBudget({ confirm: (planned) => opts.confirm(`Planned drafts cost about $${planned}. Go ahead?`) });
  const batch = await budget.approve(each * count);
  for (const c of crops) cropStart(join(dir, session.image), join(dir, c.file), c.crop, opts.shots!.focus);
  const guard = createBatchGuard();
  opts.log(`${count} draft take${count === 1 ? "" : "s"} in ${MISCHIEF_MODEL}, ${opts.duration} s at ${opts.resolution}, about ${usd(each * count)}`);

  const first = Math.max(0, ...session.takes.map((t) => t.n)) + 1;
  const planned: Take[] = variants.flatMap((v, p) =>
    Array.from({ length: opts.takes }, (_, i) => ({
      n: first + p * opts.takes + i,
      state: "submitted" as const,
      prompt: v.prompt,
      image: v.image,
      ...(v.shot ? { shot: v.shot } : {}),
      model: MISCHIEF_MODEL,
      duration: opts.duration,
      resolution: opts.resolution,
      // The seed is not deterministic in mischief, but a different one per take keeps takes apart.
      seed: Math.floor(Math.random() * 2 ** 31),
      estimatedCostUsd: each,
      at: new Date().toISOString(),
    })),
  );

  const skipped: Take[] = [];
  await mapWithConcurrency(planned, 3, async (take) => {
    // A bad key, no credits, or an outage: stop, and leave the rest unsubmitted.
    if (guard.stopped) {
      skipped.push(take);
      return take;
    }
    const hold = budget.reserve(each, batch);
    const started = Date.now();
    try {
      const job = await submit({ image: join(dir, take.image ?? session.image), prompt: take.prompt, duration: opts.duration, resolution: opts.resolution, seed: take.seed }, opts.client);
      take.jobId = job.id;
      take.pollingUrl = job.polling_url;
      session.takes.push(take);
      await saveSession(session);
      await finishClip(session, take, job, `take-${pad(take.n)}.mp4`, started, opts.client);
      hold.settle(take.costUsd ?? null);
      guard.succeeded();
      opts.log(`take ${take.n}: ${usd(clipCost(take))}, ${take.wallTimeS} s  ${take.prompt}`);
    } catch (err) {
      // The client knows what may have been billed: a 4xx is free, a 5xx or a poll error may not be.
      take.billing = hold.fail(err);
      if (!session.takes.includes(take)) session.takes.push(take);
      if (resumableJob(err)) {
        // The job exists; polling or the download broke. Keep it submitted so --resume finishes it for free.
        take.error = (err as Error).message;
        opts.log(`take ${take.n} is still running at OpenRouter (${take.error}). Finish it with npm run draft -- --session ${session.name} --resume`);
      } else {
        take.state = "failed";
        take.error = (err as Error).message;
        opts.log(`take ${take.n} failed: ${take.error}`);
      }
      await saveSession(session);
      if (guard.failed(err)) opts.log("Stopping the batch: " + (err as Error).message);
    }
    return take;
  });
  batch.close();
  session.takes.sort((a, b) => a.n - b.n);
  await saveSession(session);
  if (skipped.length) opts.log(`${skipped.length} take${skipped.length === 1 ? " was" : "s were"} not submitted.`);
  return planned.filter((t) => !skipped.includes(t));
}

/** Picks up takes left in "submitted" by an interrupted run. Costs nothing new. */
export async function resumeTakes(session: Session, log: Log, client?: ClientOptions): Promise<number> {
  const open = session.takes.filter((t) => t.state === "submitted" && t.jobId && t.pollingUrl);
  for (const take of open) {
    try {
      await finishClip(session, take, jobFrom(take), `take-${pad(take.n)}.mp4`, Date.now(), client);
      log(`take ${take.n}: resumed, ${usd(clipCost(take))}`);
    } catch (err) {
      take.error = (err as Error).message;
      if (!resumableJob(err)) take.state = "failed";
      await saveSession(session);
      log(`take ${take.n} ${take.state === "failed" ? "failed" : "is still not finished"}: ${take.error}`);
    }
  }
  return open.length;
}

export interface FinalOptions {
  take?: number;
  model?: string;
  duration?: number;
  resolution?: FinalResolution;
  audio?: boolean;
  /** Make a new final even if one is done, or after a failure that may have been charged. */
  again?: boolean;
  /** Spending cap for a model not in the price table, whose cost cannot be estimated. */
  maxUsd?: number;
  confirm: Confirm;
  log: Log;
  client?: ClientOptions;
}

/** Sends the starred take's start frame and prompt to Seedance. One paid call, after a yes. */
export async function finishTake(session: Session, opts: FinalOptions): Promise<Final> {
  // An interrupted final resumes its job instead of paying twice.
  if (session.final?.state === "submitted" && session.final.jobId && session.final.pollingUrl) {
    opts.log(`Resuming the final already submitted (job ${session.final.jobId}).`);
    const file = session.pastFinals?.length ? `final-${session.pastFinals.length + 1}.mp4` : "final.mp4";
    await finishClip(session, session.final, jobFrom(session.final), file, Date.now(), { timeoutMs: 20 * 60_000, ...opts.client });
    return session.final;
  }
  if (session.final?.state === "completed" && !opts.again) {
    throw new Error(`Session ${session.name} already has a final (${usd(clipCost(session.final))}). Pass --again to pay for another.`);
  }
  if (session.final?.state === "failed" && session.final.billing === "may_be_billed" && !opts.again) {
    throw new Error(
      `The last final failed on submit (${session.final.error}) and may have been charged, about ${usd(session.final.estimatedCostUsd)}. ` +
        "Check https://openrouter.ai/activity, then pass --again to send another.",
    );
  }

  const n = opts.take ?? session.starred;
  if (n === null || n === undefined) throw new Error(`Star a take first: npm run star -- ${session.name} <take>, or use the viewer.`);
  const take = session.takes.find((t) => t.n === n);
  if (!take || take.state !== "completed") throw new Error(`Take ${n} is not a finished take in ${session.name}.`);

  const model = opts.model ?? DEFAULT_FINAL_MODEL;
  const duration = opts.duration ?? 5;
  const resolution = opts.resolution ?? "720p";
  // The final starts from the same frame as the starred take: its crop, for a medium or close-up shot.
  const image = join(sessionDir(session.name), take.image ?? session.image);
  validateFinal({ image, prompt: take.prompt, model, duration, resolution });

  const known = estimateFinalCostUsd(model, duration, resolution);
  if (known === null && opts.maxUsd === undefined) {
    throw new Error(`${model} is not in the price table, so its cost is unknown. Pass --max-usd <amount> to cap it, or use a model listed in src/app/seedance.ts.`);
  }
  if (opts.maxUsd !== undefined && !(opts.maxUsd > 0)) throw new Error("--max-usd must be a positive amount.");
  // Budget against the estimate, or the cap when the model has no price.
  const estimate = known ?? opts.maxUsd!;
  // The same spend guard as the drafts: the $20 hard stop applies before anything is asked or sent.
  // Its $5 question is covered by the explicit question below, which names the cost.
  const budget = createBudget({ confirm: () => true });
  const batch = await budget.approve(estimate);
  const earlier = session.final?.state === "failed" && session.final.billing === "may_be_billed" ? " The last attempt may already have been charged." : "";
  const question = `Send take ${n} to ${model}, ${duration} s at ${resolution}, ${known === null ? `up to ${usd(estimate)} (no price on file)` : `about ${usd(estimate)}`}?${earlier}`;
  opts.log(`prompt: ${take.prompt}`);
  if (!(await opts.confirm(question))) {
    batch.close();
    throw new Error("Cancelled. Nothing was sent.");
  }
  const hold = budget.reserve(estimate, batch);
  // Keep earlier finals, so --again never drops a cost from the totals.
  if (session.final) (session.pastFinals ??= []).push(session.final);
  const file = session.pastFinals?.length ? `final-${session.pastFinals.length + 1}.mp4` : "final.mp4";

  const final: Final = {
    state: "submitted",
    fromTake: n,
    prompt: take.prompt,
    model,
    duration,
    resolution,
    audio: opts.audio,
    // For a model with no price this is the --max-usd cap: an upper bound, so totals never undercount.
    estimatedCostUsd: estimate,
    at: new Date().toISOString(),
  };
  const started = Date.now();
  let job: VideoJob;
  try {
    job = await submitFinal({ image, prompt: take.prompt, model, duration, resolution, audio: opts.audio }, opts.client);
  } catch (err) {
    final.state = "failed";
    final.error = (err as Error).message;
    final.billing = hold.fail(err);
    session.final = final;
    batch.close();
    await saveSession(session);
    throw err;
  }
  final.jobId = job.id;
  final.pollingUrl = job.polling_url;
  session.final = final;
  await saveSession(session);
  opts.log(`Submitted job ${job.id}. Seedance usually takes a few minutes.`);
  try {
    await finishClip(session, final, job, file, started, { timeoutMs: 20 * 60_000, ...opts.client });
    hold.settle(final.costUsd ?? null);
  } catch (err) {
    // A poll or download error leaves the job submitted so the next run resumes it; a failed job is final.
    if (!resumableJob(err)) {
      final.state = "failed";
      final.error = (err as Error).message;
      final.billing = hold.fail(err);
      await saveSession(session);
    }
    throw err;
  } finally {
    batch.close();
  }
  return final;
}

/** Polls, downloads straight away (the URLs expire after 24 h), and records cost and time. */
async function finishClip(session: Session, clip: Clip, job: VideoJob, file: string, started: number, client?: ClientOptions) {
  const done = await poll(job, client);
  const video = await download(done, client);
  await writeFile(join(sessionDir(session.name), file), video);
  clip.state = "completed";
  clip.file = file;
  clip.costUsd = typeof done.usage?.cost === "number" ? done.usage.cost : null;
  clip.wallTimeS = Math.round((Date.now() - started) / 100) / 10;
  delete clip.pollingUrl;
  await saveSession(session);
}

function jobFrom(clip: Clip): VideoJob {
  return { id: clip.jobId!, polling_url: clip.pollingUrl!, status: "pending" };
}

/**
 * Writes media/<name>-draft-vs-final.mp4 and .gif: the starred draft on the left,
 * the final on the right, each labelled with its model and cost. Needs ffmpeg.
 */
export async function compare(session: Session, log: Log, mediaDir = "media"): Promise<{ mp4: string; gif: string }> {
  const final = session.final;
  if (!final || final.state !== "completed" || !final.file) throw new Error(`Session ${session.name} has no finished final yet. Run npm run final -- ${session.name}.`);
  const draft = session.takes.find((t) => t.n === final.fromTake);
  if (!draft?.file) throw new Error(`The draft take ${final.fromTake} is missing.`);

  await mkdir(mediaDir, { recursive: true });
  const dir = sessionDir(session.name);
  const mp4 = join(mediaDir, `${session.name}-draft-vs-final.mp4`);
  const gif = join(mediaDir, `${session.name}-draft-vs-final.gif`);
  const shot = shotLabel(draft.shot);
  const left = `Draft${shot ? `, ${shot.toLowerCase()}` : ""}, mischief, ${usd(clipCost(draft))}`;
  const right = `Final, ${final.model.replace(/^bytedance\//, "")}, ${usd(clipCost(final))}`;

  // Labels are PNGs drawn by label.ts and laid on with overlay, so they work on ffmpeg
  // builds without drawtext (Homebrew's default has none).
  const leftPng = join(dir, "label-draft.png");
  const rightPng = join(dir, "label-final.png");
  await writeFile(leftPng, labelPng(left, 2));
  await writeFile(rightPng, labelPng(right, 2));
  const side =
    "scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2,fps=24,setsar=1,tpad=stop_mode=clone:stop_duration=30";
  const graph =
    `[0:v]${side}[a0];[1:v]${side}[b0];[a0][2:v]overlay=12:H-h-12[a];[b0][3:v]overlay=12:H-h-12[b];` +
    `[a][b]hstack=inputs=2,trim=duration=${Math.max(draft.duration, final.duration)}[v]`;
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", join(dir, draft.file!), "-i", join(dir, final.file!),
    "-i", leftPng, "-i", rightPng,
    "-filter_complex", graph, "-map", "[v]", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4]);
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", mp4, "-vf",
    "fps=10,scale=800:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=sierra2_4a",
    "-loop", "0", gif]);

  const t = totals(session);
  await appendFile(join(mediaDir, "runs.jsonl"), JSON.stringify({
    at: new Date().toISOString(),
    session: session.name,
    prompt: final.prompt,
    takes: session.takes.length,
    starred: final.fromTake,
    draft: { model: draft.model, duration: draft.duration, resolution: draft.resolution, cost_usd: draft.costUsd ?? null, wall_time_s: draft.wallTimeS },
    final: { model: final.model, duration: final.duration, resolution: final.resolution, cost_usd: final.costUsd ?? null, wall_time_s: final.wallTimeS },
    all_drafts_usd: t.draftsUsd,
    total_usd: t.totalUsd,
    output: gif,
  }) + "\n");
  log(`${left}  |  ${right}`);
  log(`all ${session.takes.length} drafts ${usd(t.draftsUsd)}, total with final ${usd(t.totalUsd)}`);
  return { mp4, gif };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** start-close.jpg, or start-close-2.jpg and on if that name is taken: a crop is never overwritten. */
function freshName(dir: string, base: string): string {
  for (let i = 1; ; i++) {
    const name = i === 1 ? `${base}.jpg` : `${base}-${i}.jpg`;
    if (!existsSync(join(dir, name))) return name;
  }
}
