// Offline tests for the kit: fetch is a fake OpenRouter, so nothing is billed.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "d2f-"));
process.env.MISCHIEF_RUNS_DIR = join(tmp, "runs");

// Imported after MISCHIEF_RUNS_DIR is set, so sessions land in the temp folder.
const seedance = await import("../src/app/seedance.ts");
const sessions = await import("../src/app/session.ts");
const commands = await import("../src/app/commands.ts");
const viewer = await import("../src/app/viewer.ts");

const IMAGE = join(tmp, "orchard.png");
const fast = { apiKey: "test-key", pollIntervalMs: 1 };
const quiet = () => {};
let hasFfmpeg = false;

before(() => {
  writeFileSync(IMAGE, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    hasFfmpeg = true;
  } catch {}
});

interface Call { method: string; url: string; body?: any }

/** A fake OpenRouter video API. Every submit gets its own job id. */
function fakeOpenRouter(opts: { failSubmit?: (body: any) => number | undefined; cost?: (model: string) => number | null; video?: () => Uint8Array } = {}) {
  const calls: Call[] = [];
  const jobs = new Map<string, { model: string; polls: number }>();
  let next = 0;
  globalThis.fetch = (async (input: URL, init: RequestInit = {}) => {
    const url = String(input);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? "GET", url, body });
    if (init.method === "POST") {
      const status = opts.failSubmit?.(body);
      if (status) return new Response(JSON.stringify({ error: { message: "prompt is required" } }), { status });
      const id = `job-${++next}`;
      jobs.set(id, { model: body.model, polls: 0 });
      return Response.json({ id, polling_url: `/api/v1/videos/${id}`, status: "pending" });
    }
    if (url.includes("/content")) return new Response((opts.video?.() ?? new Uint8Array([1, 2, 3])) as BodyInit);
    const id = url.split("/").pop()!;
    if (!jobs.has(id)) jobs.set(id, { model: "bytedance/seedance-2.0", polls: 0 }); // a job from an earlier run
    const job = jobs.get(id)!;
    const status = job.polls++ === 0 ? "in_progress" : "completed";
    // A cost function that returns null means the provider reported no cost.
    const cost = opts.cost ? opts.cost(job.model) : job.model.startsWith("tbc/") ? 0.025 : 0.756;
    return Response.json({
      id,
      polling_url: `/api/v1/videos/${id}`,
      status,
      ...(status === "completed" && cost !== null ? { usage: { cost } } : {}),
    });
  }) as typeof fetch;
  return calls;
}

async function draftedSession(name: string, prompts = ["slow push in", "pan left"], takes = 2) {
  fakeOpenRouter();
  const session = await sessions.createSession(IMAGE, name);
  await commands.draftTakes(session, { prompts, takes, duration: 5, resolution: "480p", log: quiet, client: fast });
  return session;
}

test("Seedance cost follows the video token formula", () => {
  // 1280 x 720 x 24 fps x 5 s / 1024 = 108,000 tokens at $0.000007
  assert.equal(seedance.estimateFinalCostUsd("bytedance/seedance-2.0", 5, "720p"), 0.756);
  assert.equal(seedance.estimateFinalCostUsd("bytedance/seedance-2.0", 5, "480p"), 0.3363);
  assert.equal(seedance.estimateFinalCostUsd("bytedance/seedance-2.5", 5, "720p"), 1.1556);
  assert.equal(seedance.estimateFinalCostUsd("someone/else", 5, "720p"), null);
});

test("Seedance body keeps the start frame, prompt and 16:9, and only sends audio when set", async () => {
  const body = await seedance.finalBody({ image: IMAGE, prompt: "push in" });
  assert.equal(body.model, "bytedance/seedance-2.0");
  assert.equal(body.aspect_ratio, "16:9");
  assert.equal(body.duration, 5);
  assert.equal(body.resolution, "720p");
  assert.equal(body.frame_images[0]!.frame_type, "first_frame");
  assert.match(body.frame_images[0]!.image_url.url, /^data:image\/png;base64,/);
  assert.equal("generate_audio" in body, false);
  assert.equal((await seedance.finalBody({ image: IMAGE, prompt: "x", audio: false })).generate_audio, false);
});

