import { Stack } from 'expo-router';
import type { ComponentProps } from 'react';

import { usePalette } from '@/constants/theme';
import { useWide } from '@/lib/layout';

/**
 * The native navigation bar of one tab (iPhone and Android): a stack of its own inside the tab,
 * so the tab keeps its title and buttons while the system tab bar sits below. The pages opened
 * from a tab (a chat, the settings pages) belong to the root stack and cover the tab bar.
 * The desktop layout has its own rail, so there only `alwaysHeader` keeps the bar (the settings page).
 */
export function TabStack({ title, alwaysHeader = false }: { title: string; alwaysHeader?: boolean }) {
  const c = usePalette();
  const wide = useWide();
  return (
    <Stack
      screenOptions={{
        headerShown: alwaysHeader || !wide,
        title,
        headerStyle: { backgroundColor: c.background },
        headerTintColor: c.text,
        headerShadowVisible: false,
        contentStyle: { backgroundColor: c.background },
      }}
    />
  );
}

/** Sets the options of the tab's own screen (the header's right button, the title). */
export function TabHeader({ options }: { options: ComponentProps<typeof Stack.Screen>['options'] }) {
  return <Stack.Screen options={options} />;
}
