import { router, type Href } from 'expo-router';
import { Platform } from 'react-native';

import { LinkRow, SettingsPage, SettingsSection, SwitchRow } from '@/components/settings-ui';
import { aiFeaturesShown } from '@/lib/features';
import { useTegami } from '@/lib/tegami';

const go = (path: string) => router.push(path as Href);

export default function PrivacySettings() {
  const { blocked, crashReports, setCrashReportsOn, myNoAi, setMyNoAi } = useTegami();
  return (
    <SettingsPage>
      <SettingsSection>
        <LinkRow label="ブロックした人" value={`${blocked.length}人`} onPress={() => go('/settings/blocked')} />
      </SettingsSection>

      {/* With the AI screens (the phone's AI tab, the narrow browser's, the desktop window's) this is in the AI screen, with every other AI setting. The public browser version has no AI screen: it stays here. */}
      {Platform.OS === 'web' && !aiFeaturesShown && (
        <SettingsSection
          title="相手のAI"
          footer="オンにすると、新しいトークでは、相手が使っている公式のTegamiは、あなたのメッセージを下書きなどでAIに渡しません。今あるトークは、トークの情報で決めます。改造したアプリには効きません。">
          <SwitchRow label="新しいトークで相手のAIに読ませない" value={myNoAi} onChange={(on) => void setMyNoAi(on).catch(() => {})} />
        </SettingsSection>
      )}

      <SettingsSection title="不具合の報告" footer="報告には、エラーの内容だけが入ります。名前や会話は入りません。">
        <SwitchRow label="不具合が起きた時に報告を送る" value={crashReports} onChange={setCrashReportsOn} />
      </SettingsSection>
    </SettingsPage>
  );
}
