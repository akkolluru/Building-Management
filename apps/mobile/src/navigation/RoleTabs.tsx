import type { ActiveUserRole } from '@repo/shared';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import {
  COLORS,
  LINE_HEIGHTS,
  MIN_TOUCH_TARGET_DP,
  PRIMARY_CTA_HEIGHT_DP,
  RADII,
  SPACING,
  TYPOGRAPHY,
} from '../ui/index.js';

export type MobileTabId = 'balances' | 'record' | 'ledger' | 'maintenance';

export const MOBILE_TAB_LABELS: Record<MobileTabId, string> = {
  balances: 'Balances',
  record: 'Record',
  ledger: 'Ledger',
  maintenance: 'Flats',
};

export const MOBILE_TAB_ACCESSIBILITY_LABELS: Record<MobileTabId, string> = {
  balances: 'Balances tab',
  record: 'Record entry tab',
  ledger: 'Transaction ledger tab',
  maintenance: 'Flat maintenance tab',
};

/**
 * Returns the ordered bottom navigation tabs visible for a given active role.
 * - `'member'` -> `['balances', 'ledger', 'maintenance']`
 * - `'treasurer' | 'admin'` -> `['balances', 'record', 'ledger', 'maintenance']`
 */
export function getVisibleTabsForRole(role: ActiveUserRole): MobileTabId[] {
  switch (role) {
    case 'member':
      return ['balances', 'ledger', 'maintenance'];
    case 'treasurer':
    case 'admin':
      return ['balances', 'record', 'ledger', 'maintenance'];
    default: {
      const exhaustiveCheck: never = role;
      return exhaustiveCheck;
    }
  }
}

/**
 * Ensures the currently active tab is valid for the user's latest role.
 * Immediately drops `'record'` and falls back to `'balances'` if role changes to `'member'`.
 */
export function resolveActiveTabForRole(
  activeTab: MobileTabId,
  role: ActiveUserRole,
): MobileTabId {
  const visibleTabs = getVisibleTabsForRole(role);
  return visibleTabs.includes(activeTab) ? activeTab : 'balances';
}

export interface RoleTabsProps {
  role: ActiveUserRole;
  activeTab: MobileTabId;
  onSelectTab: (tab: MobileTabId) => void;
  style?: StyleProp<ViewStyle> | undefined;
  testID?: string | undefined;
}

export function RoleTabs({ role, activeTab, onSelectTab, style, testID }: RoleTabsProps) {
  const visibleTabs = getVisibleTabsForRole(role);
  const effectiveActiveTab = resolveActiveTabForRole(activeTab, role);

  return (
    <View
      accessibilityRole="tablist"
      {...(testID !== undefined ? { testID } : {})}
      style={[styles.container, style]}
    >
      {visibleTabs.map((tab) => {
        const isSelected = tab === effectiveActiveTab;
        const label = MOBILE_TAB_LABELS[tab];
        const a11yLabel = MOBILE_TAB_ACCESSIBILITY_LABELS[tab];

        return (
          <Pressable
            key={tab}
            accessibilityRole="tab"
            accessibilityLabel={a11yLabel}
            accessibilityState={{ selected: isSelected }}
            onPress={() => onSelectTab(tab)}
            testID={`role-tab-${tab}`}
            style={({ pressed }) => [
              styles.tabButton,
              isSelected && styles.tabButtonActive,
              pressed && !isSelected && styles.tabButtonPressed,
            ]}
          >
            <View style={[styles.activeIndicator, isSelected && styles.activeIndicatorVisible]} />
            <Text
              numberOfLines={1}
              style={[styles.tabLabel, isSelected && styles.tabLabelActive]}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const TAB_BUTTON_MIN_HEIGHT = Math.max(PRIMARY_CTA_HEIGHT_DP, MIN_TOUCH_TARGET_DP);

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    backgroundColor: COLORS.surface,
    borderTopWidth: 2,
    borderTopColor: COLORS.border,
    paddingHorizontal: SPACING.xs,
    paddingTop: SPACING.xs,
    paddingBottom: SPACING.sm,
    gap: SPACING.xs,
  },
  tabButton: {
    flex: 1,
    minHeight: TAB_BUTTON_MIN_HEIGHT,
    minWidth: MIN_TOUCH_TARGET_DP,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: RADII.md,
    paddingHorizontal: SPACING.xs,
    paddingVertical: SPACING.sm,
    gap: SPACING.xs,
  },
  tabButtonActive: {
    backgroundColor: COLORS.surfaceMuted,
  },
  tabButtonPressed: {
    backgroundColor: COLORS.ghostPressed,
  },
  activeIndicator: {
    height: 4,
    width: 32,
    borderRadius: RADII.pill,
    backgroundColor: 'transparent',
  },
  activeIndicatorVisible: {
    backgroundColor: COLORS.primary,
  },
  tabLabel: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '600',
    color: COLORS.textSecondary,
    textAlign: 'center',
  },
  tabLabelActive: {
    color: COLORS.primary,
    fontWeight: '700',
  },
});
