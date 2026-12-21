import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  ParseProgressOverlay,
  formatParseErrorBanner,
} from '../../src/ai-parse/index.js';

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

function collectText(node: unknown, out: string[] = []): string[] {
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectText(item, out);
    }
    return out;
  }
  if (React.isValidElement(node)) {
    const props = node.props as { children?: unknown };
    if (typeof node.type === 'function') {
      const rendered = (node.type as (p: Record<string, unknown>) => unknown)(
        node.props as Record<string, unknown>,
      );
      collectText(rendered, out);
    } else if (props.children !== undefined) {
      collectText(props.children, out);
    }
  }
  return out;
}

describe('ParseProgressOverlay', () => {
  it('displays stepped progress labels and hides the escape hatch before 8s', () => {
    const tree = ParseProgressOverlay({
      status: 'in_progress',
      currentStep: 'uploading',
      showEscapeHatch: false,
      onRetry: vi.fn(),
      onEnterManually: vi.fn(),
    });

    const elements = collectElements(tree);
    const testIds = elements
      .map((el) => (el.props as { testID?: string }).testID)
      .filter((id): id is string => typeof id === 'string');

    expect(testIds).toContain('parse-progress-card');
    expect(testIds).toContain('parse-progress-label');
    expect(testIds).toContain('parse-step-uploading');
    expect(testIds).toContain('parse-step-parsing');
    expect(testIds).toContain('parse-step-preparing');
    expect(testIds).not.toContain('parse-escape-hatch-button');

    const allText = collectText(tree).join(' ');
    expect(allText).toContain('Uploading audio...');
    expect(allText).toContain('Understanding note...');
    expect(allText).toContain('Preparing preview...');
  });

  it('surfaces "Taking too long? Enter Manually" once showEscapeHatch is true and wires onEnterManually', () => {
    const onEnterManually = vi.fn();
    const tree = ParseProgressOverlay({
      status: 'in_progress',
      currentStep: 'parsing',
      showEscapeHatch: true,
      onRetry: vi.fn(),
      onEnterManually,
    });

    const elements = collectElements(tree);
    const escapeButton = elements.find(
      (el) => (el.props as { testID?: string }).testID === 'parse-escape-hatch-button',
    );
    expect(escapeButton).toBeDefined();

    const allText = collectText(tree).join(' ');
    expect(allText).toContain('Taking too long? Enter Manually');

    const onPress = (escapeButton?.props as { onPress?: () => void }).onPress;
    expect(typeof onPress).toBe('function');
    onPress?.();
    expect(onEnterManually).toHaveBeenCalledTimes(1);
  });

  it('shows calm error copy with audio safety reassurance, Try Again, and Enter Manually on parse_failed / TIMEOUT / RATE_LIMITED', () => {
    const onRetry = vi.fn();
    const onEnterManually = vi.fn();

    const tree = ParseProgressOverlay({
      status: 'parse_failed',
      errorCode: 'RATE_LIMITED',
      retryAfterSeconds: 30,
      hasSavedAudio: true,
      onRetry,
      onEnterManually,
    });

    const elements = collectElements(tree);
    const retryBtn = elements.find(
      (el) => (el.props as { testID?: string }).testID === 'parse-retry-button',
    );
    const manualBtn = elements.find(
      (el) => (el.props as { testID?: string }).testID === 'parse-enter-manually-button',
    );
    expect(retryBtn).toBeDefined();
    expect(manualBtn).toBeDefined();

    const allText = collectText(tree).join(' ');
    expect(allText).toContain('30 seconds');
    expect(allText).toContain('Your audio recording is safely saved on this device.');
    expect(allText).toContain('Try Again');
    expect(allText).toContain('Enter Manually');

    (retryBtn?.props as { onPress?: () => void }).onPress?.();
    (manualBtn?.props as { onPress?: () => void }).onPress?.();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onEnterManually).toHaveBeenCalledTimes(1);

    const timeoutCopy = formatParseErrorBanner({ errorCode: 'TIMEOUT', hasSavedAudio: true });
    expect(timeoutCopy.title).toBe('Taking longer than expected');
    expect(timeoutCopy.reassurance).toContain('safely saved');
  });
});