test("validateFinal rejects what Seedance does not take", () => {
  assert.throws(() => seedance.validateFinal({ image: IMAGE, prompt: "x", duration: 3 }), /4 to 15 seconds/);
  assert.throws(() => seedance.validateFinal({ image: IMAGE, prompt: "x", model: "bytedance/seedance-2.0-fast", resolution: "1080p" }), /480p, 720p/);
  assert.throws(() => seedance.validateFinal({ image: IMAGE, prompt: " " }), /motion prompt/);
});

test("draftTakes makes prompts x takes clips and records each cost", async () => {
  const session = await draftedSession("drafts");
  assert.equal(session.takes.length, 4);
  assert.deepEqual(session.takes.map((t) => t.n), [1, 2, 3, 4]);
  assert.ok(session.takes.every((t) => t.state === "completed" && t.costUsd === 0.025 && t.model === "tbc/mischief-1"));
  assert.deepEqual([...new Set(session.takes.map((t) => t.prompt))], ["slow push in", "pan left"]);
  assert.ok(existsSync(join(sessions.sessionDir("drafts"), "take-04.mp4")));
  const saved = await sessions.loadSession("drafts");
  assert.equal(sessions.totals(saved).draftsUsd, 0.1);
});

test("a rejected draft is marked failed and never resubmitted", async () => {
  const calls = fakeOpenRouter({ failSubmit: () => 400 });
  const session = await sessions.createSession(IMAGE, "rejected");
  await commands.draftTakes(session, { prompts: ["x"], takes: 1, duration: 5, resolution: "480p", log: quiet, client: fast });
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
  assert.equal(session.takes[0]!.state, "failed");
  assert.match(session.takes[0]!.error!, /prompt is required/);
  assert.throws(() => sessions.star(session, 1), /only a finished take/);
});

test("a bad key stops the batch after the first refusals", async () => {
  const calls = fakeOpenRouter({ failSubmit: () => 401 });
  const session = await sessions.createSession(IMAGE, "bad-key");
  const takes = await commands.draftTakes(session, { prompts: ["x"], takes: 6, duration: 5, resolution: "480p", log: quiet, client: fast });
  const posts = calls.filter((c) => c.method === "POST").length;
  assert.ok(posts <= 3, `expected at most 3 submits, got ${posts}`);
  assert.equal(takes.length, posts);
});

test("a take whose download breaks stays resumable and is finished without a new submit", async () => {
  let downloads = 0;
  const calls = fakeOpenRouter({ video: () => { if (downloads++ < 6) throw new Error("socket hang up"); return new Uint8Array([1]); } });
  const session = await sessions.createSession(IMAGE, "resumable");
  await commands.draftTakes(session, { prompts: ["x"], takes: 1, duration: 5, resolution: "480p", log: quiet, client: { ...fast, retryBaseMs: 1 } });
  const take = session.takes[0]!;
  assert.equal(take.state, "submitted", "the download outage should leave the take resumable");
  assert.equal(take.state, "submitted");
  assert.ok(take.jobId);
  const before = calls.filter((c) => c.method === "POST").length;
  await commands.resumeTakes(session, quiet, fast);
  assert.equal(calls.filter((c) => c.method === "POST").length, before);
  assert.equal(take.state, "completed");
});

