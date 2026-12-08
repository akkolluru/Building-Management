'use client';

import { type ChangeEvent, useEffect, useId, useRef, useState } from 'react';
import { parseAttachReceiptError } from '@/lib/admin/manual-entry';
import {
  formatBytesLabel,
  uploadReceiptToStorage,
  validateReceiptMimeType,
} from '@/lib/admin/receipt-upload';
import type { LedgerItemDto } from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

export interface AttachedReceiptPatch {
  id: string;
  version: number;
  receipt_storage_path: string;
  updated_at: string;
}

interface AppendReceiptControlProps {
  transaction: LedgerItemDto;
  currentUserId: string;
  onReceiptAttached: (patch: AttachedReceiptPatch) => Promise<void> | void;
  onReloadRequired: () => Promise<void> | void;
}

export function AppendReceiptControl({
  transaction,
  currentUserId,
  onReceiptAttached,
  onReloadRequired,
}: AppendReceiptControlProps) {
  const fileInputId = useId();
  const hintId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isUploadingRef = useRef(false);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadedPath, setUploadedPath] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isVersionConflict, setIsVersionConflict] = useState(false);
  const [isUploading, setIsUploading] = useState(false);

  // Reset state whenever the inspected transaction changes.
  useEffect(() => {
    setSelectedFile(null);
    setUploadedPath(null);
    setErrorMessage(null);
    setIsVersionConflict(false);
    setIsUploading(false);
    isUploadingRef.current = false;
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, [transaction.id]);

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0] ?? null;
    setErrorMessage(null);
    setIsVersionConflict(false);
    setUploadedPath(null);

    if (!file) {
      setSelectedFile(null);
      return;
    }

    const mimeCheck = validateReceiptMimeType(file.type);
    if (!mimeCheck.ok) {
      setSelectedFile(null);
      setErrorMessage(mimeCheck.error);
      event.target.value = '';
      return;
    }

    setSelectedFile(file);
  }

  async function handleAttachClick() {
    if (!selectedFile || isUploadingRef.current) {
      return;
    }

    setErrorMessage(null);
    setIsVersionConflict(false);
    isUploadingRef.current = true;
    setIsUploading(true);

    try {
      const supabase = getBrowserSupabaseClient();
      let effectivePath = uploadedPath;

      if (!effectivePath) {
        const uploaded = await uploadReceiptToStorage(supabase, currentUserId, selectedFile);
        effectivePath = uploaded.storagePath;
        setUploadedPath(uploaded.storagePath);
      }

      const invokeAttach = async (storagePath: string) =>
        supabase.rpc('attach_transaction_receipt', {
          p_transaction_id: transaction.id,
          p_receipt_storage_path: storagePath,
          p_expected_version: transaction.version,
        });

      let rpcRes = await invokeAttach(effectivePath);

      if (rpcRes.error) {
        const parsedErr = parseAttachReceiptError(rpcRes.error);
        if (parsedErr.isStorageObjectNotFound) {
          setUploadedPath(null);
          const reuploaded = await uploadReceiptToStorage(supabase, currentUserId, selectedFile);
          effectivePath = reuploaded.storagePath;
          setUploadedPath(reuploaded.storagePath);
          rpcRes = await invokeAttach(effectivePath);
        }
      }

      if (rpcRes.error) {
        const parsedErr = parseAttachReceiptError(rpcRes.error);
        setIsVersionConflict(parsedErr.isVersionConflict);
        setErrorMessage(parsedErr.message);
        return;
      }

      const data = rpcRes.data as {
        id?: string;
        version?: number;
        receipt_storage_path?: string;
        updated_at?: string;
      } | null;

      setSelectedFile(null);
      setUploadedPath(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }

      await onReceiptAttached({
        id: data?.id ?? transaction.id,
        version: typeof data?.version === 'number' ? data.version : transaction.version + 1,
        receipt_storage_path: data?.receipt_storage_path ?? effectivePath,
        updated_at: data?.updated_at ?? new Date().toISOString(),
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Could not upload and attach the receipt. Please try again.',
      );
    } finally {
      isUploadingRef.current = false;
      setIsUploading(false);
    }
  }

  return (
    <div className="append-receipt-box" data-testid="append-receipt-control">
      <div className="field">
        <label htmlFor={fileInputId} className="field-label">
          Attach Receipt Photo (Append-Only)
        </label>
        <span id={hintId} className="field-hint">
          JPEG, PNG, or WebP. Compressed to ≤500 KB before upload. Once attached, receipts cannot be
          overwritten.
        </span>
        <input
          ref={fileInputRef}
          id={fileInputId}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          className="field-input"
          onChange={handleFileChange}
          disabled={isUploading}
          aria-describedby={hintId}
          data-testid="append-receipt-file-input"
        />
      </div>

      {selectedFile ? (
        <p className="field-hint" data-testid="append-receipt-selected-file">
          Ready to upload: <strong>{selectedFile.name}</strong> (
          {formatBytesLabel(selectedFile.size)})
        </p>
      ) : null}

      {errorMessage ? (
        <div
          className="alert alert-error"
          role="alert"
          data-testid={isVersionConflict ? 'append-receipt-conflict-error' : 'append-receipt-error'}
        >
          <p>{errorMessage}</p>
          {isVersionConflict ? (
            <div className="actions-row">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void onReloadRequired()}
                data-testid="append-receipt-reload-button"
              >
                Reload Latest Ledger
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <button
        type="button"
        className="btn btn-primary btn-full"
        onClick={() => void handleAttachClick()}
        disabled={!selectedFile || isUploading}
        data-testid="append-receipt-submit-button"
      >
        {isUploading ? 'Uploading & Attaching...' : 'Upload & Attach Receipt'}
      </button>
    </div>
  );
}
