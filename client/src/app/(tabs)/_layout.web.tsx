import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Tabs } from 'expo-router';
import { Text, type ColorValue } from 'react-native';

import { usePalette } from '@/constants/theme';
import { useWide } from '@/lib/layout';
import { useTegami } from '@/lib/tegami';

/** The label drawn by hand: the browser's own label box is 9px high and cuts the text off. */
const label =
  (name: string) =>
  ({ color }: { color: ColorValue }) => <Text style={{ color, fontSize: 11, lineHeight: 14 }}>{name}</Text>;

/**
 * The phone's three tabs: トーク, 友だち, 設定. Everything else (a chat, the settings pages, adding a
 * friend) is pushed over them by the root stack, so the bar is hidden there.
 * The browser keeps JS tabs (the native bar is in `_layout.tsx`, for the phone apps):
 * window are all plain options here, and the web needs the same bar anyway.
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
      <Tabs.Screen
        name="(friends)"
        options={{
          title: '友だち',
          tabBarLabel: label('友だち'),
          tabBarAccessibilityLabel: '友だち',
          tabBarIcon: ({ color, size }) => <MaterialIcons name="people" size={size} color={color} />,
        }}
      />
      {/* The phone's AI tab: the browser opens the AI page from the settings instead. */}
      <Tabs.Screen name="(ai)" options={{ href: null }} />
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
