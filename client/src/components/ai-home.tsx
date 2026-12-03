import { router, type Href } from 'expo-router';
import { useEffect } from 'react';

import { ActionRow, LinkRow, SettingsPage, SettingsSection, SwitchRow, cardRow } from '@/components/settings-ui';
import { customTotal } from '@/lib/ai-custom';
import { setAiMarkAll, useAiMark } from '@/lib/ai-mark';
import { chatsWithReadChoice } from '@/lib/ai-optout';
import { AI_LEVEL_SHORT, effectiveLevel, useAiPermissions } from '@/lib/ai-permissions';
import { useAiAlive } from '@/lib/ai-alive';
import { useRefreshOnFocus } from '@/lib/focus-refresh';
import { usePhoneKeySaved } from '@/lib/phone-ai/ask';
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
      value={state ? (state === 'online' ? 'オンライン' : 'オフライン') : undefined}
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
  const mine = contacts.filter(isMyAi);
  const level = effectiveLevel(p, { layer: 'all' });
  const { tick } = useRefreshOnFocus();
  const custom = customTotal(p, m, tick);
  const readChats = chatsWithReadChoice(tick).length;
  useEffect(() => seenAiWidened(), [seenAiWidened]);

  return (
    <SettingsPage>
      <SettingsSection title="自分のAI">
        {mine.map((x) => (
          <AiRow key={x.pubkey} pubkey={x.pubkey} name={displayName(x)} />
        ))}
        <LinkRow icon="phone-iphone" symbol="iphone" label="スマホのAI" value={phoneKey ? 'APIキーを設定済み' : 'APIキー未設定'} onPress={() => go('/ai/phone')} />
        <LinkRow icon="add" symbol="plus" label="AIを追加" onPress={() => go('/add')} />
      </SettingsSection>

      <SettingsSection title="すべてのAIの設定">
        <LinkRow label="AIができること" value={AI_LEVEL_SHORT[level]} testID="ai-level-row" onPress={() => go('/ai/level?layer=all')} />
        <SwitchRow label="AIマークを付ける" value={m.all} onChange={setAiMarkAll} />
        <LinkRow label="個別に設定したAIとトーク" value={`${custom}件`} onPress={() => go('/ai/custom')} />
        <LinkRow label="AIがしたことの記録" onPress={() => go('/ai/log')} />
      </SettingsSection>

      {othersAi && (
        <SettingsSection
          title="トーク相手のAI"
          footer="オフにすると、相手が使っている公式のTegamiは、あなたのメッセージを下書きなどでAIに渡しません。改造したアプリには効きません。">
          <SwitchRow label="送ったメッセージを相手のAIに読ませる" value={!myNoAi} onChange={(on) => void setMyNoAi(!on).catch(() => {})} />
          <LinkRow label="個別に設定したトーク" value={`${readChats}件`} onPress={() => go('/settings/read-chats')} />
        </SettingsSection>
      )}

      {/* Hidden only when there is no AI of mine (not even the phone AI's key) and nothing is allowed: then there is nothing to stop. */}
      {(mine.length > 0 || phoneKey || level !== 'none') && (
        <SettingsSection>
          <ActionRow label="すべてのAIを停止" danger onPress={() => void stopAi()} />
        </SettingsSection>
      )}
    </SettingsPage>
  );
}
