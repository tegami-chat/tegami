import { Slot, useNavigation, type Tabs } from 'expo-router';
import { useLayoutEffect, type ComponentProps } from 'react';

/** The browser has no native bar: the tab bar in `(tabs)/_layout.web.tsx` draws the header, so the stack is a pass-through. */
export function TabStack(_: { title: string; alwaysHeader?: boolean }) {
  return <Slot />;
}

/**
 * Sets the options of the tab's screen in the browser's tab bar. The pass-through above is a
 * navigator of its own, so the tab is its parent, not the screen's own navigation.
 */
export function TabHeader({ options }: { options: ComponentProps<typeof Tabs.Screen>['options'] }) {
  const navigation = useNavigation();
  useLayoutEffect(() => {
    if (options) navigation.getParent()?.setOptions(options);
  }, [navigation, options]);
  return null;
}
