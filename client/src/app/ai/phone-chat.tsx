import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Stack, router, type Href } from 'expo-router';
import { HeaderHeightContext } from 'expo-router/react-navigation';
import { Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';

import { AvatarSlot, BubbleBox, DayChip, FloatingDate, TimeSlot, ToBottom, bubbleMax, useToday } from '@/components/chat-bubble';
import { Dialog } from '@/components/dialog';
import { MenuSheet } from '@/components/menu-sheet';
import { PageStack } from '@/components/page-stack';
import { PhoneInfo } from '@/app/ai/phone-info';
import { INFO_BESIDE_MIN, useWide } from '@/lib/layout';
import { Palette, usePalette } from '@/constants/theme';
import { createScrollBus } from '@/lib/chat-scroll';
import { chatRuns, clockText, spaceAbove } from '@/lib/chat-time';
import { useInsets } from '@/lib/insets';
import { PHONE_AI_NAME, askPhoneAi, loadPhoneChat, phoneChoice, savePhoneChat, savePhoneChoice, type PhoneLine } from '@/lib/phone-ai/ask';
import { givePhoneConsent, phoneConsented } from '@/lib/phone-ai/consent';
import { PhoneAiRefused, phoneAiStopped, plainReply, refusalText, selfSystem } from '@/lib/phone-ai/guard';
import { getKeyStore, type ProviderId } from '@/lib/phone-ai/key-store';
import { ProviderError, getProvider } from '@/lib/phone-ai/providers';
import { openScope } from '@/lib/storage';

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
  // The reply takes a while: it is written only if the same account is still open.
  const [scope] = useState(openScope);
  const [lines, setLines] = useState<PhoneLine[]>(() => loadPhoneChat());
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stopped, setStopped] = useState(phoneAiStopped());
  const [choice, setChoice] = useState(() => phoneChoice());
  const [picking, setPicking] = useState(false);
  // The company waiting for the owner's permission before the first message goes to it.
  const [asking, setAsking] = useState<ProviderId | null>(null);
  const abort = useRef<AbortController | null>(null);
  const scroll = useRef<ScrollView>(null);
  const hasKey = !!getKeyStore().get(phoneChoice().provider);
  // The same look as the chat with a person: runs, a date label on each new day, the time beside a bubble.
  useToday();
  const runs = useMemo(() => chatRuns([...lines].reverse().map((l) => ({ at: l.at, from: l.role }))), [lines]);
  const [areaWidth, setAreaWidth] = useState(0);
  // The date that floats while the list scrolls, and the button back to the newest line. The list runs
  // from the top, so the distance from the bottom stands for the offset, and each row reports where it is.
  const [bus] = useState(() => createScrollBus());
  useEffect(() => () => bus.dispose(), [bus]);
  const rows = useRef<{ y: number; h: number }[]>([]);
  const view = useRef({ y: 0, h: 0 });
  const newest = lines.length - 1;
  const reportTop = useCallback(() => {
    // The topmost row in view, counted from the newest (the same index as the chat with a person).
    const { y } = view.current;
    const list = rows.current;
    let top = -1;
    for (let i = 0; i < list.length; i++) {
      if (list[i] && list[i].y + list[i].h > y) {
        top = i;
        break;
      }
    }
    if (top < 0) return;
    const token = [{ index: newest - top, isViewable: true }];
    bus.onAnyViewable(token);
    // Mostly in view: at most 15% above the top edge.
    bus.onFullViewable(list[top].y >= y - list[top].h * 0.15 ? token : []);
  }, [bus, newest]);

  useEffect(() => () => abort.current?.abort(), []);

  const send = useCallback(async () => {
    const t = text.trim();
    if (!t || busy) return;
    const { provider } = phoneChoice();
    // With no key nothing can be sent anyway, and askPhoneAi says what is missing.
    if (getKeyStore().get(provider) && !phoneConsented('self', provider)) {
      setAsking(provider);
      return;
    }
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
      if (scope.alive()) savePhoneChat(done);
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
      <View style={s.listArea}>
      <ScrollView
        ref={scroll}
        testID="phone-chat-list"
        style={s.fill}
        contentContainerStyle={s.body}
        onLayout={(e) => {
          setAreaWidth(Math.round(e.nativeEvent.layout.width));
          view.current.h = e.nativeEvent.layout.height;
        }}
        scrollEventThrottle={16}
        onScroll={(e) => {
          const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
          view.current = { y: contentOffset.y, h: layoutMeasurement.height };
          bus.onScroll(Math.max(0, contentSize.height - layoutMeasurement.height - contentOffset.y));
          reportTop();
        }}
        onContentSizeChange={() => {
          // Going to the end by itself is not the person scrolling.
          bus.quiet();
          scroll.current?.scrollToEnd({ animated: false });
        }}>
        {lines.map((l, i) => {
          const mine = l.role === 'user';
          const run = runs[lines.length - 1 - i] ?? { day: false, first: true };
          const time = <TimeSlot mine={mine} text={clockText(l.at)} />;
          return (
            <View key={`${l.at}-${i}`} style={{ paddingTop: spaceAbove(run) }} onLayout={(e) => (rows.current[i] = { y: e.nativeEvent.layout.y, h: e.nativeEvent.layout.height })}>
              {run.day ? (
                <View style={s.dayRow}>
                  <DayChip at={l.at} />
                </View>
              ) : null}
              <View style={[s.line, mine && s.lineMine]}>
                {!mine && <AvatarSlot show={run.first} name={PHONE_AI_NAME[choice.provider]} />}
                <View style={s.content}>
                  {mine ? time : null}
                  <BubbleBox mine={mine} tail={run.first} max={bubbleMax(Math.min(560, areaWidth || windowWidth))}>
                    <Text style={s.bubbleText} selectable>
                      {l.role === 'assistant' ? plainReply(l.text) : l.text}
                    </Text>
                  </BubbleBox>
                  {mine ? null : time}
                </View>
              </View>
            </View>
          );
        })}
        {waiting ? <Text style={s.note}>考えています</Text> : null}
        {error ? <Text style={s.warn}>{error}</Text> : null}
        {!hasKey ? <Text style={s.note}>{refusalText('noKey')}</Text> : null}
        {stopped ? <Text style={s.warn}>{refusalText('stopped')}</Text> : null}
      </ScrollView>
      <FloatingDate bus={bus} at={(i) => lines[newest - i]?.at} ownLabelAtTop={(i) => !!runs[i]?.day} />
      <ToBottom bus={bus} onPress={() => scroll.current?.scrollToEnd({ animated: true })} />
      </View>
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
            <MaterialIcons name="stop" size={22} color={c.onAccent} />
          </Pressable>
        ) : (
          <Pressable role="button" aria-label="送る" style={[s.send, (!text.trim() || stopped) && s.off]} disabled={!text.trim() || stopped} onPress={() => void send()}>
            <MaterialIcons name="send" size={22} color={c.onAccent} />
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
    {asking && (
      <Dialog
        title={`${getProvider(asking).name}にメッセージを送りますか？`}
        text={`ここに書いたメッセージを、この画面のこれまでのやりとりと一緒に、保存したAPIキーを使って${getProvider(asking).name}に送ります。${getProvider(asking).name}も読めます。`}
        onClose={() => setAsking(null)}
        buttons={[
          { label: 'キャンセル', variant: 'outlined', onPress: () => setAsking(null) },
          {
            label: '許可して送る',
            onPress: () => {
              givePhoneConsent('self', asking);
              setAsking(null);
              void send();
            },
          },
        ]}
      />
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
    listArea: { flex: 1 },
    body: { paddingHorizontal: 8, paddingVertical: 8, maxWidth: 560, width: '100%', alignSelf: 'center' },
    dayRow: { paddingBottom: 12 },
    line: { flexDirection: 'row', alignItems: 'flex-start', width: '100%' },
    lineMine: { justifyContent: 'flex-end', paddingRight: 6 },
    content: { flexDirection: 'row', alignItems: 'flex-end', flexShrink: 1 },
    bubbleText: { fontSize: 16, color: c.text, lineHeight: 22 },
    note: { fontSize: 13, color: c.muted, lineHeight: 20, marginTop: 10, marginHorizontal: 8 },
    warn: { fontSize: 13, color: c.danger, lineHeight: 20, marginTop: 10, marginHorizontal: 8 },
    bar: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, padding: 10, borderTopWidth: 1, borderTopColor: c.line, backgroundColor: c.background },
    input: { flex: 1, maxHeight: 120, minHeight: 44, backgroundColor: c.surface, borderRadius: 22, borderWidth: 1, borderColor: c.line, paddingHorizontal: 14, paddingVertical: 10, fontSize: 16, color: c.text },
    send: { width: 44, height: 44, borderRadius: 22, backgroundColor: c.accent, alignItems: 'center', justifyContent: 'center' },
    off: { opacity: 0.4 },
  });
