import { router, type Href } from 'expo-router';
import { useEffect } from 'react';

import { ActionRow, LinkRow, SettingsPage, SettingsSection, SwitchRow, cardRow } from '@/components/settings-ui';
import { customTotal } from '@/lib/ai-custom';
import { setAiMarkAll, useAiMark } from '@/lib/ai-mark';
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

/** AI: my own AIs, what all of them may do, and the way to stop them all. */
export default function AiScreen() {
  const p = useAiPermissions();
  const m = useAiMark();
  const { contacts, stopAi, seenAiWidened } = useTegami();
  const phoneKey = usePhoneKeySaved();
  const mine = contacts.filter(isMyAi);
  const level = effectiveLevel(p, { layer: 'all' });
  const { tick } = useRefreshOnFocus();
  const custom = customTotal(p, m, tick);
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

      {/* Hidden only when there is no AI of mine (not even the phone AI's key) and nothing is allowed: then there is nothing to stop. */}
      {(mine.length > 0 || phoneKey || level !== 'none') && (
        <SettingsSection>
          <ActionRow label="すべてのAIを停止" danger onPress={() => void stopAi()} />
        </SettingsSection>
      )}
    </SettingsPage>
  );
}
