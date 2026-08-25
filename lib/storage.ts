import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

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
