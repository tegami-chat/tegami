import { NativeTabs } from 'expo-router/unstable-native-tabs';

import { usePalette } from '@/constants/theme';
import { useWide } from '@/lib/layout';
import { useTegami } from '@/lib/tegami';

/**
 * The phone's three tabs: トーク, 友だち, 設定, on the system's own tab bar (UITabBar on iPhone,
 * with the iOS 26 glass look; Material's navigation bar on Android). Each tab holds a stack of its
 * own for the navigation bar (`(home)`, `(friends)` and `(settings)` `_layout.tsx`). Everything else
 * (a chat, the settings pages, adding a friend) is pushed over them by the root stack, so the bar is
 * hidden there. The browser has its own file, `_layout.web.tsx`.
 * The desktop layout has its own rail, so there the bar is hidden.
 */
export default function TabsLayout() {
  const c = usePalette();
  const wide = useWide();
  const { unread } = useTegami();
  const unreadAll = Object.values(unread).reduce((n, x) => n + x, 0);
  return (
    <NativeTabs hidden={wide} tintColor={c.accent} badgeBackgroundColor={c.accent}>
      <NativeTabs.Trigger name="(home)">
        <NativeTabs.Trigger.Label>トーク</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon
          sf={{ default: 'bubble.left.and.bubble.right', selected: 'bubble.left.and.bubble.right.fill' }}
          md="chat_bubble"
        />
        {/* No badge at all when nothing is unread: the bar drew "0" for a hidden one. */}
        {unreadAll > 0 && <NativeTabs.Trigger.Badge>{unreadAll > 99 ? '99+' : String(unreadAll)}</NativeTabs.Trigger.Badge>}
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="(friends)">
        <NativeTabs.Trigger.Label>友だち</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf={{ default: 'person.2', selected: 'person.2.fill' }} md="group" />
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="(settings)">
        <NativeTabs.Trigger.Label>設定</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf={{ default: 'gearshape', selected: 'gearshape.fill' }} md="settings" />
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
