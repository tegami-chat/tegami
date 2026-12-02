import { Stack, router, type Href } from 'expo-router';
import { useState } from 'react';

import { Dialog, DialogLayer } from '@/components/dialog';
import { ActionRow, LinkRow, SettingsPage, SettingsSection, TextRow } from '@/components/settings-ui';
import { customSet, resetCustom } from '@/lib/ai-custom';
import { useAiMark } from '@/lib/ai-mark';
import { useAiPermissions } from '@/lib/ai-permissions';
import { useRefreshOnFocus } from '@/lib/focus-refresh';
import { chatName, personName, useTegami } from '@/lib/tegami';

/** The AIs and chats that decided for themselves, and the way to give them all back to the whole account. */
export default function AiCustomScreen() {
  const p = useAiPermissions();
  const m = useAiMark();
  const { contacts, groups } = useTegami();
  const [confirm, setConfirm] = useState(false);
  const refresh = useRefreshOnFocus();
  const set = customSet(p, m, refresh.tick);
  const empty = !set.ais.length && !set.chats.length;
  const open = (pathname: string, params: Record<string, string>) => router.push({ pathname, params } as unknown as Href);

  return (
    <SettingsPage
      after={
        <DialogLayer visible={confirm} onRequestClose={() => setConfirm(false)}>
          <Dialog
            title="すべて元に戻しますか？"
            text="個別に設定したAIとトークが、すべてのAIの設定に従うようになります。"
            onClose={() => setConfirm(false)}
            buttons={[
              { label: 'キャンセル', variant: 'outlined', onPress: () => setConfirm(false) },
              {
                label: '元に戻す',
                variant: 'danger',
                onPress: () => {
                  setConfirm(false);
                  resetCustom(p);
                  refresh();
                },
              },
            ]}
          />
        </DialogLayer>
      }>
      <Stack.Screen options={{ title: '個別に設定したAIとトーク' }} />
      {empty ? (
        <SettingsSection>
          <TextRow>個別に設定したAIとトークはありません</TextRow>
        </SettingsSection>
      ) : (
        <>
          {set.ais.length > 0 && (
            <SettingsSection title="AI">
              {set.ais.map((id) => (
                <LinkRow key={id} label={personName(id, contacts)} onPress={() => open('/ai/mine/[id]', { id })} />
              ))}
            </SettingsSection>
          )}
          {set.chats.length > 0 && (
            <SettingsSection title="トーク">
              {set.chats.map((id) => (
                <LinkRow key={id} label={chatName(id, contacts, groups)} onPress={() => router.push(`/chat/${encodeURIComponent(id)}/info` as Href)} />
              ))}
            </SettingsSection>
          )}
          <SettingsSection>
            <ActionRow label="すべて元に戻す" danger onPress={() => setConfirm(true)} />
          </SettingsSection>
        </>
      )}
    </SettingsPage>
  );
}
