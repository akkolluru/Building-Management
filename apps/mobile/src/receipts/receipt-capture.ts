export const RECEIPT_TARGET_MAX_BYTES = 512_000 as const; // 500 KB hard client cap
export const RECEIPT_INITIAL_MAX_WIDTH = 1280 as const;
export const RECEIPT_INITIAL_QUALITY = 0.7 as const;

export interface CompressionStep {
  readonly maxWidth: number;
  readonly quality: number;
}

export const DEFAULT_COMPRESSION_STEPS: readonly CompressionStep[] = [
  { maxWidth: RECEIPT_INITIAL_MAX_WIDTH, quality: RECEIPT_INITIAL_QUALITY },
  { maxWidth: 1280, quality: 0.55 },
  { maxWidth: 1024, quality: 0.5 },
  { maxWidth: 960, quality: 0.45 },
  { maxWidth: 800, quality: 0.4 },
  { maxWidth: 640, quality: 0.35 },
] as const;

export type ReceiptCaptureErrorCode =
  | 'INVALID_URI'
  | 'PERMISSION_DENIED'
  | 'CAPTURE_FAILED'
  | 'COMPRESSION_CAP_EXCEEDED'
  | 'PENDING_RESULT_ERROR';

export class ReceiptCaptureError extends Error {
  readonly code: ReceiptCaptureErrorCode;

  constructor(code: ReceiptCaptureErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReceiptCaptureError';
    this.code = code;
  }
}

export interface PickedImageAsset {
  readonly uri: string;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly fileSize?: number | undefined;
}

export type PickerResult =
  | { readonly canceled: true }
  | { readonly canceled: false; readonly asset: PickedImageAsset };

export interface ImagePickerPort {
  launchCamera(): Promise<PickerResult>;
  launchGallery(): Promise<PickerResult>;
  getPendingResultAsync(): Promise<PickerResult | null>;
}

export interface ManipulateImageRequest {
  readonly sourceUri: string;
  readonly maxWidth: number;
  readonly quality: number;
  readonly format: 'jpeg';
  /** Strictly false — JS base64 is forbidden to prevent Android OOM crashes. */
  readonly base64: false;
}

export interface ManipulatedImageResult {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
}

export interface ImageManipulatorPort {
  manipulate(request: ManipulateImageRequest): Promise<ManipulatedImageResult>;
}

export interface CompressReceiptOptions {
  readonly manipulator: ImageManipulatorPort;
  readonly maxBytes?: number | undefined;
  readonly steps?: readonly CompressionStep[] | undefined;
}

export interface CompressedReceiptResult {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
  readonly quality: number;
  readonly maxWidth: number;
  readonly attempts: number;
}

function assertValidFileUri(uri: string): string {
  if (typeof uri !== 'string' || uri.trim().length === 0) {
    throw new ReceiptCaptureError('INVALID_URI', 'Receipt image URI must be a non-empty string');
  }
  const trimmed = uri.trim();
  if (trimmed.startsWith('data:')) {
    throw new ReceiptCaptureError(
      'INVALID_URI',
      'Base64 data URIs are not allowed; use a local file URI to avoid OOM',
    );
  }
  return trimmed;
}

/**
 * Production ImagePickerPort wrapping `expo-image-picker`.
 * Strictly sets `base64: false` and exposes `getPendingResultAsync()` for budget Android OEM
 * activity-kill recovery.
 */
export class ExpoImagePickerPort implements ImagePickerPort {
  async launchCamera(): Promise<PickerResult> {
    const ImagePicker = await import('expo-image-picker');
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      throw new ReceiptCaptureError(
        'PERMISSION_DENIED',
        'Camera permission is required to photograph a receipt',
      );
    }

    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: ['images'],
      quality: 1,
      allowsEditing: false,
      base64: false,
    });

    return mapExpoPickerResult(result);
  }

  async launchGallery(): Promise<PickerResult> {
    const ImagePicker = await import('expo-image-picker');
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      throw new ReceiptCaptureError(
        'PERMISSION_DENIED',
        'Photo library permission is required to select a receipt',
      );
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 1,
      allowsEditing: false,
      base64: false,
    });

    return mapExpoPickerResult(result);
  }

  async getPendingResultAsync(): Promise<PickerResult | null> {
    const ImagePicker = await import('expo-image-picker');
    const pending = await ImagePicker.getPendingResultAsync();
    if (pending === null) {
      return null;
    }

    if ('code' in pending) {
      throw new ReceiptCaptureError(
        'PENDING_RESULT_ERROR',
        `Failed to recover pending camera result (${pending.code}): ${pending.message}`,
      );
    }

    return mapExpoPickerResult(pending);
  }
}

function mapExpoPickerResult(result: {
  canceled: boolean;
  assets:
    | Array<{
        uri: string;
        width?: number;
        height?: number;
        fileSize?: number;
      }>
    | null;
}): PickerResult {
  if (result.canceled || !result.assets || result.assets.length === 0) {
    return { canceled: true };
  }

  const firstAsset = result.assets[0];
  if (!firstAsset || typeof firstAsset.uri !== 'string' || firstAsset.uri.trim().length === 0) {
    return { canceled: true };
  }

  return {
    canceled: false,
    asset: {
      uri: firstAsset.uri,
      width: firstAsset.width,
      height: firstAsset.height,
      fileSize: firstAsset.fileSize,
    },
  };
}