test("a resumed take whose output expired fails and keeps the cost OpenRouter reported", async () => {
  let downloads = 0;
  fakeOpenRouter({ video: () => { if (downloads++ < 6) throw new Error("socket hang up"); return new Uint8Array([1]); } });
  const session = await sessions.createSession(IMAGE, "expired");
  await commands.draftTakes(session, { prompts: ["x"], takes: 1, duration: 5, resolution: "480p", log: quiet, client: { ...fast, retryBaseMs: 1 } });
  const take = session.takes[0]!;
  assert.equal(take.state, "submitted");
  const inner = globalThis.fetch;
  // The job finished a day ago: the poll says completed with a cost, and its output has expired.
  globalThis.fetch = (async (input: URL, init?: RequestInit) => {
    const res = await inner(input, init);
    if (String(input).includes("/content")) return res;
    return Response.json({ ...(await res.json()), status: "completed", usage: { cost: 0.03 }, expires_at: 1 });
  }) as typeof fetch;
  await commands.resumeTakes(session, quiet, fast);
  assert.equal(take.state, "failed");
  assert.equal(take.billing, "may_be_billed");
  assert.equal(sessions.spentUsd(take), 0.03, "the reported cost, not the estimate or nothing");
});

test("drafts need a prompt", async () => {
  const session = await sessions.createSession(IMAGE, "no-prompt");
  await assert.rejects(commands.draftTakes(session, { prompts: [" "], takes: 1, duration: 5, resolution: "480p", log: quiet, client: fast }), /motion prompt/);
});

test("the final needs a star", async () => {
  const session = await draftedSession("final-gate");
  const calls = fakeOpenRouter();
  await assert.rejects(commands.finishTake(session, { log: quiet, client: fast }), /Star a take first/);
  assert.equal(calls.length, 0);
});

test("the final sends the starred take's start frame and prompt to Seedance", async () => {
  const session = await draftedSession("final-run");
  sessions.star(session, 3);
  const lines: string[] = [];
  const calls = fakeOpenRouter();
  const final = await commands.finishTake(session, { log: (l) => lines.push(l), client: fast });
  assert.match(lines.join("\n"), /take 3 to bytedance\/seedance-2.0, 5 s at 720p, about \$0.76/);
  const post = calls.find((c) => c.method === "POST")!;
  assert.equal(post.body.model, "bytedance/seedance-2.0");
  assert.equal(post.body.prompt, session.takes[2]!.prompt);
  assert.equal(post.body.frame_images[0].image_url.url, `data:image/png;base64,${readFileSync(IMAGE).toString("base64")}`);
  assert.equal(final.state, "completed");
  assert.equal(final.costUsd, 0.756);
  assert.equal(final.fromTake, 3);
  assert.equal(sessions.totals(session).totalUsd, 0.856);
  await assert.rejects(commands.finishTake(session, { log: quiet, client: fast }), /--again/);
});

test("an interrupted final resumes its job instead of paying again", async () => {
  const session = await draftedSession("final-resume");
  sessions.star(session, 1);
  session.final = {
    state: "submitted", fromTake: 1, prompt: "slow push in", model: "bytedance/seedance-2.0", duration: 5, resolution: "720p",
    jobId: "job-77", pollingUrl: "/api/v1/videos/job-77", estimatedCostUsd: 0.756, at: new Date().toISOString(),
  };
  const calls = fakeOpenRouter();
  const final = await commands.finishTake(session, { log: quiet, client: fast });
  assert.equal(calls.filter((c) => c.method === "POST").length, 0);
  assert.equal(final.state, "completed");
  assert.equal(final.file, "final.mp4");
});

