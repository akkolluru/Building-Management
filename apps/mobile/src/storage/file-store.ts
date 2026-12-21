import {
  StorageValidationError,
  assertValidEntryIndex,
  assertValidPathSegment,
  assertValidUserId,
} from './validation.js';

export interface FileSystemPort {
  getDocumentDirectory(): Promise<string | null>;
  ensureDirectoryAsync(directoryUri: string): Promise<void>;
  deleteIfExistsAsync(uri: string): Promise<void>;
  existsAsync(uri: string): Promise<boolean>;
}

const PENDING_DRAFTS_ROOT = 'pending_drafts';
const RECEIPT_CACHE_ROOT = 'receipt_cache';
const SAFE_EXTENSION_PATTERN = /^[a-z0-9]{1,10}$/;

function normalizeDirectoryUri(uri: string): string {
  return uri.endsWith('/') ? uri : `${uri}/`;
}

function assertSafeExtension(extension: string): string {
  const normalized = extension.toLowerCase();
  if (!SAFE_EXTENSION_PATTERN.test(normalized)) {
    throw new StorageValidationError(
      `Invalid file extension "${extension}"; expected 1-10 lowercase alphanumeric characters`,
    );
  }
  return normalized;
}

/**
 * Production FileSystemPort backed by `expo-file-system` (`Paths.document`, `Directory`, `File`).
 * Strictly uses `Paths.document` and NEVER references `Paths.cache`.
 */
export class ExpoFileSystemPort implements FileSystemPort {
  async getDocumentDirectory(): Promise<string | null> {
    const FileSystem = await import('expo-file-system');
    const docUri = FileSystem.Paths.document.uri;
    if (!docUri || docUri.trim().length === 0) {
      return null;
    }
    return docUri;
  }

  async ensureDirectoryAsync(directoryUri: string): Promise<void> {
    const FileSystem = await import('expo-file-system');
    const dir = new FileSystem.Directory(directoryUri);
    dir.create({ intermediates: true, idempotent: true });
  }

  async deleteIfExistsAsync(uri: string): Promise<void> {
    const FileSystem = await import('expo-file-system');
    const dir = new FileSystem.Directory(uri);
    if (dir.exists) {
      dir.delete();
      return;
    }
    const file = new FileSystem.File(uri);
    if (file.exists) {
      file.delete();
    }
  }

  async existsAsync(uri: string): Promise<boolean> {
    const FileSystem = await import('expo-file-system');
    const dir = new FileSystem.Directory(uri);
    if (dir.exists) {
      return true;
    }
    const file = new FileSystem.File(uri);
    return file.exists;
  }
}

/**
 * Deterministic in-memory FileSystemPort for Vitest tests.
 */
export class InMemoryFileSystemPort implements FileSystemPort {
  private readonly documentDirectory: string | null;
  private readonly directories = new Set<string>();
  private readonly files = new Map<string, string>();

  constructor(documentDirectory: string | null = 'file:///app-sandbox/documents/') {
    this.documentDirectory = documentDirectory;
  }

  async getDocumentDirectory(): Promise<string | null> {
    return this.documentDirectory;
  }

  async ensureDirectoryAsync(directoryUri: string): Promise<void> {
    this.directories.add(normalizeDirectoryUri(directoryUri));
  }

  async deleteIfExistsAsync(uri: string): Promise<void> {
    const normalizedDir = normalizeDirectoryUri(uri);
    if (this.files.has(uri)) {
      this.files.delete(uri);
      return;
    }

    for (const dir of [...this.directories]) {
      if (dir === normalizedDir || dir.startsWith(normalizedDir)) {
        this.directories.delete(dir);
      }
    }
    for (const fileUri of [...this.files.keys()]) {
      if (fileUri.startsWith(normalizedDir)) {
        this.files.delete(fileUri);
      }
    }
  }

  async existsAsync(uri: string): Promise<boolean> {
    if (this.files.has(uri)) {
      return true;
    }
    return this.directories.has(normalizeDirectoryUri(uri));
  }

  writeFileForTest(uri: string, content: string): void {
    const lastSlash = uri.lastIndexOf('/');
    if (lastSlash > 0) {
      this.directories.add(uri.slice(0, lastSlash + 1));
    }
    this.files.set(uri, content);
  }

  listFiles(): string[] {
    return [...this.files.keys()].sort();
  }

  listDirectories(): string[] {
    return [...this.directories].sort();
  }
}

export interface UserStorageDirectories {
  pendingDraftsDir: string;
  receiptCacheDir: string;
}

