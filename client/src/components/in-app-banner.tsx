// While the app is open, a message from another chat shows for a few seconds at the top of the screen; a tap
// opens that chat. What is shown and when is decided in lib/in-app-banner.ts.

import { router, usePathname } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, AppState, PanResponder, Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { Avatar } from '@/components/avatar';
import { AiMark, previewText } from '@/components/chat-row';
import { Palette, usePalette } from '@/constants/theme';
import { tapLight } from '@/lib/haptics';
import { chatOfPath, liveFromAfter, pickBanner, type Front } from '@/lib/in-app-banner';
import { useInsets } from '@/lib/insets';
import { openChat, phoneList, useWide } from '@/lib/layout';
import { pushState } from '@/lib/push';
import { chatName, displayName, isGroup, personName, strangers, useTegami, type Message } from '@/lib/tegami';

const SHOWN_MS = 4_000;
const MOVE_MS = 220;
const native = Platform.OS !== 'web';

// Messages already shown or let pass, for as long as the app runs.
const done = new Set<string>();

/**
 * When the messages arriving started to be news (see lib/in-app-banner.ts Front). Kept by the screen that is
 * there from the start, so the relay's first answer is not missed while another screen stands in front.
 */
export function useFront(): Front {
  const { syncedAt } = useTegami();
  const [front, setFront] = useState<Front>(() => ({ since: AppState.currentState === 'background' ? null : Date.now(), liveFrom: null }));
  useEffect(() => {
    // Only the background counts as away: the iPhone's 'inactive' (Control Center) keeps the connection.
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') setFront({ since: null, liveFrom: null });
      else if (state === 'active') setFront((f) => (f.since === null ? { since: Date.now(), liveFrom: null } : f));
    });
    return () => sub.remove();
  }, []);
  useEffect(() => {
    setFront((f) => {
      const liveFrom = liveFromAfter(f, syncedAt);
      return liveFrom === f.liveFrom ? f : { ...f, liveFrom };
    });
  }, [syncedAt, front.since]);
  return front;
}

