import { useLocalSearchParams } from 'expo-router';

import { ActionRow, LinkRow, SettingsPage, SettingsSection, ValueRow } from '@/components/settings-ui';
import { choiceOf, aiMarkWanted, useAiMark } from '@/lib/ai-mark';
import { AI_LEVEL_SHORT, effectiveLevel, setAiLevel, setLevel, useAiPermissions } from '@/lib/ai-permissions';
import { liveOwner } from '@/lib/ai-owner';
import { useAiAlive } from '@/lib/ai-alive';
import { PageTitle, useBack, useGo } from '@/lib/page-nav';
import { displayName, personName, useTegami } from '@/lib/tegami';

const word = (on: boolean) => (on ? '表示する' : '表示しない');

function StateRow({ pubkey }: { pubkey: string }) {
  const state = useAiAlive(pubkey);
  return <ValueRow label="状態" value={state ? (state === 'online' ? '動いている' : '止まっている') : '分かりません'} />;
}

/** One of my AIs: who it is, what it may do, its mark, and the way to stop it or take it off my list. */
export default function MyAiRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <MyAiScreen id={id} />;
}

export function MyAiScreen({ id }: { id?: string }) {
  const go = useGo();
  const back = useBack();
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
  const levelValue = own === undefined ? AI_LEVEL_SHORT[all] : AI_LEVEL_SHORT[effectiveLevel(p, { layer: 'ai', id })];
  const markValue = choiceOf(m.ais[id]) === 'follow' ? word(m.all) : word(aiMarkWanted(m, id, ''));
  const open = (pathname: string) => go({ pathname, params: { layer: 'ai', id } });
  const stopped = effectiveLevel(p, { layer: 'ai', id }) === 'none';

  return (
    <SettingsPage>
      <PageTitle title={name} />
      <SettingsSection>
        <ValueRow label="名前" value={name} />
        <StateRow pubkey={id} />
        <ValueRow label="動かしている人" value={owner} />
      </SettingsSection>

      <SettingsSection title="この友だちAIの設定">
        <LinkRow label="AIに任せること" value={levelValue} testID="ai-level-row" onPress={() => open('/ai/level')} />
        <LinkRow label="AIが書いたと表示する" value={markValue} onPress={() => open('/ai/mark')} />
      </SettingsSection>

      <SettingsSection>
        {!stopped && <ActionRow label="この友だちAIを止める" danger onPress={() => setAiLevel({ layer: 'ai', id }, 'none')} />}
        <ActionRow
          label="この友だちAIを外す"
          danger
          onPress={() => {
            setMyAi(id, false);
            back();
          }}
        />
      </SettingsSection>
    </SettingsPage>
  );
}
