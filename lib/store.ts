import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const DATA_DIR = path.join(process.cwd(), ".data");
export const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
export const CLIPS_DIR = path.join(DATA_DIR, "clips");
export const EXPORTS_DIR = path.join(DATA_DIR, "exports");
export const JOBS_DIR = path.join(DATA_DIR, "jobs");
const USAGE_FILE = path.join(DATA_DIR, "usage.json");

export async function ensureDirs() {
  await Promise.all(
    [DATA_DIR, UPLOADS_DIR, CLIPS_DIR, EXPORTS_DIR, JOBS_DIR].map((d) =>
      fs.mkdir(d, { recursive: true }),
    ),
  );
}

export function newId() {
  return randomUUID();
}

export async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf-8")) as T;
  } catch {
    return null;
  }
}

export async function writeJson(file: string, data: unknown) {
  await ensureDirs();
  // Atomic write: write to a temp file then rename. Concurrent readers/writers
  // never observe a partially-written file (rename is atomic on Windows).
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), "utf-8");
  await fs.rename(tmp, file);
}

export type StoredImage = {
  id: string;
  name: string;
  mime: string;
  size: number;
  localPath: string;
  remoteUrl?: string;
  remotePath?: string;
};

export async function readImageMeta(id: string): Promise<StoredImage | null> {
  return readJson<StoredImage>(path.join(UPLOADS_DIR, `${id}.json`));
}

export async function readImageBase64(id: string) {
  const meta = await readImageMeta(id);
  if (!meta) return null;
  const buf = await fs.readFile(meta.localPath);
  return { meta, base64: buf.toString("base64") };
}

export type Usage = { pixazoCalls: number; updatedAt: string };

export async function getUsage(): Promise<Usage> {
  return (
    (await readJson<Usage>(USAGE_FILE)) ?? {
      pixazoCalls: 0,
      updatedAt: new Date().toISOString(),
    }
  );
}

export async function incrementPixazoUsage(n = 1) {
  const usage = await getUsage();
  usage.pixazoCalls += n;
  usage.updatedAt = new Date().toISOString();
  await writeJson(USAGE_FILE, usage);
  return usage;
}
