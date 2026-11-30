import { Linking } from 'react-native';

import { ActionRow, PersonRow, SettingsPage, SettingsSection, SwitchRow, TextRow } from '@/components/settings-ui';
import { AiOptOutSections } from '@/components/ai-optout-settings';
import { aiFeaturesShown } from '@/lib/features';
import { personName, useTegami } from '@/lib/tegami';

const STATS_URL = 'https://relay.tegami.chat/stats';

export default function PrivacySettings() {
  const { blocked, contacts, unblock, crashReports, setCrashReportsOn } = useTegami();
  return (
    <SettingsPage>
      <SettingsSection title="ブロックリスト">
        {blocked.length === 0 ? (
          <TextRow>ブロックしている人はいません</TextRow>
        ) : (
          blocked.map((pubkey) => <PersonRow key={pubkey} label={personName(pubkey, contacts)} actionLabel="ブロック解除" onAction={() => unblock(pubkey)} />)
        )}
      </SettingsSection>

      {/* The 「AIに読ませない」 setting lives on the AI page; where that page is hidden it is here. */}
      {!aiFeaturesShown && <AiOptOutSections />}

      <SettingsSection title="アプリが落ちた時" footer="報告には、エラーの内容だけが入ります。名前や会話は入りません。">
        <SwitchRow label="Tegamiに報告を送る" value={crashReports} onChange={setCrashReportsOn} />
      </SettingsSection>

      <SettingsSection title="利用状況の統計">
        <ActionRow label="送受信の数などを週ごとに見る" onPress={() => void Linking.openURL(STATS_URL)} />
      </SettingsSection>
    </SettingsPage>
  );
}
