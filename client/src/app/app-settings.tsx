import { AppSettingsSections } from '@/components/app-settings';
import { SettingsPage } from '@/components/settings-ui';

/** The settings of this device and the app (the rail's 「アプリの設定」): not an account's. */
export default function AppSettings() {
  return (
    <SettingsPage>
      <AppSettingsSections />
    </SettingsPage>
  );
}
