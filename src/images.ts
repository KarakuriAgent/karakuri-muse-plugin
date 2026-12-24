// 発言に付いた画像を、Muse が受け取れる形にする。SDK が受け付けるのは JPEG・PNG・GIF・WebP の 2 MiB まで。
// 合わないものは、macOS に入っている sips で縮めて JPEG にする（スマホの写真は、ほとんどが 2 MiB を超える）。
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const MAX_IMAGE = 2 * 1024 * 1024;
export const MAX_IMAGES = 10;
/** 長い辺の長さ。収まるまで順に試す */
const SIDES = [2048, 1536, 1024, 768, 512];
const SIPS_WAIT_MS = 30_000;

export interface MuseImage {
  mimeType: string;
  /** base64 */
  data: string;
}

/** 中身の先頭で見分ける。申告された型は使わない */
function typeOf(b: Buffer): string | undefined {
  if (b.subarray(0, 8).equals(Buffer.from("\x89PNG\r\n\x1a\n", "latin1"))) return "image/png";
  if (b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (/^GIF8[79]a$/.test(b.toString("latin1", 0, 6))) return "image/gif";
  return b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP" ? "image/webp" : undefined;
}

/** 全部で MAX_IMAGE に収める。まとめて受け取れる大きさが分からないので、1 枚のときの上限を分け合う。1 枚でも直せなければ undefined */
export async function toMuseImages(urls: string[]): Promise<MuseImage[] | undefined> {
  const images = await Promise.all(urls.map((u) => toMuseImage(u, Math.floor(MAX_IMAGE / urls.length))));
  return images.every((x) => x !== undefined) ? images : undefined;
}

/** data: の URL を直す。画像として読めなければ undefined */
export async function toMuseImage(url: string, max = MAX_IMAGE): Promise<MuseImage | undefined> {
  const body = /^data:image\/[^,]*;base64,(.+)$/s.exec(url)?.[1];
  if (!body) return undefined;
  const bytes = Buffer.from(body, "base64");
  const mimeType = typeOf(bytes);
  if (mimeType && bytes.length <= max) return { mimeType, data: bytes.toString("base64") };

  const dir = await mkdtemp(join(tmpdir(), "karakuri-muse-"));
  try {
    const from = join(dir, "in");
    const to = join(dir, "out.jpg");
    await writeFile(from, bytes, { mode: 0o600 });
    const { stdout } = await run("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", from], { timeout: SIPS_WAIT_MS });
    const long = Math.max(...[...stdout.matchAll(/pixel(?:Width|Height): (\d+)/g)].map((m) => Number(m[1])));
    if (!(long > 0)) return undefined;
    for (const side of SIDES) {
      // -Z は小さい画像を引き伸ばすので、元の長さを超えさせない
      await run("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", "80", "-Z", String(Math.min(side, long)), from, "--out", to], { timeout: SIPS_WAIT_MS });
      const out = await readFile(to);
      if (typeOf(out) === "image/jpeg" && out.length <= max) return { mimeType: "image/jpeg", data: out.toString("base64") };
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
