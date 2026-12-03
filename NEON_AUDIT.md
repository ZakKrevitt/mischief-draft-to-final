# Neon audit fixes, 2 December 2026

These fixes preserve the committed demo media and existing saved outputs. No paid provider calls were made during verification.

| Finding | Frequency (1–10) | Impact (1–10) | Score | Finding addressed |
| --- | --- | --- | --- | --- |
| 70 | 4 | 7 | 28 | Resuming a submitted final never transitions to failed on terminal job or expired-download errors |
| 71 | 3 | 2 | 6 | Documents `npm run probe` script that does not exist in this repository |

Verification: 38 offline tests passed; TypeScript typecheck passed. Tests use local fixtures or mocked provider responses. Existing demo artifacts are unchanged.

Review follow-up (frequency 2 × impact 7 = 14): a local output-write failure retains the completed provider job for a free resume. Terminal provider/expired-output failures still become failed. An offline write-failure/repair regression verifies zero new POSTs.
