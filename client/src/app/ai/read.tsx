import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';

import { ChoiceRow, SettingsPage, SettingsSection } from '@/components/settings-ui';
import { chatReadChoice, setChatReadChoice, type ReadChoice } from '@/lib/ai-optout';
import { useTegami } from '@/lib/tegami';

/** Whether my messages in one chat are given to the other person's AI: the same as the whole account, or decided here. */
export default function ReadScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { myNoAi } = useTegami();
  const [choice, setChoice] = useState<ReadChoice | null>(() => (id ? chatReadChoice(id) : null));
  if (!id || !choice) return null;
  const pick = (c: ReadChoice) => {
    setChatReadChoice(id, c);
    setChoice(c);
  };
  return (
    <SettingsPage>
      <Stack.Screen options={{ title: '送ったメッセージを相手のAIに読ませる' }} />
      <SettingsSection footer="「読ませない」にすると、相手が使っている公式のTegamiは、あなたのメッセージを下書きなどでAIに渡しません。改造したアプリには効きません。">
        <ChoiceRow label={`プライバシーの設定と同じ（${myNoAi ? '読ませない' : '読ませる'}）`} selected={choice === 'follow'} onPress={() => pick('follow')} testID="read-follow" />
        <ChoiceRow label="読ませる" selected={choice === 'allow'} onPress={() => pick('allow')} testID="read-allow" />
        <ChoiceRow label="読ませない" selected={choice === 'deny'} onPress={() => pick('deny')} testID="read-deny" />
      </SettingsSection>
    </SettingsPage>
  );
}
