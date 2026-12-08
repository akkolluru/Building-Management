import { MAX_RECEIPT_BYTES, STORAGE_OBJECT_NOT_FOUND, UuidSchema } from '@repo/shared';
import type { SupabaseClient } from '@supabase/supabase-js';

export const ALLOWED_RECEIPT_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type AllowedReceiptMimeType = (typeof ALLOWED_RECEIPT_MIME_TYPES)[number];
export type ReceiptExtension = 'jpg' | 'jpeg' | 'png' | 'webp';

/** Target compressed size (500 KB) before falling back to hard 1 MB limit. */
export const TARGET_COMPRESSED_RECEIPT_BYTES = 512_000;
/** Max resized width (px) when compressing large receipt photos via `<canvas>`. */
export const MAX_RECEIPT_WIDTH_PX = 1280;

const JPEG_QUALITY_STEPS = [0.85, 0.72, 0.6, 0.48, 0.36, 0.25] as const;

const BUCKET_RELATIVE_RECEIPT_PATH_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|jpeg|png|webp)$/;

export type ReceiptMimeValidationResult =
  | {
      ok: true;
      contentType: AllowedReceiptMimeType;
      ext: 'jpg' | 'png' | 'webp';
    }
  | {
      ok: false;
      error: string;
    };

export interface CompressedReceiptResult {
  blob: Blob;
  contentType: AllowedReceiptMimeType;
  ext: 'jpg' | 'png' | 'webp';
}

export interface UploadedReceiptResult {
  storagePath: string;
  sizeBytes: number;
  contentType: AllowedReceiptMimeType;
}

/**
 * Validates that a file's MIME type is one of the allowed receipt image formats
 * (`image/jpeg`, `image/png`, `image/webp`) and maps it to its canonical lowercase extension.
 */
export function validateReceiptMimeType(mimeType: string): ReceiptMimeValidationResult {
  const normalized = mimeType.trim().toLowerCase();
  if (normalized === 'image/jpeg') {
    return { ok: true, contentType: 'image/jpeg', ext: 'jpg' };
  }
  if (normalized === 'image/png') {
    return { ok: true, contentType: 'image/png', ext: 'png' };
  }
  if (normalized === 'image/webp') {
    return { ok: true, contentType: 'image/webp', ext: 'webp' };
  }
  return {
    ok: false,
    error: 'Receipt must be a JPEG, PNG, or WebP image.',
  };
}

/**
 * Builds and strictly validates a bucket-relative receipt storage path:
 * `<userId>/<fresh_lowercase_uuid>.<ext>`.
 */
export function buildReceiptStoragePath(
  userId: string,
  uuid: string,
  ext: ReceiptExtension,
): string {
  const normalizedUserId = userId.trim().toLowerCase();
  const normalizedUuid = uuid.trim().toLowerCase();
  const normalizedExt = ext.trim().toLowerCase();

  if (!UuidSchema.safeParse(normalizedUserId).success) {
    throw new Error('Invalid userId for receipt storage path.');
  }
  if (!UuidSchema.safeParse(normalizedUuid).success) {
    throw new Error('Invalid UUID for receipt storage path.');
  }
  if (
    normalizedExt !== 'jpg' &&
    normalizedExt !== 'jpeg' &&
    normalizedExt !== 'png' &&
    normalizedExt !== 'webp'
  ) {
    throw new Error('Unsupported receipt file extension.');
  }

  const candidate = `${normalizedUserId}/${normalizedUuid}.${normalizedExt}`;
  if (candidate.includes('..') || !BUCKET_RELATIVE_RECEIPT_PATH_REGEX.test(candidate)) {
    throw new Error('Generated receipt storage path failed validation.');
  }
  return candidate;
}

/**
 * Validates an existing bucket-relative receipt storage path for a given actor.
 */
export function isValidReceiptStoragePathForUser(path: string, userId: string): boolean {
  if (!path || path.includes('..')) {
    return false;
  }
  const normalizedUserId = userId.trim().toLowerCase();
  if (!UuidSchema.safeParse(normalizedUserId).success) {
    return false;
  }
  return BUCKET_RELATIVE_RECEIPT_PATH_REGEX.test(path) && path.startsWith(`${normalizedUserId}/`);
}

/**
 * Recognizes the backend `STORAGE_OBJECT_NOT_FOUND` RPC error so callers can
 * safely clear a stale path and re-upload once with a fresh UUID.
 */
