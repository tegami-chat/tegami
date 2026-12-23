import { useLocalSearchParams } from 'expo-router';

import { LinkRow, SettingsPage, SettingsSection, SwitchRow, ValueRow } from '@/components/settings-ui';
import { aiMarkWanted, choiceOf, useAiMark } from '@/lib/ai-mark';
import { AI_PEOPLE_WORDS, aisThatMayAnswer } from '@/lib/ai-people';
import { chatReadChoice, setChatReadChoice } from '@/lib/ai-optout';
import { AI_LEVEL_SHORT, effectiveLevel, setLevel, useAiPermissions } from '@/lib/ai-permissions';
import { useRefreshOnFocus } from '@/lib/focus-refresh';
import { PageTitle, useGo } from '@/lib/page-nav';
import { displayName, isGroup, isMyAi, isPerson, useTegami } from '@/lib/tegami';

/** What AI does in one chat: the step, whether my messages go to the other person's AI, and the AI mark. */
export default function ChatAiRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <ChatAiScreen id={id} />;
}

export function ChatAiScreen({ id }: { id?: string }) {
  const go = useGo();
  const { contacts, myNoAi, blocked, aiStopped } = useTegami();
  const aiPerm = useAiPermissions();
  const aiMark = useAiMark();
  const refresh = useRefreshOnFocus();
  if (!id) return null;
  const group = isGroup(id);
  const answer = chatReadChoice(id, refresh.tick);
  const keep = answer === 'deny' || (answer === 'follow' && myNoAi);
  const stepValue = (() => {
    const above = AI_LEVEL_SHORT[effectiveLevel(aiPerm, { layer: 'all' })];
    const own = setLevel(aiPerm, { layer: 'friend', id });
    return own === undefined ? `全体と同じ（${above}）` : own === 'none' ? 'このトークでは使わない' : AI_LEVEL_SHORT[effectiveLevel(aiPerm, { layer: 'friend', id })];
  })();
  const markValue = (() => {
    const word = (on: boolean) => (on ? '表示する' : '表示しない');
    if (choiceOf(aiMark.friends[id]) !== 'follow') return word(aiMark.friends[id]);
    const mine = contacts.filter(isMyAi);
    const values = [...new Set((mine.length ? mine : [{ pubkey: '' }]).map((x) => aiMarkWanted(aiMark, x.pubkey, '')))];
    return `友だちAIの設定と同じ（${values.length === 1 ? word(values[0]) : 'AIによって違う'}）`;
  })();
  // Which of my AIs may answer this friend; no row while I have no AI of my own, or for an AI's chat.
  const answering = (() => {
    const friend = contacts.find((x) => x.pubkey === id);
    if (group || !contacts.some(isMyAi) || (friend && !isPerson(friend))) return null;
    return aisThatMayAnswer(aiPerm, id, contacts, blocked, aiStopped).map(displayName).join('、') || AI_PEOPLE_WORDS.none;
  })();
  const open = (pathname: string) => go({ pathname, params: { layer: 'friend', id } });

  return (
    <SettingsPage>
      <PageTitle title="AI" />
      {!group && (
        <SettingsSection first>
          <LinkRow label="AIに任せること" value={stepValue} onPress={() => open('/ai/level')} />
          {answering !== null && <ValueRow label={AI_PEOPLE_WORDS.chatRow} value={answering} />}
        </SettingsSection>
      )}
      <SettingsSection footer="オンにすると、相手が使っている公式のTegamiは、あなたのメッセージを下書きなどでAIに渡しません。改造したアプリには効きません。">
        <SwitchRow
          label="相手のAIに読ませない"
          value={keep}
          onChange={(on) => {
            setChatReadChoice(id, on ? 'deny' : myNoAi ? 'allow' : 'follow');
            refresh();
          }}
        />
      </SettingsSection>
      {!group && (
        <SettingsSection>
          <LinkRow label="AIが書いたと表示する" value={markValue} onPress={() => open('/ai/mark')} />
        </SettingsSection>
      )}
    </SettingsPage>
  );
}
