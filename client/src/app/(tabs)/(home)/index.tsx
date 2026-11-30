import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { router, type Href } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { TabHeader } from '@/components/tab-stack';
import { accountName } from '@/components/account-list';
import { Badge } from '@/components/chat-row';
import { ChatList } from '@/components/chat-list';
import { Palette, usePalette } from '@/constants/theme';
import { readyAccounts, useAccounts, useNewMarks } from '@/lib/accounts';
import { useWide } from '@/lib/layout';

export default function Home() {
  const c = usePalette();
  const s = styles(c);
  const wide = useWide();

  // With more than one account here, the title says which one is open and switches.
  const index = useAccounts();
  const current = readyAccounts(index).length > 1 ? index.list.find((a) => a.id === index.current) : undefined;
  // What arrived for the other accounts (told by notifications), next to the title.
  const marks = useNewMarks();
  const others = index.list.reduce((n, a) => n + (a.id !== index.current && a.pubkey ? (marks[a.pubkey] ?? 0) : 0), 0);

  // Desktop: the list is the column on the left, so nothing is open here yet.
  if (wide) {
    return (
      <View style={s.empty}>
        <MaterialIcons name="chat-bubble" size={120} color={c.selected} aria-hidden />
      </View>
    );
  }

  return (
    <View style={s.fill}>
      <TabHeader
        options={{
          ...(current
            ? {
                headerTitle: () => (
                  <Pressable role="button" onPress={() => router.push('/accounts' as Href)} style={s.titleButton}>
                    <Text style={s.title} numberOfLines={1}>
                      {accountName(current)} ▾
                    </Text>
                    {others > 0 && <Badge count={others} />}
                  </Pressable>
                ),
              }
            : {}),
        }}
      />
      <ChatList />
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    fill: { flex: 1, backgroundColor: c.background },
    empty: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: c.background },
    titleButton: { minHeight: 44, paddingVertical: 4, maxWidth: 260, flexDirection: 'row', alignItems: 'center', gap: 8 },
    title: { fontSize: 17, fontWeight: '600', color: c.text },
  });
