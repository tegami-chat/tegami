import { PersonRow, SettingsPage, SettingsSection, TextRow } from '@/components/settings-ui';
import { personName, useTegami } from '@/lib/tegami';

export default function BlockedSettings() {
  const { blocked, contacts, unblock } = useTegami();
  return (
    <SettingsPage>
      <SettingsSection first>
        {blocked.length === 0 ? (
          <TextRow>ブロックしている人はいません</TextRow>
        ) : (
          blocked.map((pubkey) => <PersonRow key={pubkey} label={personName(pubkey, contacts)} actionLabel="ブロック解除" onAction={() => unblock(pubkey)} />)
        )}
      </SettingsSection>
    </SettingsPage>
  );
}
