import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Link, Redirect, router, Stack } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { Platform, Pressable, StyleSheet } from 'react-native';

import { TabHeader } from '@/components/tab-stack';
import { ChatList } from '@/components/chat-list';
import { Palette, usePalette } from '@/constants/theme';
import { setListTab, useWide } from '@/lib/layout';

export default function Friends() {
  const c = usePalette();
  const s = styles(c);
  const wide = useWide();
  const native = Platform.OS !== 'web';
  // The system's search bar in the header (iPhone and Android) fills this; the list filters by it.
  const [query, setQuery] = useState('');

  const options = useMemo(
    () =>
      native
        ? {
            headerSearchBarOptions: {
              placeholder: '検索',
              // Always shown under the large title, not hidden until the list is pulled down.
              hideWhenScrolling: false,
              onChangeText: (e: { nativeEvent: { text: string } }) => setQuery(e.nativeEvent.text),
              onCancelButtonPress: () => setQuery(''),
              onClose: () => setQuery(''),
            },
          }
        : {
            headerRight: () => (
              <Link href="/add" asChild>
                <Pressable role="button" aria-label="友だち追加" style={s.headerButton}>
                  <MaterialIcons name="person-add" size={24} color={c.text} />
                </Pressable>
              </Link>
            ),
          },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [native, c.text],
  );

  // Desktop: the friends list is the column on the left (its switch's 友だち); this address leads there.
  useEffect(() => {
    if (wide) setListTab('friends');
  }, [wide]);
  if (wide) return <Redirect href="/" />;

  // The list is the screen's first child, so the large title collapses as it scrolls.
  return (
    <>
      <TabHeader options={options} />
      {native && (
        <Stack.Toolbar placement="right">
          <Stack.Toolbar.Button icon="person.badge.plus" accessibilityLabel="友だち追加" onPress={() => router.push('/add')} />
        </Stack.Toolbar>
      )}
      <ChatList tab="friends" query={query} />
    </>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    headerButton: { minHeight: 44, minWidth: 44, paddingHorizontal: 10, paddingVertical: 4, alignItems: 'center', justifyContent: 'center' },
  });
