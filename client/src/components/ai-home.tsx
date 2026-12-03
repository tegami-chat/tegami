import { router, type Href } from 'expo-router';
import { useEffect, useState } from 'react';

import { MenuSheet } from '@/components/menu-sheet';
import { ActionRow, LinkRow, SettingsPage, SettingsSection, SwitchRow, cardRow } from '@/components/settings-ui';
import { customTotal } from '@/lib/ai-custom';
import { setAiMarkAll, useAiMark } from '@/lib/ai-mark';
import { chatsWithReadChoice } from '@/lib/ai-optout';
import { AI_LEVEL_SHORT, effectiveLevel, useAiPermissions } from '@/lib/ai-permissions';
import { useAiAlive } from '@/lib/ai-alive';
import { useRefreshOnFocus } from '@/lib/focus-refresh';
import { PHONE_AI_TAG, usePhoneAiName, usePhoneKeySaved } from '@/lib/phone-ai/ask';
import { desktopBridge } from '@/lib/desktop-bridge';
import { displayName, isMyAi, useTegami } from '@/lib/tegami';

const go = (path: string) => router.push(path as Href);

/** One of my AIs: its name, and whether it is running now. */
const AiRow = cardRow(function AiRow({ pubkey, name }: { pubkey: string; name: string }) {
  const state = useAiAlive(pubkey);
  return (
    <LinkRow
      icon="smart-toy"
      symbol="sparkles"
      label={name}
      value={state ? (state === 'online' ? '動いている' : '止まっている') : undefined}
      onPress={() => router.push({ pathname: '/ai/mine/[id]', params: { id: pubkey } } as unknown as Href)}
    />
  );
});

/**
 * AI: my own AIs, what all of them may do, and the way to stop them all. Every screen that has the AI
 * screens (the AI tab, the desktop rail's AI page) also holds whether the other person's AI may read
 * what I send (`othersAi`), so no AI row is left in the settings; the public browser version has no
 * AI screen and keeps that switch in the privacy page.
 */
export function AiHome({ othersAi = false }: { othersAi?: boolean }) {
  const p = useAiPermissions();
  const m = useAiMark();
  const { contacts, stopAi, seenAiWidened, myNoAi, setMyNoAi } = useTegami();
  const phoneKey = usePhoneKeySaved();
  const phoneName = usePhoneAiName();
  const [adding, setAdding] = useState(false);
  const mine = contacts.filter(isMyAi);
  const level = effectiveLevel(p, { layer: 'all' });
  const { tick } = useRefreshOnFocus();
  const custom = customTotal(p, m, tick);
  const readChats = chatsWithReadChoice(tick).length;
  useEffect(() => seenAiWidened(), [seenAiWidened]);

  return (
    <SettingsPage after={
        adding ? (
          <MenuSheet
            onClose={() => setAdding(false)}
            items={[
              { label: 'APIキーで追加', testID: 'add-ai-key', onPress: () => { setAdding(false); go('/ai/phone'); } },
              { label: 'デスクトップ版で追加', testID: 'add-ai-desktop', onPress: () => {
                  setAdding(false);
                  const open = desktopBridge()?.openAi;
                  if (typeof open === 'function') open('add');
                  else go('/ai/desktop-needed');
                },
              },
            ]}
          />
        ) : null
      }>
      <SettingsSection title="友だちAI">
        {mine.map((x) => (
          <AiRow key={x.pubkey} pubkey={x.pubkey} name={displayName(x)} />
        ))}
        {phoneName && <LinkRow icon="smart-toy" symbol="sparkles" label={phoneName} value={PHONE_AI_TAG} testID="ai-tab-phone-row" onPress={() => go('/ai/phone')} />}
        <LinkRow icon="add" symbol="plus" label="友だちAIを追加" testID="add-ai-row" onPress={() => setAdding(true)} />
        {typeof desktopBridge()?.openAi === 'function' && (
          <LinkRow label="このパソコンの友だちAIを管理" testID="manage-desktop-ai" onPress={() => desktopBridge()?.openAi?.('home')} />
        )}
      </SettingsSection>

      <SettingsSection title="すべての友だちAIの設定">
        <LinkRow label="AIに任せること" value={AI_LEVEL_SHORT[level]} testID="ai-level-row" onPress={() => go('/ai/level?layer=all')} />
        <SwitchRow label="AIが書いたと表示する" value={m.all} onChange={setAiMarkAll} />
        <LinkRow label="個別の設定" value={`${custom}件`} onPress={() => go('/ai/custom')} />
        <LinkRow label="AIがしたことの記録" onPress={() => go('/ai/log')} />
      </SettingsSection>

      {othersAi && (
        <SettingsSection
          title="相手のAI"
          footer="オフにすると、相手が使っている公式のTegamiは、あなたのメッセージを下書きなどでAIに渡しません。改造したアプリには効きません。">
          <SwitchRow label="送ったメッセージを相手のAIに読ませる" value={!myNoAi} onChange={(on) => void setMyNoAi(!on).catch(() => {})} />
          <LinkRow label="個別の設定" value={`${readChats}件`} onPress={() => go('/settings/read-chats')} />
        </SettingsSection>
      )}

      {/* Hidden only when there is no AI of mine (not even the phone AI's key) and nothing is allowed: then there is nothing to stop. */}
      {(mine.length > 0 || phoneKey || level !== 'none') && (
        <SettingsSection>
          <ActionRow label="すべての友だちAIを止める" danger onPress={() => void stopAi()} />
        </SettingsSection>
      )}
    </SettingsPage>
  );
}
