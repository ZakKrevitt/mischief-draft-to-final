# Design

The viewer (`src/app/viewer.html`) is the only screen.

- Visitor mode: Operate. Someone at their desk comparing short clips and picking one.
- Direction: a quiet screening room. Near-black neutral background so the clips read true, system sans for text, tabular numerals for costs, one warm amber accent (the warm sun of the sample's coast) for the star, the primary button and focus rings.
- Intensity: low. The clips are the content; the page adds no decoration.

## Screen: session

- Goal: pick the draft take to finish, then compare the final with it.
- Primary action: "Copy command" (copies `npm run final -- <session>`), shown once a take is starred. The page never spends money; the final is a confirmed CLI step.
- Decision order: session (select, only when there are two or more), then the takes, each with "Star take N".
- Behind a step: model, length and resolution of the final are CLI flags, not page controls.
- States:
  - Empty: "No sessions yet" with the draft command.
  - Loading: "Loading sessions".
  - Server down: says to check `npm run view`, with Retry.
  - Take generating: placeholder frame, page refreshes every 5 s.
  - Take failed: the API error in place of the clip; its Star button is disabled.
  - Starred: the next-step line with the estimate, the command and Copy command.
  - Final generating: a line saying so; refreshes every 5 s.
  - Done: draft and final side by side with model and cost under each, then the prompt.
