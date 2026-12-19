import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useEffect, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { LegalSection, ThemeSection } from '@/components/app-settings';
import { AiHome, DesktopAiRow } from '@/components/ai-home';
import { NotificationsSection } from '@/components/notifications-section';
import { PageStack } from '@/components/page-stack';
import { SettingsPage, SettingsSection } from '@/components/settings-ui';
import { Palette, usePalette } from '@/constants/theme';
import { SettingsList } from '@/app/(tabs)/(settings)/settings';
import { desktopBridge } from '@/lib/desktop-bridge';
import { aiFeaturesShown } from '@/lib/features';
import { closeSettingsWindow, openSettingsWindow, useSettingsWindow, type SettingsItem } from '@/lib/settings-window';
import type { PressState } from '@/lib/layout';

const ITEMS: { item: SettingsItem; label: string; icon: keyof typeof MaterialIcons.glyphMap; account: boolean }[] = [
  { item: 'account', label: 'アカウント', icon: 'person-outline', account: true },
  { item: 'notifications', label: '通知', icon: 'notifications-none', account: true },
  { item: 'ai', label: '友だちAI', icon: 'smart-toy', account: true },
  { item: 'color', label: '画面の色', icon: 'dark-mode', account: false },
  { item: 'legal', label: '利用規約とポリシー', icon: 'description', account: false },
];

function rootOf(item: SettingsItem, locked: boolean): ReactNode {
  switch (item) {
    case 'account':
      return <SettingsList />;
    case 'notifications':
      return (
        <SettingsPage>
          <NotificationsSection />
        </SettingsPage>
      );
    case 'ai':
      // Locked: only the desktop app's own screen, which reads nothing of the account.
      return locked ? (
        <SettingsPage>
          <SettingsSection>
            <DesktopAiRow />
          </SettingsSection>
        </SettingsPage>
      ) : (
        <AiHome othersAi />
      );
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
  }
}

/**
 * The settings of the desktop layout: one window over the whole screen (the list and the chat behind it stay as they
 * are), the items down its left and the item's screens on its right. `locked`: the account is not open (a lock screen, the
 * first screen), so only what belongs to the app is shown. Esc and the close mark shut it.
 */
export function SettingsWindow({ locked = false }: { locked?: boolean }) {
  const c = usePalette();
  const s = styles(c);
  const state = useSettingsWindow();
  const onDesktop = typeof desktopBridge()?.openAi === 'function';
  const items = ITEMS.filter((i) => (!i.account || !locked || (i.item === 'ai' && onDesktop)) && (i.item !== 'ai' || aiFeaturesShown));
  const shown = items.find((i) => i.item === state.item) ?? items[0];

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
  // A window left open by the screen that is gone (another account, the lock) goes with it.
  useEffect(() => closeSettingsWindow, []);

  if (!state.open) return null;
  return (
    <View style={s.scrim}>
      <Pressable style={StyleSheet.absoluteFill} aria-hidden onPress={closeSettingsWindow} />
      <View style={s.window} role="dialog" aria-modal aria-label="設定">
        <View style={s.items} role="navigation">
          {items.map((i) => {
            const on = i.item === shown.item;
            return (
              <Pressable
                key={i.item}
                role="button"
                aria-label={i.label}
                aria-current={on ? 'page' : undefined}
                onPress={() => openSettingsWindow(i.item)}
                style={({ hovered }: PressState) => [s.item, hovered && s.hover, on && s.on]}>
                <MaterialIcons name={i.icon} size={22} color={on ? c.accent : c.muted} />
                <Text style={[s.itemText, on && s.itemTextOn]} numberOfLines={1}>
                  {i.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <View style={s.content}>
          <PageStack
            key={`${shown.item}-${typeof state.to === 'string' ? state.to : (state.to?.pathname ?? '')}`}
            root={rootOf(shown.item, locked)}
            first={state.to}
            onLeave={closeSettingsWindow}
            header={({ depth, title, back }) => (
              <View style={s.head}>
                {depth > 0 && (
                  <Pressable role="button" aria-label="戻る" style={s.headButton} onPress={back}>
                    <MaterialIcons name="arrow-back" size={24} color={c.text} />
                  </Pressable>
                )}
                <Text style={[s.title, depth === 0 && s.titleRoot]} numberOfLines={1} role="heading">
                  {depth > 0 ? title : shown.label}
                </Text>
                <Pressable role="button" aria-label="閉じる" style={s.headButton} onPress={closeSettingsWindow}>
                  <MaterialIcons name="close" size={24} color={c.text} />
                </Pressable>
              </View>
            )}
          />
        </View>
      </View>
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    scrim: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 100, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.45)', padding: 24 },
    window: {
      flexDirection: 'row',
      width: '100%',
      maxWidth: 960,
      height: '100%',
      maxHeight: 680,
      borderRadius: 16,
      overflow: 'hidden',
      backgroundColor: c.background,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.line,
    },
    items: { width: 232, padding: 12, gap: 2, backgroundColor: c.rail, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: c.line },
    item: { minHeight: 44, borderRadius: 10, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 12 },
    hover: { backgroundColor: c.hover },
    on: { backgroundColor: c.selected },
    itemText: { flex: 1, fontSize: 15, color: c.text },
    itemTextOn: { fontWeight: '600' },
    content: { flex: 1, minWidth: 0, backgroundColor: c.background },
    head: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 56, paddingHorizontal: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line },
    headButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    title: { flex: 1, fontSize: 16, fontWeight: '600', color: c.text },
    titleRoot: { paddingLeft: 8 },
  });
