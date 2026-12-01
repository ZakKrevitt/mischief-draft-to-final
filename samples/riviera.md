# The sample start image

`samples/riviera.jpg` was made with an image model on OpenRouter, 16:9, about $0.14, from this prompt:

```text
A cinematic travel photograph, wide 16:9, with the glamour of 1960s leisure photography. Elevated view looking down a winding coastal road toward a deep cobalt and turquoise sea, framed by green mountains, tall dark cypress trees, umbrella pines and terracotta and ochre villas whose roofs are covered in solar tiles, with lemon terraces and small wind turbines on the ridge. Small in the lower third, a vintage red convertible driven by a mechanized humanoid with exposed copper wiring at its neck, a crate of lemons on the back seat. Bright clear midday sun, crisp shadows, warm glow on stone, deep blue sky with a few soft clouds. Saturated but natural colour with gentle 1960s film warmth and subtle grain. Carefree, sun-soaked summer escape. No crowds, no overcast light.
```

It was then re-rendered at 4K (5504x3072, $0.24) by sending it back to `google/gemini-3-pro-image-preview` with `image_config: { image_size: "4K", aspect_ratio: "16:9" }` and the instruction to keep everything identical, and scaled to 3840x2160. The 1K original (1376x768) is too small for the medium and close-up crops to keep 1280x720 real pixels. `google/gemini-3-pro-image` refused 4K with a 400 (no charge); the preview id accepted it.

The motion prompt for the drafts is in `samples/riviera.txt`, with the `focus` point the medium and close-up crops center on. A moving car makes the jump from the mischief draft to the Seedance final easy to see.