test("compare writes a labelled side-by-side clip and GIF", async (t) => {
  if (!hasFfmpeg) return t.skip("ffmpeg not installed");
  const clip = (seconds: number, color: string, size: string) => {
    const out = join(tmp, `${color}.mp4`);
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=${size}:d=${seconds}:r=16`, "-pix_fmt", "yuv420p", out]);
    return new Uint8Array(readFileSync(out));
  };
  const draftClip = clip(5, "orange", "832x480");
  const finalClip = clip(5, "purple", "1280x720");
  let downloads = 0;
  fakeOpenRouter({ video: () => (downloads++ < 1 ? draftClip : finalClip) });
  const session = await sessions.createSession(IMAGE, "compare");
  await commands.draftTakes(session, { prompts: ["push in"], takes: 1, duration: 5, resolution: "480p", log: quiet, client: fast });
  sessions.star(session, 1);
  await commands.finishTake(session, { log: quiet, client: fast });
  const media = join(tmp, "media");
  const { mp4, gif } = await commands.compare(session, quiet, media);
  const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", mp4]).toString().trim();
  assert.equal(probe, "1280,360");
  assert.ok(existsSync(gif));
  const log = JSON.parse(readFileSync(join(media, "runs.jsonl"), "utf8").trim());
  assert.equal(log.final.cost_usd, 0.756);
  assert.equal(log.draft.cost_usd, 0.025);
});

test("viewer lists sessions, stars a take and refuses paths outside runs/", async () => {
  await draftedSession("viewer");
  const server = createServer(viewer.handler(process.env.MISCHIEF_RUNS_DIR));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  // The fake fetch is still installed; use the real one for the local server.
  const { request } = await import("node:http");
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: string }>((ok, fail) => {
      const req = request(base + path, { method, headers: { "Content-Type": "application/json", ...headers } }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => ok({ status: res.statusCode!, body: data }));
      });
      req.on("error", fail);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  try {
    const list = JSON.parse((await call("GET", "/api/sessions")).body);
    assert.ok(list.some((s: any) => s.name === "viewer" && s.totals.draftsUsd === 0.1));
    const starred = await call("POST", "/api/sessions/viewer/star", { take: 2 });
    assert.equal(starred.status, 200);
    assert.equal((await sessions.loadSession("viewer")).starred, 2);
    assert.equal((await call("POST", "/api/sessions/viewer/star", { take: 99 })).status, 400);
    assert.equal((await call("GET", "/files/viewer/take-01.mp4")).status, 200);
    assert.equal((await call("GET", "/files/..%2F..%2Fetc%2Fpasswd")).status, 404);
    assert.equal((await call("GET", "/")).status, 200);
    assert.equal((await call("POST", "/api/sessions/viewer/star", { take: 1 }, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await call("POST", "/api/sessions/viewer/star", { take: 1 }, { Host: "evil.example" })).status, 403);
    assert.equal((await call("POST", "/api/sessions/viewer/star", { take: 1 }, { "Content-Type": "text/plain" })).status, 415);
    assert.equal((await sessions.loadSession("viewer")).starred, 2);
    assert.equal((await call("POST", "/api/sessions/viewer/star", { take: 1 }, { Origin: base })).status, 200);
    assert.equal((await call("POST", "/api/sessions/viewer/star", { take: 1 }, { Origin: "http://localhost:3000" })).status, 403);
    assert.equal((await call("POST", "/api/sessions/viewer/star", { take: 1 }, { "Content-Type": "application/json-patch+json" })).status, 415);
    const tail = await call("GET", "/files/viewer/take-01.mp4", undefined, { Range: "bytes=-2" });
    assert.equal(tail.status, 206);
    assert.equal(tail.body.length, 2);
    assert.equal((await call("GET", "/files/viewer/take-01.mp4", undefined, { Range: "bytes=99-" })).status, 416);
  } finally {
    server.close();
  }
});

test("labelPng draws a valid PNG sized to the text", async () => {
  const { labelPng } = await import("../src/app/label.ts");
  const png = labelPng("Final, $0.76", 2, 8);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(png.buffer, png.byteOffset);
  assert.equal(view.getUint32(16), 12 * 12 - 2 + 16); // 12 glyphs of 6 columns at scale 2, minus the last gap, plus padding
  assert.equal(view.getUint32(20), 7 * 2 + 16);
});

test("a final whose submit may have been billed stays counted and needs --again", async () => {
  const session = await draftedSession("final-5xx");
  sessions.star(session, 1);
  fakeOpenRouter({ failSubmit: (b) => (b.model.startsWith("bytedance/") ? 503 : undefined) });
  await assert.rejects(commands.finishTake(session, { log: quiet, client: fast }), /503/);
  assert.equal(session.final!.state, "failed");
  assert.equal(session.final!.billing, "may_be_billed");
  assert.equal(sessions.totals(session).finalUsd, 0.756);
  const calls = fakeOpenRouter();
  await assert.rejects(commands.finishTake(session, { log: quiet, client: fast }), /may have been charged.*--again/);
  assert.equal(calls.length, 0);
  await commands.finishTake(session, { again: true, log: quiet, client: fast });
  assert.equal(session.pastFinals!.length, 1);
  assert.equal(session.final!.file, "final-2.mp4");
  assert.equal(sessions.totals(session).finalUsd, 1.512);
});

test("a refused final submit is free to retry", async () => {
  const session = await draftedSession("final-4xx");
  sessions.star(session, 1);
  fakeOpenRouter({ failSubmit: (b) => (b.model.startsWith("bytedance/") ? 400 : undefined) });
  await assert.rejects(commands.finishTake(session, { log: quiet, client: fast }), /400/);
  assert.equal(session.final!.billing, "not_billed");
  assert.equal(sessions.totals(session).finalUsd, 0);
  fakeOpenRouter();
  const final = await commands.finishTake(session, { log: quiet, client: fast });
  assert.equal(final.state, "completed");
});

test("a model with no price on file runs and records the reported cost", async () => {
  const session = await draftedSession("final-unpriced");
  sessions.star(session, 1);
  const lines: string[] = [];
  const calls = fakeOpenRouter({ cost: (m) => (m.startsWith("tbc/") ? 0.025 : 1.25) });
  const final = await commands.finishTake(session, { model: "bytedance/seedance-9-ultra", log: (l) => lines.push(l), client: fast });
  assert.match(lines.join("\n"), /no price on file/);
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
  assert.equal(final.estimatedCostUsd, null);
  assert.equal(final.costUsd, 1.25);
  assert.equal(sessions.totals(session).finalUsd, 1.25);
});

test("an unpriced final that reports no cost shows as unknown, never as $0", async () => {
  const session = await draftedSession("final-unknown");
  sessions.star(session, 1);
  fakeOpenRouter({ cost: (m) => (m.startsWith("tbc/") ? 0.025 : null) });
  const final = await commands.finishTake(session, { model: "bytedance/seedance-9-ultra", log: quiet, client: fast });
  assert.equal(final.state, "completed");
  assert.equal(sessions.clipCost(final), null);
  const t = sessions.totals(session);
  assert.equal(t.finalUsd, null);
  assert.equal(t.totalUsd, null);
  assert.equal(typeof t.draftsUsd, "number", "the drafts are still known");
});

test("a draft whose submit may have been billed is counted at its estimate", async () => {
  let posts = 0;
  fakeOpenRouter({ failSubmit: () => (++posts === 2 ? 503 : undefined) });
  const session = await sessions.createSession(IMAGE, "draft-5xx");
  await commands.draftTakes(session, { prompts: ["x"], takes: 3, duration: 5, resolution: "480p", log: quiet, client: fast });
  assert.equal(session.takes.filter((t) => t.billing === "may_be_billed").length, 1);
  assert.equal(sessions.totals(session).draftsUsd, 0.075);
});

test("shots keep every crop at 1280x720 real pixels or more", async () => {
  const { planShots, maxZoom } = await import("../src/app/shots.ts");
  const rows = (r: ReturnType<typeof planShots>) => r.plans.map((p) => [p.shot.name, p.zoom, p.crop.width, p.crop.height, p.frame]);
  // A 4K image from the image model: all three shots crop for real, exactly 16:9.
  const big = planShots({ width: 5504, height: 3072 }, "the car drives");
  assert.deepEqual(rows(big), [
    ["wide", 1, 5461, 3071, "wide"],
    ["medium", 1.82, 3008, 1692, "medium"],
    ["close", 3.05, 1792, 1008, "close"],
  ]);
  assert.deepEqual(big.notes, []);
  assert.match(big.plans[2]!.prompt, /^Close-up on the subject.*the car drives$/);
  // 1080p: the medium is capped at 1.5x; a close-up capped at the same 1.5x would be the same
  // shot, so it starts from the medium crop and pushes in.
  const hd = planShots({ width: 1920, height: 1080 }, "x");
  assert.deepEqual(rows(hd), [
    ["wide", 1, 1920, 1080, "wide"],
    ["medium", 1.5, 1280, 720, "medium"],
    ["close", 1.5, 1280, 720, "medium"],
  ]);
  assert.match(hd.plans[2]!.prompt, /^The camera pushes in steadily to a close-up/);
  assert.match(hd.notes.join("\n"), /Close-up: .* starts from the medium frame/);
  // 1K: too small to crop at all, so medium and close-up push in from the full frame instead of upscaling.
  const small = planShots({ width: 1376, height: 768 }, "x");
  assert.ok(maxZoom({ width: 1376, height: 768 }) < 1.1);
  assert.deepEqual(small.plans.map((p) => [p.zoom, p.frame]), [[1, "wide"], [1, "wide"], [1, "wide"]]);
  assert.match(small.plans[1]!.prompt, /^The camera pushes in to a medium shot/);
  assert.equal(small.notes.length, 2);
});

test("one prompt drafts wide, medium and close-up takes, and the final starts from the starred crop", async (t) => {
  if (!hasFfmpeg) return t.skip("ffmpeg not installed");
  const big = join(tmp, "big.jpg");
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=3840x2160", "-frames:v", "1", big]);
  const calls = fakeOpenRouter();
  const session = await sessions.createSession(big, "shots");
  const lines: string[] = [];
  await commands.draftTakes(session, { prompts: ["the car drives"], takes: 2, shots: { focus: [0.5, 0.82] }, duration: 5, resolution: "480p", log: (l) => lines.push(l), client: fast });
  assert.deepEqual(session.takes.map((x) => [x.n, x.shot, x.image]), [
    [1, "wide", "start.jpg"], [2, "wide", "start.jpg"],
    [3, "medium", "start-medium.jpg"], [4, "medium", "start-medium.jpg"],
    [5, "close", "start-close.jpg"], [6, "close", "start-close.jpg"],
  ]);
  const dir = join(process.env.MISCHIEF_RUNS_DIR!, "shots");
  for (const f of ["start-medium.jpg", "start-close.jpg"]) {
    assert.equal(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", join(dir, f)]).toString().trim(), "1280,720");
  }
  assert.ok(lines.some((l) => l === "Close-up: 3x crop, 1280x720 real pixels"), lines.join("\n"));
  // Each shot sends its own frame and camera line.
  const submits = calls.filter((c) => c.method === "POST");
  const frames = new Set(submits.map((c) => JSON.stringify(c.body).length));
  assert.equal(submits.length, 6);
  assert.ok(frames.size >= 3);
  assert.match(submits.find((c) => JSON.stringify(c.body).includes("Close-up"))!.body.prompt, /^Close-up on the subject/);
  // The final for a close-up take sends the close-up crop, not the wide image.
  sessions.star(session, 5);
  const before = calls.length;
  await commands.finishTake(session, { log: quiet, client: fast });
  const finalBody = calls.slice(before).find((c) => c.method === "POST")!.body;
  const crop = readFileSync(join(dir, "start-close.jpg")).toString("base64");
  assert.equal(finalBody.frame_images[0].image_url.url, `data:image/jpeg;base64,${crop}`);
  assert.match(finalBody.prompt, /^Close-up on the subject/);
});

test("shots need exactly one prompt", async () => {
  fakeOpenRouter();
  const session = await sessions.createSession(IMAGE, "shots-two");
  await assert.rejects(
    commands.draftTakes(session, { prompts: ["a", "b"], takes: 1, shots: { focus: [0.5, 0.5] }, duration: 5, resolution: "480p", log: quiet, client: fast }),
    /one --prompt, or --shots none/,
  );
});

test("a capped crop never rounds below 1280x720", async () => {
  const { planShots } = await import("../src/app/shots.ts");
  for (const [w, h] of [[3840, 2144], [3840, 2160], [2752, 1536], [1999, 1125], [4000, 3000]] as const) {
    for (const p of planShots({ width: w, height: h }, "x").plans) {
      assert.ok(p.crop.width >= 1280 && p.crop.height >= 720, `${w}x${h} ${p.shot.name} ${p.crop.width}x${p.crop.height}`);
      assert.ok(p.crop.width <= Math.min(w, (h * 16) / 9) && p.crop.height <= h);
      if (p.frame !== "wide") assert.equal(p.crop.width * 9, p.crop.height * 16, "exactly 16:9");
    }
  }
});

test("a second shots run never changes the frame of an earlier take", async (t) => {
  if (!hasFfmpeg) return t.skip("ffmpeg not installed");
  const big = join(tmp, "big2.jpg");
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=3840x2160", "-frames:v", "1", big]);
  const calls = fakeOpenRouter();
  const session = await sessions.createSession(big, "shots-again");
  const dir = join(process.env.MISCHIEF_RUNS_DIR!, "shots-again");
  const run = (focus: [number, number]) =>
    commands.draftTakes(session, { prompts: ["x"], takes: 1, shots: { focus }, duration: 5, resolution: "480p", log: quiet, client: fast });
  await run([0.1, 0.1]);
  const first = readFileSync(join(dir, "start-close.jpg"));
  // A second run with another focus gets its own files; the first close-up take still points at the first crop.
  await run([0.9, 0.9]);
  assert.deepEqual(session.takes.map((x) => x.image), ["start.jpg", "start-medium.jpg", "start-close.jpg", "start.jpg", "start-medium-2.jpg", "start-close-2.jpg"]);
  assert.deepEqual(readFileSync(join(dir, "start-close.jpg")), first);
  assert.notDeepEqual(readFileSync(join(dir, "start-close-2.jpg")), first);
  sessions.star(session, 3);
  const before = calls.length;
  await commands.finishTake(session, { log: quiet, client: fast });
  const body = calls.slice(before).find((c) => c.method === "POST")!.body;
  assert.equal(body.frame_images[0].image_url.url, `data:image/jpeg;base64,${first.toString("base64")}`);
});


test("a resumed final records terminal failure instead of remaining submitted forever", async () => {
  for (const state of ["failed", "cancelled", "expired", "completed"] as const) {
    const session = await draftedSession(`final-dead-${state}`);
    session.final = { state: "submitted", fromTake: 1, prompt: "push", model: "bytedance/seedance-2.0", duration: 5, resolution: "720p", estimatedCostUsd: 0.756, at: new Date().toISOString(), jobId: "old-final", pollingUrl: "/api/v1/videos/old-final" };
    await sessions.saveSession(session);
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      assert.notEqual(init?.method, "POST");
      return Response.json({ id: "old-final", status: state, polling_url: "/api/v1/videos/old-final", usage: { cost: 0.7 }, ...(state === "completed" ? { expires_at: 1 } : {}) });
    }) as typeof fetch;
    await assert.rejects(commands.finishTake(session, { log: quiet, client: fast }));
    assert.equal((await sessions.loadSession(session.name)).final?.state, "failed");
    if (state === "completed") assert.equal(sessions.spentUsd(session.final), 0.7);
  }
});


test("a local final write failure keeps the paid job resumable", async () => {
  const session = await draftedSession("final-local-write");
  session.final = { state: "submitted", fromTake: 1, prompt: "push", model: "bytedance/seedance-2.0", duration: 5, resolution: "720p", estimatedCostUsd: 0.756, at: new Date().toISOString(), jobId: "paid-final", pollingUrl: "/api/v1/videos/paid-final" };
  await sessions.saveSession(session);
  const output = join(sessions.sessionDir(session.name), "final.mp4");
  mkdirSync(output); // deterministic local persistence failure, after the download succeeds
  const calls = fakeOpenRouter();
  await assert.rejects(commands.finishTake(session, { log: quiet, client: fast }), /Could not save/);
  assert.equal(session.final.state, "submitted");
  assert.equal((await sessions.loadSession(session.name)).final?.jobId, "paid-final");
  rmSync(output, { recursive: true });
  await commands.finishTake(session, { log: quiet, client: fast });
  assert.equal(session.final.state, "completed");
  assert.equal(calls.filter((c) => c.method === "POST").length, 0);
});
