import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';

import { ActionRow, LinkRow, SettingsPage, SettingsSection, ValueRow } from '@/components/settings-ui';
import { choiceOf, aiMarkWanted, useAiMark } from '@/lib/ai-mark';
import { AI_LEVEL_SHORT, effectiveLevel, setAiLevel, setLevel, useAiPermissions } from '@/lib/ai-permissions';
import { liveOwner } from '@/lib/ai-owner';
import { useAiAlive } from '@/lib/ai-alive';
import { displayName, personName, useTegami } from '@/lib/tegami';

const word = (on: boolean) => (on ? '付ける' : '付けない');

function StateRow({ pubkey }: { pubkey: string }) {
  const state = useAiAlive(pubkey);
  return <ValueRow label="状態" value={state ? (state === 'online' ? 'オンライン' : 'オフライン') : '分かりません'} />;
}

/** One of my AIs: who it is, what it may do, its mark, and the way to stop it or take it off my list. */
export default function MyAiScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const p = useAiPermissions();
  const m = useAiMark();
  const { contacts, me, setMyAi } = useTegami();
  const contact = contacts.find((x) => x.pubkey === id);
  if (!id || !contact) return null;

  const name = displayName(contact);
  const o = liveOwner(contact.owner);
  const owner = o ? (o.pubkey === me ? '自分' : personName(o.pubkey, contacts)) : '未確認';
  const all = effectiveLevel(p, { layer: 'all' });
  const own = setLevel(p, { layer: 'ai', id });
  const levelValue = own === undefined ? `すべてのAIと同じ：${AI_LEVEL_SHORT[all]}` : AI_LEVEL_SHORT[effectiveLevel(p, { layer: 'ai', id })];
  const markValue = choiceOf(m.ais[id]) === 'follow' ? `すべてのAIと同じ：${word(m.all)}` : word(aiMarkWanted(m, id, ''));
  const open = (pathname: string) => router.push({ pathname, params: { layer: 'ai', id } } as unknown as Href);
  const stopped = effectiveLevel(p, { layer: 'ai', id }) === 'none';

  return (
    <SettingsPage>
      <Stack.Screen options={{ title: name }} />
      <SettingsSection>
        <ValueRow label="名前" value={name} />
        <StateRow pubkey={id} />
        <ValueRow label="持ち主" value={owner} />
      </SettingsSection>

      <SettingsSection title="このAIの設定">
        <LinkRow label="AIができること" value={levelValue} testID="ai-level-row" onPress={() => open('/ai/level')} />
        <LinkRow label="AIマーク" value={markValue} onPress={() => open('/ai/mark')} />
      </SettingsSection>

      <SettingsSection>
        {!stopped && <ActionRow label="このAIを停止" danger onPress={() => setAiLevel({ layer: 'ai', id }, 'none')} />}
        <ActionRow
          label="このAIの登録を解除"
          danger
          onPress={() => {
            setMyAi(id, false);
            if (router.canGoBack()) router.back();
          }}
        />
      </SettingsSection>
    </SettingsPage>
  );
}
