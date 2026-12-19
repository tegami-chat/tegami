import { router, type Href } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Avatar } from '@/components/avatar';
import { Dialog } from '@/components/dialog';
import { ActionRow, LinkRow, SettingsPage, SettingsSection } from '@/components/settings-ui';
import { Palette, usePalette } from '@/constants/theme';
import { PageTitle, useGo } from '@/lib/page-nav';
import { PHONE_AI_NAME, clearPhoneChat, phoneChoice } from '@/lib/phone-ai/ask';

/** The API-key AI's details, as a person's are (chat-info): its name, its key settings, and deleting the chat. */
export default function PhoneInfoScreen() {
  return <PhoneInfo />;
}

export function PhoneInfo() {
  const go = useGo();
  const c = usePalette();
  const s = styles(c);
  const name = PHONE_AI_NAME[phoneChoice().provider];
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      <PageTitle title={name} />
      <SettingsPage
        after={
          deleting ? (
            <Dialog
              title="トークを削除しますか？"
              text="この端末に残っているAIとのトークが消えます。戻せません。"
              onClose={() => setDeleting(false)}
              buttons={[
                { label: 'キャンセル', variant: 'outlined', onPress: () => setDeleting(false) },
                {
                  label: '削除',
                  variant: 'danger',
                  onPress: () => {
                    clearPhoneChat();
                    setDeleting(false);
                    // Back to the chat list, closing the chat under this screen too.
                    if (router.canDismiss()) router.dismissAll();
                    router.replace('/' as Href);
                  },
                },
              ]}
            />
          ) : null
        }>
        <View style={s.profile}>
          <Avatar name={name} size={76} />
          <Text style={s.name}>{name}</Text>
        </View>
        <SettingsSection>
          <LinkRow label="APIキーの設定" onPress={() => go('/ai/phone')} />
        </SettingsSection>
        <SettingsSection>
          <ActionRow label="トークを削除" danger onPress={() => setDeleting(true)} />
        </SettingsSection>
      </SettingsPage>
    </>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    profile: { alignItems: 'center', gap: 8, paddingVertical: 16 },
    name: { fontSize: 20, fontWeight: '700', color: c.text },
  });
