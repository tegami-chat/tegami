import { Linking } from 'react-native';

import { LinkRow, SettingsSection, ThemeRow } from '@/components/settings-ui';
import { useGo } from '@/lib/page-nav';

const STATS_URL = 'https://relay.tegami.chat/stats';

/** The screen's colors. */
export function ThemeSection() {
  return (
    <SettingsSection>
      <ThemeRow icon="dark-mode" symbol="moon" />
    </SettingsSection>
  );
}

/** The usage of Tegami as a whole, the terms and the policy. */
export function LegalSection({ locked = false }: { locked?: boolean }) {
  const go = useGo();
  return (
    <SettingsSection>
      <LinkRow icon="bar-chart" symbol="chart.bar" label="Tegami全体の利用状況" onPress={() => void Linking.openURL(STATS_URL)} />
      {/* The lock screen has no stack of screens to open the terms and the policy in. */}
      {!locked && <LinkRow icon="description" symbol="doc.text" label="利用規約" onPress={() => go('/settings/terms')} />}
      {!locked && <LinkRow icon="privacy-tip" symbol="checkmark.shield" label="プライバシーポリシー" onPress={() => go('/settings/policy')} />}
    </SettingsSection>
  );
}

/**
 * What belongs to this device and the app, not to one account: the screen's colors, the terms and the policy. The phone's settings list ends with them; the desktop layout has them as items of the settings window.
 */
export function AppSettingsSections({ locked = false }: { locked?: boolean }) {
  return (
    <>
      <ThemeSection />
      <LegalSection locked={locked} />
    </>
  );
}
