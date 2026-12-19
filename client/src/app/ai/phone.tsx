import { useState } from 'react';
import { Linking, Platform, Pressable, StyleSheet, Text, TextInput } from 'react-native';

import { Dialog } from '@/components/dialog';
import { ActionRow, CustomRow, PickerRow, SettingsPage, SettingsSection, TextRow, settingsStyles } from '@/components/settings-ui';
import { Palette, usePalette } from '@/constants/theme';
import { PageTitle } from '@/lib/page-nav';
import { PHONE_AI_NAME, chooseProvider, phoneChoice, savePhoneChoice } from '@/lib/phone-ai/ask';
import { KeyStoreClosedError, getKeyStore, keyTail } from '@/lib/phone-ai/key-store';
import { PROVIDER_LIST, getProvider } from '@/lib/phone-ai/providers';

export default function PhoneAiScreen() {
  const c = usePalette();
  const st = settingsStyles(c);
  const s = styles(c);
  const [choice, setChoice] = useState(phoneChoice());
  const provider = getProvider(choice.provider);
  const [saved, setSaved] = useState<string | null>(() => getKeyStore().get(choice.provider));
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  function pickProvider(id: string) {
    if (id === choice.provider) return;
    setChoice(chooseProvider(id));
    setSaved(getKeyStore().get(id));
    setTyped('');
    setError(null);
  }

  function saveKey() {
    const key = typed.trim();
    if (!key) return;
    try {
      getKeyStore().set(choice.provider, key);
      setSaved(key);
      setTyped('');
      setError(null);
    } catch (e) {
      setError(e instanceof KeyStoreClosedError ? e.message : 'APIキーを保存できませんでした。');
    }
  }

  const onPhone = Platform.OS === 'ios';
  const removeDialog = removing ? (
    <Dialog
      title="APIキーを削除しますか？"
      text="この端末からだけ消えます。使わないならAIの会社のサイトでも削除してください。"
      onClose={() => setRemoving(false)}
      buttons={[
        { label: 'キャンセル', variant: 'outlined', onPress: () => setRemoving(false) },
        {
          label: '削除',
          variant: 'danger',
          onPress: () => {
            getKeyStore().remove(choice.provider);
            setSaved(null);
            setRemoving(false);
          },
        },
      ]}
    />
  ) : null;

  return (
    <SettingsPage after={removeDialog}>
      <PageTitle title={saved ? PHONE_AI_NAME[choice.provider] : 'APIキーで追加'} />
      <SettingsSection title="AIの会社" headingRole>
        <PickerRow
          label="AIの会社"
          options={PROVIDER_LIST.map((p) => ({ value: p.id, label: p.name }))}
          value={choice.provider}
          onChange={pickProvider}
          testID="phone-provider"
          optionTestID="phone-provider"
        />
      </SettingsSection>

      <SettingsSection title="APIキー" headingRole>
        {onPhone ? (
          <ActionRow label={`${provider.name}のAPIキーを作る`} onPress={() => void Linking.openURL(provider.keyUrl)} />
        ) : (
          <CustomRow>
            <Pressable role="link" aria-label={`${provider.name}のAPIキーを作る`} onPress={() => void Linking.openURL(provider.keyUrl)}>
              <Text style={st.action}>{provider.name}のAPIキーを作る</Text>
            </Pressable>
          </CustomRow>
        )}
        {saved ? <TextRow>{`最後の4文字：${keyTail(saved)}`}</TextRow> : null}
        <CustomRow>
          <TextInput
            style={[s.input, onPhone && s.inputInList]}
            value={typed}
            onChangeText={(v) => {
              setTyped(v);
              setError(null);
            }}
            placeholder={saved ? '新しいAPIキーを入れる' : 'APIキーを入れる'}
            placeholderTextColor={c.muted}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            aria-label="APIキー"
          />
        </CustomRow>
        {error ? (
          <CustomRow>
            <Text style={s.warn}>{error}</Text>
          </CustomRow>
        ) : null}
        <ActionRow label="APIキーを保存" onPress={saveKey} disabled={!typed.trim()} />
        {saved ? <ActionRow label="APIキーを削除" danger onPress={() => setRemoving(true)} /> : null}
      </SettingsSection>

      <SettingsSection title="モデル" headingRole>
        <PickerRow
          label="モデル"
          options={provider.models.map((m) => ({ value: m.id, label: m.name }))}
          value={choice.model}
          onChange={(id) => {
            const next = { ...choice, model: id };
            savePhoneChoice(next);
            setChoice(next);
          }}
          testID="phone-model-select"
          optionTestID="phone-model-row"
        />
      </SettingsSection>
    </SettingsPage>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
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
    warn: { fontSize: 13, color: c.danger, lineHeight: 20 },
  });
