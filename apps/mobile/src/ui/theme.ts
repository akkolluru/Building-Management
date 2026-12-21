export const MIN_TOUCH_TARGET_DP = 48;
export const SECONDARY_CTA_HEIGHT_DP = 52;
export const PRIMARY_CTA_HEIGHT_DP = 56;

export const TYPOGRAPHY = {
  label: 16,
  body: 18,
  bodyLarge: 20,
  title: 22,
  inrRow: 20,
  inrCard: 28,
  inrHero: 32,
} as const;

export const LINE_HEIGHTS = {
  label: 22,
  body: 26,
  bodyLarge: 28,
  title: 30,
  inrRow: 26,
  inrCard: 36,
  inrHero: 40,
} as const;

export const SPACING = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
} as const;

export const RADII = {
  sm: 8,
  md: 12,
  lg: 16,
  pill: 999,
} as const;

/**
 * High-contrast light palette designed for senior readability (>= 7:1 contrast for primary text).
 */
export const COLORS = {
  background: '#F8FAFC',
  surface: '#FFFFFF',
  surfaceMuted: '#F1F5F9',
  border: '#CBD5E1',
  borderStrong: '#64748B',

  textPrimary: '#0F172A',
  textSecondary: '#334155',
  textOnPrimary: '#FFFFFF',
  textOnDanger: '#FFFFFF',

  primary: '#1E40AF',
  primaryPressed: '#1E3A8A',
  secondaryBg: '#FFFFFF',
  secondaryBorder: '#1E40AF',
  secondaryText: '#1E3A8A',
  ghostPressed: '#E2E8F0',

  danger: '#991B1B',
  dangerPressed: '#7F1D1D',
  dangerSurface: '#FEF2F2',
  dangerBorder: '#B91C1C',
  dangerText: '#7F1D1D',

  warningSurface: '#FFFBEB',
  warningBorder: '#B45309',
  warningText: '#78350F',

  offlineSurface: '#E2E8F0',
  offlineBorder: '#475569',
  offlineText: '#0F172A',

  creditText: '#14532D',
  debitText: '#991B1B',
  disabledBg: '#CBD5E1',
  disabledText: '#475569',
} as const;

export type StatusBadgeKind =
  | 'Paid'
  | 'Partial'
  | 'Pending'
  | 'Exempt'
  | 'Vacant'
  | 'Flagged'
  | 'Offline';

export interface StatusBadgePalette {
  backgroundColor: string;
  borderColor: string;
  textColor: string;
}

export const STATUS_BADGE_PALETTE: Record<StatusBadgeKind, StatusBadgePalette> = {
  Paid: {
    backgroundColor: '#DCFCE7',
    borderColor: '#15803D',
    textColor: '#14532D',
  },
  Partial: {
    backgroundColor: '#FEF3C7',
    borderColor: '#B45309',
    textColor: '#78350F',
  },
  Pending: {
    backgroundColor: '#FEE2E2',
    borderColor: '#B91C1C',
    textColor: '#7F1D1D',
  },
  Exempt: {
    backgroundColor: '#E0E7FF',
    borderColor: '#3730A3',
    textColor: '#1E1B4B',
  },
  Vacant: {
    backgroundColor: '#E2E8F0',
    borderColor: '#475569',
    textColor: '#1E293B',
  },
  Flagged: {
    backgroundColor: '#FFEDD5',
    borderColor: '#C2410C',
    textColor: '#7C2D12',
  },
  Offline: {
    backgroundColor: '#F1F5F9',
    borderColor: '#334155',
    textColor: '#0F172A',
  },
};

export const SENIOR_THEME = {
  minTouchTargetDp: MIN_TOUCH_TARGET_DP,
  primaryCtaHeightDp: PRIMARY_CTA_HEIGHT_DP,
  secondaryCtaHeightDp: SECONDARY_CTA_HEIGHT_DP,
  typography: TYPOGRAPHY,
  lineHeights: LINE_HEIGHTS,
  spacing: SPACING,
  radii: RADII,
  colors: COLORS,
  statusBadges: STATUS_BADGE_PALETTE,
} as const;
