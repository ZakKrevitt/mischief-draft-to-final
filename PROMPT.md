# Copy for AI

Paste this into your coding agent.

```text
Add a draft-then-final video workflow to this project using OpenRouter's video API.
Use https://github.com/ZakKrevitt/mischief-draft-to-final as the reference implementation,
especially src/mischief.ts (copy it in as-is), src/app/seedance.ts and AGENTS.md.
Drafts: tbc/mischief-1, image to video only. It needs a start image and a prompt, returns
16:9 clips of 3 or 5 seconds at 480p or 720p, 16 fps, no audio, for $0.005 to $0.01 a second.
By default turn one motion prompt into three shots: wide (the image as it is), medium (1.8x crop)
and close-up (3x crop) around a focus point, each crop keeping at least 1280x720 real pixels (no
upscaling; cap the zoom, or push the camera in from the previous shot's frame when the image is too small),
with a camera line in front of the prompt. mischief keeps the first frame's framing, so a crop is
what makes the shots differ. Make a few takes of each, save each job id before polling, and let
the user star one.
Final: send the starred take's own start frame (frame_images, first_frame) and its exact prompt to
bytedance/seedance-2.0 at 16:9, 720p, 5 s. Seedance bills width x height x 24 x seconds / 1024
video tokens at $0.000007 each, so 720p for 5 s is about $0.76. Ask before every final.
The API is async: POST /api/v1/videos, poll the polling_url until completed, then download
/api/v1/videos/{id}/content?index=0 straight away (outputs expire after 24 hours).
Read the key from OPENROUTER_API_KEY in .env and never hardcode it.
Show the cost (usage.cost on the completed job) and wall time of every draft and final.
Never retry a submit automatically: each submit is a paid generation.
```
