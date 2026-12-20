import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useEffect, useRef, type ReactNode } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { AppAccounts } from '@/components/app-accounts';
import { LegalSection, ThemeSection } from '@/components/app-settings';
import { AiHome } from '@/components/ai-home';
import { NotificationsSection } from '@/components/notifications-section';
import { PageStack } from '@/components/page-stack';
import { PAGES } from '@/components/page-registry';
import { LinkRow, SettingsPage, SettingsSection } from '@/components/settings-ui';
import { Palette, usePalette } from '@/constants/theme';
import { useCallNetwork } from '@/lib/call-network';
import { desktopBridge } from '@/lib/desktop-bridge';
import { FEEDBACK_PUBKEY, openFeedback } from '@/lib/feedback';
import { aiFeaturesShown } from '@/lib/features';
import { openChat, type PressState } from '@/lib/layout';
import { useGo } from '@/lib/page-nav';
import { closeSettingsWindow, isAppItem, openSettingsWindow, useSettingsWindow, type SettingsItem } from '@/lib/settings-window';
import { shortId, useTegami } from '@/lib/tegami';

type Entry = { item: SettingsItem | 'feedback'; label: string; icon: keyof typeof MaterialIcons.glyphMap };

const APP_ENTRIES: Entry[] = [
  { item: 'accounts', label: 'アカウント', icon: 'person-outline' },
  { item: 'desktop-ai', label: 'このパソコンの友だちAI', icon: 'computer' },
  { item: 'color', label: '画面の色', icon: 'dark-mode' },
  { item: 'legal', label: '利用規約とポリシー', icon: 'description' },
];
const ACCOUNT_ENTRIES: Entry[] = [
  { item: 'profile', label: 'プロフィール', icon: 'account-circle' },
  { item: 'notifications', label: '通知', icon: 'notifications-none' },
  { item: 'privacy', label: 'プライバシーとブロック', icon: 'shield' },
  { item: 'talk', label: 'トーク', icon: 'chat-bubble-outline' },
  { item: 'ai', label: '友だちAI', icon: 'smart-toy' },
  { item: 'keys', label: 'ほかの端末と鍵', icon: 'devices' },
  { item: 'feedback', label: '意見を送る', icon: 'mail-outline' },
];

/** A screen of the registry as the root of an item. */
function pageRoot(path: string): ReactNode {
  const Page = PAGES[path].component;
  return <Page />;
}

/** The devices, the key and the call relay of the account: the rows open the account's deeper screens. */
function KeysRoot() {
  const go = useGo();
  const callNet = useCallNetwork();
  return (
    <SettingsPage>
      <SettingsSection>
        <LinkRow icon="devices" label="ほかの端末で使う" onPress={() => go('/settings/devices')} />
        <LinkRow icon="key" label="ログイン中の端末と復旧" onPress={() => go('/settings/account')} />
        <LinkRow icon="vpn-key" label="秘密鍵を書き出す" onPress={() => go('/settings/export-key')} />
        {Platform.OS === 'web' && (
          <LinkRow icon="call" label="通話の中継" value={(callNet.own ? '自分のサーバー' : 'Tegamiのサーバー') + (callNet.relayOnly ? '、常に中継' : '')} onPress={() => go('/call-network')} />
        )}
      </SettingsSection>
    </SettingsPage>
  );
}

/** The friend AI screen of the desktop app (a view of its own) is held in this place: the page tells the app where it is. */
function DesktopAiSlot() {
  const ref = useRef<View>(null);
  useEffect(() => {
    const place = desktopBridge()?.placeAi;
    const el = ref.current as unknown as HTMLElement | null;
    if (typeof place !== 'function' || !el?.getBoundingClientRect) return;
    let last = '';
    const send = () => {
      const r = el.getBoundingClientRect();
      const rect = { x: r.left, y: r.top, width: r.width, height: r.height };
      const key = JSON.stringify(rect);
      if (key === last) return;
      last = key;
      place(rect);
    };
    send();
    const watcher = typeof ResizeObserver === 'function' ? new ResizeObserver(send) : null;
    watcher?.observe(el);
    window.addEventListener('resize', send);
    return () => {
      watcher?.disconnect();
      window.removeEventListener('resize', send);
      place(null);
    };
  }, []);
  return <View ref={ref} style={{ flex: 1 }} testID="desktop-ai-slot" />;
}

function rootOf(item: SettingsItem, locked: boolean, adding?: 'starting' | 'registering'): ReactNode {
  switch (item) {
    case 'accounts':
      return <AppAccounts locked={locked} adding={adding} />;
    case 'desktop-ai':
      return <DesktopAiSlot />;
    case 'color':
      return (
        <SettingsPage>
          <ThemeSection />
        </SettingsPage>
      );
    case 'legal':
      return (
        <SettingsPage>
          <LegalSection />
        </SettingsPage>
      );
    case 'profile':
      return pageRoot('/settings/profile');
    case 'notifications':
      return (
        <SettingsPage>
          <NotificationsSection />
        </SettingsPage>
      );
    case 'privacy':
      return pageRoot('/settings/privacy');
    case 'talk':
      return pageRoot('/settings/talk');
    case 'ai':
      return <AiHome othersAi />;
    case 'keys':
      return <KeysRoot />;
  }
}

