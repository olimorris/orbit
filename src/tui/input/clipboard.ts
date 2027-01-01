import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname } from "node:path";
import type { Image } from "../../acp/session.ts";

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/**
 * The file a paste names, when it's a path to an existing image. Finder gives a dragged file as a quoted or backslash-escaped
 * path, or a file:// URL. Returns undefined for anything else, so ordinary text pastes as text.
 */
export function imagePath(pasted: string): string | undefined {
  let p = pasted.trim();
  if (!p || p.includes("\n")) return undefined;
  if ((p.startsWith("'") && p.endsWith("'")) || (p.startsWith('"') && p.endsWith('"'))) p = p.slice(1, -1);
  if (p.startsWith("file://")) {
    try {
      p = decodeURIComponent(new URL(p).pathname);
    } catch {
      return undefined;
    }
  } else p = p.replace(/\\(.)/g, "$1");
  if (p.startsWith("~/")) p = homedir() + p.slice(1);
  if (!MIME[extname(p).toLowerCase()]) return undefined;
  try {
    return statSync(p).isFile() ? p : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a paste could be an image: nothing came through as text (terminals send no image bytes), or it names an image file. */
export const mayBeImage = (pasted: string) => pasted.trim() === "" || imagePath(pasted) !== undefined;

/** Reads the system clipboard's image as PNG through osascript, which prints it as «data PNGf<hex>». Undefined when it holds none, or off macOS. */
async function clipboardPng(): Promise<Image | undefined> {
  if (process.platform !== "darwin" || !existsSync("/usr/bin/osascript")) return undefined;
  try {
    const proc = Bun.spawn(["/usr/bin/osascript", "-e", "the clipboard as «class PNGf»"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(proc.stdout).text();
    if ((await proc.exited) !== 0) return undefined;
    const hex = /«data PNGf([0-9A-Fa-f]+)»/.exec(out)?.[1];
    if (!hex) return undefined;
    return { data: Buffer.from(hex, "hex").toString("base64"), mimeType: "image/png" };
  } catch {
    return undefined;
  }
}

/**
 * The image a paste stands for: the file it names, or else the system clipboard's image. Undefined when there is none,
 * and the paste goes in as text. The TUI takes this as a prop, so tests replace it.
 */
export async function pastedImage(pasted: string): Promise<Image | undefined> {
  const path = imagePath(pasted);
  if (path) {
    try {
      return {
        data: Buffer.from(await Bun.file(path).arrayBuffer()).toString("base64"),
        mimeType: MIME[extname(path).toLowerCase()]!,
      };
    } catch {
      return undefined;
    }
  }
  return clipboardPng();
}
