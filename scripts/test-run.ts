/**
 * The draft half of the demo, on a sample image:
 *
 *   npm run test-run -- --yes                       first image in samples/, every prompt in samples/<name>.txt, 2 takes each
 *   npm run test-run -- samples/other.png --takes 3 --yes
 *
 * One prompt per line in samples/<name>.txt. At 5 s and 480p each take is $0.025.
 * It stops after the drafts: star a take in the viewer (npm run view), then
 * npm run final -- <session> and npm run compare -- <session>.
 */

import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { parseArgs } from "node:util";
import { estimateCostUsd } from "../src/mischief.ts";
import { draftTakes } from "../src/app/commands.ts";
import { createSession, totals } from "../src/app/session.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { takes: { type: "string", default: "2" }, yes: { type: "boolean", default: false } },
});

const image = positionals[0] ?? (await firstSample());
const promptFile = join("samples", `${basename(image, extname(image))}.txt`);
if (!existsSync(promptFile)) throw new Error(`Add the motion prompts to ${promptFile}, one per line.`);
const prompts = (await readFile(promptFile, "utf8")).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const takes = Number(values.takes);
const planned = Math.round(prompts.length * takes * estimateCostUsd(5, "480p") * 1000) / 1000;

if (!values.yes) {
  console.log(`This makes ${prompts.length * takes} draft takes of ${image} for about $${planned}. Run again with --yes to go ahead.`);
  process.exit(0);
}

const session = await createSession(image);
await draftTakes(session, {
  prompts,
  takes,
  duration: 5,
  resolution: "480p",
  confirm: async () => true,
  log: (l) => console.log(l),
});
console.log(`\nDrafts $${totals(session).draftsUsd}. Next: npm run view, star a take, then npm run final -- ${session.name}`);

async function firstSample(): Promise<string> {
  const files = (await readdir("samples")).sort().filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
  if (!files[0]) throw new Error("No image in samples/. Add a 16:9 .jpg or .png, or pass a path.");
  return join("samples", files[0]);
}
