import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { router, usePathname, type Href } from 'expo-router';
import { useState, type ComponentProps, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { accountName, goToAccount, startAddingAccount } from '@/components/account-list';
import { AppSettingsSections } from '@/components/app-settings';
import { Avatar } from '@/components/avatar';
import { ChatList } from '@/components/chat-list';
import { Palette, usePalette } from '@/constants/theme';
import { accounts, cancelAdd, readyAccounts, removeAccountHere, useAccounts, useNewMarks, type AccountEntry } from '@/lib/accounts';
import { desktopBridge, useDesktopAiShown, useDesktopAiWarning, useDesktopLocked, useDesktopUnread } from '@/lib/desktop-bridge';
import { setListTab, type PressState } from '@/lib/layout';
import { takeRestoredKeys } from '@/lib/recovery';
import { useTegami } from '@/lib/tegami';
import { SettingsPage } from '@/components/settings-ui';

/** Width of the rail. The desktop app places the friend AI screen right of it (desktop/main.js RAIL_WIDTH: keep both the same). */
export const RAIL_WIDTH = 72;

/** Width of the chat list column (Telegram 260 to 540, Signal 280 to 380). */
const LIST_WIDTH = 340;

/**
 * The desktop layout (a wide browser window): a rail on the far left (one button per account, 「＋」 to add one,
 * アプリの設定), the list column (the chats, the friends or the friend AIs, switched at its top) beside it, and the
 * screen that is open (a chat, settings, adding a friend) taking the rest.
 */
export function DesktopShell({ children }: { children: ReactNode }) {
  const c = usePalette();
  const s = styles(c);
  return (
    <View style={s.row}>
      <Rail />
      <View style={s.list} role="navigation">
        <ChatList wide />
      </View>
      <View style={s.main} role="main">
        {children}
      </View>
    </View>
  );
}

/** The rail beside the first screen while an account is being added, so the person can go back to another account. */
export function AddingShell({ children, registering = false }: { children: ReactNode; registering?: boolean }) {
  const c = usePalette();
  const s = styles(c);
  return (
    <View style={s.row}>
      <Rail adding={registering ? 'registering' : 'starting'} />
      <View style={s.main} role="main">
        {children}
      </View>
    </View>
  );
}

/**
 * The rail beside the lock screen of the open account (a wide screen): the other accounts are one click away,
 * and アプリの設定 opens beside the rail with no account key (nothing of the account is read there).
 * The open account's button comes back to the lock screen.
 */
export function LockedShell({ children, first = false }: { children: ReactNode; first?: boolean }) {
  const c = usePalette();
  const s = styles(c);
  const [view, setView] = useState<'lock' | 'settings'>('lock');
  return (
    <View style={s.row}>
      <Rail locked={{ view, show: setView, first }} />
      <View style={s.main} role="main">
        {view === 'settings' ? (
          <SettingsPage>
            <AppSettingsSections locked />
          </SettingsPage>
        ) : (
          children
        )}
      </View>
    </View>
  );
}

/** `adding`: an account is being added, on its first screen ('starting') or at the check that registers its new key ('registering'). */
function Rail({ adding: addingMode, locked }: { adding?: 'starting' | 'registering'; locked?: { view: 'lock' | 'settings'; show: (v: 'lock' | 'settings') => void; first?: boolean } }) {
  const c = usePalette();
  const s = styles(c);
  const { myAvatar, unread } = useTegami();
  const path = usePathname();
  const index = useAccounts();
  const marks = useNewMarks();
  const desktopUnread = useDesktopUnread();
  const desktopLocked = useDesktopLocked();
  const aiTrouble = useDesktopAiWarning();
  const aiShown = useDesktopAiShown();
  const openAi = desktopBridge()?.openAi;
  const unreadAll = Object.values(unread).reduce((n, x) => n + x, 0);
  const inAppSettings = locked ? locked.view === 'settings' : path.startsWith('/app-settings');
  // An account is being added: its first screen shows beside the rail.
  const addingNow = !!addingMode;

  // The open account shows its own messages; the others show what was told since they were last open
  // (the desktop app counts per account itself, and says so when it can).
  const countOf = (a: AccountEntry) =>
    a.id === index.current ? unreadAll : desktopUnread ? (desktopUnread[a.id] ?? 0) : a.pubkey ? (marks[a.pubkey] ?? 0) : 0;
  // Beside a lock screen or the first screen: shows this view (closing the friend AIs) on the lock screen or アプリの設定.
  const showHere = (v: 'lock' | 'settings') => {
    if (aiShown) desktopBridge()?.showAccount?.(index.current);
    locked?.show(v);
  };
  const open = async (a: AccountEntry) => {
    if (addingMode === 'starting') {
      // Leaves the account being added (the desktop app closes its view) for this one.
      takeRestoredKeys();
      cancelAdd(a.id);
      return;
    }
    if (addingMode === 'registering') {
      // The new key is not registered yet and has nothing in it: it goes, and the account clicked opens.
      await removeAccountHere(index.current);
      if (accounts().current !== a.id) {
        const show = desktopBridge()?.showAccount;
        if (typeof show === 'function') show(a.id);
        else goToAccount(a.id);
      }
      return;
    }
    if (aiShown) {
      // The friend AI screen shows beside the rail: any account's button closes it and shows that account.
      const show = desktopBridge()?.showAccount;
      if (typeof show === 'function') show(a.id);
      return;
    }
    if (a.id === index.current && locked) {
      locked.show('lock');
      return;
    }
    if (a.id === index.current) {
      // The open account's button opens that account's settings.
      router.navigate('/settings' as Href);
      return;
    }
    const show = desktopBridge()?.showAccount;
    if (typeof show === 'function') show(a.id);
    else goToAccount(a.id);
  };

  return (
    <View style={s.rail}>
      {readyAccounts(index).filter((a) => !addingMode || a.id !== index.current).map((a) => {
        const current = !addingNow && a.id === index.current && (!locked || locked.view === 'lock');
        const isOpen = !addingNow && a.id === index.current;
        const name = accountName(a);
        const count = countOf(a);
        const lockedMark = !!desktopLocked?.[a.id]; // only the desktop app tells; a browser has one account open at a time
        return (
          <Pressable
            key={a.id}
            role="button"
            aria-label={lockedMark ? `${name} ロック中` : name}
            aria-current={current ? 'true' : undefined}
            // The browser's tooltip: accounts with the same first letter are told apart by their name.
            ref={(el: unknown) => (el as HTMLElement | null)?.setAttribute?.('title', name)}
            onPress={() => void open(a)}
            style={({ hovered }: PressState) => [s.account, hovered && s.railHover, current && s.railOn]}>
            <Avatar name={name} file={isOpen && !locked ? myAvatar : undefined} size={40} />
            {lockedMark && (
              <View style={s.lock}>
                <MaterialIcons name="lock" size={11} color={c.background} />
              </View>
            )}
            {count > 0 && (
              <View style={[s.badge, s.count]} aria-label={current ? `未読の合計 ${count}件` : `未読 ${count}件`}>
                <Text style={s.countText}>{count > 99 ? '99+' : count}</Text>
              </View>
            )}
          </Pressable>
        );
      })}
      {locked?.first ? (
        // No account on this device: the button comes back to the first screen (from the friend AIs or アプリの設定).
        <RailButton icon="add" label="アカウントを作成" on={locked.view === 'lock' && !aiShown} onPress={() => showHere('lock')} />
      ) : (
        <RailButton icon="add" label="アカウントを追加" on={addingNow} onPress={addingNow ? () => {} : startAddingAccount} />
      )}
      <View style={s.grow} />
      {typeof openAi === 'function' && <RailButton icon="smart-toy" label="このパソコンの友だちAI" on={aiShown} warning={aiTrouble} onPress={aiShown ? () => {} : () => openAi('home')} />}
      <RailButton icon="settings" label="アプリの設定" on={inAppSettings} onPress={locked ? () => showHere('settings') : () => router.push('/app-settings' as Href)} />
    </View>
  );
}

function RailButton({
  icon,
  label,
  on,
  count = 0,
  warning = false,
  onPress,
}: {
  icon: ComponentProps<typeof MaterialIcons>['name'];
  label: string;
  on: boolean;
  count?: number;
  warning?: boolean;
  onPress: () => void;
}) {
  const c = usePalette();
  const s = styles(c);
  return (
    <Pressable
      role="button"
      aria-label={label}
      aria-current={on ? 'page' : undefined}
      onPress={onPress}
      style={({ hovered }: PressState) => [s.railButton, hovered && s.railHover, on && s.railOn]}>
      <MaterialIcons name={icon} size={24} color={on ? c.accent : c.muted} />
      {count > 0 && (
        <View style={[s.badge, s.count]} aria-label={`未読の合計 ${count}件`}>
          <Text style={s.countText}>{count > 99 ? '99+' : count}</Text>
        </View>
      )}
      {warning && <View style={s.warn} aria-label="問題があります" />}
    </Pressable>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    row: { flex: 1, flexDirection: 'row', backgroundColor: c.background },
    rail: {
      width: RAIL_WIDTH,
      alignItems: 'center',
      paddingVertical: 12,
      gap: 4,
      backgroundColor: c.rail,
      borderRightWidth: StyleSheet.hairlineWidth,
      borderRightColor: c.line,
    },
    account: { width: 52, height: 52, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
    railButton: { width: 48, height: 48, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
    railHover: { backgroundColor: c.hover },
    railOn: { backgroundColor: c.selected },
    badge: { position: 'absolute', top: 2, right: 0 },
    count: { minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 6, backgroundColor: c.accent, alignItems: 'center', justifyContent: 'center' },
    countText: { fontSize: 12, lineHeight: 16, color: c.onAccent, fontWeight: '700' },
    lock: { position: 'absolute', bottom: 2, right: 2, width: 18, height: 18, borderRadius: 9, backgroundColor: c.text, alignItems: 'center', justifyContent: 'center' },
    warn: { position: 'absolute', top: 8, right: 8, width: 10, height: 10, borderRadius: 5, backgroundColor: c.danger },
    grow: { flex: 1 },
    list: { width: LIST_WIDTH, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: c.line, backgroundColor: c.background },
    main: { flex: 1, minWidth: 0 },
  });
