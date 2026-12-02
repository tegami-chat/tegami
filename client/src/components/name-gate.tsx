// Shown once, right after an account starts: what to call yourself. The name goes to friends
// on invite links and cards (settings > プロフィール changes it later). The name is needed to go on; a picture is not.
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import * as ImagePicker from 'expo-image-picker';
import { useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { Avatar } from '@/components/avatar';
import { Palette, usePalette } from '@/constants/theme';
import { useInsets } from '@/lib/insets';
import { pickedBlob } from '@/lib/picked';
import { k, load, save } from '@/lib/storage';
import { useTegami } from '@/lib/tegami';

/** Whether the person has been asked for a name on this account (kept per account). */
export function useNameAsked(): [boolean, () => void] {
  // Kept in memory as well: the stored copy is read back a moment after it is written.
  const [now, setNow] = useState(false);
  const asked = now || load<boolean>(k('nameAsked'), false);
  return [
    asked,
    () => {
      save(k('nameAsked'), true);
      setNow(true);
    },
  ];
}

export function NameGate({ onDone }: { onDone: () => void }) {
  const c = usePalette();
  const s = styles(c);
  const insets = useInsets();
  const { setMyName, myAvatar, setMyAvatar } = useTegami();
  const [name, setName] = useState('');
  const [avatarBusy, setAvatarBusy] = useState(false);
  const ready = name.trim().length > 0;

  function next() {
    if (!ready) return;
    setMyName(name.trim());
    onDone();
  }

  // The same way as settings > 名前とアイコン. A picture is not needed to go on: the first letter of the name stands in.
  async function pickAvatar() {
    if (avatarBusy) return;
    const picked = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 1 });
    const asset = picked.canceled ? null : picked.assets[0];
    if (!asset) return;
    setAvatarBusy(true);
    try {
      await setMyAvatar(await pickedBlob(asset));
    } catch {
      // Upload failed: the letter stays.
    } finally {
      setAvatarBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView style={s.page} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={[s.body, { paddingTop: 32 + insets.top, paddingBottom: 32 + insets.bottom }]} keyboardShouldPersistTaps="handled">
        <Text style={s.title} role="heading" aria-level={1}>
          プロフィールを設定
        </Text>
        <Pressable style={({ pressed }) => [s.avatar, pressed && s.pressed]} onPress={pickAvatar} disabled={avatarBusy} role="button" aria-label="アイコンを選ぶ" testID="name-gate-avatar">
          <Avatar name={name.trim()} file={myAvatar} size={96} />
          <View style={s.camera}>
            <MaterialIcons name="photo-camera" size={16} color={c.onAccent} />
          </View>
        </Pressable>
        <TextInput
          style={s.input}
          value={name}
          onChangeText={setName}
          placeholder="名前"
          placeholderTextColor={c.muted}
          maxLength={40}
          autoFocus
          autoCorrect={false}
          returnKeyType="next"
          onSubmitEditing={next}
          aria-label="自分の名前"
        />
        <Pressable style={({ pressed }) => [s.primary, !ready && s.off, pressed && s.pressed]} disabled={!ready} onPress={next} role="button">
          <Text style={s.primaryText}>次へ</Text>
        </Pressable>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    page: { flex: 1, backgroundColor: c.background },
    body: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: 16, paddingHorizontal: 24 },
    avatar: { width: 96, height: 96 },
    camera: { position: 'absolute', right: 0, bottom: 0, width: 30, height: 30, borderRadius: 15, backgroundColor: c.accent, borderWidth: 2, borderColor: c.background, alignItems: 'center', justifyContent: 'center' },
    title: { fontSize: 22, fontWeight: '700', color: c.text, textAlign: 'center' },
    input: {
      width: '100%',
      maxWidth: 320,
      backgroundColor: c.surface,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: c.line,
      paddingHorizontal: 14,
      paddingVertical: 12,
      fontSize: 17,
      color: c.text,
    },
    primary: { backgroundColor: c.accent, borderRadius: 999, height: 52, width: '100%', maxWidth: 320, alignItems: 'center', justifyContent: 'center' },
    primaryText: { color: c.onAccent, fontSize: 17, fontWeight: '600' },
    off: { opacity: 0.5 },
    pressed: { opacity: 0.6 },
  });