/** `quiet`: another screen is in front (the name screen). */
export function InAppBanner({ front, quiet }: { front: Front; quiet: boolean }) {
  const { since, liveFrom } = front;
  const c = usePalette();
  const s = styles(c);
  const insets = useInsets();
  const wide = useWide();
  const path = usePathname();
  const { me, messages, contacts, groups, blocked } = useTegami();
  const [shownId, setShownId] = useState<string | null>(null);
  const [y] = useState(() => new Animated.Value(0));
  const still = useRef(false);
  // The message on screen, for the animation (null: nothing is).
  const onScreen = useRef<string | null>(null);

  const found = !wide && !quiet && shownId ? messages.find((m) => m.id === shownId) : undefined;
  const message = found && !blocked.includes(found.peer) && !blocked.includes(found.from) ? found : null;
  const stranger = !!message && strangers(contacts, messages, groups, blocked).some((r) => r.peer === message.peer);

  useEffect(() => {
    void AccessibilityInfo.isReduceMotionEnabled().then((on) => (still.current = on));
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', (on) => (still.current = on));
    return () => sub.remove();
  }, []);

  // New messages: show the newest one the screen does not already show. The rest is let pass.
  useEffect(() => {
    if (liveFrom === null) return;
    const next = pickBanner(messages, { me, blocked, since, liveFrom, now: Date.now(), done, screen: { path, wide, phoneList: phoneList() } });
    for (const m of messages) if (m.got !== undefined && m.got > liveFrom) done.add(m.id);
    if (next && !quiet && pushState() === 'on') setShownId(next.id);
    // Only the messages are news; a change of screen alone shows nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, since, liveFrom]);

  // Gone once the person is in that chat by themselves, or the layout or the screen in front changes.
  useEffect(() => {
    if (!shownId) return;
    const chat = chatOfPath(path);
    const there = chat && !chat.info && messages.some((m) => m.id === shownId && m.peer === chat.peer);
    if (there || wide || quiet) setShownId(null);
  }, [shownId, path, wide, quiet, messages]);

  const leave = () => {
    if (still.current) return setShownId(null);
    Animated.timing(y, { toValue: -(insets.top + 160), duration: MOVE_MS, useNativeDriver: native }).start(({ finished }) => {
      if (finished) setShownId(null);
    });
  };
  const leaveRef = useRef(leave);
  useEffect(() => {
    leaveRef.current = leave;
  });

  // Slides in from above; a message that replaces the one shown stays in place and counts again.
  const id = message?.id ?? null;
  useEffect(() => {
    if (!id) {
      onScreen.current = null;
      return;
    }
    if (onScreen.current || still.current) {
      y.stopAnimation();
      y.setValue(0);
    } else {
      y.setValue(-(insets.top + 160));
      Animated.timing(y, { toValue: 0, duration: MOVE_MS, useNativeDriver: native }).start();
    }
    onScreen.current = id;
    tapLight();
    const t = setTimeout(() => leaveRef.current(), SHOWN_MS);
    return () => clearTimeout(t);
    // Only another message starts it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const [pan] = useState(() =>
    PanResponder.create({
      // An upward drag is the banner's; a tap stays the button's.
      onMoveShouldSetPanResponderCapture: (_, g) => g.dy < -6 && Math.abs(g.dy) > Math.abs(g.dx),
      onPanResponderMove: (_, g) => y.setValue(Math.min(0, g.dy)),
      onPanResponderRelease: (_, g) => {
        if (g.dy < -20 || g.vy < -0.5) leaveRef.current();
        else Animated.timing(y, { toValue: 0, duration: MOVE_MS, useNativeDriver: native }).start();
      },
      onPanResponderTerminate: () => y.setValue(0),
    }),
  );

  const words = message ? wordsOf(message, stranger) : null;
  function wordsOf(m: Message, unknown: boolean) {
    if (unknown) return { name: '知らない人から', body: '新しいメッセージがあります' };
    const contact = contacts.find((x) => x.pubkey === m.peer);
    const text = previewText(m);
    return {
      name: contact ? displayName(contact) : chatName(m.peer, contacts, groups),
      body: isGroup(m.peer) ? `${personName(m.from, contacts)}：${text}` : text,
    };
  }
  const spoken = words ? `${words.name} ${words.body}` : '';
  // VoiceOver is told; the browser reads the live region below.
  useEffect(() => {
    if (native && id) AccessibilityInfo.announceForAccessibility(spoken);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const open = () => {
    if (!message) return;
    const peer = message.peer;
    setShownId(null);
    if (stranger) {
      if (path !== '/strangers') router.push('/strangers');
      return;
    }
    const chat = chatOfPath(path);
    // On this chat's details: back to the chat under them, not a second copy of it.
    if (chat?.info && chat.peer === peer) router.dismissTo({ pathname: '/chat/[peer]', params: { peer } });
    else openChat(peer);
  };

  const group = message ? groups.find((g) => g.id === message.peer) : undefined;
  const avatar = message && !stranger ? (isGroup(message.peer) ? group?.avatar : contacts.find((x) => x.pubkey === message.peer)?.avatar) : undefined;

  return (
    <View style={[s.area, { paddingTop: insets.top + 8 }]} pointerEvents="box-none" aria-live="polite">
      {message && words && (
        <Animated.View style={[s.moving, { transform: [{ translateY: y }] }]} {...pan.panHandlers}>
          <Pressable style={s.card} role="button" testID="in-app-banner" onPress={open}>
            <Avatar name={stranger ? '?' : isGroup(message.peer) ? '◎' : words.name} file={avatar} size={40} />
            <View style={s.words}>
              <Text style={s.name} numberOfLines={1}>
                {words.name}
              </Text>
              <View style={s.line}>
                {message.ai && !stranger ? <AiMark /> : null}
                <Text style={s.body} numberOfLines={2}>
                  {words.body}
                </Text>
              </View>
            </View>
          </Pressable>
        </Animated.View>
      )}
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    // Above the screens, under the call (100) and the AI's questions (290, 300).
    area: { position: 'absolute', top: 0, left: 0, right: 0, paddingHorizontal: 12, zIndex: 50 },
    // In the browser an upward swipe on the banner must not scroll the page instead.
    moving: Platform.OS === 'web' ? ({ touchAction: 'none', userSelect: 'none' } as object) : {},
    card: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: c.line,
      backgroundColor: c.surface,
      boxShadow: '0px 6px 18px rgba(0, 0, 0, 0.24)',
    },
    words: { flex: 1, minWidth: 0 },
    name: { fontSize: 15, fontWeight: '600', color: c.text },
    line: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, marginTop: 2 },
    body: { flex: 1, fontSize: 14, lineHeight: 19, color: c.muted },
  });
