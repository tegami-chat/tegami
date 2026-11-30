import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Link, Redirect } from 'expo-router';
import { useEffect } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { TabHeader } from '@/components/tab-stack';
import { ChatList } from '@/components/chat-list';
import { Palette, usePalette } from '@/constants/theme';
import { setListTab, useWide } from '@/lib/layout';

export default function Friends() {
  const c = usePalette();
  const s = styles(c);
  const wide = useWide();

  // Desktop: the friends list is the column on the left (the rail's 友だち); this address leads there.
  useEffect(() => {
    if (wide) setListTab('friends');
  }, [wide]);
  if (wide) return <Redirect href="/" />;

  return (
    <View style={s.fill}>
      <TabHeader
        options={{
          headerRight: () => (
            <Link href="/add" asChild>
              <Pressable role="button" aria-label="友だち追加" style={s.headerButton}>
                <MaterialIcons name="person-add" size={24} color={c.text} />
              </Pressable>
            </Link>
          ),
        }}
      />
      <ChatList tab="friends" />
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    fill: { flex: 1, backgroundColor: c.background },
    headerButton: { minHeight: 44, minWidth: 44, paddingHorizontal: 10, paddingVertical: 4, alignItems: 'center', justifyContent: 'center' },
  });
