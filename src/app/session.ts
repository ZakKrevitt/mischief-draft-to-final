/**
 * A session is one start image and everything made from it: the mischief draft
 * takes, which one is starred, and the Seedance final. It lives in
 * runs/<name>/session.json next to the clips, so the CLI and the viewer share it.
 *
 * Each take and the final move through one explicit state:
 *   submitted  the job id is saved; the clip is not downloaded yet
 *   completed  the MP4 is on disk and the cost is known
 *   failed     the job failed or was rejected; error says why, and billing says
 *              whether it may still have cost money (a 5xx or network error on submit)
 * The job id is written before polling starts, so an interrupted run resumes
 * the same job instead of paying for a second one.
 */

import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { ShotName } from "./shots.ts";

export type ClipState = "submitted" | "completed" | "failed";

export interface Clip {
  state: ClipState;
  prompt: string;
  model: string;
  duration: number;
  resolution: string;
  jobId?: string;
  pollingUrl?: string;
  /** File name inside the session folder. */
  file?: string;
  costUsd?: number | null;
  estimatedCostUsd: number | null;
  wallTimeS?: number;
  error?: string;
  /** Set on failure: whether OpenRouter may have charged for it (billingOutcome from the client). */
  billing?: "not_billed" | "may_be_billed";
  at: string;
}

export interface Take extends Clip {
  n: number;
  seed?: number;
  /** Which shot this take is (wide, medium, close) when drafted with shots. */
  shot?: ShotName;
  /** Its own start frame in the session folder (a crop for medium and close). Defaults to the session image. */
  image?: string;
}

export interface Final extends Clip {
  fromTake: number;
  audio?: boolean;
}

export interface Session {
  name: string;
  /** The start frame, copied into the session folder. */
  image: string;
  createdAt: string;
  takes: Take[];
  starred: number | null;
  final: Final | null;
  /** Earlier finals, kept when --again makes a new one, so their cost stays counted. */
  pastFinals?: Final[];
}

export const RUNS_DIR = process.env.MISCHIEF_RUNS_DIR ?? "runs";

export const sessionDir = (name: string) => join(RUNS_DIR, name);

export function assertSessionName(name: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    throw new Error(`Session names are lowercase letters, digits and dashes: got "${name}".`);
  }
}

/** A name from the image file, plus a number if that name is taken. */
export function nameFromImage(image: string): string {
  const base = basename(image, extname(image)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "session";
  let name = base;
  for (let i = 2; existsSync(sessionDir(name)); i++) name = `${base}-${i}`;
  return name;
}

export async function createSession(image: string, name = nameFromImage(image)): Promise<Session> {
  assertSessionName(name);
  const dir = sessionDir(name);
  if (existsSync(join(dir, "session.json"))) throw new Error(`Session ${name} already exists. Use --session ${name} to add takes to it.`);
  await mkdir(dir, { recursive: true });
  const copy = `start${extname(image).toLowerCase()}`;
  await copyFile(image, join(dir, copy));
  const session: Session = { name, image: copy, createdAt: new Date().toISOString(), takes: [], starred: null, final: null };
  await saveSession(session);
  return session;
}

export async function loadSession(name: string): Promise<Session> {
  assertSessionName(name);
  const file = join(sessionDir(name), "session.json");
  if (!existsSync(file)) throw new Error(`No session called ${name}. Run \`npm run sessions\` to list them.`);
  return JSON.parse(await readFile(file, "utf8")) as Session;
}

/**
 * Writes through a temp file so a crash never leaves half a session.json.
 * Takes finish in parallel, so each save gets its own temp file; the last rename wins
 * and every save writes the whole session, so nothing is lost.
 */
export async function saveSession(session: Session): Promise<void> {
  const file = join(sessionDir(session.name), "session.json");
  const tmp = `${file}.${process.pid}-${++saves}.tmp`;
  await writeFile(tmp, JSON.stringify(session, null, 2) + "\n");
  await rename(tmp, file);
}
let saves = 0;

export async function listSessions(): Promise<Session[]> {
  if (!existsSync(RUNS_DIR)) return [];
  const names = (await readdir(RUNS_DIR, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  const sessions: Session[] = [];
  for (const name of names) {
    if (existsSync(join(RUNS_DIR, name, "session.json"))) sessions.push(await loadSession(name));
  }
  return sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Marks one completed take as the one to finish. */
export function star(session: Session, n: number): Session {
  const take = session.takes.find((t) => t.n === n);
  if (!take) throw new Error(`Session ${session.name} has no take ${n}.`);
  if (take.state !== "completed") throw new Error(`Take ${n} is ${take.state}; only a finished take can be starred.`);
  session.starred = n;
  return session;
}

/** Real cost where reported, the estimate otherwise; null when neither is known (a model with no price on file). */
export const clipCost = (c: Clip): number | null => c.costUsd ?? c.estimatedCostUsd ?? null;

/**
 * What a clip has cost or may have cost: the real cost once completed, the estimate
 * while submitted or when a failure may have been billed, nothing when it was not.
 * null when it may have cost money but no cost is known.
 */
export function spentUsd(c: Clip): number | null {
  if (c.state === "completed") return clipCost(c);
  if (c.state === "submitted") return c.estimatedCostUsd ?? null;
  return c.billing === "may_be_billed" ? c.costUsd ?? c.estimatedCostUsd ?? null : 0;
}

/** Adds costs. One unknown cost makes the sum unknown, so a total never looks cheaper than it was. */
function sum(costs: (number | null)[]): number | null {
  if (costs.some((c) => c === null)) return null;
  return round((costs as number[]).reduce((a, c) => a + c, 0));
}

/** Drafts, every final (including earlier ones replaced with --again), and the sum. null means unknown. */
export function totals(session: Session) {
  const drafts = sum(session.takes.map(spentUsd));
  const finals = [...(session.pastFinals ?? []), ...(session.final ? [session.final] : [])];
  const final = sum(finals.map(spentUsd));
  return { draftsUsd: drafts, finalUsd: final, totalUsd: sum([drafts, final]) };
}

export const round = (usd: number) => Math.round(usd * 10_000) / 10_000;
