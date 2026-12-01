/**
 * The draft half of the demo, on a sample image:
 *
 *   npm run test-run                                first image in samples/, the prompt in samples/<name>.txt, 2 takes per shot
 *   npm run test-run -- samples/other.png --takes 3
 *
 * samples/<name>.txt holds the motion prompt, and optionally a "focus: x,y" line for
 * the medium and close-up crops. One prompt makes wide, medium and close-up shots;
 * several prompts (one per line) are drafted as given. At 5 s and 480p each take is $0.025.
 * It stops after the drafts: star a take in the viewer (npm run view), then
 * npm run final -- <session> and npm run compare -- <session>.
 */

import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { parseArgs } from "node:util";
import { draftTakes } from "../src/app/commands.ts";
import { parseFocus } from "../src/app/shots.ts";
import { createSession, totals } from "../src/app/session.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { takes: { type: "string", default: "2" } },
});

const image = positionals[0] ?? (await firstSample());
const promptFile = join("samples", `${basename(image, extname(image))}.txt`);
if (!existsSync(promptFile)) throw new Error(`Add the motion prompts to ${promptFile}, one per line.`);
const lines = (await readFile(promptFile, "utf8")).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const focusLine = lines.find((l) => /^focus:/i.test(l));
const prompts = lines.filter((l) => l !== focusLine);
const shots = prompts.length === 1 ? { focus: parseFocus(focusLine?.replace(/^focus:/i, "") ?? "0.5,0.5") } : undefined;
const takes = Number(values.takes);

const session = await createSession(image);
await draftTakes(session, {
  prompts,
  takes,
  ...(shots ? { shots } : {}),
  duration: 5,
  resolution: "480p",
  log: (l) => console.log(l),
});
const drafts = totals(session).draftsUsd;
console.log(`\nDrafts ${drafts === null ? "cost unknown" : `$${drafts}`}. Next: npm run view, star a take, then npm run final -- ${session.name}`);

async function firstSample(): Promise<string> {
  const files = (await readdir("samples")).sort().filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
  if (!files[0]) throw new Error("No image in samples/. Add a 16:9 .jpg or .png, or pass a path.");
  return join("samples", files[0]);
}
