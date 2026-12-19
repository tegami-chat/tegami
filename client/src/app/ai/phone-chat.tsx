import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Stack, router, type Href } from 'expo-router';
import { HeaderHeightContext } from 'expo-router/react-navigation';
import { Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';

import { MenuSheet } from '@/components/menu-sheet';
import { PageStack } from '@/components/page-stack';
import { PhoneInfo } from '@/app/ai/phone-info';
import { INFO_BESIDE_MIN, useWide } from '@/lib/layout';
import { Palette, usePalette } from '@/constants/theme';
import { useInsets } from '@/lib/insets';
import { PHONE_AI_NAME, askPhoneAi, loadPhoneChat, phoneChoice, savePhoneChat, savePhoneChoice, type PhoneLine } from '@/lib/phone-ai/ask';
import { PhoneAiRefused, phoneAiStopped, plainReply, refusalText, selfSystem } from '@/lib/phone-ai/guard';
import { getKeyStore } from '@/lib/phone-ai/key-store';
import { ProviderError, getProvider } from '@/lib/phone-ai/providers';

/** The owner's own chat with the AI that runs from this phone (no friend is involved). */
export default function PhoneChatScreen() {
  const c = usePalette();
  const s = styles(c);
  const insets = useInsets();
  // The desktop layout opens the details in a column beside the chat (as a person's chat does), not as a screen over it.
  const wide = useWide();
  const { width: windowWidth } = useWindowDimensions();
  const [infoOpen, setInfoOpen] = useState(false);
  // While the keyboard is up it covers the home indicator, so the bar needs no room for it.
  const [keyboardUp, setKeyboardUp] = useState(false);
  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    const show = Keyboard.addListener('keyboardWillShow', () => setKeyboardUp(true));
    const hide = Keyboard.addListener('keyboardWillHide', () => setKeyboardUp(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  // Same as the chat screen: the navigation bar above is part of what the keyboard has to clear.
  const headerHeight = useContext(HeaderHeightContext) ?? 0;
  const [lines, setLines] = useState<PhoneLine[]>(() => loadPhoneChat());
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stopped, setStopped] = useState(phoneAiStopped());
  const [choice, setChoice] = useState(() => phoneChoice());
  const [picking, setPicking] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const scroll = useRef<ScrollView>(null);
  const hasKey = !!getKeyStore().get(phoneChoice().provider);

  useEffect(() => () => abort.current?.abort(), []);

  const send = useCallback(async () => {
    const t = text.trim();
    if (!t || busy) return;
    const next: PhoneLine[] = [...lines, { role: 'user', text: t, at: Math.floor(Date.now() / 1000) }];
    // The question shows at once and the box empties, so the screen never shows a reply with a question still waiting beside it.
    setLines(next.slice(-50));
    setText('');
    setBusy(true);
    setError(null);
    abort.current = new AbortController();
    try {
      const answer = await askPhoneAi({
        peer: 'self',
        system: selfSystem({
          model: getProvider(phoneChoice().provider).models.find((m) => m.id === phoneChoice().model)?.name ?? phoneChoice().model,
          company: getProvider(phoneChoice().provider).name,
          kind: PHONE_AI_NAME[phoneChoice().provider],
        }),
        messages: next.map((l) => ({ role: l.role, content: l.text })),
        signal: abort.current.signal,
      });
      const done: PhoneLine[] = [...next, { role: 'assistant', text: plainReply(answer), at: Math.floor(Date.now() / 1000) }];
      setLines(done.slice(-50));
      savePhoneChat(done);
    } catch (e) {
      // A question with no reply goes back to the box, so the next ask never carries two questions in a row.
      setLines(lines);
      setText((now) => now || t);
      if (e instanceof PhoneAiRefused || e instanceof ProviderError) setError(e.message);
      else if ((e as { name?: string })?.name !== 'AbortError') setError('返事をもらえませんでした。もう一度試してください。');
    } finally {
      setBusy(false);
      abort.current = null;
      setStopped(phoneAiStopped());
    }
  }, [text, busy, lines]);

  // Stops only the reply being written. Stopping every AI is in the AI settings, not here.
  const stop = useCallback(() => abort.current?.abort(), []);

  // "Thinking" belongs only to a question that has no reply yet.
  const waiting = busy && lines[lines.length - 1]?.role === 'user';
  const provider = getProvider(choice.provider);
  const modelName = provider.models.find((m) => m.id === choice.model)?.name ?? choice.model;

  return (
    <View style={s.withInfo}>
    <KeyboardAvoidingView style={s.fill} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={Platform.OS === 'web' ? 0 : headerHeight}>
      <Stack.Screen
        options={{
          title: PHONE_AI_NAME[choice.provider],
          ...(wide ? { headerLeft: () => null } : {}),
          headerRight: () => (
            <View style={s.headerRight}>
              <Pressable role="button" aria-label="モデルを選ぶ" testID="phone-model" style={s.model} onPress={() => setPicking(true)}>
                <Text style={s.modelText}>{modelName}</Text>
                <MaterialIcons name="arrow-drop-down" size={22} color={c.text} />
              </Pressable>
              <Pressable role="button" aria-label="メニュー" style={s.menu} onPress={() => (wide ? setInfoOpen((v) => !v) : router.push('/ai/phone-info' as Href))}>
                <MaterialIcons name="menu" size={24} color={c.text} />
              </Pressable>
            </View>
          ),
        }}
      />
      <ScrollView ref={scroll} style={s.fill} contentContainerStyle={s.body} onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}>
        {lines.map((l, i) => (
          <View key={`${l.at}-${i}`} style={[s.bubble, l.role === 'user' ? s.mine : s.theirs]}>
            <Text style={[s.bubbleText, l.role === 'user' && s.mineText]} selectable>
              {l.role === 'assistant' ? plainReply(l.text) : l.text}
            </Text>
          </View>
        ))}
        {waiting ? <Text style={s.note}>考えています</Text> : null}
        {error ? <Text style={s.warn}>{error}</Text> : null}
        {!hasKey ? <Text style={s.note}>{refusalText('noKey')}</Text> : null}
        {stopped ? <Text style={s.warn}>{refusalText('stopped')}</Text> : null}
      </ScrollView>
      <View style={[s.bar, { paddingBottom: 10 + (keyboardUp ? 0 : insets.bottom) }]}>
        <TextInput
          style={s.input}
          value={text}
          onChangeText={setText}
          placeholder="メッセージ"
          placeholderTextColor={c.muted}
          multiline
          aria-label="メッセージ"
        />
        {waiting ? (
          // While a reply is being written, the send button becomes the button that stops it.
          <Pressable role="button" aria-label="返事を止める" testID="phone-stop-reply" style={s.send} onPress={stop}>
            <MaterialIcons name="stop" size={22} color="#ffffff" />
          </Pressable>
        ) : (
          <Pressable role="button" aria-label="送る" style={[s.send, (!text.trim() || stopped) && s.off]} disabled={!text.trim() || stopped} onPress={() => void send()}>
            <MaterialIcons name="send" size={22} color="#ffffff" />
          </Pressable>
        )}
      </View>
      {picking ? (
        <MenuSheet
          onClose={() => setPicking(false)}
          items={provider.models.map((m) => ({
            label: m.name,
            testID: `phone-model-${m.id}`,
            checked: m.id === choice.model,
            onPress: () => {
              const next = { ...choice, model: m.id };
              savePhoneChoice(next);
              setChoice(next);
              setPicking(false);
            },
          }))}
        />
      ) : null}
    </KeyboardAvoidingView>
    {wide && infoOpen && (
      <View style={[s.infoPanel, windowWidth < INFO_BESIDE_MIN && s.infoOver]} role="complementary">
        <PageStack root={<PhoneInfo />} />
      </View>
    )}
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    withInfo: { flex: 1, flexDirection: 'row', backgroundColor: c.background },
    infoPanel: { width: 320, borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: c.line, backgroundColor: c.background },
    infoOver: { position: 'absolute', top: 0, right: 0, bottom: 0, zIndex: 60, boxShadow: '0 0 24px rgba(0,0,0,0.18)' },
    headerRight: { flexDirection: 'row', alignItems: 'center' },
    menu: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
    model: { flexDirection: 'row', alignItems: 'center', minHeight: 44, paddingLeft: 8 },
    modelText: { fontSize: 15, color: c.text },
    fill: { flex: 1, backgroundColor: c.background },
    body: { padding: 16, gap: 10, maxWidth: 560, width: '100%', alignSelf: 'center' },
    bubble: { maxWidth: '85%', borderRadius: 16, paddingHorizontal: 14, paddingVertical: 10 },
    mine: { alignSelf: 'flex-end', backgroundColor: c.accent },
    theirs: { alignSelf: 'flex-start', backgroundColor: c.surface, borderWidth: 1, borderColor: c.line },
    bubbleText: { fontSize: 16, color: c.text, lineHeight: 22 },
    mineText: { color: '#ffffff' },
    note: { fontSize: 13, color: c.muted, lineHeight: 20 },
    warn: { fontSize: 13, color: c.danger, lineHeight: 20 },
    bar: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, padding: 10, borderTopWidth: 1, borderTopColor: c.line, backgroundColor: c.background },
    input: { flex: 1, maxHeight: 120, minHeight: 44, backgroundColor: c.surface, borderRadius: 22, borderWidth: 1, borderColor: c.line, paddingHorizontal: 14, paddingVertical: 10, fontSize: 16, color: c.text },
    send: { width: 44, height: 44, borderRadius: 22, backgroundColor: c.accent, alignItems: 'center', justifyContent: 'center' },
    off: { opacity: 0.4 },
  });
