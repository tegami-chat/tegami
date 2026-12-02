import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { accountName } from '@/components/account-list';
import { AboutRows, AI_ACTION_LABEL } from '@/components/ai-info';
import { Palette, usePalette } from '@/constants/theme';
import { readyAccounts, switchAccount, useAccounts } from '@/lib/accounts';
import { pairCodeOf } from '@/lib/ai-pair';
import { inviteAbout, inviteCodeOf, inviteModel, inviteLink, inviteName, parsePubkey, setPendingInvite, shortId, takePendingInvite, useTegami } from '@/lib/tegami';

let ownCodeAsked: Promise<string> | null = null;

/** What the AI can be allowed to do afterwards, in the order of the permission screen. Nothing is allowed until the owner allows it. */
const CAN = ['contacts', 'read', 'draft', 'send'] as const;

/**
 * The screen a connecting link opens (from "Tegamiでつなぐ" in the desktop app's AI window): the AI,
 * who will own it, and one button. No QR code of my own and no link field: the AI is added from here.
 */
export default function ConnectAi() {
  const c = usePalette();
  const s = styles(c);
  const index = useAccounts();
  const { npub, me, addContact, myName, inviteCode, trusted, registration, registerWith, pairAi } = useTegami();
  const [link] = useState(takePendingInvite);
  const [asMine, setAsMine] = useState(false);
  const [picking, setPicking] = useState(false);
  const peer = parsePubkey(link);
  const pair = pairCodeOf(link);
  const about = inviteAbout(link);
  const name = inviteName(link) || (peer ? shortId(peer) : '');
  const model = inviteModel(link);
  const accounts = readyAccounts(index);
  const current = index.list.find((a) => a.id === index.current);

  // The desktop app is the one that opened this link for me when its code matches the one it remembers: then the AI is my own.
  useEffect(() => {
    const own = (window as { tegamiDesktop?: { ownPairCode?: () => Promise<string> } }).tegamiDesktop?.ownPairCode;
    if (typeof window === 'undefined' || !own || !pair) return;
    let alive = true;
    ownCodeAsked ??= own();
    void ownCodeAsked.then((mine) => alive && mine === pair && setAsMine(true), () => {});
    return () => {
      alive = false;
    };
  }, [pair]);

  if (!peer || !pair) {
    // Not a connecting link (a reload lost it): back to the chats.
    return (
      <View style={s.fill}>
        <View style={s.body}>
          <Text style={s.name}>つなぐAIが見つかりません</Text>
          <Pressable role="button" style={s.secondary} onPress={() => router.replace('/')}>
            <Text style={s.secondaryText}>閉じる</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const canAdd = peer !== me;

  function connect() {
    if (!peer || !canAdd) return;
    addContact(peer, name, model || about?.kind || 'AI', undefined, about);
    const code = inviteCodeOf(link);
    if (code && registration === 'ok' && !trusted) void registerWith({ invite: code });
    if (asMine && npub) void pairAi(peer, pair, inviteLink(npub, myName, inviteCode)).catch(() => {});
    router.replace({ pathname: '/chat/[peer]', params: { peer } });
  }

  function switchTo(id: string) {
    // The link stays in memory while the app opens the other account (and asks for its unlock).
    setPendingInvite(link);
    setPicking(false);
    switchAccount(id);
  }

  return (
    <ScrollView style={s.fill} contentContainerStyle={s.body}>
      <View style={s.icon}>
        <MaterialIcons name="smart-toy" size={44} color={c.accent} />
      </View>
      <Text style={s.name} testID="connect-name">
        {name}
      </Text>
      <AboutRows about={about} style={s.row} />

      <View style={s.section}>
        <Text style={s.heading}>持ち主になるアカウント</Text>
        <Pressable role="button" aria-label="持ち主になるアカウント" style={s.card} disabled={accounts.length < 2} onPress={() => setPicking((v) => !v)} testID="connect-owner">
          <Text style={s.rowText}>{current ? accountName(current) : myName || 'このアカウント'}</Text>
          {accounts.length > 1 ? <MaterialIcons name={picking ? 'expand-less' : 'expand-more'} size={22} color={c.muted} /> : null}
        </Pressable>
        {picking
          ? accounts
              .filter((a) => a.id !== index.current)
              .map((a) => (
                <Pressable key={a.id} role="button" style={s.card} onPress={() => switchTo(a.id)}>
                  <Text style={s.rowText}>{accountName(a)}</Text>
                </Pressable>
              ))
          : null}
      </View>

      <View style={s.section}>
        <Text style={s.heading}>あとから許せること</Text>
        <View style={s.card}>
          <View style={s.list}>
            {CAN.map((k) => (
              <Text key={k} style={s.rowText}>
                {AI_ACTION_LABEL[k]}
              </Text>
            ))}
          </View>
        </View>
      </View>

      <Pressable role="button" style={[s.primary, !canAdd && s.off]} disabled={!canAdd} onPress={connect} testID="connect-add">
        <Text style={s.primaryText}>友だちにする</Text>
      </Pressable>
      <Pressable role="button" style={s.secondary} onPress={() => router.replace('/')} testID="connect-cancel">
        <Text style={s.secondaryText}>やめる</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    fill: { flex: 1, backgroundColor: c.background },
    body: { padding: 20, gap: 14, maxWidth: 480, width: '100%', alignSelf: 'center', alignItems: 'center' },
    icon: { width: 88, height: 88, borderRadius: 44, backgroundColor: c.surface, borderWidth: 1, borderColor: c.line, alignItems: 'center', justifyContent: 'center', marginTop: 12 },
    name: { fontSize: 22, fontWeight: '700', color: c.text, textAlign: 'center' },
    row: { fontSize: 15, color: c.text },
    section: { alignSelf: 'stretch', gap: 6, marginTop: 8 },
    heading: { fontSize: 13, color: c.muted, paddingHorizontal: 4 },
    card: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 48, backgroundColor: c.surface, borderRadius: 12, borderWidth: 1, borderColor: c.line, paddingHorizontal: 14, paddingVertical: 10 },
    list: { gap: 8 },
    rowText: { fontSize: 16, color: c.text },
    primary: { alignSelf: 'stretch', minHeight: 48, backgroundColor: c.accent, borderRadius: 999, alignItems: 'center', justifyContent: 'center', marginTop: 10 },
    primaryText: { color: c.onAccent, fontSize: 16, fontWeight: '600' },
    secondary: { alignSelf: 'stretch', minHeight: 48, alignItems: 'center', justifyContent: 'center' },
    secondaryText: { color: c.muted, fontSize: 16 },
    off: { opacity: 0.4 },
  });
