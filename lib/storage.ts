import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { promises as fsPromises } from "node:fs";
import { createWriteStream } from "node:fs";
import path from "node:path";

export const INPUT_BUCKET =
  process.env.SUPABASE_INPUT_BUCKET ?? "reels-inputs";
export const OUTPUT_BUCKET =
  process.env.SUPABASE_OUTPUT_BUCKET ?? "reels-outputs";
export const PRESIGN_TTL_SECONDS = 60 * 60;

export function isStorageConfigured() {
  return Boolean(
    process.env.SUPABASE_BUCKET_ENDPOINT &&
      process.env.SUPABASE_BUCKET_ACCESS_KEY &&
      process.env.SUPABASE_BUCKET_ACCESS_SECRET,
  );
}

let cached: S3Client | null = null;

function getS3() {
  if (!isStorageConfigured()) return null;
  if (!cached) {
    cached = new S3Client({
      endpoint: process.env.SUPABASE_BUCKET_ENDPOINT,
      region: process.env.SUPABASE_BUCKET_REGION ?? "ap-northeast-1",
      credentials: {
        accessKeyId: process.env.SUPABASE_BUCKET_ACCESS_KEY!,
        secretAccessKey: process.env.SUPABASE_BUCKET_ACCESS_SECRET!,
      },
      forcePathStyle: true,
    });
  }
  return cached;
}

export async function uploadToBucket(
  bucket: string,
  key: string,
  body: Buffer,
  mime: string,
) {
  const s3 = getS3();
  if (!s3) return null;
  await s3.send(
    new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: mime }),
  );
  const signedUrl = await getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: bucket, Key: key }),
    { expiresIn: PRESIGN_TTL_SECONDS },
  );
  return { path: key, signedUrl };
}

export async function getPresignedPutUrl(bucket: string, key: string, mime = "video/mp4", expiresSec = PRESIGN_TTL_SECONDS) {
  const s3 = getS3();
  if (!s3) return null;
  return getSignedUrl(s3, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: mime }), { expiresIn: expiresSec });
}

export async function getPresignedGetUrl(bucket: string, key: string, expiresSec = PRESIGN_TTL_SECONDS) {
  const s3 = getS3();
  if (!s3) return null;
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: expiresSec });
}

export async function downloadFromBucket(bucket: string, key: string, dest: string) {
  const s3 = getS3();
  if (!s3) throw new Error("storage not configured");
  await fsPromises.mkdir(path.dirname(dest), { recursive: true });
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!res.Body) throw new Error(`no body for s3://${bucket}/${key}`);
  const ws = createWriteStream(dest);
  await new Promise<void>((resolve, reject) => {
    const stream: any = res.Body;
    if (typeof stream.pipe === "function") {
      stream.pipe(ws).on("finish", resolve).on("error", reject);
    } else if (stream.transformToByteArray) {
      stream.transformToByteArray().then((b: Uint8Array) => {
        ws.write(Buffer.from(b));
        ws.end(resolve);
      }).catch(reject);
    } else {
      reject(new Error("unknown S3 Body type"));
    }
  });
  return dest;
}

export function parseS3Url(url: string): { bucket: string; key: string } | null {
  if (url.startsWith("s3://")) {
    const without = url.slice(5);
    const slash = without.indexOf("/");
    if (slash === -1) return null;
    return { bucket: without.slice(0, slash), key: without.slice(slash + 1) };
  }
  // Also accept https presigned that contains bucket/key — not parsed here
  return null;
}
