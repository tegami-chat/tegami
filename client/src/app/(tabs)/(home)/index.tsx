import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { router, Stack, type Href } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';

import { ListSwitch } from '@/components/list-switch';
import { TabHeader } from '@/components/tab-stack';
import { Badge } from '@/components/chat-row';
import { ChatList } from '@/components/chat-list';
import { Palette, usePalette } from '@/constants/theme';
import { readyAccounts, useAccounts, useNewMarks } from '@/lib/accounts';
import { setPhoneList, useWide } from '@/lib/layout';

export default function Home() {
  const c = usePalette();
  const s = styles(c);
  const wide = useWide();
  const native = Platform.OS !== 'web';
  // The system's search bar in the header (iPhone and Android) fills this; the list filters by it.
  const [query, setQuery] = useState('');
  // The tab holds both lists, switched at its top left like LINE (the browser too; the desktop column has its own switch).
  const [which, setWhich] = useState<'chats' | 'friends'>('chats');
  useEffect(() => setPhoneList(which), [which]);

  // With more than one account here, a header button switches (its badge counts what came for the others).
  const index = useAccounts();
  const current = readyAccounts(index).length > 1 ? index.list.find((a) => a.id === index.current) : undefined;
  // What arrived for the other accounts (told by notifications), as the badge of that button.
  const marks = useNewMarks();
  const others = index.list.reduce((n, a) => n + (a.id !== index.current && a.pubkey ? (marks[a.pubkey] ?? 0) : 0), 0);

  const options = useMemo(
    () =>
      native
        ? {
            // No title: the switch is the bar's left, the buttons its right, and the search field right under it.
            headerTitle: '',
            headerLeft: () => <ListSwitch value={which} onChange={setWhich} />,
            headerSearchBarOptions: {
              placeholder: '検索',
              // Always shown right under the bar, not hidden until the list is pulled down, and not moved to the bottom (iOS 26).
              hideWhenScrolling: false,
              placement: 'stacked' as const,
              onChangeText: (e: { nativeEvent: { text: string } }) => setQuery(e.nativeEvent.text),
              onCancelButtonPress: () => setQuery(''),
              onClose: () => setQuery(''),
            },
          }
        : {
            // The browser has no native bar: the same layout in its own header. The switch is the left, the
            // account switch and 友だち追加 the right, no title; the list's own search field sits right under it.
            headerTitle: '',
            headerLeft: () => (
              <View style={s.headerLeft}>
                <ListSwitch value={which} onChange={setWhich} />
              </View>
            ),
            headerRight: () => (
              <View style={s.headerRight}>
                {current && (
                  <Pressable role="button" aria-label="アカウントを切り替える" onPress={() => router.push('/accounts' as Href)} style={s.headerButton}>
                    <MaterialIcons name="account-circle" size={26} color={c.text} />
                    {others > 0 && (
                      <View style={s.headerBadge}>
                        <Badge count={others} />
                      </View>
                    )}
                  </Pressable>
                )}
                <Pressable role="button" aria-label="友だち追加" onPress={() => router.push('/add' as Href)} style={s.headerButton}>
                  <MaterialIcons name="person-add" size={24} color={c.text} />
                </Pressable>
              </View>
            ),
          },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [native, current, others, c.text, which],
  );

  // Desktop: the list is the column on the left, so nothing is open here yet.
  if (wide) {
    return (
      <View style={s.empty}>
        <MaterialIcons name="chat-bubble" size={120} color={c.selected} aria-hidden />
      </View>
    );
  }

  // The list is the screen's first child, so the large title collapses as it scrolls.
  return (
    <>
      <TabHeader options={options} />
      {native && (
        <Stack.Toolbar placement="right">
          {current && (
            <Stack.Toolbar.Button accessibilityLabel="アカウントを切り替える" onPress={() => router.push('/accounts' as Href)}>
              <Stack.Toolbar.Icon sf="person.crop.circle" />
              {others > 0 && <Stack.Toolbar.Badge>{String(others)}</Stack.Toolbar.Badge>}
            </Stack.Toolbar.Button>
          )}
          <Stack.Toolbar.Button icon="person.badge.plus" accessibilityLabel="友だち追加" onPress={() => router.push('/add')} />
        </Stack.Toolbar>
      )}
      <ChatList tab={which} query={query} />
    </>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    headerLeft: { paddingLeft: 12 },
    headerRight: { flexDirection: 'row', alignItems: 'center', paddingRight: 8 },
    headerButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    headerBadge: { position: 'absolute', top: 2, right: 0 },
    empty: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: c.background },
  });
