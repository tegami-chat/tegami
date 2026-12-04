import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Link, router, usePathname, type Href } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { AiHome } from '@/components/ai-home';
import { Avatar } from '@/components/avatar';
import { ListSwitch } from '@/components/list-switch';
import { PhoneAiTag, useAiAliveWatch } from '@/components/ai-online';
import { Badge, ChatRow } from '@/components/chat-row';
import { Dialog } from '@/components/dialog';
import { MenuSheet } from '@/components/menu-sheet';
import { Palette, usePalette } from '@/constants/theme';
import { useCall } from '@/lib/calls';
import { FEEDBACK_NAME, FEEDBACK_PUBKEY, closeFeedback, isFeedback, useFeedbackOpened } from '@/lib/feedback';
import { aiFeaturesShown } from '@/lib/features';
import { usePhoneAiRow } from '@/lib/phone-ai/ask';
import { focusSearch, onFocusSearch, openChat, setListTab, useListTab, type ListTab, type PressState } from '@/lib/layout';
import { excerpt, matchesName, searchMessages } from '@/lib/search';
import { chatName, displayName, isGroup, strangers, useTegami, type Contact, type Message } from '@/lib/tegami';

function when(at: number) {
  const d = new Date(at * 1000);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { year: 'numeric', month: 'numeric', day: 'numeric' });
}

/** The peer (or group) of the chat open in the main column, if any: `/chat/<peer>` and below. */
function openPeer(pathname: string): string | undefined {
  const m = pathname.match(/^\/chat\/([^/]+)/);
  return m ? decodeURIComponent(m[1]) : undefined;
}

/** The row key of the phone's AI among the chats (it is not a Nostr friend, so it has no pubkey). */
const PHONE_ROOM = 'phone-ai';

function openRoom(room: string) {
  if (room === PHONE_ROOM) router.push('/ai/phone-chat' as Href);
  else openChat(room);
}

/**
 * The chats and the friends. On a phone one tab holds both, switched at its top left (the `tab` prop says which). In the desktop layout it is the list column: the switch at its top left changes the list,
 * the open chat is marked, Alt+↑ and Alt+↓ move to the chat above or below, and Ctrl+K searches.
 */
