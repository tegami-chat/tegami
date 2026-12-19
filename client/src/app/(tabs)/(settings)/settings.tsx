import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { Avatar } from '@/components/avatar';
import { AppSettingsSections } from '@/components/app-settings';
import { NotificationsSection } from '@/components/notifications-section';
import { CustomRow, LinkRow, SettingsPage, SettingsSection, settingsStyles } from '@/components/settings-ui';
import { Palette, usePalette } from '@/constants/theme';
import { useCallNetwork } from '@/lib/call-network';
import { FEEDBACK_PUBKEY, openFeedback } from '@/lib/feedback';
import { openChat, useWide } from '@/lib/layout';
import { useGo, useInPageStack } from '@/lib/page-nav';
import { closeSettingsWindow } from '@/lib/settings-window';
import { shortId, useTegami } from '@/lib/tegami';

/**
 * The top of the settings: one row per area. A row opens the area's own page, or is the switch
 * itself when the area has only one. Nothing is more than one page below this list (the AI and
 * call pages have their own pages below them, as before).
 */
export default function Settings() {
  return <SettingsList />;
}

/** In the settings window of the desktop layout the account item shows it; the notifications and the app's settings are items of their own there. */
export function SettingsList() {
  const inWindow = useInPageStack();
  const c = usePalette();
  const s = { ...settingsStyles(c), ...styles(c) };
  const { myName, myAvatar, me, protectedByPasskey, passkeyStore, recoveryBehind } = useTegami();
  const callNet = useCallNetwork();
  // A wide screen has the app's settings on the rail's gear; the phone's one list has both.
  const wide = useWide();

  const go = useGo();
  function feedback() {
    openFeedback();
    // The window closes (the chat opens behind it).
    if (inWindow) {
      closeSettingsWindow();
      openChat(FEEDBACK_PUBKEY);
    } else go(`/chat/${FEEDBACK_PUBKEY}`);
  }

  const onPhone = Platform.OS === 'ios';
  return (
    <SettingsPage>
      <SettingsSection footer={recoveryBehind && '友だちや設定の最新の変更を、まだ復旧用に保存できていません。通信を確認してください。'}>
        <CustomRow>
          <Pressable style={[s.card, s.profile, onPhone && s.profileInList]} onPress={() => go('/settings/profile')} role="button" aria-label="プロフィール">
            <Avatar name={myName} file={myAvatar} size={56} />
            <View style={{ flex: 1 }}>
              <Text style={s.name} numberOfLines={1}>
                {myName || (me ? shortId(me) : '')}
              </Text>
              <Text style={s.note}>名前とアイコン</Text>
            </View>
            <MaterialIcons name="chevron-right" size={22} color={c.muted} />
          </Pressable>
        </CustomRow>
      </SettingsSection>

      <SettingsSection>
        <LinkRow icon="key" symbol="person.crop.circle" label="アカウント" value={protectedByPasskey ? (passkeyStore ?? 'パスキー') : Platform.OS === 'web' ? 'このブラウザ' : 'この端末'} onPress={() => go('/settings/account')} />
        <LinkRow icon="devices" symbol="laptopcomputer.and.iphone" label="ほかの端末で使う" onPress={() => go('/settings/devices')} />
      </SettingsSection>

      {!inWindow && <NotificationsSection />}

      <SettingsSection>
        <LinkRow icon="chat-bubble-outline" symbol="bubble.left" label="トーク" onPress={() => go('/settings/talk')} />
        <LinkRow icon="shield" symbol="hand.raised" label="プライバシー" onPress={() => go('/settings/privacy')} />
        {Platform.OS === 'web' && (
          <LinkRow icon="call" symbol="phone" label="通話の中継" value={(callNet.own ? '自分のサーバー' : 'Tegamiのサーバー') + (callNet.relayOnly ? '、常に中継' : '')} onPress={() => go('/call-network')} />
        )}
      </SettingsSection>

      <SettingsSection>
        <LinkRow icon="mail-outline" symbol="envelope" label="意見を送る" onPress={feedback} />
      </SettingsSection>

      {!inWindow && !wide && <AppSettingsSections />}
    </SettingsPage>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    profile: { flexDirection: 'row', alignItems: 'center', gap: 14 },
    // In the iPhone's list the row is the card.
    profileInList: { backgroundColor: 'transparent', borderWidth: 0, paddingHorizontal: 0, paddingVertical: 0 },
    name: { fontSize: 18, color: c.text, fontWeight: '600' },
  });
