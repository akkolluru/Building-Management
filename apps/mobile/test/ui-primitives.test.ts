import { describe, expect, it } from 'vitest';
import {
  COLORS,
  MIN_TOUCH_TARGET_DP,
  PRIMARY_CTA_HEIGHT_DP,
  SECONDARY_CTA_HEIGHT_DP,
  STATUS_BADGE_PALETTE,
  TYPOGRAPHY,
  formatOfflineBannerMessage,
  formatSeniorInrAmount,
  resolveButtonMinHeight,
  resolveInrAmountTone,
  type StatusBadgeKind,
} from '../src/ui/index.js';

function hexToRelativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = hexToRelativeLuminance(fgHex);
  const l2 = hexToRelativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe('Senior-UX theme tokens', () => {
  it('enforces >= 48dp touch targets and 52–56dp primary/secondary CTAs', () => {
    expect(MIN_TOUCH_TARGET_DP).toBe(48);
    expect(SECONDARY_CTA_HEIGHT_DP).toBeGreaterThanOrEqual(52);
    expect(PRIMARY_CTA_HEIGHT_DP).toBeGreaterThanOrEqual(52);
    expect(PRIMARY_CTA_HEIGHT_DP).toBeLessThanOrEqual(56);

    expect(resolveButtonMinHeight('primary')).toBeGreaterThanOrEqual(48);
    expect(resolveButtonMinHeight('secondary')).toBeGreaterThanOrEqual(48);
    expect(resolveButtonMinHeight('danger')).toBeGreaterThanOrEqual(48);
    expect(resolveButtonMinHeight('ghost')).toBeGreaterThanOrEqual(48);
  });

  it('enforces Senior-UX typography scale (16-20sp body, 28-36sp INR)', () => {
    expect(TYPOGRAPHY.label).toBeGreaterThanOrEqual(16);
    expect(TYPOGRAPHY.body).toBeGreaterThanOrEqual(16);
    expect(TYPOGRAPHY.body).toBeLessThanOrEqual(20);
    expect(TYPOGRAPHY.bodyLarge).toBe(20);
    expect(TYPOGRAPHY.title).toBe(22);
    expect(TYPOGRAPHY.inrCard).toBeGreaterThanOrEqual(28);
    expect(TYPOGRAPHY.inrHero).toBeGreaterThanOrEqual(28);
    expect(TYPOGRAPHY.inrHero).toBeLessThanOrEqual(36);
  });

  it('maintains >= 7:1 contrast ratio for primary text and CTA buttons', () => {
    expect(contrastRatio(COLORS.textPrimary, COLORS.surface)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(COLORS.textPrimary, COLORS.background)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(COLORS.textSecondary, COLORS.surface)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(COLORS.textOnPrimary, COLORS.primary)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(COLORS.textOnDanger, COLORS.danger)).toBeGreaterThanOrEqual(7);
  });

  it('defines orthogonal high-contrast palettes for all 7 status badges', () => {
    const expectedStatuses: StatusBadgeKind[] = [
      'Paid',
      'Partial',
      'Pending',
      'Exempt',
      'Vacant',
      'Flagged',
      'Offline',
    ];

    for (const status of expectedStatuses) {
      const palette = STATUS_BADGE_PALETTE[status];
      expect(palette).toBeDefined();
      expect(contrastRatio(palette.textColor, palette.backgroundColor)).toBeGreaterThanOrEqual(7);
    }
  });
});

describe('InrAmountText helpers', () => {
  it('formats paise into Indian Rupee strings via @repo/shared', () => {
    expect(formatSeniorInrAmount(1200000)).toBe('₹12,000');
    expect(formatSeniorInrAmount(-12500050)).toBe('-₹1,25,000.50');
    expect(formatSeniorInrAmount(350000, { showPlusSign: true })).toBe('+₹3,500');
    expect(formatSeniorInrAmount(350000, { alwaysShowPaise: true })).toBe('₹3,500.00');
  });

  it('defaults negative paise to negative tone and preserves explicit tone overrides', () => {
    expect(resolveInrAmountTone(-100)).toBe('negative');
    expect(resolveInrAmountTone(100)).toBe('neutral');
    expect(resolveInrAmountTone(100, 'credit')).toBe('credit');
    expect(resolveInrAmountTone(100, 'debit')).toBe('debit');
  });
});

describe('OfflineBanner helper', () => {
  it('formats valid ISO timestamps as calm IST HH:MM message', () => {
    // 2026-04-10T04:15:00.000Z === 09:45 IST
    expect(formatOfflineBannerMessage('2026-04-10T04:15:00.000Z')).toBe(
      'Offline — showing data from 09:45',
    );
  });

  it('falls back to "Offline mode" when timestamp is missing or invalid', () => {
    expect(formatOfflineBannerMessage(undefined)).toBe('Offline mode');
    expect(formatOfflineBannerMessage(null)).toBe('Offline mode');
    expect(formatOfflineBannerMessage('')).toBe('Offline mode');
    expect(formatOfflineBannerMessage('not-a-date')).toBe('Offline mode');
  });
});