export function ChatList({
  wide = false,
  tab: phoneTab = 'chats',
  query: nativeQuery = '',
}: {
  wide?: boolean;
  tab?: 'chats' | 'friends';
  /** iPhone and Android: what the header's system search bar holds (the list has no search field of its own there). */
  query?: string;
}) {
  const c = usePalette();
  const s = styles(c);
  const { myName, myAvatar, contacts, groups, messages, unread, blocked, removeContact, deleteChat, block, aiWidenedAt } = useTegami();
  useAiAliveWatch();
  const { startCall } = useCall();
  const columnTab = useListTab();
  // The friend AIs tab exists only while the AI screens are shown.
  const tab: ListTab = wide ? (columnTab === 'ai' && !aiFeaturesShown ? 'chats' : columnTab) : phoneTab;
  const pathname = usePathname();
  // The phone's own AI, once the chosen company has a key: a row among the friends, and among the chats once there is a conversation.
  const phoneAiRow = usePhoneAiRow();
  const phoneAi = aiFeaturesShown ? phoneAiRow : null;
  const selected = openPeer(pathname) ?? (pathname.startsWith('/ai/phone-chat') || pathname.startsWith('/ai/phone-info') ? PHONE_ROOM : undefined);
  const searchField = useRef<TextInput>(null);
  // An address under /ai (the AI's own screen, the AI settings) shows the friend AIs in the column. The API-key AI's chat is a chat, so it stays with the chats.
  useEffect(() => {
    if (wide && aiFeaturesShown && (pathname === '/ai' || pathname.startsWith('/ai/')) && !pathname.startsWith('/ai/phone-chat') && !pathname.startsWith('/ai/phone-info')) {
      setListTab('ai');
    }
  }, [wide, pathname]);
  const [friendMenu, setFriendMenu] = useState<Contact | null>(null);
  const [confirmFriend, setConfirmFriend] = useState<{ kind: 'delete' | 'block'; contact: Contact } | null>(null);
  const [chatMenu, setChatMenu] = useState<string | null>(null);
  const [confirmChat, setConfirmChat] = useState<string | null>(null);

  const friends = useMemo(() => contacts.filter((x) => !blocked.includes(x.pubkey)), [contacts, blocked]);
  const lastOf = (room: string) => [...messages].reverse().find((m) => m.peer === room);
  // "Tegamiへの意見": in the list once opened from the settings, or when it has messages.
  const feedbackOpen = useFeedbackOpened();
  const feedback =
    (feedbackOpen || messages.some((m) => m.peer === FEEDBACK_PUBKEY)) && !blocked.includes(FEEDBACK_PUBKEY) && !contacts.some((x) => x.pubkey === FEEDBACK_PUBKEY);
  const rows = [
    ...(feedback ? [{ room: FEEDBACK_PUBKEY, name: FEEDBACK_NAME, model: undefined, avatar: undefined, group: false }] : []),
    ...friends.map((x) => ({ room: x.pubkey, name: displayName(x), model: x.model, avatar: x.avatar, group: false })),
    ...groups.map((g) => ({ room: g.id, name: chatName(g.id, contacts, groups), model: undefined, avatar: g.avatar, group: true })),
    ...(phoneAi ? [{ room: PHONE_ROOM, name: phoneAi.name, model: undefined, avatar: undefined, group: false }] : []),
  ]
    .map((r) => ({ ...r, last: r.room === PHONE_ROOM ? phoneAi?.last : lastOf(r.room) }))
    .sort((a, b) => (b.last?.at ?? 0) - (a.last?.at ?? 0));
  const unknown = strangers(contacts, messages, groups, blocked);
  const unknownUnread = unknown.reduce((n, r) => n + (unread[r.peer] ?? 0), 0);

  // The browser draws its own search field; iPhone and Android take the text from the header's search bar.
  const native = Platform.OS !== 'web';
  const [fieldQuery, setQuery] = useState('');
  const query = native ? nativeQuery : fieldQuery;
  // The large title collapses along with the list that is the screen's first child (iPhone).
  const scrollInset = Platform.OS === 'ios' ? ({ contentInsetAdjustmentBehavior: 'automatic' } as const) : {};
  const searching = query.trim().length > 0;
  const found = useMemo(() => (searching ? searchMessages(messages, query) : []), [searching, messages, query]);
  // The friends tab narrows its friends and groups by name while the header's search bar holds text.
  const shownFriends = native && searching ? friends.filter((x) => matchesName(displayName(x), query)) : friends;
  const showPhoneAi = !!phoneAi && !(native && searching && !matchesName(phoneAi.name, query));
  const shownGroups = native && searching ? groups.filter((g) => matchesName(chatName(g.id, contacts, groups), query)) : groups;
  const foundChats = searching ? rows.filter((r) => matchesName(r.name, query)) : [];
  type Result = { key: string; heading?: string; chat?: (typeof rows)[number]; message?: Message };
  const results: Result[] = [
    ...(foundChats.length ? [{ key: 'h-chats', heading: 'トーク' }] : []),
    ...foundChats.map((chat) => ({ key: `c-${chat.room}`, chat })),
    ...(found.length ? [{ key: 'h-messages', heading: 'メッセージ' }] : []),
    ...found.map((message) => ({ key: `m-${message.id}`, message })),
  ];

  // Desktop keys: Ctrl+K (Command+K on a Mac) puts the cursor in the search field; Alt+↑ and
  // Alt+↓ open the chat above or below the open one.
  const order = useRef<string[]>([]);
  order.current = rows.map((r) => r.room);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  useEffect(() => {
    if (!wide || typeof document === 'undefined') return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (tab === 'chats') searchField.current?.focus();
        else focusSearch();
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const list = order.current;
        if (!list.length) return;
        e.preventDefault();
        const at = selectedRef.current ? list.indexOf(selectedRef.current) : -1;
        const next = at < 0 ? (e.key === 'ArrowDown' ? 0 : list.length - 1) : at + (e.key === 'ArrowDown' ? 1 : -1);
        if (next < 0 || next >= list.length) return;
        openRoom(list[next]);
      }
    };
    // Capture: a text field stops its keys from bubbling up (react-native-web).
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [wide, tab]);
  useEffect(() => onFocusSearch(() => searchField.current?.focus()), []);

  return (
    <View style={s.fill} collapsable={false}>
      {wide ? (
        <View style={s.columnHead}>
          <ListSwitch
            value={tab}
            onChange={(t) => {
              setListTab(t);
              // Leaves the settings pages (they have no list of their own): the column's tab is the way back.
              if (pathname.startsWith('/settings') || pathname.startsWith('/app-settings') || pathname === '/call-network') router.navigate('/' as Href);
            }}
            ai={aiFeaturesShown}
          />
          <View style={s.columnButtons}>
            {tab === 'chats' && (
              <Link href="/group" asChild>
                <Pressable role="button" aria-label="グループを作る" style={s.headerButton}>
                  <MaterialIcons name="group-add" size={24} color={c.text} />
                </Pressable>
              </Link>
            )}
            {tab !== 'ai' && (
              <Link href="/add" asChild>
                <Pressable role="button" aria-label="友だち追加" style={s.headerButton}>
                  <MaterialIcons name="person-add" size={24} color={c.text} />
                </Pressable>
              </Link>
            )}
          </View>
        </View>
      ) : null}

      {tab === 'ai' ? (
        <AiHome othersAi />
      ) : tab === 'friends' ? (
        <ScrollView style={s.fill} contentContainerStyle={s.friendsList} keyboardShouldPersistTaps="handled" {...scrollInset}>
          <Pressable style={({ hovered }: PressState) => [s.friendRow, hovered && s.hovered]} role="button" onPress={() => router.navigate('/settings' as Href)}>
            <Avatar name={myName || '自分'} file={myAvatar} size={40} />
            <View style={s.friendBody}>
              <Text style={s.friendName} numberOfLines={1}>
                {myName || '自分'}
              </Text>
            </View>
          </Pressable>

          <Text style={s.sectionHeading}>{`友だち（${shownFriends.length + (showPhoneAi ? 1 : 0)}）`}</Text>
          {shownFriends.map((contact) => {
            const webMenu =
              Platform.OS === 'web'
                ? {
                    onContextMenu: (e: { preventDefault: () => void }) => {
                      e.preventDefault();
                      setFriendMenu(contact);
                    },
                  }
                : {};
            return (
              <Pressable
                key={contact.pubkey}
                style={({ hovered }: PressState) => [s.friendRow, hovered && s.hovered, wide && selected === contact.pubkey && s.selectedRow]}
                role="button"
                onPress={() => openChat(contact.pubkey)}
                onLongPress={() => setFriendMenu(contact)}
                {...webMenu}>
                <Avatar name={displayName(contact)} file={contact.avatar} size={40} />
                <View style={s.friendBody}>
                  <Text style={s.friendName} numberOfLines={1}>
                    {displayName(contact)}
                    {contact.model ? <Text style={s.friendModel}>  {contact.model}</Text> : null}
                  </Text>
                </View>
              </Pressable>
            );
          })}

          {showPhoneAi && phoneAi && (
            <Pressable
              style={({ hovered }: PressState) => [s.friendRow, hovered && s.hovered, wide && selected === PHONE_ROOM && s.selectedRow]}
              role="button"
              testID="phone-ai-row"
              onPress={() => openRoom(PHONE_ROOM)}>
              <Avatar name={phoneAi.name} size={40} />
              <View style={[s.friendBody, s.friendBodyRow]}>
                <Text style={s.friendName} numberOfLines={1}>
                  {phoneAi.name}
                </Text>
                <PhoneAiTag />
              </View>
            </Pressable>
          )}

          <View style={s.sectionHeaderRow}>
            <Text style={s.sectionHeadingInline}>{`グループ（${shownGroups.length}）`}</Text>
            <Link href="/group" asChild>
              <Pressable role="button" style={s.sectionAction}>
                <Text style={s.sectionActionText}>グループを作る</Text>
              </Pressable>
            </Link>
          </View>
          {shownGroups.map((g) => (
            <Pressable
              key={g.id}
              style={({ hovered }: PressState) => [s.friendRow, hovered && s.hovered, wide && selected === g.id && s.selectedRow]}
              role="button"
              onPress={() => openChat(g.id)}>
              <Avatar name="◎" file={g.avatar} size={40} />
              <View style={s.friendBody}>
                <Text style={s.friendName} numberOfLines={1}>
                  {chatName(g.id, contacts, groups)}
                </Text>
              </View>
            </Pressable>
          ))}
        </ScrollView>
      ) : (
        <>
          {!native && (
          <View style={s.searchBar}>
            <TextInput
              ref={searchField}
              style={s.search}
              value={query}
              onChangeText={setQuery}
              placeholder="検索"
              placeholderTextColor={c.muted}
              role="searchbox"
              returnKeyType="search"
            />
            {searching && (
              <Pressable role="button" aria-label="キャンセル" style={s.clear} onPress={() => setQuery('')}>
                <MaterialIcons name="close" size={24} color={c.muted} />
              </Pressable>
            )}
          </View>
          )}
          {searching ? (
            <FlatList
              data={results}
              keyExtractor={(r) => r.key}
              keyboardShouldPersistTaps="handled"
              {...scrollInset}
              ListEmptyComponent={<Text style={s.empty}>検索結果はありません</Text>}
              renderItem={({ item }) => {
                if (item.heading) return <Text style={s.heading}>{item.heading}</Text>;
                if (item.chat) {
                  const r = item.chat;
                  return (
                    <ChatRow
                      peer={r.room}
                      name={r.name}
                      model={r.model}
                      avatar={r.avatar}
                      last={r.last}
                      mark={r.group ? '◎' : undefined}
                      tag={r.room === PHONE_ROOM ? <PhoneAiTag testID="phone-ai-tag-row" /> : undefined}
                      onPress={() => openRoom(r.room)}
                      onLongPress={r.room === PHONE_ROOM ? undefined : () => setChatMenu(r.room)}
                    />
                  );
                }
                const m = item.message!;
                const e = excerpt(m.text, query);
                return (
                  <Pressable
                    style={s.result}
                    role="button"
                    onPress={() => openChat(m.peer, m.id)}>
                    <View style={s.resultTop}>
                      <Text style={s.resultName} numberOfLines={1}>
                        {chatName(m.peer, contacts, groups)}
                      </Text>
                      <Text style={s.resultTime}>{when(m.at)}</Text>
                    </View>
                    <Text style={s.resultText} numberOfLines={2}>
                      {e.head}
                      <Text style={s.hit}>{e.hit}</Text>
                      {e.tail}
                    </Text>
                  </Pressable>
                );
              }}
            />
          ) : (
            <FlatList
              data={rows}
              keyExtractor={(r) => r.room}
              {...scrollInset}
              ListHeaderComponent={
                <>
                  {aiFeaturesShown && aiWidenedAt > 0 && (
                    <Pressable style={s.strangers} onPress={() => router.push('/ai' as Href)} role="button" testID="ai-widened">
                      <Text style={s.strangersText}>ほかの端末でAIの権限が増えました。心当たりがなければ「AI」のタブで確認してください。</Text>
                      <MaterialIcons name="chevron-right" size={22} color={c.muted} />
                    </Pressable>
                  )}
                  {unknown.length > 0 ? (
                    <Pressable style={s.strangers} onPress={() => router.push('/strangers')} role="button">
                      <Text style={s.strangersText}>知らない人から</Text>
                      {unknownUnread > 0 ? <Badge count={unknownUnread} /> : <Text style={s.count}>{unknown.length}</Text>}
                    </Pressable>
                  ) : null}
                </>
              }
              renderItem={({ item }) => (
                <ChatRow
                  peer={item.room}
                  name={item.name}
                  model={item.model}
                  avatar={item.avatar}
                  last={item.last}
                  mark={item.group ? '◎' : undefined}
                  tag={item.room === PHONE_ROOM ? <PhoneAiTag testID="phone-ai-tag-row" /> : undefined}
                  onPress={() => openRoom(item.room)}
                  unread={unread[item.room]}
                  selected={wide && selected === item.room}
                  inset={wide}
                  onLongPress={item.room === PHONE_ROOM ? undefined : () => setChatMenu(item.room)}
                />
              )}
            />
          )}
        </>
      )}

      {friendMenu && (
        <MenuSheet
          title={displayName(friendMenu)}
          onClose={() => setFriendMenu(null)}
          items={[
            {
              label: 'トーク',
              onPress: () => {
                const peer = friendMenu.pubkey;
                setFriendMenu(null);
                openChat(peer);
              },
            },
            {
              label: '音声通話',
              onPress: () => {
                const peer = friendMenu.pubkey;
                setFriendMenu(null);
                startCall(peer, false);
              },
            },
            {
              label: 'ブロック',
              danger: true,
              onPress: () => {
                const contact = friendMenu;
                setFriendMenu(null);
                setConfirmFriend({ kind: 'block', contact });
              },
            },
            {
              label: '削除',
              danger: true,
              onPress: () => {
                const contact = friendMenu;
                setFriendMenu(null);
                setConfirmFriend({ kind: 'delete', contact });
              },
            },
            {
              label: '閉じる',
              onPress: () => setFriendMenu(null),
            },
          ]}
        />
      )}

      {confirmFriend?.kind === 'delete' && (
        <Dialog
          title={`${displayName(confirmFriend.contact)}を友だちから削除しますか？`}
          onClose={() => setConfirmFriend(null)}
          buttons={[
            {
              label: 'キャンセル',
              variant: 'outlined',
              onPress: () => setConfirmFriend(null),
            },
            {
              label: '削除',
              variant: 'danger',
              onPress: () => {
                removeContact(confirmFriend.contact.pubkey);
                setConfirmFriend(null);
              },
            },
          ]}
        />
      )}

      {confirmFriend?.kind === 'block' && (
        <Dialog
          title={`${displayName(confirmFriend.contact)}をブロックしますか？`}
          text="ブロックした相手とはメッセージのやり取りができなくなります。ブロックしたことは相手に知らされません。"
          onClose={() => setConfirmFriend(null)}
          buttons={[
            {
              label: 'キャンセル',
              variant: 'outlined',
              onPress: () => setConfirmFriend(null),
            },
            {
              label: 'ブロック',
              variant: 'danger',
              onPress: () => {
                block(confirmFriend.contact.pubkey);
                setConfirmFriend(null);
              },
            },
          ]}
        />
      )}

      {chatMenu && (
        <MenuSheet
          title={chatName(chatMenu, contacts, groups)}
          onClose={() => setChatMenu(null)}
          items={[
            {
              label: '削除',
              danger: true,
              onPress: () => {
                const room = chatMenu;
                setChatMenu(null);
                setConfirmChat(room);
              },
            },
            {
              label: '閉じる',
              onPress: () => setChatMenu(null),
            },
          ]}
        />
      )}

      {confirmChat && (
        <Dialog
          text={`${chatName(confirmChat, contacts, groups)}${isGroup(confirmChat) ? 'の' : 'との'}トークをこの端末から削除しますか？相手の端末からは消えません。`}
          onClose={() => setConfirmChat(null)}
          buttons={[
            {
              label: 'キャンセル',
              variant: 'outlined',
              onPress: () => setConfirmChat(null),
            },
            {
              label: '削除',
              variant: 'danger',
              onPress: () => {
                if (isFeedback(confirmChat)) closeFeedback();
                deleteChat(confirmChat);
                setConfirmChat(null);
              },
            },
          ]}
        />
      )}
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    fill: { flex: 1, backgroundColor: c.background },
    columnHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingLeft: 16, paddingRight: 8, paddingTop: 10, paddingBottom: 6 },
    columnButtons: { flexDirection: 'row', alignItems: 'center' },
    headerButton: { minHeight: 44, minWidth: 44, paddingHorizontal: 8, paddingVertical: 4, alignItems: 'center', justifyContent: 'center' },
    friendsList: { paddingBottom: 32 },
    hovered: { backgroundColor: c.hover },
    selectedRow: { backgroundColor: c.selected },
    sectionHeading: {
      fontSize: 13,
      fontWeight: '600',
      color: c.muted,
      paddingHorizontal: 16,
      paddingTop: 14,
      paddingBottom: 6,
    },
    sectionHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingLeft: 16,
      paddingRight: 8,
      paddingTop: 6,
    },
    sectionHeadingInline: {
      fontSize: 13,
      fontWeight: '600',
      color: c.muted,
    },
    sectionAction: {
      minHeight: 44,
      minWidth: 44,
      paddingHorizontal: 8,
      paddingVertical: 6,
      alignItems: 'center',
      justifyContent: 'center',
    },
    sectionActionText: {
      fontSize: 13,
      fontWeight: '600',
      color: c.accent,
    },
    friendRow: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 56,
      paddingHorizontal: 16,
      paddingVertical: 10,
      gap: 12,
    },
    friendBody: {
      flex: 1,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.line,
      paddingVertical: 6,
    },
    friendBodyRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    friendName: { fontSize: 16, fontWeight: '600', color: c.text },
    friendModel: { fontSize: 13, fontWeight: '400', color: c.muted },
    strangers: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      minHeight: 44,
      marginHorizontal: 16,
      marginTop: 8,
      marginBottom: 4,
      paddingHorizontal: 16,
      paddingVertical: 12,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: c.line,
      backgroundColor: c.surface,
    },
    strangersText: { fontSize: 15, color: c.text },
    searchBar: { flexDirection: 'row', alignItems: 'center', marginHorizontal: 16, marginTop: 4, marginBottom: 4 },
    search: {
      flex: 1,
      minHeight: 44,
      borderRadius: 10,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.line,
      paddingHorizontal: 12,
      paddingVertical: 8,
      fontSize: 15,
      color: c.text,
    },
    clear: { minHeight: 44, minWidth: 44, paddingHorizontal: 10, paddingVertical: 6, alignItems: 'center', justifyContent: 'center' },
    empty: { textAlign: 'center', color: c.muted, fontSize: 15, marginTop: 32 },
    heading: { fontSize: 13, color: c.muted, fontWeight: '600', paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 },
    result: { minHeight: 44, paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line },
    resultTop: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
    resultName: { flex: 1, fontSize: 15, fontWeight: '600', color: c.text },
    resultTime: { fontSize: 13, color: c.muted },
    resultText: { fontSize: 14, color: c.muted, marginTop: 2 },
    hit: { color: c.accent, fontWeight: '600' },
    count: { fontSize: 15, color: c.accent, fontWeight: '600' },
  });
