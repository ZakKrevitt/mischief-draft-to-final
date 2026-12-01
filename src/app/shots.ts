/**
 * shots.ts: turns one motion prompt into three clearly different shots of the same
 * start image: wide, medium and close-up.
 *
 * mischief is image to video: the first frame fixes the framing, so a prompt that
 * says "close-up" over a wide frame mostly stays wide. Each shot therefore gets its
 * own start frame, cropped from the original around a focus point, plus a camera line
 * in front of the prompt. The wide shot uses the image as it is. The final in
 * Seedance starts from the starred take's own frame.
 *
 * Crops never upscale. A crop must hold at least 1280x720 real pixels, so the 720p
 * final is as sharp as the wide one. A 3x close-up needs a source about 3840 wide.
 * When the source is too small for a shot, its zoom is capped; when the cap leaves it
 * too close to the wide shot to read as different, that shot starts from the full
 * frame and the prompt asks the camera to push in instead.
 */

import { execFileSync } from "node:child_process";

export type ShotName = "wide" | "medium" | "close";

export interface Shot {
  name: ShotName;
  /** Shown in the viewer and on the compare clip. */
  label: string;
  /** How far to zoom into the start image: 1 keeps it whole. */
  zoom: number;
  /** Camera direction put in front of the base prompt when the shot has its own crop. */
  camera: string;
  /** Camera direction used instead when the source is too small to crop: a move from the full frame. */
  push: string;
}

export const SHOTS: readonly Shot[] = [
  {
    name: "wide",
    label: "Wide",
    zoom: 1,
    camera: "Wide shot with the whole scene in frame; the camera pans slowly to follow the action.",
    push: "Wide shot with the whole scene in frame; the camera pans slowly to follow the action.",
  },
  {
    name: "medium",
    label: "Medium",
    zoom: 1.8,
    camera: "Medium shot on the subject; the camera tracks alongside at the same pace.",
    push: "The camera pushes in from the wide view to a medium shot on the subject, then tracks alongside.",
  },
  {
    name: "close",
    label: "Close-up",
    zoom: 3,
    camera: "Close-up on the subject with a shallow depth of field; the camera pushes in gently.",
    push: "The camera pushes in steadily from the wide view to a close-up of the subject, shallow depth of field.",
  },
];

/** The smallest crop allowed: the 720p final's frame. */
export const MIN_CROP = { width: 1280, height: 720 } as const;
/** Below this zoom a crop looks too much like the wide shot to count as a different shot. */
export const MIN_DISTINCT_ZOOM = 1.3;

export const shotLabel = (name: ShotName | undefined) => SHOTS.find((s) => s.name === name)?.label;

/** Parses "x,y" with both between 0 and 1 (0,0 is the top left of the image). */
export function parseFocus(text: string): [number, number] {
  const parts = text.split(",").map((n) => Number(n.trim()));
  if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 1)) {
    throw new Error(`--focus takes two fractions of the image, x,y between 0 and 1 (0.5,0.5 is the center), got "${text}".`);
  }
  return parts as [number, number];
}

export interface Size {
  width: number;
  height: number;
}

/** The 16:9 area of the image at zoom 1 (mischief and Seedance both want 16:9). */
const frame16x9 = ({ width, height }: Size): Size => {
  const w = Math.min(width, Math.floor((height * 16) / 9));
  return { width: w, height: Math.floor((w * 9) / 16) };
};

/** How far a source of this size can be cropped before the crop drops below 1280x720. */
export const maxZoom = (size: Size): number => frame16x9(size).width / MIN_CROP.width;

export interface ShotPlan {
  shot: Shot;
  /** Zoom actually used: 1 means the full frame. */
  zoom: number;
  /** Real pixels in the crop before it is scaled to 1280x720. */
  crop: Size;
  prompt: string;
}

/**
 * Works out each shot for a source image: its zoom (capped so the crop keeps 1280x720
 * real pixels), the crop size, and the prompt. Returns notes on any shot that was
 * capped or fell back to a camera move.
 */
export function planShots(source: Size, base: string): { plans: ShotPlan[]; notes: string[] } {
  const full = frame16x9(source);
  const cap = maxZoom(source);
  const notes: string[] = [];
  const plans = SHOTS.map((shot): ShotPlan => {
    let zoom = Math.min(shot.zoom, Math.max(1, cap));
    if (shot.zoom > 1 && zoom < MIN_DISTINCT_ZOOM) {
      notes.push(
        `${shot.label}: the start image is ${source.width}x${source.height}, too small to crop ${shot.zoom}x and keep ${MIN_CROP.width}x${MIN_CROP.height} pixels ` +
          `(needs about ${Math.ceil(shot.zoom * MIN_CROP.width)} wide). It starts from the full frame and the camera pushes in instead.`,
      );
      return { shot, zoom: 1, crop: full, prompt: `${shot.push} ${base.trim()}` };
    }
    if (zoom === 1) return { shot, zoom, crop: full, prompt: `${shot.camera} ${base.trim()}` };
    // Rounding to even pixels must never take a crop under 1280x720.
    const width = Math.max(MIN_CROP.width, evenFloor(full.width / zoom));
    const crop = { width, height: Math.max(MIN_CROP.height, evenFloor((width * 9) / 16)) };
    zoom = Math.round((full.width / crop.width) * 100) / 100;
    if (zoom < shot.zoom) notes.push(`${shot.label}: zoom capped at ${zoom}x (asked ${shot.zoom}x) so the crop keeps ${MIN_CROP.width}x${MIN_CROP.height} real pixels.`);
    return { shot, zoom, crop, prompt: `${shot.camera} ${base.trim()}` };
  });
  return { plans, notes };
}

const evenFloor = (n: number) => Math.floor(n / 2) * 2;

/** The ffmpeg filter that cuts a crop of this size around focus, kept inside the frame, then scales it down to 1280x720. */
export function cropFilter(crop: Size, [fx, fy]: [number, number]): string {
  const x = `min(max(iw*${fx}-${crop.width / 2}\\,0)\\,iw-${crop.width})`;
  const y = `min(max(ih*${fy}-${crop.height / 2}\\,0)\\,ih-${crop.height})`;
  return `crop=${crop.width}:${crop.height}:${x}:${y},scale=${MIN_CROP.width}:${MIN_CROP.height}:flags=lanczos`;
}

/** Reads an image's size with ffprobe. */
export function imageSize(path: string): Size {
  try {
    const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", path], { encoding: "utf8" });
    const [width, height] = out.trim().split(",").map(Number);
    if (!width || !height) throw new Error(`no size in "${out.trim()}"`);
    return { width, height };
  } catch (err) {
    throw new Error(`Could not read the start image size (is ffmpeg installed?). Pass --shots none to draft without crops. ${(err as Error).message}`);
  }
}

/** Writes the cropped start frame for a shot. Needs ffmpeg. */
export function cropStart(input: string, output: string, crop: Size, focus: [number, number]): void {
  try {
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", input, "-vf", cropFilter(crop, focus), "-q:v", "2", output]);
  } catch (err) {
    throw new Error(`Could not crop the start image for the shots (is ffmpeg installed?). Pass --shots none to draft without crops. ${(err as Error).message}`);
  }
}
