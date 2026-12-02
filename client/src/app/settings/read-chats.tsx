import { router, type Href } from 'expo-router';

import { LinkRow, SettingsPage, SettingsSection, TextRow } from '@/components/settings-ui';
import { chatReadChoice, chatsWithReadChoice } from '@/lib/ai-optout';
import { useRefreshOnFocus } from '@/lib/focus-refresh';
import { chatName, useTegami } from '@/lib/tegami';

/** The chats that decided for themselves whether my messages are given to the other person's AI. */
export default function ReadChatsSettings() {
  const { contacts, groups } = useTegami();
  const { tick } = useRefreshOnFocus();
  const rooms = chatsWithReadChoice(tick);
  return (
    <SettingsPage>
      <SettingsSection>
        {rooms.length === 0 ? (
          <TextRow>個別に設定したトークはありません</TextRow>
        ) : (
          rooms.map((room) => (
            <LinkRow
              key={room}
              label={chatName(room, contacts, groups)}
              value={chatReadChoice(room, tick) === 'deny' ? '読ませない' : '読ませる'}
              onPress={() => router.push({ pathname: '/ai/read', params: { id: room } } as unknown as Href)}
            />
          ))
        )}
      </SettingsSection>
    </SettingsPage>
  );
}