export function isStorageObjectNotFoundError(
  error: { code?: string | null; message?: string | null } | null | undefined,
): boolean {
  const message = error?.message ?? '';
  return message.includes(STORAGE_OBJECT_NOT_FOUND);
}

/**
 * Formats byte count into a concise human-readable label (e.g. "245 KB", "1.2 MB").
 */
export function formatBytesLabel(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function loadImageElement(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Could not decode the selected image file.'));
    };
    img.src = objectUrl;
  });
}

function encodeCanvasAsJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Browser could not compress the selected receipt image.'));
          return;
        }
        resolve(blob);
      },
      'image/jpeg',
      quality,
    );
  });
}

/**
 * Validates and compresses a receipt image on the client:
 * - Preserves valid JPEG/PNG/WebP files already `<= 500 KB` cleanly.
 * - For files `> 500 KB`, resizes proportionally to max width `1280px` on `<canvas>`
 *   and iteratively lowers JPEG quality until `<= 500 KB`.
 * - Rejects any image still exceeding `MAX_RECEIPT_BYTES` (1 MB).
 */
export async function compressReceiptImage(file: File): Promise<CompressedReceiptResult> {
  const mimeCheck = validateReceiptMimeType(file.type);
  if (!mimeCheck.ok) {
    throw new Error(mimeCheck.error);
  }

  if (file.size <= 0) {
    throw new Error('Selected receipt file is empty.');
  }

  if (file.size <= TARGET_COMPRESSED_RECEIPT_BYTES) {
    return {
      blob: file,
      contentType: mimeCheck.contentType,
      ext: mimeCheck.ext,
    };
  }

  if (typeof document === 'undefined') {
    if (file.size <= MAX_RECEIPT_BYTES) {
      return {
        blob: file,
        contentType: mimeCheck.contentType,
        ext: mimeCheck.ext,
      };
    }
    throw new Error('Receipt image exceeds the 1 MB maximum size.');
  }

  const image = await loadImageElement(file);
  const naturalWidth = image.naturalWidth || image.width;
  const naturalHeight = image.naturalHeight || image.height;
  if (naturalWidth <= 0 || naturalHeight <= 0) {
    throw new Error('Selected image has invalid dimensions.');
  }

  const scale = naturalWidth > MAX_RECEIPT_WIDTH_PX ? MAX_RECEIPT_WIDTH_PX / naturalWidth : 1;
  const targetWidth = Math.max(1, Math.round(naturalWidth * scale));
  const targetHeight = Math.max(1, Math.round(naturalHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize image compressor in this browser.');
  }

  // Paint white backdrop so transparent PNG/WebP receipts don't turn black as JPEG.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.drawImage(image, 0, 0, targetWidth, targetHeight);

  let bestBlob: Blob | null = null;
  for (const quality of JPEG_QUALITY_STEPS) {
    const candidate = await encodeCanvasAsJpeg(canvas, quality);
    bestBlob = candidate;
    if (candidate.size <= TARGET_COMPRESSED_RECEIPT_BYTES) {
      break;
    }
  }

  if (!bestBlob || bestBlob.size > MAX_RECEIPT_BYTES) {
    throw new Error(
      `Receipt image is still too large after compression (limit ${formatBytesLabel(MAX_RECEIPT_BYTES)}). Please choose a smaller photo.`,
    );
  }

  return {
    blob: bestBlob,
    contentType: 'image/jpeg',
    ext: 'jpg',
  };
}

/**
 * Compresses and uploads a receipt image to the private `'receipts'` bucket using
 * a fresh random lowercase UUIDv4 (`upsert: false`, never overwriting existing objects).
 */
export async function uploadReceiptToStorage(
  supabase: SupabaseClient,
  userId: string,
  file: File,
): Promise<UploadedReceiptResult> {
  const compressed = await compressReceiptImage(file);
  const freshUuid = crypto.randomUUID().toLowerCase();
  const storagePath = buildReceiptStoragePath(userId, freshUuid, compressed.ext);

  const { error } = await supabase.storage.from('receipts').upload(storagePath, compressed.blob, {
    upsert: false,
    contentType: compressed.contentType,
  });

  if (error) {
    throw new Error(`Could not upload receipt photo: ${error.message}`);
  }

  return {
    storagePath,
    sizeBytes: compressed.blob.size,
    contentType: compressed.contentType,
  };
}
