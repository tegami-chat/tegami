import { useState } from 'react';

import { Dialog, DialogLayer } from '@/components/dialog';
import { ActionRow, LinkRow, SettingsPage, SettingsSection, TextRow } from '@/components/settings-ui';
import { customSet, resetCustom } from '@/lib/ai-custom';
import { useAiMark } from '@/lib/ai-mark';
import { AI_SAVE_FAILED, useAiPermissions, useAiSaveFailed } from '@/lib/ai-permissions';
import { useRefreshOnFocus } from '@/lib/focus-refresh';
import { PageTitle, useGo } from '@/lib/page-nav';
import { openChatInfo } from '@/lib/layout';
import { chatName, personName, useTegami } from '@/lib/tegami';

/** The AIs and chats that decided for themselves, and the way to give them all back to the whole account. */
export default function AiCustomScreen() {
  const p = useAiPermissions();
  const failed = useAiSaveFailed();
  const m = useAiMark();
  const { contacts, groups } = useTegami();
  const [confirm, setConfirm] = useState(false);
  const refresh = useRefreshOnFocus();
  const set = customSet(p, m, refresh.tick);
  const empty = !set.ais.length && !set.chats.length;
  const go = useGo();
  const open = (pathname: string, params: Record<string, string>) => go({ pathname, params });

  return (
    <SettingsPage
      after={
        <DialogLayer visible={confirm} onRequestClose={() => setConfirm(false)}>
          <Dialog
            title="すべて元に戻しますか？"
            text="個別の設定をすべて消して、すべての友だちAIの設定に従うようにします。"
            onClose={() => setConfirm(false)}
            buttons={[
              { label: 'キャンセル', variant: 'outlined', onPress: () => setConfirm(false) },
              {
                label: '元に戻す',
                variant: 'danger',
                onPress: () => {
                  setConfirm(false);
                  resetCustom();
                  refresh();
                },
              },
            ]}
          />
        </DialogLayer>
      }>
      <PageTitle title="個別の設定" />
      {empty ? (
        <SettingsSection first footer={failed && AI_SAVE_FAILED}>
          <TextRow>個別の設定はありません</TextRow>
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
                <LinkRow key={id} label={chatName(id, contacts, groups)} onPress={() => openChatInfo(id)} />
              ))}
            </SettingsSection>
          )}
          <SettingsSection footer={failed && AI_SAVE_FAILED}>
            <ActionRow label="すべて元に戻す" danger onPress={() => setConfirm(true)} />
          </SettingsSection>
        </>
      )}
    </SettingsPage>
  );
}
