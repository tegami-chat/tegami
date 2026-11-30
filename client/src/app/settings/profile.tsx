import * as ImagePicker from 'expo-image-picker';
import { useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { Avatar } from '@/components/avatar';
import { CustomRow, InlineAction, SettingsPage, SettingsSection, settingsStyles } from '@/components/settings-ui';
import { Palette, usePalette } from '@/constants/theme';
import { pickedBlob } from '@/lib/picked';
import { useTegami } from '@/lib/tegami';

export default function ProfileSettings() {
  const c = usePalette();
  const s = { ...settingsStyles(c), ...styles(c) };
  const { myName, setMyName, myAvatar, setMyAvatar } = useTegami();
  const [avatarBusy, setAvatarBusy] = useState(false);

  async function pickAvatar() {
    if (avatarBusy) return;
    const picked = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 1 });
    const asset = picked.canceled ? null : picked.assets[0];
    if (!asset) return;
    setAvatarBusy(true);
    try {
      const blob = await pickedBlob(asset);
      await setMyAvatar(blob);
    } catch {
      // Upload failed: leave as it was.
    } finally {
      setAvatarBusy(false);
    }
  }

  async function removeAvatar() {
    if (avatarBusy) return;
    setAvatarBusy(true);
    try {
      await setMyAvatar(null);
    } finally {
      setAvatarBusy(false);
    }
  }

  const onPhone = Platform.OS === 'ios';
  return (
    <SettingsPage>
      <SettingsSection title="自分の名前">
        <CustomRow>
          <TextInput
            style={[s.input, onPhone && s.inputInList]}
            value={myName}
            onChangeText={setMyName}
            placeholder="相手に表示される名前"
            placeholderTextColor={c.muted}
          />
        </CustomRow>
      </SettingsSection>
      <SettingsSection title="アイコン">
        {onPhone ? (
          [
            <CustomRow key="avatar">
              <View style={s.avatarCenter}>
                <Avatar name={myName} file={myAvatar} size={64} />
              </View>
            </CustomRow>,
            <InlineAction key="change" label="アイコンを変更" onPress={pickAvatar} disabled={avatarBusy} />,
            myAvatar ? <InlineAction key="remove" label="アイコンを削除" danger onPress={removeAvatar} disabled={avatarBusy} /> : null,
          ]
        ) : (
          <CustomRow>
            <View style={[s.card, s.row]}>
              <Avatar name={myName} file={myAvatar} size={64} />
              <View style={s.avatarActions}>
                <Pressable style={s.avatarBtn} onPress={pickAvatar} disabled={avatarBusy} role="button">
                  <Text style={s.action}>アイコンを変更</Text>
                </Pressable>
                {myAvatar && (
                  <Pressable style={[s.avatarBtn, s.avatarBtnDanger]} onPress={removeAvatar} disabled={avatarBusy} role="button">
                    <Text style={s.dangerAction}>アイコンを削除</Text>
                  </Pressable>
                )}
              </View>
            </View>
          </CustomRow>
        )}
      </SettingsSection>
    </SettingsPage>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    avatarActions: { flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
    avatarCenter: { alignItems: 'center', paddingVertical: 4 },
    avatarBtn: {
      minHeight: 44,
      minWidth: 44,
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: 22,
      borderWidth: 1,
      borderColor: c.line,
      backgroundColor: c.background,
      alignItems: 'center',
      justifyContent: 'center',
    },
    avatarBtnDanger: { borderColor: c.danger },
    input: {
      backgroundColor: c.surface,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: c.line,
      paddingHorizontal: 14,
      paddingVertical: 12,
      fontSize: 16,
      color: c.text,
    },
    // Inside the iPhone's settings list, which draws the row itself.
    inputInList: { backgroundColor: 'transparent', borderWidth: 0, paddingHorizontal: 0 },
  });
