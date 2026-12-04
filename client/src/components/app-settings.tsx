import { router, type Href } from 'expo-router';
import { Linking } from 'react-native';

import { LinkRow, SettingsSection, ThemeRow } from '@/components/settings-ui';

const STATS_URL = 'https://relay.tegami.chat/stats';

/**
 * What belongs to this device and the app, not to one account: the screen's colors, the terms and the policy. On a wide screen they are the rail's 「アプリの設定」; the phone's settings list ends with them.
 */
export function AppSettingsSections({ locked = false }: { locked?: boolean }) {
  const go = (path: string) => router.push(path as Href);
  return (
    <>
      <SettingsSection>
        <ThemeRow icon="dark-mode" symbol="moon" />
      </SettingsSection>

      <SettingsSection>
        <LinkRow icon="bar-chart" symbol="chart.bar" label="Tegami全体の利用状況" onPress={() => void Linking.openURL(STATS_URL)} />
        {/* The lock screen has no stack of screens to open the terms and the policy in. */}
        {!locked && <LinkRow icon="description" symbol="doc.text" label="利用規約" onPress={() => go('/settings/terms')} />}
        {!locked && <LinkRow icon="privacy-tip" symbol="checkmark.shield" label="プライバシーポリシー" onPress={() => go('/settings/policy')} />}
      </SettingsSection>
    </>
  );
}
