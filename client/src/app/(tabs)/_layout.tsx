import { NativeTabs } from 'expo-router/unstable-native-tabs';

import { Colors, usePalette } from '@/constants/theme';
import { useWide } from '@/lib/layout';
import { useTegami } from '@/lib/tegami';

/**
 * The phone's three tabs: トーク (the chats and the friends, switched at its top left), AI, 設定, on
 * the system's own tab bar (UITabBar on iPhone, with the iOS 26 glass look; Material's navigation bar
 * on Android). Each tab holds a stack of its own for the navigation bar (`(home)`, `(ai)` and
 * `(settings)` `_layout.tsx`; `(friends)` is kept, hidden, for its address). Everything else
 * (a chat, the settings pages, adding a friend) is pushed over them by the root stack, so the bar is
 * hidden there. The browser has its own file, `_layout.web.tsx` (the same three tabs).
 * The desktop layout has its own rail, so there the bar is hidden.
 */
export default function TabsLayout() {
  const c = usePalette();
  const wide = useWide();
  const { unread } = useTegami();
  const unreadAll = Object.values(unread).reduce((n, x) => n + x, 0);
  return (
    // iOS always writes the badge number in white, so the badge keeps the dark green in both modes.
    <NativeTabs hidden={wide} tintColor={c.accent} badgeBackgroundColor={Colors.light.accent}>
      <NativeTabs.Trigger name="(home)">
        <NativeTabs.Trigger.Label>トーク</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon
          sf={{ default: 'bubble.left.and.bubble.right', selected: 'bubble.left.and.bubble.right.fill' }}
          md="chat_bubble"
        />
        {/* No badge at all when nothing is unread: the bar drew "0" for a hidden one. */}
        {unreadAll > 0 && <NativeTabs.Trigger.Badge>{unreadAll > 99 ? '99+' : String(unreadAll)}</NativeTabs.Trigger.Badge>}
      </NativeTabs.Trigger>
      {/* The friends list is the トーク tab's other half (the switch at its top left); the route stays for the browser. */}
      <NativeTabs.Trigger name="(friends)" hidden />
      <NativeTabs.Trigger name="(ai)">
        <NativeTabs.Trigger.Label>AI</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf={{ default: 'sparkles', selected: 'sparkles' }} md="smart_toy" />
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="(settings)">
        <NativeTabs.Trigger.Label>設定</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf={{ default: 'gearshape', selected: 'gearshape.fill' }} md="settings" />
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
