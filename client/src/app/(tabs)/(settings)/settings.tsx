import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { router, type Href } from 'expo-router';
import { useState } from 'react';
import { Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { Avatar } from '@/components/avatar';
import { CustomRow, LinkRow, SettingsPage, SettingsSection, SwitchRow, ThemeRow, ValueRow, settingsStyles } from '@/components/settings-ui';
import { Palette, usePalette } from '@/constants/theme';
import { AI_LEVEL_SHORT, effectiveLevel, useAiPermissions } from '@/lib/ai-permissions';
import { useCallNetwork } from '@/lib/call-network';
import { FEEDBACK_PUBKEY, openFeedback } from '@/lib/feedback';
import { pushState, type PushState } from '@/lib/push';
import { aiFeaturesShown } from '@/lib/features';
import { shortId, useTegami } from '@/lib/tegami';

const STATS_URL = 'https://relay.tegami.chat/stats';

/**
 * The top of the settings: one row per area. A row opens the area's own page, or is the switch
 * itself when the area has only one. Nothing is more than one page below this list (the AI and
 * call pages have their own pages below them, as before).
 */
export default function Settings() {
  const c = usePalette();
  const s = { ...settingsStyles(c), ...styles(c) };
  const { myName, myAvatar, me, protectedByPasskey, passkeyStore, setNotifications, recoveryBehind } = useTegami();
  const callNet = useCallNetwork();
  const aiPerm = useAiPermissions();
  const aiState = AI_LEVEL_SHORT[effectiveLevel(aiPerm, { layer: 'all' })];

  const [push, setPush] = useState<PushState>(() => pushState());
  const [pushBusy, setPushBusy] = useState(false);
  const [pushFailed, setPushFailed] = useState(false);
  async function togglePush(on: boolean) {
    setPushBusy(true);
    setPushFailed(false);
    try {
      setPush(await setNotifications(on));
    } catch {
      setPushFailed(true);
      setPush(pushState());
    } finally {
      setPushBusy(false);
    }
  }
  const pushUsable = push !== 'needs-home-screen' && push !== 'unsupported';

  const go = (path: string) => router.push(path as Href);
  function feedback() {
    openFeedback();
    go(`/chat/${FEEDBACK_PUBKEY}`);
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

      <SettingsSection
        footer={[
          Platform.OS === 'web' && push === 'needs-home-screen' && 'iPhoneでは、Safariの共有ボタンから「ホーム画面に追加」を選び、ホーム画面のTegamiから開くと通知を使えます。',
          push === 'unsupported' && Platform.OS === 'web' && 'このブラウザでは通知を使えません。',
          Platform.OS === 'web' && push === 'denied' && '通知が許可されていません。ブラウザか端末の設定で、Tegamiの通知を許可してください。',
          Platform.OS === 'web' && pushFailed && '通知を設定できませんでした。通信を確認して、もう一度試してください。',
        ]}>
        {pushUsable && Platform.OS === 'web' ? (
          <SwitchRow icon="notifications-none" symbol="bell" label="通知" value={push === 'on'} onChange={togglePush} disabled={pushBusy} />
        ) : (
          <ValueRow icon="notifications-none" symbol="bell" label="通知" value={Platform.OS === 'web' ? '使えません' : 'まだ使えません'} />
        )}
        <LinkRow icon="chat-bubble-outline" symbol="bubble.left" label="トーク" onPress={() => go('/settings/talk')} />
        <LinkRow icon="shield" symbol="hand.raised" label="プライバシー" onPress={() => go('/settings/privacy')} />
        {/* The phone has an AI tab of its own; the browser and the desktop window keep the row here. */}
        {aiFeaturesShown && Platform.OS === 'web' && <LinkRow icon="smart-toy" symbol="sparkles" label="AI" value={aiState} testID="ai-permissions-state" onPress={() => go('/ai')} />}
        {Platform.OS === 'web' && (
          <LinkRow icon="call" symbol="phone" label="通話の中継" value={(callNet.own ? '自分のサーバー' : 'Tegamiのサーバー') + (callNet.relayOnly ? '、常に中継' : '')} onPress={() => go('/call-network')} />
        )}
        <ThemeRow icon="dark-mode" symbol="moon" />
      </SettingsSection>

      <SettingsSection>
        <LinkRow icon="mail-outline" symbol="envelope" label="意見を送る" onPress={feedback} />
        <LinkRow icon="bar-chart" symbol="chart.bar" label="Tegami全体の利用状況" onPress={() => void Linking.openURL(STATS_URL)} />
        <LinkRow icon="description" symbol="doc.text" label="利用規約" onPress={() => go('/settings/terms')} />
        <LinkRow icon="privacy-tip" symbol="checkmark.shield" label="プライバシーポリシー" onPress={() => go('/settings/policy')} />
      </SettingsSection>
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
