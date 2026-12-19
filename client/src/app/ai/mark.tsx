import { useLocalSearchParams } from 'expo-router';

import { ChoiceRow, SettingsPage, SettingsSection } from '@/components/settings-ui';
import { aiMarkWanted, choiceOf, setAiMarkChoice, useAiMark } from '@/lib/ai-mark';
import { PageTitle } from '@/lib/page-nav';
import { isMyAi, useTegami } from '@/lib/tegami';

const word = (on: boolean) => (on ? '表示する' : '表示しない');

/** The AI mark for one AI or one chat: the same as above, or decided here. */
export default function AiMarkRoute() {
  const { layer, id } = useLocalSearchParams<{ layer: string; id: string }>();
  return <AiMarkScreen layer={layer} id={id} />;
}

export function AiMarkScreen({ layer, id }: { layer?: string; id?: string }) {
  const m = useAiMark();
  const { contacts } = useTegami();
  if (!id || (layer !== 'ai' && layer !== 'friend')) return null;

  const choice = choiceOf((layer === 'ai' ? m.ais : m.friends)[id]);
  // Above an AI is the whole account; above a chat is the AI that writes, which differs between my AIs.
  const mine = contacts.filter(isMyAi);
  const values = [...new Set((mine.length ? mine : [{ pubkey: '' }]).map((x) => aiMarkWanted(m, x.pubkey, '')))];
  const above = layer === 'ai' ? word(m.all) : values.length === 1 ? word(values[0]) : 'AIによって違う';
  const pick = (c: 'follow' | 'on' | 'off') => setAiMarkChoice(layer, id, c);

  return (
    <SettingsPage>
      <PageTitle title="AIが書いたと表示する" />
      <SettingsSection>
        <ChoiceRow label={`${layer === 'ai' ? 'すべての友だちAI' : 'この友だちAI'}と同じ（${above}）`} selected={choice === 'follow'} onPress={() => pick('follow')} testID="mark-follow" />
        <ChoiceRow label="表示する" selected={choice === 'on'} onPress={() => pick('on')} testID="mark-on" />
        <ChoiceRow label="表示しない" selected={choice === 'off'} onPress={() => pick('off')} testID="mark-off" />
      </SettingsSection>
    </SettingsPage>
  );
}