/**
 * Production ImageManipulatorPort wrapping `expo-image-manipulator` and `expo-file-system`.
 * Uses decode-time `maxWidth` downsampling and `base64: false` to stay OOM-safe on low-RAM Android.
 */
export class ExpoImageManipulatorPort implements ImageManipulatorPort {
  async manipulate(request: ManipulateImageRequest): Promise<ManipulatedImageResult> {
    const validUri = assertValidFileUri(request.sourceUri);
    const { ImageManipulator, SaveFormat } = await import('expo-image-manipulator');
    const FileSystem = await import('expo-file-system');

    const context = ImageManipulator.manipulate(validUri, {
      maxWidth: request.maxWidth,
    });
    const rendered = await context.resize({ width: request.maxWidth }).renderAsync();
    const saved = await rendered.saveAsync({
      compress: request.quality,
      format: SaveFormat.JPEG,
      base64: false,
    });

    const outputFile = new FileSystem.File(saved.uri);
    const sizeBytes = outputFile.size;

    return {
      uri: saved.uri,
      width: saved.width,
      height: saved.height,
      sizeBytes,
    };
  }
}

/**
 * Iteratively compresses a receipt photo from a local file URI until its byte size is
 * `<= maxBytes` (default 500 KB / 512,000 bytes). Never requests JS base64.
 */
export async function compressReceiptToMaxBytes(
  sourceUri: string,
  options: CompressReceiptOptions,
): Promise<CompressedReceiptResult> {
  const validSourceUri = assertValidFileUri(sourceUri);
  const maxBytes = options.maxBytes ?? RECEIPT_TARGET_MAX_BYTES;
  const steps = options.steps ?? DEFAULT_COMPRESSION_STEPS;

  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new ReceiptCaptureError(
      'CAPTURE_FAILED',
      `maxBytes must be a positive integer (received ${String(maxBytes)})`,
    );
  }

  if (steps.length === 0) {
    throw new ReceiptCaptureError(
      'CAPTURE_FAILED',
      'At least one compression step must be configured',
    );
  }

  let lastSizeBytes = 0;

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (!step) {
      continue;
    }

    const result = await options.manipulator.manipulate({
      sourceUri: validSourceUri,
      maxWidth: step.maxWidth,
      quality: step.quality,
      format: 'jpeg',
      base64: false,
    });

    if (!Number.isFinite(result.sizeBytes) || result.sizeBytes < 0) {
      throw new ReceiptCaptureError(
        'CAPTURE_FAILED',
        `Invalid compressed image size reported: ${String(result.sizeBytes)}`,
      );
    }

    lastSizeBytes = result.sizeBytes;
    if (result.sizeBytes <= maxBytes) {
      return {
        uri: result.uri,
        width: result.width,
        height: result.height,
        sizeBytes: result.sizeBytes,
        quality: step.quality,
        maxWidth: step.maxWidth,
        attempts: index + 1,
      };
    }
  }

  throw new ReceiptCaptureError(
    'COMPRESSION_CAP_EXCEEDED',
    `Receipt image could not be compressed under ${String(Math.round(maxBytes / 1024))} KB ` +
      `(smallest result was ${String(Math.ceil(lastSizeBytes / 1024))} KB). Please retake the photo with less clutter.`,
  );
}

/**
 * Recovers any pending camera/gallery photo captured right before Android OEMs killed the app
 * activity (`expo-image-picker`'s `getPendingResultAsync()`).
 */
export async function recoverPendingCameraResult(
  pickerPort: ImagePickerPort,
): Promise<PickedImageAsset | null> {
  try {
    const pending = await pickerPort.getPendingResultAsync();
    if (pending === null || pending.canceled) {
      return null;
    }
    assertValidFileUri(pending.asset.uri);
    return pending.asset;
  } catch (err: unknown) {
    if (err instanceof ReceiptCaptureError) {
      throw err;
    }
    throw new ReceiptCaptureError(
      'PENDING_RESULT_ERROR',
      err instanceof Error ? err.message : 'Failed to recover pending camera result',
      { cause: err },
    );
  }
}

export type ReceiptCaptureSource = 'camera' | 'gallery';

export interface CaptureAndCompressReceiptParams {
  readonly source: ReceiptCaptureSource;
  readonly pickerPort: ImagePickerPort;
  readonly manipulatorPort: ImageManipulatorPort;
  readonly maxBytes?: number | undefined;
  readonly steps?: readonly CompressionStep[] | undefined;
}

/**
 * Launches camera or gallery and compresses the picked photo to <= 500 KB using file URIs only.
 * Returns `null` if the user cancels.
 */
export async function captureAndCompressReceipt(
  params: CaptureAndCompressReceiptParams,
): Promise<CompressedReceiptResult | null> {
  const picked =
    params.source === 'camera'
      ? await params.pickerPort.launchCamera()
      : await params.pickerPort.launchGallery();

  if (picked.canceled) {
    return null;
  }

  return compressReceiptToMaxBytes(picked.asset.uri, {
    manipulator: params.manipulatorPort,
    maxBytes: params.maxBytes,
    steps: params.steps,
  });
}
