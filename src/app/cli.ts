/**
 * mischief-draft-to-final CLI.
 *
 *   npm run draft -- <image> --prompt "..." [--focus 0.5,0.5] [--takes 2]   one prompt: wide, medium and close-up shots
 *   npm run draft -- <image> --shots none --prompt "..." [--prompt "..."] [--takes 4]   prompts as given
 *        [--duration 5] [--resolution 480p] on either
 *   npm run draft -- --session <name> --prompt "..."        more takes on an existing session
 *   npm run draft -- --session <name> --resume              finish takes an interrupted run left behind
 *   npm run star -- <session> <take>
 *   npm run final -- <session> [--take 3] [--model bytedance/seedance-2.0] [--duration 5] [--resolution 720p] [--no-audio] [--yes] [--again] [--max-usd 2]
 *   npm run compare -- <session>
 *   npm run sessions
 *   npm run view                                             the viewer, http://localhost:4173
 */

import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { DURATIONS, RESOLUTIONS, type Duration, type Resolution } from "../mischief.ts";
import { parseFocus } from "./shots.ts";
import { compare, draftTakes, finishTake, resumeTakes, type Confirm } from "./commands.ts";
import type { FinalResolution } from "./seedance.ts";
import { clipCost, createSession, listSessions, loadSession, saveSession, star, totals } from "./session.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

const log = (line: string) => console.log(line);

function confirmer(yes: boolean): Confirm {
  return async (question) => {
    if (yes) {
      log(`${question} yes (--yes)`);
      return true;
    }
    if (!process.stdin.isTTY) throw new Error(`${question}\nNo terminal to ask in. Pass --yes to confirm.`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`${question} [y/N] `);
    rl.close();
    return /^y(es)?$/i.test(answer.trim());
  };
}

async function main(argv: string[]) {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      prompt: { type: "string", multiple: true },
      takes: { type: "string" },
      shots: { type: "string" },
      focus: { type: "string" },
      duration: { type: "string" },
      resolution: { type: "string" },
      session: { type: "string" },
      name: { type: "string" },
      resume: { type: "boolean", default: false },
      take: { type: "string" },
      model: { type: "string" },
      "no-audio": { type: "boolean", default: false },
      audio: { type: "boolean", default: false },
      yes: { type: "boolean", short: "y", default: false },
      again: { type: "boolean", default: false },
      "max-usd": { type: "string" },
    },
  });

  switch (command) {
    case "draft": {
      const session = values.session ? await loadSession(values.session) : await newSession(positionals[0], values.name);
      if (values.resume) {
        const n = await resumeTakes(session, log);
        log(n ? `Resumed ${n} take${n === 1 ? "" : "s"}.` : "Nothing to resume.");
        return;
      }
      const duration = Number(values.duration ?? 5) as Duration;
      const resolution = (values.resolution ?? "480p") as Resolution;
      if (!DURATIONS.includes(duration)) throw new Error(`mischief takes ${DURATIONS.join(" or ")} seconds.`);
      if (!RESOLUTIONS.includes(resolution)) throw new Error(`mischief takes ${RESOLUTIONS.join(" or ")}.`);
      const prompts = values.prompt ?? [];
      // Shots are the default for one prompt; several prompts, or --shots none, draft the prompts as given.
      if (values.shots !== undefined && !["on", "none"].includes(values.shots)) throw new Error(`--shots takes on or none, got "${values.shots}".`);
      const shots = values.shots === "none" ? false : values.shots === "on" || prompts.length === 1;
      if (values.focus && !shots) throw new Error("--focus places the medium and close-up crops; it only applies with shots (one --prompt).");
      await draftTakes(session, {
        prompts,
        takes: Number(values.takes ?? (shots ? 2 : 4)),
        ...(shots ? { shots: { focus: parseFocus(values.focus ?? "0.5,0.5") } } : {}),
        duration,
        resolution,
        confirm: confirmer(values.yes),
        log,
      });
      const done = session.takes.filter((t) => t.state === "completed").length;
      log(`\n${done} finished take${done === 1 ? "" : "s"} in runs/${session.name}, drafts so far $${totals(session).draftsUsd}.`);
      log(`Next: npm run view, star the best take, then npm run final -- ${session.name}`);
      return;
    }
    case "star": {
      const [name, n] = positionals;
      if (!name || !n) throw new Error("Usage: npm run star -- <session> <take>");
      const session = star(await loadSession(name), Number(n));
      await saveSession(session);
      log(`Starred take ${n} in ${name}. Next: npm run final -- ${name}`);
      return;
    }
    case "final": {
      const name = positionals[0];
      if (!name) throw new Error("Usage: npm run final -- <session>");
      const session = await loadSession(name);
      const final = await finishTake(session, {
        take: values.take === undefined ? undefined : Number(values.take),
        model: values.model,
        duration: values.duration === undefined ? undefined : Number(values.duration),
        resolution: values.resolution as FinalResolution | undefined,
        audio: values["no-audio"] ? false : values.audio ? true : undefined,
        again: values.again,
        maxUsd: values["max-usd"] === undefined ? undefined : Number(values["max-usd"]),
        confirm: confirmer(values.yes),
        log,
      });
      const cost = clipCost(final);
      log(`Final saved to runs/${name}/${final.file}: $${cost}${final.costUsd == null ? " (estimated, not reported)" : ""}, ${final.wallTimeS} s.`);
      log(`Next: npm run compare -- ${name}`);
      return;
    }
    case "compare": {
      const name = positionals[0];
      if (!name) throw new Error("Usage: npm run compare -- <session>");
      const { gif, mp4 } = await compare(await loadSession(name), log);
      log(`Saved ${mp4} and ${gif}`);
      return;
    }
    case "sessions": {
      const sessions = await listSessions();
      if (sessions.length === 0) log("No sessions yet. Start one with npm run draft -- <image> --prompt \"...\"");
      for (const s of sessions) {
        const t = totals(s);
        const done = s.takes.filter((x) => x.state === "completed").length;
        const final = s.final ? `final ${s.final.state}` : s.starred ? `take ${s.starred} starred` : "no star yet";
        log(`${s.name}  ${done} takes, ${final}, $${t.totalUsd}`);
      }
      return;
    }
    default:
      throw new Error("Commands: draft, star, final, compare, sessions. See the README.");
  }
}

async function newSession(image: string | undefined, name?: string) {
  if (!image) throw new Error("Pass a start image: npm run draft -- samples/riviera.jpg --prompt \"...\"");
  if (!existsSync(image)) throw new Error(`No file at ${image}.`);
  return createSession(image, name);
}

main(process.argv.slice(2)).catch((err) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