/**
 * Durable user-namespaced file store strictly rooted under Expo's `documentDirectory`.
 * Never uses `cacheDirectory`. All paths are validated against traversal (`..`, `/`, `\`).
 */
export class DocumentFileStore {
  private readonly fs: FileSystemPort;

  constructor(fs: FileSystemPort = new ExpoFileSystemPort()) {
    this.fs = fs;
  }

  private async requireDocumentDirectory(): Promise<string> {
    const rawDocDir = await this.fs.getDocumentDirectory();
    if (rawDocDir === null || rawDocDir.trim().length === 0) {
      throw new StorageValidationError(
        'documentDirectory is unavailable (null or empty); refusing to fall back to cacheDirectory',
      );
    }
    if (rawDocDir.includes('..') || rawDocDir.includes('\0')) {
      throw new StorageValidationError(
        'documentDirectory contains disallowed traversal characters',
      );
    }
    return normalizeDirectoryUri(rawDocDir);
  }

  private assertContainedInBase(baseDir: string, targetPath: string): string {
    if (targetPath.includes('..') || targetPath.includes('\\') || targetPath.includes('\0')) {
      throw new StorageValidationError(`Unsafe path rejected: ${targetPath}`);
    }
    if (!targetPath.startsWith(baseDir)) {
      throw new StorageValidationError(
        `Resolved path (${targetPath}) escapes user storage root (${baseDir})`,
      );
    }
    return targetPath;
  }

  async getUserPendingDraftsDir(userId: string): Promise<string> {
    const validUserId = assertValidUserId(userId);
    const docDir = await this.requireDocumentDirectory();
    const dir = `${docDir}${PENDING_DRAFTS_ROOT}/${validUserId}/`;
    return this.assertContainedInBase(`${docDir}${PENDING_DRAFTS_ROOT}/`, dir);
  }

  async getUserReceiptCacheDir(userId: string): Promise<string> {
    const validUserId = assertValidUserId(userId);
    const docDir = await this.requireDocumentDirectory();
    const dir = `${docDir}${RECEIPT_CACHE_ROOT}/${validUserId}/`;
    return this.assertContainedInBase(`${docDir}${RECEIPT_CACHE_ROOT}/`, dir);
  }

  async getPendingDraftAudioPath(
    userId: string,
    localDraftId: string,
    extension = 'm4a',
  ): Promise<string> {
    const baseDir = await this.getUserPendingDraftsDir(userId);
    const safeDraftId = assertValidPathSegment(localDraftId, 'localDraftId');
    const safeExt = assertSafeExtension(extension);
    return this.assertContainedInBase(baseDir, `${baseDir}${safeDraftId}.${safeExt}`);
  }

  async getPendingDraftReceiptPath(
    userId: string,
    localDraftId: string,
    entryIndex: number,
    extension = 'jpg',
  ): Promise<string> {
    const baseDir = await this.getUserPendingDraftsDir(userId);
    const safeDraftId = assertValidPathSegment(localDraftId, 'localDraftId');
    const safeIndex = assertValidEntryIndex(entryIndex);
    const safeExt = assertSafeExtension(extension);
    return this.assertContainedInBase(
      baseDir,
      `${baseDir}${safeDraftId}_entry_${String(safeIndex)}.${safeExt}`,
    );
  }

  async getCachedReceiptPath(userId: string, receiptKey: string): Promise<string> {
    const baseDir = await this.getUserReceiptCacheDir(userId);
    const safeKey = assertValidPathSegment(receiptKey, 'receiptKey');
    return this.assertContainedInBase(baseDir, `${baseDir}${safeKey}`);
  }

  async ensureUserDirs(userId: string): Promise<UserStorageDirectories> {
    const pendingDraftsDir = await this.getUserPendingDraftsDir(userId);
    const receiptCacheDir = await this.getUserReceiptCacheDir(userId);
    await this.fs.ensureDirectoryAsync(pendingDraftsDir);
    await this.fs.ensureDirectoryAsync(receiptCacheDir);
    return { pendingDraftsDir, receiptCacheDir };
  }

  async deleteUserDraftFiles(userId: string): Promise<void> {
    const pendingDraftsDir = await this.getUserPendingDraftsDir(userId);
    await this.fs.deleteIfExistsAsync(pendingDraftsDir);
  }

  async deleteAllUserFiles(userId: string): Promise<void> {
    const pendingDraftsDir = await this.getUserPendingDraftsDir(userId);
    const receiptCacheDir = await this.getUserReceiptCacheDir(userId);
    await this.fs.deleteIfExistsAsync(pendingDraftsDir);
    await this.fs.deleteIfExistsAsync(receiptCacheDir);
  }
}
