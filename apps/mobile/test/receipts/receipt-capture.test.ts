import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_COMPRESSION_STEPS,
  RECEIPT_INITIAL_MAX_WIDTH,
  RECEIPT_INITIAL_QUALITY,
  RECEIPT_TARGET_MAX_BYTES,
  ReceiptCaptureError,
  captureAndCompressReceipt,
  compressReceiptToMaxBytes,
  recoverPendingCameraResult,
  type ImageManipulatorPort,
  type ImagePickerPort,
  type ManipulateImageRequest,
} from '../../src/receipts/receipt-capture.js';

describe('receipt-capture', () => {
  it('iteratively downscales from 1280px / 0.7 until <= 500 KB and never requests base64', async () => {
    const requests: ManipulateImageRequest[] = [];
    const sizesByAttempt = [820_000, 610_000, 475_000];

    const manipulator: ImageManipulatorPort = {
      manipulate: vi.fn(async (req: ManipulateImageRequest) => {
        const attemptIndex = requests.length;
        requests.push(req);
        const sizeBytes = sizesByAttempt[attemptIndex] ?? 400_000;
        return {
          uri: `file:///tmp/compressed_${String(attemptIndex + 1)}.jpg`,
          width: req.maxWidth,
          height: Math.round(req.maxWidth * 0.75),
          sizeBytes,
        };
      }),
    };

    const result = await compressReceiptToMaxBytes('file:///camera/raw_receipt.jpg', {
      manipulator,
    });

    expect(result.sizeBytes).toBe(475_000);
    expect(result.sizeBytes).toBeLessThanOrEqual(RECEIPT_TARGET_MAX_BYTES);
    expect(result.attempts).toBe(3);
    expect(result.uri).toBe('file:///tmp/compressed_3.jpg');

    expect(requests).toHaveLength(3);
    expect(requests[0]?.maxWidth).toBe(RECEIPT_INITIAL_MAX_WIDTH);
    expect(requests[0]?.quality).toBe(RECEIPT_INITIAL_QUALITY);
    expect(requests[1]?.quality).toBeLessThan(RECEIPT_INITIAL_QUALITY);
    expect(requests[2]?.maxWidth).toBeLessThan(RECEIPT_INITIAL_MAX_WIDTH);

    for (const req of requests) {
      expect(req.base64).toBe(false);
      expect(req.format).toBe('jpeg');
    }
  });

  it('throws COMPRESSION_CAP_EXCEEDED if even minimum compression exceeds 500 KB', async () => {
    const requests: ManipulateImageRequest[] = [];
    const manipulator: ImageManipulatorPort = {
      manipulate: vi.fn(async (req: ManipulateImageRequest) => {
        requests.push(req);
        return {
          uri: `file:///tmp/still_huge_${String(requests.length)}.jpg`,
          width: req.maxWidth,
          height: req.maxWidth,
          sizeBytes: 620_000,
        };
      }),
    };

    await expect(
      compressReceiptToMaxBytes('file:///camera/uncompressible.jpg', { manipulator }),
    ).rejects.toMatchObject({
      name: 'ReceiptCaptureError',
      code: 'COMPRESSION_CAP_EXCEEDED',
    });

    expect(requests).toHaveLength(DEFAULT_COMPRESSION_STEPS.length);
    for (const req of requests) {
      expect(req.base64).toBe(false);
    }
  });

  it('rejects base64 data URIs to prevent JS OOM', async () => {
    const manipulator: ImageManipulatorPort = {
      manipulate: vi.fn(),
    };

    await expect(
      compressReceiptToMaxBytes('data:image/jpeg;base64,/9j/4AAQSkZJRg==', { manipulator }),
    ).rejects.toMatchObject({
      name: 'ReceiptCaptureError',
      code: 'INVALID_URI',
    });
    expect(manipulator.manipulate).not.toHaveBeenCalled();
  });

  it('recovers a pending camera result after Android OEM activity kill', async () => {
    const pickerPort: ImagePickerPort = {
      launchCamera: vi.fn(),
      launchGallery: vi.fn(),
      getPendingResultAsync: vi.fn(async () => ({
        canceled: false as const,
        asset: {
          uri: 'file:///storage/emulated/0/DCIM/recovered.jpg',
          width: 4000,
          height: 3000,
          fileSize: 2_400_000,
        },
      })),
    };

    const recovered = await recoverPendingCameraResult(pickerPort);
    expect(recovered).toEqual({
      uri: 'file:///storage/emulated/0/DCIM/recovered.jpg',
      width: 4000,
      height: 3000,
      fileSize: 2_400_000,
    });
  });

  it('returns null from recoverPendingCameraResult when no pending photo or canceled', async () => {
    const emptyPicker: ImagePickerPort = {
      launchCamera: vi.fn(),
      launchGallery: vi.fn(),
      getPendingResultAsync: vi.fn(async () => null),
    };
    const canceledPicker: ImagePickerPort = {
      launchCamera: vi.fn(),
      launchGallery: vi.fn(),
      getPendingResultAsync: vi.fn(async () => ({ canceled: true as const })),
    };

    await expect(recoverPendingCameraResult(emptyPicker)).resolves.toBeNull();
    await expect(recoverPendingCameraResult(canceledPicker)).resolves.toBeNull();
  });

  it('wraps unexpected getPendingResultAsync errors in ReceiptCaptureError', async () => {
    const brokenPicker: ImagePickerPort = {
      launchCamera: vi.fn(),
      launchGallery: vi.fn(),
      getPendingResultAsync: vi.fn(async () => {
        throw new Error('Activity result lost');
      }),
    };

    await expect(recoverPendingCameraResult(brokenPicker)).rejects.toBeInstanceOf(
      ReceiptCaptureError,
    );
  });

  it('captures from camera or gallery and returns null when canceled', async () => {
    const pickerPort: ImagePickerPort = {
      launchCamera: vi.fn(async () => ({
        canceled: false as const,
        asset: { uri: 'file:///camera/photo.jpg' },
      })),
      launchGallery: vi.fn(async () => ({ canceled: true as const })),
      getPendingResultAsync: vi.fn(async () => null),
    };

    const manipulatorPort: ImageManipulatorPort = {
      manipulate: vi.fn(async (req) => ({
        uri: 'file:///tmp/photo_small.jpg',
        width: req.maxWidth,
        height: 960,
        sizeBytes: 210_000,
      })),
    };

    const fromCamera = await captureAndCompressReceipt({
      source: 'camera',
      pickerPort,
      manipulatorPort,
    });
    expect(fromCamera?.uri).toBe('file:///tmp/photo_small.jpg');
    expect(fromCamera?.sizeBytes).toBe(210_000);

    const fromGallery = await captureAndCompressReceipt({
      source: 'gallery',
      pickerPort,
      manipulatorPort,
    });
    expect(fromGallery).toBeNull();
  });
});
