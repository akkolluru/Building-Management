import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  ReceiptPickerSection,
  ReceiptViewerModal,
  formatReceiptSizeKb,
} from '../../src/receipts/index.js';

function collectElements(node: unknown, out: React.ReactElement[] = []): React.ReactElement[] {
  if (node === null || node === undefined || typeof node !== 'object') {
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectElements(item, out);
    }
    return out;
  }
  if (React.isValidElement(node)) {
    out.push(node);
    const props = node.props as { children?: unknown };
    if (typeof node.type === 'function') {
      const rendered = (node.type as (p: Record<string, unknown>) => unknown)(
        node.props as Record<string, unknown>,
      );
      collectElements(rendered, out);
    } else if (props.children !== undefined) {
      collectElements(props.children, out);
    }
  }
  return out;
}

describe('ReceiptPickerSection & ReceiptViewerModal', () => {
  it('formats receipt sizes cleanly in KB', () => {
    expect(formatReceiptSizeKb(256_000)).toBe('250 KB (max 500 KB)');
    expect(formatReceiptSizeKb(null)).toBe('Compressed under 500 KB');
  });

  it('renders Camera and Gallery buttons when no receipt is attached and displays error banners', () => {
    const onPickCamera = vi.fn();
    const onPickGallery = vi.fn();
    const onRemove = vi.fn();

    const tree = ReceiptPickerSection({
      receiptUri: null,
      errorMessage: 'Camera permission denied',
      onPickCamera,
      onPickGallery,
      onRemove,
    });

    const elements = collectElements(tree);
    const testIds = elements
      .map((el) => (el.props as { testID?: string }).testID)
      .filter((id): id is string => typeof id === 'string');

    expect(testIds).toContain('receipt-picker-camera-btn');
    expect(testIds).toContain('receipt-picker-gallery-btn');
    expect(testIds).toContain('receipt-picker-error');
    expect(testIds).not.toContain('receipt-picker-remove-btn');
  });

  it('renders thumbnail preview from local file URI, size indicator, and Remove button when attached', () => {
    const tree = ReceiptPickerSection({
      receiptUri: 'file:///app-sandbox/documents/pending_drafts/u1/draft_entry_0.jpg',
      receiptSizeBytes: 307_200,
      onPickCamera: vi.fn(),
      onPickGallery: vi.fn(),
      onRemove: vi.fn(),
    });

    const elements = collectElements(tree);
    const imageEl = elements.find(
      (el) =>
        typeof el.type === 'function' &&
        (el.type as { displayName?: string }).displayName === 'Image',
    );
    expect(imageEl).toBeDefined();
    expect((imageEl?.props as { source?: { uri: string } }).source).toEqual({
      uri: 'file:///app-sandbox/documents/pending_drafts/u1/draft_entry_0.jpg',
    });

    const testIds = elements
      .map((el) => (el.props as { testID?: string }).testID)
      .filter((id): id is string => typeof id === 'string');
    expect(testIds).toContain('receipt-picker-preview');
    expect(testIds).toContain('receipt-picker-size');
    expect(testIds).toContain('receipt-picker-remove-btn');
  });

  it('exports ReceiptViewerModal component for fullscreen lazy receipt viewing', () => {
    expect(typeof ReceiptViewerModal).toBe('function');
  });
});
