import { formatPaiseToInr } from '@repo/shared';
import { StyleSheet, Text, type StyleProp, type TextStyle } from 'react-native';
import { COLORS, LINE_HEIGHTS, TYPOGRAPHY } from './theme.js';

export type InrAmountSize = 'hero' | 'card' | 'row';
export type InrAmountTone = 'neutral' | 'credit' | 'debit' | 'negative';

export interface InrAmountTextProps {
  paise: number;
  size?: InrAmountSize | undefined;
  tone?: InrAmountTone | undefined;
  alwaysShowPaise?: boolean | undefined;
  showPlusSign?: boolean | undefined;
  style?: StyleProp<TextStyle> | undefined;
  testID?: string | undefined;
}

export function formatSeniorInrAmount(
  paise: number,
  options?: { alwaysShowPaise?: boolean | undefined; showPlusSign?: boolean | undefined },
): string {
  const formatted = formatPaiseToInr(
    paise,
    options?.alwaysShowPaise !== undefined
      ? { alwaysShowPaise: options.alwaysShowPaise }
      : undefined,
  );
  if (options?.showPlusSign === true && paise > 0) {
    return `+${formatted}`;
  }
  return formatted;
}

export function resolveInrAmountTone(paise: number, tone?: InrAmountTone): InrAmountTone {
  if (tone !== undefined) {
    return tone;
  }
  return paise < 0 ? 'negative' : 'neutral';
}

export function InrAmountText({
  paise,
  size = 'card',
  tone,
  alwaysShowPaise,
  showPlusSign,
  style,
  testID,
}: InrAmountTextProps) {
  const resolvedTone = resolveInrAmountTone(paise, tone);
  const formatted = formatSeniorInrAmount(paise, { alwaysShowPaise, showPlusSign });

  return (
    <Text
      accessibilityRole="text"
      {...(testID !== undefined ? { testID } : {})}
      style={[
        styles.base,
        size === 'hero' && styles.hero,
        size === 'card' && styles.card,
        size === 'row' && styles.row,
        resolvedTone === 'neutral' && styles.neutral,
        resolvedTone === 'credit' && styles.credit,
        (resolvedTone === 'debit' || resolvedTone === 'negative') && styles.negative,
        style,
      ]}
    >
      {formatted}
    </Text>
  );
}

const styles = StyleSheet.create({
  base: {
    fontVariant: ['tabular-nums'],
    fontWeight: '700',
  },
  hero: {
    fontSize: TYPOGRAPHY.inrHero,
    lineHeight: LINE_HEIGHTS.inrHero,
  },
  card: {
    fontSize: TYPOGRAPHY.inrCard,
    lineHeight: LINE_HEIGHTS.inrCard,
  },
  row: {
    fontSize: TYPOGRAPHY.inrRow,
    lineHeight: LINE_HEIGHTS.inrRow,
  },
  neutral: {
    color: COLORS.textPrimary,
  },
  credit: {
    color: COLORS.creditText,
  },
  negative: {
    color: COLORS.debitText,
  },
});
