import React from 'react';

type GenericProps = Record<string, unknown> & { children?: React.ReactNode };

function createStubComponent(displayName: string) {
  const Stub = ({ children, ...props }: GenericProps) =>
    React.createElement(displayName, props, children);
  Stub.displayName = displayName;
  return Stub;
}

export const View = createStubComponent('View');
export const Text = createStubComponent('Text');
export const Pressable = createStubComponent('Pressable');
export const TouchableOpacity = createStubComponent('TouchableOpacity');
export const ScrollView = createStubComponent('ScrollView');
export const FlatList = createStubComponent('FlatList');
export const TextInput = createStubComponent('TextInput');
export const ActivityIndicator = createStubComponent('ActivityIndicator');
export const Modal = createStubComponent('Modal');
export const SafeAreaView = createStubComponent('SafeAreaView');
export const Switch = createStubComponent('Switch');
export const Image = createStubComponent('Image');

export const StyleSheet = {
  create<T extends Record<string, unknown>>(styles: T): T {
    return styles;
  },
  flatten<T>(style: T): T {
    return style;
  },
  hairlineWidth: 1,
};

export const Platform = {
  OS: 'android' as const,
  select<T>(specifics: { android?: T; ios?: T; default?: T }): T | undefined {
    return specifics.android ?? specifics.default;
  },
};

export const Alert = {
  alert: () => {},
};

export const Linking = {
  openURL: async () => {},
  canOpenURL: async () => true,
};

export const Share = {
  share: async () => ({ action: 'sharedAction' as const }),
  sharedAction: 'sharedAction' as const,
  dismissedAction: 'dismissedAction' as const,
};

export const AppState = {
  currentState: 'active' as const,
  addEventListener: (_event: string, _handler: (state: string) => void) => ({
    remove: () => {},
  }),
};

export const Vibration = {
  vibrate: () => {},
  cancel: () => {},
};