/**
 * The settings of the desktop layout: they take the whole screen right of the rail (the list and the chat stay mounted
 * under it), with a bar at the top that says what is open (「設定」 for the app's settings, 「(名前)の設定」 for an account's) and
 * a close mark, the items down the left and the item's screens on the right. Esc and the close mark shut it, and so does a click on an account of the rail.
 * `locked`: the account is not open (a lock screen, the first screen), so only what belongs to the app is shown.
 */
export function SettingsScreen({ locked = false, adding }: { locked?: boolean; adding?: 'starting' | 'registering' }) {
  const c = usePalette();
  const s = styles(c);
  const state = useSettingsWindow();
  const { myName, me, recoveryBehind } = useTegami();
  const onDesktop = typeof desktopBridge()?.placeAi === 'function';
  const app = isAppItem(state.item) || locked;
  const entries = (app ? APP_ENTRIES : ACCOUNT_ENTRIES).filter(
    (e) => (e.item !== 'desktop-ai' || onDesktop) && (e.item !== 'ai' || aiFeaturesShown),
  );
  const shown = entries.find((e) => e.item === state.item) ?? entries[0];
  const title = app ? '設定' : `${myName || (me ? shortId(me) : '')}の設定`;

  useEffect(() => {
    if (!state.open || typeof document === 'undefined') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      closeSettingsWindow();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [state.open]);
  // Settings left open by the screen that is gone (another account, the lock) go with it.
  useEffect(() => closeSettingsWindow, []);

  if (!state.open) return null;
  return (
    <View style={s.screen} role="region" aria-label="設定">
      <View style={s.bar} role="banner">
        <Text style={s.barTitle} numberOfLines={1} role="heading">
          {title}
        </Text>
        <Pressable role="button" aria-label="設定を閉じる" style={({ hovered }: PressState) => [s.close, hovered && s.hover]} onPress={closeSettingsWindow}>
          <MaterialIcons name="close" size={24} color={c.text} />
        </Pressable>
      </View>
      <View style={s.body}>
        <View style={s.items} role="navigation">
          {entries.map((e) => {
            const on = e.item === shown.item;
            return (
              <Pressable
                key={e.item}
                role="button"
                aria-label={e.label}
                aria-current={on ? 'page' : undefined}
                onPress={() => {
                  if (e.item === 'feedback') {
                    openFeedback();
                    closeSettingsWindow();
                    openChat(FEEDBACK_PUBKEY);
                  } else openSettingsWindow(e.item);
                }}
                style={({ hovered }: PressState) => [s.item, hovered && s.hover, on && s.on]}>
                <MaterialIcons name={e.icon} size={22} color={on ? c.accent : c.muted} />
                <Text style={[s.itemText, on && s.itemTextOn]} numberOfLines={1}>
                  {e.label}
                </Text>
              </Pressable>
            );
          })}
          {!app && recoveryBehind ? <Text style={s.warning}>友だちや設定の最新の変更を、まだ復旧用に保存できていません。通信を確認してください。</Text> : null}
        </View>
        <View style={s.content}>
          {shown.item === 'desktop-ai' ? (
            <DesktopAiSlot />
          ) : (
            <PageStack
              key={`${shown.item}-${typeof state.to === 'string' ? state.to : (state.to?.pathname ?? '')}`}
              root={rootOf(shown.item as SettingsItem, locked, adding)}
              first={state.to}
              onLeave={closeSettingsWindow}
              header={({ depth, title: pageTitle, back }) =>
                depth > 0 ? (
                  <View style={s.head}>
                    <Pressable role="button" aria-label="戻る" style={s.headButton} onPress={back}>
                      <MaterialIcons name="arrow-back" size={24} color={c.text} />
                    </Pressable>
                    <Text style={s.title} numberOfLines={1} role="heading">
                      {pageTitle}
                    </Text>
                  </View>
                ) : null
              }
            />
          )}
        </View>
      </View>
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    // Over the list and the chat (right of the rail), which stay mounted under it.
    screen: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 72, zIndex: 50, backgroundColor: c.background },
    bar: { minHeight: 56, flexDirection: 'row', alignItems: 'center', paddingLeft: 20, paddingRight: 8, backgroundColor: c.rail, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line },
    barTitle: { flex: 1, fontSize: 18, fontWeight: '700', color: c.text },
    close: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
    body: { flex: 1, minHeight: 0, flexDirection: 'row' },
    items: { width: 260, padding: 12, gap: 2, backgroundColor: c.background, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: c.line },
    item: { minHeight: 44, borderRadius: 10, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 12 },
    hover: { backgroundColor: c.hover },
    on: { backgroundColor: c.selected },
    itemText: { flex: 1, fontSize: 15, color: c.text },
    warning: { marginTop: 12, paddingHorizontal: 12, fontSize: 13, lineHeight: 20, color: c.muted },
    itemTextOn: { fontWeight: '600' },
    content: { flex: 1, minWidth: 0, backgroundColor: c.background },
    head: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 56, paddingHorizontal: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line },
    headButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    title: { flex: 1, fontSize: 16, fontWeight: '600', color: c.text },
  });
