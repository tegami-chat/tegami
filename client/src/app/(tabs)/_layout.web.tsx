import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Tabs } from 'expo-router';
import { Text, type ColorValue } from 'react-native';

import { usePalette } from '@/constants/theme';
import { aiFeaturesShown } from '@/lib/features';
import { useWide } from '@/lib/layout';
import { useTegami } from '@/lib/tegami';

/** The label drawn by hand: the browser's own label box is 9px high and cuts the text off. */
const label =
  (name: string) =>
  ({ color }: { color: ColorValue }) => <Text style={{ color, fontSize: 11, lineHeight: 14 }}>{name}</Text>;

/**
 * The narrow browser's tabs: トーク (the chats and the friends, switched at its top left), AI, 設定, as on
 * the phone. The AI tab is there only when the AI screens are (`aiFeaturesShown`); the public browser
 * version has トーク and 設定. Everything else (a chat, the settings pages, adding a friend) is pushed
 * over them by the root stack, so the bar is hidden there.
 * The browser keeps JS tabs (the native bar is in `_layout.tsx`, for the phone apps).
 * The desktop layout has its own rail, so there the bar is hidden and only the settings page
 * keeps a header.
 */
export default function TabsLayout() {
  const c = usePalette();
  const wide = useWide();
  const { unread } = useTegami();
  const unreadAll = Object.values(unread).reduce((n, x) => n + x, 0);
  return (
    <Tabs
      screenOptions={{
        headerShown: !wide,
        headerStyle: { backgroundColor: c.background },
        headerTintColor: c.text,
        headerShadowVisible: false,
        sceneStyle: { backgroundColor: c.background },
        tabBarActiveTintColor: c.accent,
        tabBarInactiveTintColor: c.muted,
        tabBarStyle: wide
          ? { display: 'none' }
          : {
              backgroundColor: c.background,
              borderTopColor: c.line,
            },
        tabBarBadgeStyle: { backgroundColor: c.accent, color: c.onAccent },
      }}>
      <Tabs.Screen
        name="(home)"
        options={{
          title: 'Tegami',
          tabBarLabel: label('トーク'),
          tabBarAccessibilityLabel: 'トーク',
          tabBarBadge: unreadAll > 0 ? (unreadAll > 99 ? '99+' : unreadAll) : undefined,
          tabBarIcon: ({ color, size }) => <MaterialIcons name="chat-bubble" size={size} color={color} />,
        }}
      />
      {/* The friends list is the トーク tab's other half (the switch at its top left); the route stays for its address. */}
      <Tabs.Screen name="(friends)" options={{ href: null }} />
      <Tabs.Screen
        name="(ai)"
        options={
          aiFeaturesShown
            ? {
                title: 'AI',
                tabBarLabel: label('AI'),
                tabBarAccessibilityLabel: 'AI',
                headerShown: true,
                tabBarIcon: ({ color, size }) => <MaterialIcons name="smart-toy" size={size} color={color} />,
              }
            : { href: null }
        }
      />
      <Tabs.Screen
        name="(settings)"
        options={{
          title: '設定',
          tabBarLabel: label('設定'),
          tabBarAccessibilityLabel: '設定',
          headerShown: true,
          tabBarIcon: ({ color, size }) => <MaterialIcons name="settings" size={size} color={color} />,
        }}
      />
    </Tabs>
  );
}
