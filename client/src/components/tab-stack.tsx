import { Stack } from 'expo-router';
import type { ComponentProps } from 'react';
import { Platform } from 'react-native';

import { usePalette } from '@/constants/theme';
import { useWide } from '@/lib/layout';

/**
 * The native navigation bar of one tab (iPhone and Android): a stack of its own inside the tab,
 * so the tab keeps its title and buttons while the system tab bar sits below. The pages opened
 * from a tab (a chat, the settings pages) belong to the root stack and cover the tab bar.
 * The desktop layout has its own rail, so there only `alwaysHeader` keeps the bar (the settings page).
 * `solidHeader` (iPhone) gives the bar an opaque background: the settings list is a SwiftUI Form that UIKit
 * cannot track, so a glass bar would let its rows scroll under the title; an opaque one clips them instead.
 */
export function TabStack({
  title,
  alwaysHeader = false,
  solidHeader = false,
  largeTitle = true,
}: {
  title: string;
  alwaysHeader?: boolean;
  solidHeader?: boolean;
  /**
   * false: no large title. The トーク tab's search field sits right under the bar (like LINE); the AI and
   * 設定 tabs have their title in the bar, because a large one cannot collapse over a SwiftUI Form and
   * left an empty row above it.
   */
  largeTitle?: boolean;
}) {
  const c = usePalette();
  const wide = useWide();
  return (
    <Stack
      screenOptions={{
        headerShown: alwaysHeader || !wide,
        title,
        // iPhone: the system's large title that collapses as the list scrolls, and the system's own bar
        // look (Liquid Glass on iOS 26), which shows the screen behind it (Tegami's background on the
        // lists, the system's grouped background on the settings list); a colored bar would stand
        // apart from the settings list. Its colors follow the light or dark that theme.ts tells the
        // system. Android keeps the plain bar.
        ...(Platform.OS === 'ios'
          ? {
              headerLargeTitleEnabled: largeTitle,
              headerLargeTitleShadowVisible: false,
              ...(solidHeader ? { headerTransparent: false } : {}),
              // Without a large title the bar would be the system's white, apart from the list under it.
              ...(solidHeader || !largeTitle ? { headerStyle: { backgroundColor: c.background }, headerShadowVisible: false } : {}),
            }
          : { headerStyle: { backgroundColor: c.background }, headerShadowVisible: false, headerTintColor: c.text }),
        contentStyle: { backgroundColor: c.background },
      }}
    />
  );
}

/** Sets the options of the tab's own screen (the header's right button, the title). */
export function TabHeader({ options }: { options: ComponentProps<typeof Stack.Screen>['options'] }) {
  return <Stack.Screen options={options} />;
}
