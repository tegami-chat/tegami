import { useState } from 'react';
import { Text } from 'react-native';

import { Group as CardGroup, PersonRow as CardPersonRow, SwitchRow as CardSwitchRow } from '@/components/settings-cards';
import { settingsStyles } from '@/components/settings-shared';
import { PersonRow, SettingsSection, SwitchRow } from '@/components/settings-ui';
import { usePalette } from '@/constants/theme';
import { noAiChats, saveChatNoAi } from '@/lib/ai-optout';
import { chatName, useTegami } from '@/lib/tegami';

/** The rooms the person turned 「AIに読ませない」 on for, and the way to turn each off. */
function useNoAiRooms() {
  const { contacts, groups } = useTegami();
  const [rooms, setRooms] = useState<string[]>(() => noAiChats());
  return rooms.map((room) => ({
    room,
    name: chatName(room, contacts, groups),
    clear: () => {
      saveChatNoAi(room, false);
      setRooms(noAiChats());
    },
  }));
}

const WHY = 'オンにすると、相手が使っている公式のTegamiは、あなたのメッセージを下書きなどでAIに渡しません。改造したアプリには効きません。';

/**
 * 「相手のAI」on the AI page: what my friends' AIs may read of mine (the opt-out side). The page
 * above it is what my own AIs may do (the opt-in side, all off at first). This one is for a plain
 * screen (the AI page); the settings list uses AiOptOutSections.
 */
export function AiOptOutSettings() {
  const s = settingsStyles(usePalette());
  const { myNoAi, setMyNoAi } = useTegami();
  const rooms = useNoAiRooms();
  return (
    <>
      <Text style={s.heading}>相手のAI</Text>
      <CardGroup>
        <CardSwitchRow label="自分のメッセージを相手のAIに読ませない" value={myNoAi} onChange={(on) => void setMyNoAi(on).catch(() => {})} />
      </CardGroup>
      <Text style={s.note}>{WHY}</Text>
      {!myNoAi && rooms.length > 0 && (
        <>
          <Text style={s.subheading}>AIに読ませないトーク</Text>
          <CardGroup>
            {rooms.map(({ room, name, clear }) => (
              <CardPersonRow key={room} testID="noai-chat" label={name} actionLabel="解除" actionAriaLabel={`${name}の「AIに読ませない」を解除`} onAction={clear} />
            ))}
          </CardGroup>
        </>
      )}
    </>
  );
}

/** The same setting as sections of the settings list (it goes inside a SettingsPage). */
export function AiOptOutSections() {
  const { myNoAi, setMyNoAi } = useTegami();
  const rooms = useNoAiRooms();
  return (
    <>
      <SettingsSection title="相手のAI" footer={WHY}>
        <SwitchRow label="自分のメッセージを相手のAIに読ませない" value={myNoAi} onChange={(on) => void setMyNoAi(on).catch(() => {})} />
      </SettingsSection>
      {!myNoAi && rooms.length > 0 && (
        <SettingsSection title="AIに読ませないトーク">
          {rooms.map(({ room, name, clear }) => (
            <PersonRow key={room} testID="noai-chat" label={name} actionLabel="解除" actionAriaLabel={`${name}の「AIに読ませない」を解除`} onAction={clear} />
          ))}
        </SettingsSection>
      )}
    </>
  );
}
