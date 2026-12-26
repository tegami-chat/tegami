import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import * as ImagePicker from 'expo-image-picker';
import { Stack, router, useFocusEffect, useIsFocused, useLocalSearchParams, type Href } from 'expo-router';
import { HeaderHeightContext } from 'expo-router/react-navigation';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactElement } from 'react';
import { FlatList, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';

import { AiBadge, NoAiBadge } from '@/components/ai-badge';
import { AiOnline, useAiAliveWatch } from '@/components/ai-online';
import { Avatar } from '@/components/avatar';
import { AvatarSlot, BubbleBox, Chip, DayChip, FloatingDate, TimeSlot, ToBottom, bubbleMax, useToday } from '@/components/chat-bubble';
import { BackButton } from '@/components/back-button';
import { ChatInfo } from '@/components/chat-info';
import { PageStack } from '@/components/page-stack';
import { Dialog } from '@/components/dialog';
import { FileAttachment, Photo, PhotoViewer, Stamp, Video, VideoViewer, Voice } from '@/components/photo';
import { ReportSheet } from '@/components/report-sheet';
import { Palette, usePalette } from '@/constants/theme';
import { pickedBlob } from '@/lib/picked';
import { AI_DRAFT_MESSAGES, markReadNoticeSeen, mayDraft, readNoticeSeen } from '@/lib/ai-draft';
import { chatNoAi, nothingToReadText } from '@/lib/ai-optout';
import { askPhoneAi, phoneChoice, usePhoneKeySaved } from '@/lib/phone-ai/ask';
import { givePhoneConsent, phoneConsented } from '@/lib/phone-ai/consent';
import { DRAFT_MESSAGES, PhoneAiRefused, buildDraft, phoneAiStopped, refusalText } from '@/lib/phone-ai/guard';
import type { ProviderId } from '@/lib/phone-ai/key-store';
import { ProviderError, getProvider } from '@/lib/phone-ai/providers';
import { aiStageAllows, getAiPermissions, useAiPermissionsNow } from '@/lib/ai-permissions';
import { aiApproved, everyoneIn, myAiMayRead } from '@/lib/ai-actions';
import { aiFeaturesShown } from '@/lib/features';
import { useCall } from '@/lib/calls';
import { cautionFor } from '@/lib/caution';
import { createScrollBus, reportTopRow } from '@/lib/chat-scroll';
import { chatRuns, clockText, spaceAbove } from '@/lib/chat-time';
import { isFeedback } from '@/lib/feedback';
import { MAX_FILE_BYTES } from '@/lib/files';
import { forwardKeepsFromAi } from '@/lib/forward';
import { tapLight } from '@/lib/haptics';
import { useInsets } from '@/lib/insets';
import { INFO_BESIDE_MIN, takeInfoWanted, useWide, type PressState } from '@/lib/layout';
import type { To } from '@/lib/page-nav';
import { useSettingsWindow } from '@/lib/settings-window';
import { AiConfirmNeededError, AiNotAllowedError, AiNothingToReadError, chatName, clock, isGroup, isMyAi, displayName, isPerson, personName, useTegami, type Message, type Stamp as StampItem } from '@/lib/tegami';

const SEND_ERROR = '送れませんでした。もう一度送ってください';
const VOICE_MAX_MS = 5 * 60 * 1000;
const AUDIO_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
const SWIPE_REPLY_PX = 60;
/** How long the chat waits for an AI friend's draft before saying it did not come. */
const AI_DRAFT_WAIT_MS = 3 * 60 * 1000;
/** The composer grows with its text up to this height, then scrolls inside. */
const INPUT_MAX_HEIGHT = 140;

function pickWebFile(accept?: string, capture?: string): Promise<File | null> {
  return new Promise((resolve) => {
    const el = document.createElement('input');
    el.type = 'file';
    if (accept) el.accept = accept;
    if (capture) el.setAttribute('capture', capture);
    el.style.display = 'none';
    document.body.appendChild(el);
    const done = (file: File | null) => {
      el.remove();
      resolve(file);
    };
    el.addEventListener('change', () => done(el.files?.[0] ?? null), { once: true });
    el.addEventListener('cancel', () => done(null), { once: true });
    el.click();
  });
}

/** How long a message stays marked after jumping to it. */
const HIGHLIGHT_MS = 2000;

// What forwards that have to wait say in the chat they go to, by account and chat, the newest last.
// Kept outside the screen: opening that chat makes a new one.
const forwardNotes = new Map<string, { text: string }[]>();
const forwardNoteListeners = new Set<() => void>();
/** Shows a note there. Returns the function that takes away this one only. */
function addForwardNote(key: string, text: string) {
  const note = { text };
  const put = (list: { text: string }[]) => {
    if (list.length) forwardNotes.set(key, list);
    else forwardNotes.delete(key);
    for (const listener of forwardNoteListeners) listener();
  };
  put([...(forwardNotes.get(key) ?? []), note]);
  return () => put((forwardNotes.get(key) ?? []).filter((n) => n !== note));
}
/**
 * Until the returned function is called, the browser asks before this page is reloaded or closed. Not in the
 * desktop app: its window would refuse to close without asking anything.
 */
function askBeforeLeaving() {
  if (Platform.OS !== 'web' || (window as { tegamiDesktop?: unknown }).tegamiDesktop) return () => {};
  const ask = (e: BeforeUnloadEvent) => e.preventDefault();
  window.addEventListener('beforeunload', ask);
  return () => window.removeEventListener('beforeunload', ask);
}
function onForwardNotes(listener: () => void) {
  forwardNoteListeners.add(listener);
  return () => void forwardNoteListeners.delete(listener);
}

export default function Chat() {
  const c = usePalette();
  const s = styles(c);
  // m: a message to jump to (from search).
  const { peer, m: focus } = useLocalSearchParams<{ peer: string; m?: string }>();
  const {
    me,
    myName,
    contacts,
    groups,
    blocked,
    block,
    unblock,
    messages,
    deleteMessage,
    send,
    sendPhoto,
    sendFile,
    sendVoice,
    forwardFile,
    stamps,
    recentStamps,
    moveStampToFront,
    makeStamp,
    addStamp,
    removeStamp,
    sendStamp,
    addContact,
    markRead,
    cancelSend,
    retrySend,
    askAiDraft,
    chatForAi,
    onAiDraft,
    myNoAi,
    aiGroups,
    aiMembersOf,
    inviteAiToGroup,
    answerAiInGroup,
    moves,
    acceptMove,
    dismissMove,
  } = useTegami();
  // What this screen offers and forwards follows the newest settings, written or not.
  const aiPermissions = useAiPermissionsNow();
  // Asking an AI friend for a reply draft (lib/ai-draft.ts): the ask it is waiting for, and
  // the AI whose first ask waits for the one-time notice about leaving the encryption.
  const [aiWaiting, setAiWaiting] = useState<{ id: string; ai: string } | null>(null);
  const [aiNotice, setAiNotice] = useState<string | null>(null);
  // The reply draft from the AI that runs on this phone with my own key (lib/phone-ai): waiting, and the company waiting for permission.
  const [phoneBusy, setPhoneBusy] = useState(false);
  // Asking for a draft first waits for the relay (chatForAi): the chat on screen may change meanwhile.
  const peerNow = useRef(peer);
  peerNow.current = peer;
  const askingFor = useRef<string | null>(null);
  const [phoneNotice, setPhoneNotice] = useState<ProviderId | null>(null);
  // The gate wants this one ask confirmed by the person (per-ask permission).
  const [aiConfirm, setAiConfirm] = useState<string | null>(null);
  // Why a draft could not be asked for: nothing in the chat may be given to the AI (lib/ai-optout.ts).
  const [aiNothing, setAiNothing] = useState<string | null>(null);
  // This chat's「AIに読ませない」: every message I send here gets the mark (this device only).
  const [noAiHere, setNoAiHere] = useState(false);
  // One of my AI friends I am about to invite into this group (every member must say yes).
  const [aiInviting, setAiInviting] = useState<string | null>(null);
  // A message waiting to be sent that was tapped: it offers to stop sending.
  const [offered, setOffered] = useState<string | null>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  // While the user is writing, the +, camera and photo buttons fold into one ">" so the
  // text field gets the width (as LINE does). Pressing ">" shows them again until the text changes.
  const [toolsShown, setToolsShown] = useState(false);
  // The header's call button opens a small menu to choose voice or video (as LINE).
  const [callMenuOpen, setCallMenuOpen] = useState(false);
  const [stampsOpen, setStampsOpen] = useState(false);
  const [stampDeleting, setStampDeleting] = useState<string | null>(null);
  const [stampOffer, setStampOffer] = useState<string | null>(null);
  const [replying, setReplying] = useState<Message | null>(null);
  const [forwarding, setForwarding] = useState<Message | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showToast = useCallback((msg: string, ms = 3000) => {
    setToast(msg);
    clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), ms);
  }, []);
  const forwardNote = useSyncExternalStore(
    onForwardNotes,
    () => forwardNotes.get(`${me}:${peer}`)?.at(-1)?.text ?? null,
    () => null,
  );
  // The message whose actions are shown: by long press/right click or by hovering (mouse).
  const [pressed, setPressed] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const input = useRef<TextInput>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recordPanel, setRecordPanel] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);
  const [recorded, setRecorded] = useState<{ blob: Blob; url: string; duration: number } | null>(null);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const recorderRef = useRef<{
    recorder: MediaRecorder;
    stream: MediaStream;
    chunks: BlobPart[];
    mimeType: string;
    startedAt: number;
    timer: ReturnType<typeof setInterval>;
    limitTimer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [viewingVideo, setViewingVideo] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [blockingPeer, setBlockingPeer] = useState<string | null>(null);
  const [unblocking, setUnblocking] = useState(false);
  const [reportTarget, setReportTarget] = useState<{ peer: string; messageId?: string } | null>(null);
  const [swiping, setSwiping] = useState<{ id: string; dx: number } | null>(null);
  // When the press that opened the panel by holding was released. The panel pushes the bubble
  // up (the list grows from the bottom), so that release lands on a cell: ignore its tap.
  const openedAt = useRef(0);
  const dragRef = useRef<{
    id: string;
    msg: Message;
    startX: number;
    startY: number;
    dx: number;
    moved: boolean;
    startedAt?: number;
    longTimer?: ReturnType<typeof setTimeout>;
    longFired?: boolean;
  } | null>(null);
  const list = useRef<FlatList>(null);
  const { supported, startCall } = useCall();
  // Desktop: the person's details open beside the chat (over it when the window is not wide
  // enough), files can be dropped on the chat, and Esc closes what is open.
  const wide = useWide();
  const insets = useInsets();
  // The phone apps use the system's top bar; the browser draws its own (below).
  const nativeBar = Platform.OS !== 'web';
  const headerHeight = useContext(HeaderHeightContext) ?? 0;
  const { width: windowWidth } = useWindowDimensions();
  const [infoOpen, setInfoOpen] = useState(false);
  const [infoFirst, setInfoFirst] = useState<To | undefined>(undefined);
  const settingsOpen = useSettingsWindow().open;
  const [dragging, setDragging] = useState(false);
  const [dropped, setDropped] = useState<File[] | null>(null);
  const dropArea = useRef<View>(null);

  const group = !!peer && isGroup(peer);
  const isBlocked = !!peer && !group && blocked.includes(peer);
  const contact = contacts.find((x) => x.pubkey === peer);
  useAiAliveWatch(!!contact && isMyAi(contact));
  const groupInfo = group ? groups.find((g) => g.id === peer) : undefined;
  // Taken out of a Tegami group by someone: the chat stays, but nothing can be sent.
  const notMember = !!groupInfo?.left;
  // 1:1 with a person (an AI friend cannot pick up). Groups later.
  const canCall = supported && !group && !!contact && !contact.model && !isBlocked;
  const thread = useMemo(() => messages.filter((m) => m.peer === peer).reverse(), [messages, peer]);
  useFocusEffect(
    useCallback(() => {
      setNoAiHere(!!peer && chatNoAi(peer));
    }, [peer]),
  );
  // The mark on my messages is for a chat with a person; with my own setting on, every message has it.
  const canMarkNoAi = (group || (!!contact && !contact.model)) && !myNoAi;
  // AI friends allowed to read this chat and draft a reply. Only a 1:1 chat with a person.
  const draftAis = useMemo(() => {
    if (!aiFeaturesShown || !peer || group || !contact || !isPerson(contact) || isBlocked) return [];
    const isFriend = (pk: string) => contacts.some((x) => x.pubkey === pk && isPerson(x)) && !blocked.includes(pk);
    return contacts.filter((x) => isMyAi(x) && mayDraft(aiPermissions, x, peer, isFriend));
  }, [peer, group, contact, isBlocked, contacts, blocked, aiPermissions]);
  // The phone's own AI: only when a key is saved, and only in a 1:1 chat with a person.
  const phoneKeySaved = usePhoneKeySaved();
  const canPhoneAsk = aiFeaturesShown && phoneKeySaved &&!!peer && !group && !!contact && isPerson(contact) && !isBlocked;
  // AIs invited into this group, or called into this 1:1 chat (lib/ai-actions.ts), and my AI
  // friends I could invite. Every member (in a 1:1 chat: the other person) must say yes.
  const withPerson = group || (!!contact && isPerson(contact) && !isBlocked);
  const groupAis = useMemo(() => {
    if (!aiFeaturesShown || !peer || !withPerson || !me) return [];
    // A Tegami group (g-<gid>) is agreed with by the people in it now.
    const members = aiMembersOf(peer);
    if (!members) return [];
    const everyone = everyoneIn(members, me);
    return Object.entries(aiGroups[everyone] ?? {}).map(([ai, e]) => ({
      ai,
      ...e,
      approved: aiApproved(e, everyone),
      yes: everyone.split(',').filter((m) => e.answers[m]?.yes === true).length,
      total: everyone.split(',').length,
      refused: everyone.split(',').some((m) => e.answers[m]?.yes === false),
      mine: e.answers[me]?.yes,
    }));
  }, [peer, withPerson, me, aiGroups, aiMembersOf, group]);
  const invitableAis = useMemo(() => {
    if (!aiFeaturesShown || !withPerson) return [];
    return contacts.filter(
      // AI in a group (or called into a 1:1 chat) is a later stage (AI_STAGE).
      (x) => aiStageAllows('group') && isMyAi(x) && myAiMayRead(aiPermissions, x) && !groupAis.some((g) => g.ai === x.pubkey && !g.refused),
    );
  }, [withPerson, contacts, aiPermissions, groupAis]);
  const byId = useMemo(() => new Map(thread.map((m, i) => [m.id, i])), [thread]);
  const friends = useMemo(() => new Set(contacts.map((x) => x.pubkey)), [contacts]);
  // Shown once per chat above the first money/link message from someone who is not a friend.
  const firstCautionId = useMemo(
    () =>
      messages.find(
        (m) => m.peer === peer && m.from !== me && !m.file && !m.call && !friends.has(m.from) && !isFeedback(m.from) && cautionFor(m.text),
      )?.id ?? null,
    [messages, peer, me, friends],
  );
  // Runs and days of the list (newest first), and the date that floats while it scrolls.
  const today = useToday();
  const runs = useMemo(() => chatRuns(thread, firstCautionId ? new Set([firstCautionId]) : undefined), [thread, firstCautionId]);
  const [bus] = useState(() => createScrollBus());
  // iPhone: the list itself knows which rows are in view, also far up a long chat. (In the browser it
  // keeps old places when a new message moves the rows, so there onScroll reads the page instead.)
  type Viewable = { viewableItems: { index: number | null; isViewable: boolean }[] };
  const [viewability] = useState(() => [
    { viewabilityConfig: { itemVisiblePercentThreshold: 1 }, onViewableItemsChanged: ({ viewableItems }: Viewable) => bus.onAnyViewable(viewableItems) },
    { viewabilityConfig: { itemVisiblePercentThreshold: 93 }, onViewableItemsChanged: ({ viewableItems }: Viewable) => bus.onFullViewable(viewableItems) },
  ]);
  useEffect(() => () => bus.dispose(), [bus]);
  // A new message moves the list a little (and opening the chat does): that is not the person scrolling.
  const newest = thread[0]?.id;
  useEffect(() => bus.quiet(), [bus, newest]);
  // The width of the messages' area: bubbles take about 70% of it.
  const [areaWidth, setAreaWidth] = useState(0);
  const maxBubble = bubbleMax(areaWidth || windowWidth);
  const forwardTargets = useMemo(
    () => [
      ...contacts.filter((x) => !blocked.includes(x.pubkey)).map((x) => ({ room: x.pubkey, name: personName(x.pubkey, contacts) })),
      ...groups.map((g) => ({ room: g.id, name: chatName(g.id, contacts, groups) })),
    ],
    [contacts, blocked, groups],
  );

  useEffect(() => {
    setReportTarget(null);
    setBlockingPeer(null);
    setUnblocking(false);
    setDeletingId(null);
    setForwarding(null);
    setReplying(null);
    setPressed(null);
    setHovered(null);
    setToast(null);
    setPlusOpen(false);
    setStampsOpen(false);
    setStampDeleting(null);
    setStampOffer(null);
    setError(null);
  }, [peer]);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);

  // Web: a textarea keeps the height of one row. Measure the text after every change and grow
  // (or shrink) to fit, up to INPUT_MAX_HEIGHT. Native multiline inputs grow by themselves.
  useLayoutEffect(() => {
    if (Platform.OS !== 'web') return;
    const el = input.current as unknown as HTMLTextAreaElement | null;
    if (!el?.style) return;
    el.style.height = 'auto';
    const border = el.offsetHeight - el.clientHeight;
    const full = el.scrollHeight + border;
    el.style.height = `${Math.min(full, INPUT_MAX_HEIGHT)}px`;
    el.style.overflowY = full > INPUT_MAX_HEIGHT ? 'auto' : 'hidden';
  }, [draft, peer, recordPanel]);

  const askDraft = useCallback(
    async (ai: string, confirmed = false) => {
      setPlusOpen(false);
      if (!peer || askingFor.current === peer) return;
      if (!readNoticeSeen()) {
        setAiNotice(ai);
        return;
      }
      askingFor.current = peer;
      try {
        const id = await askAiDraft(ai, peer, confirmed);
        if (peerNow.current === peer) setAiWaiting({ id, ai });
      } catch (e) {
        if (peerNow.current !== peer) return;
        if (e instanceof AiConfirmNeededError) {
          setAiConfirm(ai);
          return;
        }
        if (e instanceof AiNothingToReadError) {
          setAiNothing(nothingToReadText(e.reason, contact ? displayName(contact) : ''));
          return;
        }
        if (e instanceof AiNotAllowedError && e.message === 'stopped') showToast(refusalText('stopped'), 5000);
        else showToast(e instanceof AiNotAllowedError ? 'AIの権限で止めました。「AI」のタブで許可を変えられます。' : '頼めませんでした。もう一度試してください。');
      } finally {
        if (askingFor.current === peer) askingFor.current = null;
      }
    },
    [peer, askAiDraft, showToast, contact],
  );
  const phoneAsk = useCallback(
    async () => {
      setPlusOpen(false);
      if (!peer || !me || phoneBusy) return;
      const { provider } = phoneChoice();
      if (!phoneConsented('draft', provider)) {
        setPhoneNotice(provider);
        return;
      }
      setPhoneBusy(true);
      try {
        const now = await chatForAi();
        if (peerNow.current !== peer) return;
        const friend = now.contacts.find((x) => x.pubkey === peer);
        const built = buildDraft(
          now.messages.filter((m) => m.peer === peer),
          friend,
          me,
          now.contacts,
        );
        if ('refused' in built) {
          setAiNothing(nothingToReadText(built.refused, friend ? displayName(friend) : ''));
          return;
        }
        const answer = await askPhoneAi({ peer, system: built.system, messages: built.messages });
        if (peerNow.current !== peer) return;
        // Stopped while the answer was coming: it does not enter the composer.
        if (phoneAiStopped()) {
          showToast(refusalText('stopped'), 5000);
          return;
        }
        const text = answer.trim();
        if (!text) {
          showToast('返事の下書きが届きませんでした。もう一度試してください。');
          return;
        }
        setDraft((cur) => (cur.trim() ? `${cur}
${text}` : text));
        input.current?.focus();
      } catch (e) {
        if (e instanceof PhoneAiRefused || e instanceof ProviderError) showToast(e.message, 5000);
        else showToast('AIに返事の下書きを頼めませんでした。もう一度試してください。');
      } finally {
        setPhoneBusy(false);
      }
    },
    [peer, me, phoneBusy, chatForAi, showToast],
  );
  // A different chat: a draft asked for in the last one does not belong here.
  useEffect(() => setAiWaiting(null), [peer]);
  // The draft goes into the composer only. Nothing is sent until the person presses send.
  useEffect(() => {
    if (!aiWaiting) return;
    const off = onAiDraft((d) => {
      if (d.re !== aiWaiting.id || d.ai !== aiWaiting.ai || !d.text.trim()) return;
      // Stopped while the AI was writing (the stop may not have reached its computer).
      if (phoneAiStopped()) {
        setAiWaiting(null);
        showToast(refusalText('stopped'), 5000);
        return;
      }
      setDraft((cur) => (cur.trim() ? `${cur}\n${d.text.trim()}` : d.text.trim()));
      setAiWaiting(null);
      input.current?.focus();
    });
    const t = setTimeout(() => {
      setAiWaiting(null);
      showToast('下書きが届きませんでした。もう一度試してください。');
    }, AI_DRAFT_WAIT_MS);
    return () => {
      off();
      clearTimeout(t);
    };
  }, [aiWaiting, onAiDraft, showToast]);

  const nameOf = (pubkey: string) => (pubkey === me ? myName || '自分' : personName(pubkey, contacts));
  const firstLine = (m: Message) =>
    m.stamp
      ? 'スタンプ'
      : m.file
        ? m.file.name || (m.file.type.startsWith('video/') ? '動画' : m.file.type.startsWith('audio/') ? '音声メッセージ' : '写真')
        : m.text.split('\n')[0];

  /** Scrolls to a message on this device and marks it for a moment. */
  const jumpTo = useCallback(
    (id: string) => {
      const index = byId.get(id);
      if (index === undefined) return;
      list.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true });
      setHighlight(id);
      clearTimeout(highlightTimer.current);
      highlightTimer.current = setTimeout(() => setHighlight(null), HIGHLIGHT_MS);
    },
    [byId],
  );
  useEffect(() => () => clearTimeout(highlightTimer.current), []);

  // Opened from a search result: jump to that message once it is here.
  const jumped = useRef<string | null>(null);
  useEffect(() => {
    if (!focus || jumped.current === focus || !byId.has(focus)) return;
    jumped.current = focus;
    // After the list has laid out its first rows.
    const t = setTimeout(() => jumpTo(focus), 50);
    return () => clearTimeout(t);
  }, [focus, byId, jumpTo]);

  // Leaving a message hides its actions a moment later, so the mouse can reach them.
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hoverIn = (id: string) => {
    clearTimeout(hoverTimer.current);
    setHovered(id);
  };
  const hoverOut = (id: string) => {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => setHovered((h) => (h === id ? null : h)), 300);
  };
  useEffect(() => () => clearTimeout(hoverTimer.current), []);

  // Tapping outside the message action panel closes it.
  useEffect(() => {
    if ((!pressed && !hovered) || Platform.OS !== 'web') return;
    const onDown = (e: Event) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest?.('[data-testid="message-panel"], [data-testid="hover-tools"]')) return;
      clearTimeout(hoverTimer.current);
      setPressed(null);
      setHovered(null);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown, { passive: true });
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
    };
  }, [pressed, hovered]);

  const startReply = useCallback((m: Message) => {
    setReplying(m);
    setForwarding(null);
    setReportTarget(null);
    setPressed(null);
    clearTimeout(hoverTimer.current);
    setHovered(null);
    setToast(null);
    input.current?.focus();
  }, []);

  // Pointer/touch swipe right (> 60 px) on a message starts a reply.
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const moveAt = (clientX: number, clientY: number) => {
      const d = dragRef.current;
      if (!d) return;
      const dx = clientX - d.startX;
      const dy = clientY - d.startY;
      if (!d.moved && Math.hypot(dx, dy) > 8) {
        d.moved = true;
        clearTimeout(d.longTimer);
      }
      if (d.moved) {
        window.getSelection?.()?.removeAllRanges();
      }
      if (dx > 8 && dx > Math.abs(dy)) {
        d.dx = dx;
        setSwiping({ id: d.id, dx: Math.min(dx, 96) });
      } else if (d.dx > 0) {
        d.dx = 0;
        setSwiping(null);
      }
    };
    const onPointerMove = (e: MouseEvent) => moveAt(e.clientX, e.clientY);
    const onTouchMove = (e: TouchEvent) => {
      const t = e.touches?.[0];
      if (t) moveAt(t.clientX, t.clientY);
    };
    const onUp = () => {
      const d = dragRef.current;
      if (!d) return;
      clearTimeout(d.longTimer);
      if (d.longFired) openedAt.current = Date.now();
      dragRef.current = null;
      setSwiping(null);
      if (d.dx > SWIPE_REPLY_PX) startReply(d.msg);
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('mousemove', onPointerMove);
    window.addEventListener('touchmove', onTouchMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('touchend', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('touchcancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('mousemove', onPointerMove);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('touchend', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('touchcancel', onUp);
    };
  }, [startReply]);

  function beginRowPointer(item: Message, clientX: number, clientY: number, button?: number) {
    if (button !== undefined && button !== 0) return;
    if (dragRef.current?.id === item.id && Date.now() - (dragRef.current.startedAt ?? 0) < 50) return;
    if (dragRef.current?.longTimer) clearTimeout(dragRef.current.longTimer);
    const longTimer = setTimeout(() => {
      if (dragRef.current && !dragRef.current.moved) {
        dragRef.current.longFired = true;
        setPressed(item.id);
      }
    }, 450);
    dragRef.current = {
      id: item.id,
      msg: item,
      startX: clientX,
      startY: clientY,
      dx: 0,
      moved: false,
      startedAt: Date.now(),
      longTimer,
    };
  }

  async function copyMessage(m: Message) {
    try {
      await navigator.clipboard.writeText(m.text);
      setPressed(null);
      setHovered(null);
      showToast('コピーしました', 1500);
    } catch {}
  }

  function startForward(m: Message) {
    setForwarding(m);
    setReplying(null);
    setReportTarget(null);
    setPressed(null);
    clearTimeout(hoverTimer.current);
    setHovered(null);
    setToast(null);
  }

  async function forwardTo(target: string) {
    if (!forwarding) return;
    const m = forwarding;
    setForwarding(null);
    // The other chat opens first: waiting below must not move the screen later, after the person went elsewhere.
    if (target !== peer) router.replace({ pathname: '/chat/[peer]', params: { peer: target } });
    // Someone else's words must not reach an AI as mine (lib/forward.ts).
    // To my own AIs only: the friends' marks against AIs are taken after the relay is read.
    const toMyAis = m.from !== me && target.split(',').every((ai) => contacts.some((x) => x.pubkey === ai && x.mine));
    // Nothing is sent when the account was closed during the wait (chatForAi throws then).
    // A wait that takes a while says so; a quick one does not flash.
    const noteKey = `${me}:${target}`;
    let shown: (() => void) | undefined;
    const slow = toMyAis ? setTimeout(() => (shown = addForwardNote(noteKey, '転送しています。')), 300) : undefined;
    // What waits is only in memory: a reload would drop it without a word.
    const free = toMyAis ? askBeforeLeaving() : undefined;
    let failed = false;
    try {
      const friends = toMyAis ? await chatForAi().then((now) => now.contacts, () => null) : contacts;
      if (!friends) {
        failed = true;
        return;
      }
      const keep = !me || forwardKeepsFromAi(m, { me, contacts: friends, target, blocked, permissions: getAiPermissions() });
      if (m.file) await forwardFile(target, m.file, m.stamp, keep);
      else await send(target, m.text, undefined, keep);
    } finally {
      clearTimeout(slow);
      free?.();
      shown?.();
      if (failed) setTimeout(addForwardNote(noteKey, '転送できませんでした。もう一度試してください。'), 3000);
    }
  }

  // What is on the screen is read. Only on this device; nobody is told (no read receipts).
  const focused = useIsFocused();
  // Opened from the settings window (the list of what each chat decided): the details open beside the chat.
  useEffect(() => {
    const wanted = wide && peer && focused ? takeInfoWanted(peer) : null;
    if (!wanted) return;
    setInfoFirst(wanted.to);
    setInfoOpen(true);
  }, [wide, peer, focused]);
  useEffect(() => {
    if (!infoOpen) setInfoFirst(undefined);
  }, [infoOpen]);
  const [visible, setVisible] = useState(() => globalThis.document?.visibilityState !== 'hidden');
  useEffect(() => {
    const doc = globalThis.document;
    if (!doc?.addEventListener) return;
    const on = () => setVisible(doc.visibilityState !== 'hidden');
    doc.addEventListener('visibilitychange', on);
    return () => doc.removeEventListener('visibilitychange', on);
  }, []);
  useEffect(() => {
    if (peer && focused && visible) markRead(peer);
  }, [peer, focused, visible, thread, markRead]);

  const stopRecorder = useCallback(() => {
    const r = recorderRef.current;
    if (!r) return null;
    recorderRef.current = null;
    clearInterval(r.timer);
    clearTimeout(r.limitTimer);
    setRecording(false);
    return r;
  }, []);

  const clearRecorded = useCallback(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
    }
    setPreviewPlaying(false);
    setRecorded((prev) => {
      if (prev?.url) URL.revokeObjectURL(prev.url);
      return null;
    });
  }, []);

  const cancelRecording = useCallback(() => {
    const r = stopRecorder();
    if (r) {
      r.recorder.onstop = null;
      r.recorder.ondataavailable = null;
      if (r.recorder.state !== 'inactive') {
        try {
          r.recorder.stop();
        } catch {}
      }
      r.stream.getTracks().forEach((t) => t.stop());
    }
    clearRecorded();
    setRecordingSec(0);
    setRecordPanel(false);
  }, [stopRecorder, clearRecorded]);

  useEffect(() => () => cancelRecording(), [peer, cancelRecording]);

  const stopRecordingToPreview = useCallback(async () => {
    const r = stopRecorder();
    if (!r) return;
    const duration = Math.max(1, Math.round((Date.now() - r.startedAt) / 1000));
    try {
      const blob = await new Promise<Blob>((resolve, reject) => {
        const done = () => {
          r.stream.getTracks().forEach((t) => t.stop());
          resolve(new Blob(r.chunks, { type: r.recorder.mimeType || r.mimeType || 'audio/webm' }));
        };
        if (r.recorder.state === 'inactive') {
          done();
          return;
        }
        r.recorder.onstop = done;
        r.recorder.onerror = () => {
          r.stream.getTracks().forEach((t) => t.stop());
          reject(new Error('recording failed'));
        };
        r.recorder.stop();
      });
      const url = URL.createObjectURL(blob);
      setRecordingSec(duration);
      setRecorded({ blob, url, duration });
    } catch {
      setError(SEND_ERROR);
    }
  }, [stopRecorder]);

  const finishRecording = useCallback(async () => {
    if (!peer || sending) return;
    let blob: Blob | null = null;
    let duration = 1;
    const r = stopRecorder();
    if (r) {
      duration = Math.max(1, Math.round((Date.now() - r.startedAt) / 1000));
      try {
        blob = await new Promise<Blob>((resolve, reject) => {
          const done = () => {
            r.stream.getTracks().forEach((t) => t.stop());
            resolve(new Blob(r.chunks, { type: r.recorder.mimeType || r.mimeType || 'audio/webm' }));
          };
          if (r.recorder.state === 'inactive') {
            done();
            return;
          }
          r.recorder.onstop = done;
          r.recorder.onerror = () => {
            r.stream.getTracks().forEach((t) => t.stop());
            reject(new Error('recording failed'));
          };
          r.recorder.stop();
        });
      } catch {
        setError(SEND_ERROR);
        return;
      }
    } else if (recorded) {
      blob = recorded.blob;
      duration = recorded.duration;
    }
    if (!blob) return;
    clearRecorded();
    setRecordingSec(0);
    setRecordPanel(false);
    setSending(true);
    setError(null);
    try {
      await sendVoice(peer, blob, duration, replying?.id);
      setReplying(null);
    } catch {
      setError(SEND_ERROR);
    } finally {
      setSending(false);
    }
  }, [stopRecorder, recorded, clearRecorded, peer, sending, sendVoice, replying]);

  function openRecordPanel() {
    if (!peer || sending || isBlocked) return;
    setError(null);
    setPlusOpen(false);
    setStampsOpen(false);
    setStampDeleting(null);
    setPressed(null);
    setHovered(null);
    clearRecorded();
    setRecordingSec(0);
    setRecordPanel(true);
  }

  async function startRecording() {
    if (!peer || sending || isBlocked || recording) return;
    setError(null);
    clearRecorded();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType =
        AUDIO_TYPES.find((t) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(t)) ?? '';
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };
      const startedAt = Date.now();
      setRecordingSec(0);
      setRecording(true);
      const timer = setInterval(() => {
        setRecordingSec(Math.floor((Date.now() - startedAt) / 1000));
      }, 250);
      const limitTimer = setTimeout(() => {
        void stopRecordingToPreview();
      }, VOICE_MAX_MS);
      recorderRef.current = { recorder, stream, chunks, mimeType, startedAt, timer, limitTimer };
      recorder.start();
    } catch {
      setError(SEND_ERROR);
    }
  }

  function togglePreview() {
    const el = previewAudioRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  }

  async function sendPickedMedia(blob: Blob | null) {
    if (!blob || !peer) return;
    if (blob.type.startsWith('video/') && blob.size > MAX_FILE_BYTES) {
      showToast('10MBを超える動画は送れません');
      return;
    }
    setSending(true);
    setError(null);
    try {
      await sendPhoto(peer, blob, replying?.id);
      setReplying(null);
    } catch {
      setError(SEND_ERROR);
    } finally {
      setSending(false);
    }
  }

  async function takePhoto() {
    if (!peer || sending || isBlocked) return;
    setPlusOpen(false);
    let blob: Blob | null = null;
    if (Platform.OS === 'web') {
      blob = await pickWebFile('image/*,video/*', 'environment');
    } else {
      const picked = await ImagePicker.launchCameraAsync({ mediaTypes: ['images', 'videos'], quality: 1 });
      const asset = picked.canceled ? null : picked.assets[0];
      if (asset) blob = await pickedBlob(asset);
    }
    await sendPickedMedia(blob);
  }

  async function pickPhoto() {
    if (!peer || sending || isBlocked) return;
    setPlusOpen(false);
    let blob: Blob | null = null;
    if (Platform.OS === 'web') {
      blob = await pickWebFile('image/*,video/*');
    } else {
      const picked = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images', 'videos'], quality: 1 });
      const asset = picked.canceled ? null : picked.assets[0];
      if (asset) blob = await pickedBlob(asset);
    }
    await sendPickedMedia(blob);
  }

  async function pickFile() {
    if (!peer || sending || isBlocked || Platform.OS !== 'web') return;
    setPlusOpen(false);
    const file = await pickWebFile();
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      showToast('10MBを超えるファイルは送れません');
      return;
    }
    setSending(true);
    setError(null);
    try {
      await sendFile(peer, file, file.name || 'file', replying?.id);
      setReplying(null);
    } catch {
      setError(SEND_ERROR);
    } finally {
      setSending(false);
    }
  }

  /** Files dropped on the chat (desktop), after the person said yes: photos and videos as media, the rest as files. */
  async function sendDropped(files: File[]) {
    setDropped(null);
    if (!peer || isBlocked) return;
    const tooBig = files.filter((f) => f.size > MAX_FILE_BYTES && !f.type.startsWith('image/'));
    if (tooBig.length) showToast('10MBを超えるファイルは送れません');
    const ok = files.filter((f) => !tooBig.includes(f));
    if (!ok.length) return;
    setSending(true);
    setError(null);
    try {
      for (const f of ok) {
        if (f.type.startsWith('image/') || f.type.startsWith('video/')) await sendPhoto(peer, f, replying?.id);
        else await sendFile(peer, f, f.name || 'file', replying?.id);
      }
      setReplying(null);
    } catch {
      setError(SEND_ERROR);
    } finally {
      setSending(false);
    }
  }

  // Dropping files on the chat: the drop area is the chat's own element on the web.
  useEffect(() => {
    const el = dropArea.current as unknown as HTMLElement | null;
    if (!wide || !el || typeof el.addEventListener !== 'function') return;
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      setDragging(true);
    };
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    const leave = () => {
      depth = Math.max(0, depth - 1);
      if (!depth) setDragging(false);
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length && !isBlocked) setDropped(files);
    };
    el.addEventListener('dragenter', enter);
    el.addEventListener('dragover', over);
    el.addEventListener('dragleave', leave);
    el.addEventListener('drop', drop);
    return () => {
      el.removeEventListener('dragenter', enter);
      el.removeEventListener('dragover', over);
      el.removeEventListener('dragleave', leave);
      el.removeEventListener('drop', drop);
    };
  }, [wide, isBlocked]);

  // Esc closes the innermost thing that is open: the message menu, the reply, then the details.
  useEffect(() => {
    // Only the chat on screen (a chat under a settings page stays mounted, out of sight).
    if (!wide || !focused || typeof document === 'undefined') return;
    const onKey = (e: KeyboardEvent) => {
      // The settings window over the chat takes Esc itself.
      if (e.key !== 'Escape' || e.defaultPrevented || viewing || viewingVideo || settingsOpen) return;
      if (pressed) setPressed(null);
      else if (replying) setReplying(null);
      else if (infoOpen) setInfoOpen(false);
      else return;
      e.preventDefault();
    };
    // Capture: a text field stops its keys from bubbling up (react-native-web).
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [wide, focused, pressed, replying, infoOpen, viewing, viewingVideo, settingsOpen]);

  async function createStamp() {
    if (!peer || sending || isBlocked) return;
    const picked = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 1 });
    const asset = picked.canceled ? null : picked.assets[0];
    if (!asset) return;
    setSending(true);
    setError(null);
    try {
      const blob = await pickedBlob(asset);
      await makeStamp(blob);
    } catch {
      setError(SEND_ERROR);
    } finally {
      setSending(false);
    }
  }

  async function pickStamp(st: StampItem) {
    if (!peer || sending || isBlocked) return;
    setStampsOpen(false);
    setStampDeleting(null);
    setSending(true);
    setError(null);
    try {
      await sendStamp(peer, st, replying?.id);
      setReplying(null);
    } catch {
      setError(SEND_ERROR);
    } finally {
      setSending(false);
    }
  }

  async function submit() {
    const text = draft.trim();
    if (!text || !peer || isBlocked) return;
    setError(null);
    tapLight();
    // Never lost: without a connection it waits in the chat and goes out later.
    setDraft('');
    try {
      await send(peer, text, replying?.id);
      setReplying(null);
    } catch {
      setDraft(text);
      setError(SEND_ERROR);
    }
  }

  const title = group
    ? chatName(peer, contacts, groups)
    : contact
      ? contact.model
        ? `${displayName(contact)}（${contact.model}）`
        : displayName(contact)
      : peer
        ? personName(peer, contacts)
        : '';

  const modalOpen = !!deletingId || !!blockingPeer || unblocking || !!reportTarget;

  return (
    <View style={s.withInfo}>
    <KeyboardAvoidingView style={s.fill} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={nativeBar ? headerHeight : 0}>
      <Stack.Screen
        options={
          nativeBar
            ? {
                headerShown: true,
                title,
                ...(peer && contact && isMyAi(contact)
                  ? {
                      headerTitle: () => (
                        <View style={s.headerTitleBox}>
                          <Text style={[s.headerTitle, s.headerTitleText]} numberOfLines={1}>
                            {title}
                          </Text>
                          <AiOnline pubkey={peer} testID="ai-online-header" />
                        </View>
                      ),
                    }
                  : {}),
                headerRight: peer
                  ? () => (
                      <Pressable
                        role="button"
                        aria-label="メニュー"
                        style={s.headerIconBtn}
                        onPress={() => router.push(`/chat/${encodeURIComponent(peer)}/info` as Href)}>
                        <MaterialIcons name="menu" size={24} color={c.text} />
                      </Pressable>
                    )
                  : undefined,
              }
            : { headerShown: false }
        }
      />
      <View style={[s.fill, { paddingBottom: insets.bottom }]} aria-hidden={modalOpen} ref={dropArea}>
        {!nativeBar && (
        <View style={[s.header, wide && s.headerWide, { paddingTop: insets.top, minHeight: (wide ? 60 : 48) + insets.top }]}>
          {!wide && <BackButton onPress={() => (router.canGoBack() ? router.back() : router.replace('/' as Href))} />}
          {wide && peer && <Avatar name={group ? '◎' : (contact ? displayName(contact) : title)} file={group ? groupInfo?.avatar : contact?.avatar} size={36} />}
          <View style={s.headerTitleBox}>
            <Text style={[s.headerTitle, wide && s.headerTitleWide, s.headerTitleText]} numberOfLines={1} testID="chat-title">
              {title}
            </Text>
            {peer && contact && isMyAi(contact) ? <AiOnline pubkey={peer} testID="ai-online-header" /> : null}
          </View>
          {peer && (
            <View style={s.headerActions}>
              {canCall && (
                <Pressable role="button" aria-label="通話" style={s.headerIconBtn} onPress={() => setCallMenuOpen((v) => !v)}>
                  <MaterialIcons name="call" size={24} color={c.text} />
                </Pressable>
              )}
              <Pressable
                role="button"
                aria-label="メニュー"
                aria-expanded={wide ? infoOpen : undefined}
                style={({ hovered }: PressState) => [s.headerIconBtn, wide && s.headerIconRound, hovered && s.hoverBg, wide && infoOpen && s.onBg]}
                onPress={() =>
                  wide ? setInfoOpen((v) => !v) : router.push(`/chat/${encodeURIComponent(peer)}/info` as Href)
                }>
                <MaterialIcons name="menu" size={24} color={wide && infoOpen ? c.accent : c.text} />
              </Pressable>
            </View>
          )}
        </View>
        )}

        {callMenuOpen && peer && canCall && (
          <>
            <Pressable style={s.callMenuBackdrop} onPress={() => setCallMenuOpen(false)} aria-label="閉じる" />
            <View style={[s.callMenu, { top: 52 + insets.top }]} testID="call-menu">
              {([
                ['音声通話', 'call', false],
                ['ビデオ通話', 'videocam', true],
              ] as const).map(([label, icon, video]) => (
                <Pressable
                  key={label}
                  role="button"
                  aria-label={label}
                  style={s.callMenuRow}
                  onPress={() => {
                    setCallMenuOpen(false);
                    startCall(peer, video);
                  }}>
                  <MaterialIcons name={icon} size={22} color={c.text} />
                  <Text style={s.callMenuText}>{label}</Text>
                </Pressable>
              ))}
            </View>
          </>
        )}

        {!group && !contact && peer && !isFeedback(peer) && (
          <View style={s.addBar}>
            <Pressable style={s.addButton} onPress={() => addContact(peer, '')} role="button">
              <Text style={s.sendText}>友だちに追加</Text>
            </Pressable>
          </View>
        )}

        {forwarding && (
          <View style={s.forwardPanel}>
            <Text style={s.forwardTitle}>転送先を選ぶ</Text>
            <View style={s.forwardList}>
              {forwardTargets.map((t) => (
                <Pressable key={t.room} role="button" style={s.forwardTarget} onPress={() => forwardTo(t.room)}>
                  <Text style={s.forwardTargetText}>{t.name}</Text>
                </Pressable>
              ))}
            </View>
            <View style={s.forwardButtons}>
              <Pressable role="button" style={s.forwardCancel} onPress={() => setForwarding(null)}>
                <Text style={s.callText}>キャンセル</Text>
              </Pressable>
            </View>
          </View>
        )}

        {(toast ?? forwardNote) && (
          <View style={s.copiedToast}>
            <Text style={s.copiedText}>{toast ?? forwardNote}</Text>
          </View>
        )}

        <View style={s.listArea} onLayout={(e) => setAreaWidth(Math.round(e.nativeEvent.layout.width))}>
        <FlatList
          ref={list}
          testID="chat-list"
          inverted
          data={thread}
          extraData={today}
          keyExtractor={(m) => m.id}
          contentContainerStyle={s.list}
          scrollEventThrottle={16}
          onScroll={(e) => {
            bus.onScroll(e.nativeEvent.contentOffset.y);
            if (Platform.OS === 'web') reportTopRow(list.current?.getScrollableNode() as unknown as HTMLElement | undefined, bus);
          }}
          viewabilityConfigCallbackPairs={Platform.OS === 'web' ? undefined : viewability}
          onScrollToIndexFailed={(info) => {
            // The row is not drawn yet (far up the chat): get near it, then try again.
            list.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
            setTimeout(() => list.current?.scrollToIndex({ index: info.index, viewPosition: 0.5, animated: true }), 100);
          }}
          renderItem={({ item, index }) => {
            const mine = item.from === me;
            const run = runs[index] ?? { day: false, first: true };
            // Every row has its space above it, and the date label above that when a day starts here.
            const frame = (node: ReactElement) => (
              <View style={{ paddingTop: spaceAbove(run) }} {...({ dataSet: { row: index } } as object)}>
                {run.day ? (
                  <View style={s.dayRow}>
                    <DayChip at={item.at} />
                  </View>
                ) : null}
                {node}
              </View>
            );
            if (item.call || item.notice) {
              return frame(<Chip text={`${item.text}  ${clockText(item.at)}`} missed={item.call?.result === 'missed'} />);
            }
            const unsent = mine && item.pending === 'unsent';
            const original = item.replyTo !== undefined ? byId.get(item.replyTo) : undefined;
            const quoted = original !== undefined ? thread[original] : null;
            // Only a long press or a right click opens it (as LINE): opening on hover pushed the
            // bubble up under the mouse, so the next click landed on a cell.
            const showMenu = pressed === item.id;
            const menuCells: { label: string; icon: ComponentProps<typeof MaterialIcons>['name']; onPress: () => void }[] = [
              ...(!item.file ? [{ label: 'コピー', icon: 'content-copy' as const, onPress: () => void copyMessage(item) }] : []),
              { label: 'リプライ', icon: 'reply', onPress: () => startReply(item) },
              { label: '転送', icon: 'forward', onPress: () => startForward(item) },
              {
                label: '削除',
                icon: 'delete',
                onPress: () => {
                  setPressed(null);
                  setHovered(null);
                  setDeletingId(item.id);
                },
              },
              ...(!mine && !group
                ? [
                    {
                      label: '通報',
                      icon: 'report' as const,
                      onPress: () => {
                        setPressed(null);
                        setHovered(null);
                        setReportTarget({ peer: item.from, messageId: item.id });
                      },
                    },
                  ]
                : []),
            ];
            const actionPanel = showMenu && (
              <View
                style={[s.messagePanel, mine ? s.messagePanelMine : s.messagePanelTheirs]}
                testID="message-panel"
                {...((Platform.OS === 'web'
                  ? {
                      onMouseEnter: () => hoverIn(item.id),
                      onMouseLeave: () => hoverOut(item.id),
                    }
                  : {}) as object)}>
                {menuCells.map((cell) => (
                  <Pressable
                    key={cell.label}
                    role="button"
                    aria-label={cell.label}
                    style={s.panelCell}
                    onPress={() => {
                      if (Date.now() - openedAt.current < 300) return;
                      cell.onPress();
                    }}
                    onHoverIn={() => hoverIn(item.id)}
                    onHoverOut={() => hoverOut(item.id)}>
                    <MaterialIcons name={cell.icon} size={22} color="#ffffff" />
                    <Text style={s.panelLabel}>{cell.label}</Text>
                  </Pressable>
                ))}
              </View>
            );

            // Desktop: the mouse over a message shows its quick actions (as Slack and Discord);
            // the third opens the same panel as a long press or a right click.
            const hoverTools = wide && hovered === item.id && !pressed && !unsent && (
              <View style={[s.hoverTools, mine ? s.hoverToolsMine : s.hoverToolsTheirs]} testID="hover-tools">
                {([
                  ['リプライ', 'reply', () => startReply(item)],
                  ...(!item.file ? [['コピー', 'content-copy', () => void copyMessage(item)] as const] : []),
                  ['その他', 'more-horiz', () => setPressed(item.id)],
                ] as const).map(([label, icon, run]) => (
                  <Pressable
                    key={label}
                    role="button"
                    aria-label={label}
                    style={({ hovered: h }: PressState) => [s.hoverTool, h && s.hoverBg]}
                    onHoverIn={() => hoverIn(item.id)}
                    onHoverOut={() => hoverOut(item.id)}
                    onPress={run}>
                    <MaterialIcons name={icon} size={20} color={c.text} />
                  </Pressable>
                ))}
              </View>
            );

            const isStamp = !!item.file && !!item.stamp;
            const isVisualMedia =
              !!item.file &&
              !item.stamp &&
              !item.file.name &&
              (item.file.type.startsWith('image/') || item.file.type.startsWith('video/'));
            const frameless = isStamp || (isVisualMedia && item.replyTo === undefined);
            const showName = !mine && run.first && (group || item.from !== peer);
            const quoteAvatar = quoted ? contacts.find((x) => x.pubkey === quoted.from)?.avatar : undefined;
            const bubble = (
              <BubbleBox
                mine={mine}
                tail={run.first}
                frameless={frameless}
                max={maxBubble}
                name={showName ? (groupAis.find((g) => g.ai === item.from)?.name ?? personName(item.from, contacts)) : null}
                style={[unsent && s.waiting, highlight === item.id && s.highlight]}>
                {item.replyTo !== undefined &&
                  (quoted ? (
                    <Pressable style={s.quote} onPress={() => jumpTo(quoted.id)} role="button" testID="quote">
                      <View style={s.quoteHead}>
                        <Avatar name={nameOf(quoted.from)} file={quoteAvatar} size={24} />
                        <View style={s.quoteBody}>
                          <Text style={s.quoteInName} numberOfLines={1}>
                            {nameOf(quoted.from)}
                          </Text>
                          <Text style={s.quoteText} numberOfLines={1}>
                            {firstLine(quoted)}
                          </Text>
                        </View>
                      </View>
                      <View style={s.quoteRule} />
                    </Pressable>
                  ) : (
                    <View style={s.quote} testID="quote">
                      <Text style={s.quoteText}>このメッセージはありません</Text>
                      <View style={s.quoteRule} />
                    </View>
                  ))}
                {item.file ? (
                  isStamp ? (
                    <Stamp
                      file={item.file}
                      onPress={!mine ? () => setStampOffer((cur) => (cur === item.id ? null : item.id)) : undefined}
                    />
                  ) : item.file.name ||
                    (!item.file.type.startsWith('image/') &&
                      !item.file.type.startsWith('video/') &&
                      !item.file.type.startsWith('audio/')) ? (
                    <FileAttachment id={item.id} file={item.file} at={item.at} />
                  ) : item.file.type.startsWith('video/') ? (
                    <Video id={item.id} file={item.file} onOpen={setViewingVideo} onLongPress={() => setPressed(item.id)} />
                  ) : item.file.type.startsWith('audio/') ? (
                    <Voice id={item.id} file={item.file} />
                  ) : (
                    <Photo id={item.id} file={item.file} onOpen={setViewing} />
                  )
                ) : (
                  <Text style={s.text} selectable={false}>
                    {item.text}
                  </Text>
                )}
                {item.noai && !(mine && myNoAi) && !(!mine && contacts.some((x) => x.pubkey === item.from && x.noai)) && (
                  <View style={s.noAiMark} testID="noai-mark">
                    <NoAiBadge size={12} />
                    <Text style={s.aiMarkInline}>AIに読ませない</Text>
                  </View>
                )}
              </BubbleBox>
            );
            // The time sits outside the bubble, at its bottom (the AI mark above it).
            const timeSlot = (
              <TimeSlot mine={mine} text={unsent ? '未送信' : clockText(item.at)} above={item.ai ? <AiBadge model={item.ai.model} /> : undefined} />
            );

            // Sent (or someone else's): open dark panel by long press, right click or hover; swipe right to reply.
            if (!mine || !item.pending) {
              const swipeDx = swiping && swiping.id === item.id ? swiping.dx : 0;
              type WebPtrEvent = {
                clientX?: number;
                clientY?: number;
                button?: number;
                touches?: { clientX: number; clientY: number }[];
                nativeEvent?: {
                  clientX?: number;
                  clientY?: number;
                  pageX?: number;
                  pageY?: number;
                  button?: number;
                  touches?: { clientX?: number; clientY?: number; pageX?: number; pageY?: number }[];
                };
              };
              const onStartEvt = (e: WebPtrEvent) => {
                const x =
                  e.clientX ??
                  e.nativeEvent?.clientX ??
                  e.touches?.[0]?.clientX ??
                  e.nativeEvent?.touches?.[0]?.clientX ??
                  e.nativeEvent?.pageX;
                const y =
                  e.clientY ??
                  e.nativeEvent?.clientY ??
                  e.touches?.[0]?.clientY ??
                  e.nativeEvent?.touches?.[0]?.clientY ??
                  e.nativeEvent?.pageY;
                const btn = e.button ?? e.nativeEvent?.button;
                if (typeof x === 'number' && typeof y === 'number') {
                  beginRowPointer(item, x, y, btn);
                }
              };
              const webRowHandlers =
                Platform.OS === 'web'
                  ? {
                      onPointerDown: onStartEvt,
                      onMouseDown: onStartEvt,
                      onTouchStart: onStartEvt,
                      onContextMenu: (e: { preventDefault: () => void }) => {
                        e.preventDefault();
                        setPressed(item.id);
                      },
                    }
                  : {};
              const row = (
                <View style={[s.itemWrap, mine ? s.itemWrapMine : s.itemWrapTheirs]}>
                  <View style={[s.swipeLine, mine && s.swipeLineMine]} {...(webRowHandlers as object)}>
                    {swipeDx > 12 && (
                      <View
                        style={[s.swipeReplyIcon, swipeDx > SWIPE_REPLY_PX && s.swipeReplyIconReady]}
                        testID="swipe-reply-icon"
                        aria-label="リプライ">
                        <MaterialIcons
                          name="reply"
                          size={18}
                          color={swipeDx > SWIPE_REPLY_PX ? c.onAccent : c.text}
                        />
                      </View>
                    )}
                    <View style={[s.line, mine && s.lineMine, swipeDx > 0 && { transform: [{ translateX: Math.min(swipeDx, 76) }] }]}>
                      {!mine && (
                        <AvatarSlot
                          show={run.first}
                          name={personName(item.from, contacts)}
                          file={contacts.find((x) => x.pubkey === item.from)?.avatar}
                        />
                      )}
                      <Pressable
                        style={s.content}
                        onLongPress={() => {
                          if (!dragRef.current?.moved) setPressed(item.id);
                        }}
                        onHoverIn={() => hoverIn(item.id)}
                        onHoverOut={() => hoverOut(item.id)}
                        testID={highlight === item.id ? 'highlighted' : undefined}>
                        {mine ? timeSlot : bubble}
                        {mine ? bubble : timeSlot}
                        {hoverTools}
                      </Pressable>
                    </View>
                  </View>
                  {actionPanel}
                </View>
              );

              const withStampOffer =
                !mine && isStamp && stampOffer === item.id ? (
                  <View style={s.theirsWrap}>
                    {row}
                    <View style={[s.offer, s.offerTheirs]}>
                      <Pressable
                        style={s.cancel}
                        onPress={() => {
                          const f = item.file!;
                          setStampOffer(null);
                          void addStamp(f);
                        }}
                        role="button">
                        <Text style={s.cancelText}>スタンプに追加</Text>
                      </Pressable>
                      <Pressable style={s.cancel} onPress={() => setStampOffer(null)} role="button">
                        <Text style={s.cancelText}>閉じる</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : (
                  row
                );

              if (item.id !== firstCautionId) return frame(withStampOffer);
              return frame(
                <View style={s.cautionWrap}>
                  <View style={s.cautionCard} testID="caution-card" aria-hidden={!!(pressed || hovered)}>
                    <View style={s.cautionHeader}>
                      <MaterialIcons name="warning" size={20} color={c.danger} />
                      <Text style={s.cautionTitle}>お金やリンクの話に注意してください</Text>
                    </View>
                    <Text style={s.cautionBody}>
                      この相手は友だちではありません。お金を振り込むことやリンクを開くよう求められたら、詐欺かもしれません。
                    </Text>
                    <View style={s.cautionButtons}>
                      <Pressable
                        role="button"
                        aria-label="通報"
                        style={s.cautionButton}
                        onPress={() => setReportTarget({ peer: item.from })}>
                        <Text style={s.cautionButtonText}>通報</Text>
                      </Pressable>
                      <Pressable
                        role="button"
                        aria-label="ブロック"
                        style={[s.cautionButton, s.cautionButtonDanger]}
                        onPress={() => setBlockingPeer(item.from)}>
                        <Text style={[s.cautionButtonText, s.cautionButtonDangerText]}>ブロック</Text>
                      </Pressable>
                    </View>
                  </View>
                  {withStampOffer}
                </View>
              );
            }
            return frame(
              <View style={[s.itemWrap, s.itemWrapMine]}>
                <View style={[s.swipeLine, s.swipeLineMine]}>
                  <View style={[s.line, s.lineMine]}>
                    <Pressable
                      style={s.content}
                      onPress={() => setOffered(offered === item.id ? null : item.id)}
                      onLongPress={() => setOffered(item.id)}
                      aria-label={unsent ? '未送信のメッセージ' : undefined}>
                      {timeSlot}
                      {bubble}
                    </Pressable>
                  </View>
                </View>
                {offered === item.id && (
                  <View style={s.offer}>
                    <Pressable
                      style={s.cancel}
                      onPress={() => {
                        setOffered(null);
                        retrySend(item.id);
                      }}
                      role="button">
                      <Text style={s.cancelText}>再送する</Text>
                    </Pressable>
                    <Pressable style={s.cancel} onPress={() => cancelSend(item.id)} role="button">
                      <Text style={s.cancelText}>削除する</Text>
                    </Pressable>
                  </View>
                )}
              </View>,
            );
          }}
        />
        <FloatingDate bus={bus} at={(i) => thread[i]?.at} ownLabelAtTop={(i) => !!runs[i]?.day} />
        <ToBottom bus={bus} onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })} />
        </View>

        {error && <Text style={s.error}>{error}</Text>}

        {notMember ? (
          <View style={s.blockedBar}>
            <Text style={s.blockedText}>このグループのメンバーではないため、メッセージを送れません。</Text>
          </View>
        ) : isBlocked ? (
          <View style={s.blockedBar}>
            <Text style={s.blockedText}>ブロック中</Text>
            <Pressable role="button" aria-label="ブロック解除" style={s.unblockBtn} onPress={() => setUnblocking(true)}>
              <Text style={s.unblockBtnText}>ブロック解除</Text>
            </Pressable>
          </View>
        ) : (
          <>
            {replying && !recordPanel && (
              <View style={s.replyBar} testID="replying">
                <View style={s.replyBody}>
                  <Text style={s.quoteName} numberOfLines={1}>
                    {nameOf(replying.from)}
                  </Text>
                  <Text style={s.quoteText} numberOfLines={1}>
                    {firstLine(replying)}
                  </Text>
                </View>
                <Pressable role="button" aria-label="キャンセル" style={s.replyClose} onPress={() => setReplying(null)}>
                  <MaterialIcons name="close" size={24} color={c.muted} />
                </Pressable>
              </View>
            )}

            {groupAis
              .filter((g) => !g.refused)
              .map((g) => (
                <View key={g.ai} style={s.replyBar} testID="ai-in-group">
                  <View style={s.replyBody}>
                    <Text style={s.quoteName} numberOfLines={2}>
                      {g.approved
                        ? `${g.name}${g.model ? `（${g.model}）` : ''}が参加しています`
                        : `${g.by === me ? '自分' : personName(g.by, contacts)}が${g.name}${g.model ? `（${g.model}）` : ''}を${group ? '招待しています' : '呼んでいます'}`}
                    </Text>
                    {!g.approved && (
                      <Text style={s.quoteText} numberOfLines={1}>
                        同意 {g.yes}/{g.total}人
                      </Text>
                    )}
                  </View>
                  {g.mine === true ? (
                    <Pressable role="button" aria-label="同意をやめる" style={s.aiGroupBtn} onPress={() => void answerAiInGroup(peer!, g.ai, false).catch(() => showToast('送れませんでした'))}>
                      <Text style={s.aiGroupBtnText}>同意をやめる</Text>
                    </Pressable>
                  ) : (
                    <>
                      <Pressable role="button" aria-label="同意しない" style={s.aiGroupBtn} onPress={() => void answerAiInGroup(peer!, g.ai, false).catch(() => showToast('送れませんでした'))}>
                        <Text style={s.aiGroupBtnText}>同意しない</Text>
                      </Pressable>
                      <Pressable role="button" aria-label="同意する" style={[s.aiGroupBtn, s.aiGroupBtnMain]} onPress={() => void answerAiInGroup(peer!, g.ai, true).catch(() => showToast('送れませんでした'))}>
                        <Text style={[s.aiGroupBtnText, s.aiGroupBtnTextMain]}>同意する</Text>
                      </Pressable>
                    </>
                  )}
                </View>
              ))}

            {peer && moves[peer] && !recordPanel && (
              <View style={[s.replyBar, { flexDirection: 'column', alignItems: 'stretch', gap: 8 }]} testID="move-notice">
                <Text style={s.quoteName}>{personName(peer, contacts)}さんが新しいアカウントに引っ越したと知らせています</Text>
                <Text style={s.quoteText}>本人に電話や直接会って確かめてから、切り替えてください。</Text>
                <View style={{ flexDirection: 'row', gap: 8, justifyContent: 'flex-end' }}>
                  <Pressable role="button" aria-label="知らせを閉じる" style={s.aiGroupBtn} onPress={() => dismissMove(peer)}>
                    <Text style={s.aiGroupBtnText}>閉じる</Text>
                  </Pressable>
                  <Pressable
                    role="button"
                    aria-label="切り替える"
                    style={[s.aiGroupBtn, s.aiGroupBtnMain]}
                    onPress={() => {
                      const to = acceptMove(peer);
                      if (to) router.replace(`/chat/${encodeURIComponent(to)}` as Href);
                    }}>
                    <Text style={[s.aiGroupBtnText, s.aiGroupBtnTextMain]}>切り替える</Text>
                  </Pressable>
                </View>
              </View>
            )}

            {canMarkNoAi && noAiHere && !recordPanel && (
              <Pressable
                role="button"
                aria-label="AIに読ませない。設定を開く"
                style={s.replyBar}
                testID="noai-here"
                onPress={() => peer && router.push(`/chat/${encodeURIComponent(peer)}/info` as Href)}>
                <NoAiBadge size={14} color={c.accent} />
                <View style={s.replyBody}>
                  <Text style={s.quoteName} numberOfLines={1}>
                    AIに読ませない
                  </Text>
                </View>
                <MaterialIcons name="chevron-right" size={24} color={c.muted} />
              </Pressable>
            )}

            {aiWaiting && !recordPanel && (
              <View style={s.replyBar} testID="ai-waiting">
                <View style={s.replyBody}>
                  <Text style={s.quoteName} numberOfLines={1}>
                    {personName(aiWaiting.ai, contacts)}が下書きを作っています
                  </Text>
                </View>
                <Pressable role="button" aria-label="下書きを待つのをやめる" style={s.replyClose} onPress={() => setAiWaiting(null)}>
                  <MaterialIcons name="close" size={24} color={c.muted} />
                </Pressable>
              </View>
            )}

            {plusOpen && !recordPanel && (
              <View style={s.plusPanel} testID="plus-panel">
                {Platform.OS === 'web' && (
                  <Pressable
                    role="button"
                    aria-label="ファイル"
                    disabled={sending}
                    style={[s.plusItem, sending && s.disabled]}
                    onPress={pickFile}>
                    <View style={s.plusIcon}>
                      <MaterialIcons name="description" size={24} color={c.text} />
                    </View>
                    <Text style={s.plusLabel}>ファイル</Text>
                  </Pressable>
                )}
                {invitableAis.map((ai) => (
                  <Pressable
                    key={`invite-${ai.pubkey}`}
                    role="button"
                    aria-label={group ? `${ai.name}をグループに招待` : `${ai.name}をトークに呼ぶ`}
                    style={s.plusItem}
                    onPress={() => {
                      setPlusOpen(false);
                      setAiInviting(ai.pubkey);
                    }}>
                    <View style={s.plusIcon}>
                      <MaterialIcons name="smart-toy" size={24} color={c.text} />
                    </View>
                    <Text style={s.plusLabel} numberOfLines={2}>
                      {group ? `${ai.name}をグループに招待` : `${ai.name}をトークに呼ぶ`}
                    </Text>
                  </Pressable>
                ))}
                {draftAis.map((ai) => (
                  <Pressable
                    key={ai.pubkey}
                    role="button"
                    aria-label={`${ai.name}に下書きを頼む`}
                    disabled={!!aiWaiting}
                    style={[s.plusItem, !!aiWaiting && s.disabled]}
                    onPress={() => void askDraft(ai.pubkey)}>
                    <View style={s.plusIcon}>
                      <MaterialIcons name="edit-note" size={24} color={c.text} />
                    </View>
                    <Text style={s.plusLabel} numberOfLines={2}>
                      {ai.name}に下書きを頼む
                    </Text>
                  </Pressable>
                ))}
                {canPhoneAsk && (
                  <Pressable
                    role="button"
                    aria-label="AIで返事の下書きを作る"
                    disabled={phoneBusy}
                    style={[s.plusItem, phoneBusy && s.disabled]}
                    onPress={() => void phoneAsk()}>
                    <View style={s.plusIcon}>
                      <MaterialIcons name="edit-note" size={24} color={c.text} />
                    </View>
                    <Text style={s.plusLabel} numberOfLines={2}>
                      AIで返事の下書きを作る
                    </Text>
                  </Pressable>
                )}
              </View>
            )}

            {recordPanel ? (
              <View style={s.recordPanel} testID="record-panel">
                <View style={s.recordPanelTop}>
                  <Pressable
                    role="button"
                    aria-label="閉じる"
                    style={s.recordCloseBtn}
                    onPress={cancelRecording}>
                    <MaterialIcons name="close" size={24} color={c.muted} />
                  </Pressable>
                </View>
                {!recording && !recorded ? (
                  <>
                    <Text style={s.recordHint}>ボタンを押して録音してください</Text>
                    <View style={s.recordControls}>
                      <Pressable
                        role="button"
                        aria-label="録音を開始"
                        disabled={sending}
                        style={[s.recordBigBtn, s.recordStartBtn, sending && s.disabled]}
                        onPress={startRecording}>
                        <MaterialIcons name="fiber-manual-record" size={28} color="#ffffff" />
                      </Pressable>
                    </View>
                  </>
                ) : recording ? (
                  <>
                    <Text style={s.recordElapsed}>{clock(recordingSec)}</Text>
                    <View style={s.recordControls}>
                      <Pressable
                        role="button"
                        aria-label="削除"
                        style={s.recordSideBtn}
                        onPress={cancelRecording}>
                        <MaterialIcons name="delete" size={24} color={c.text} />
                      </Pressable>
                      <Pressable
                        role="button"
                        aria-label="停止"
                        style={[s.recordBigBtn, s.recordStopBtn]}
                        onPress={stopRecordingToPreview}>
                        <MaterialIcons name="stop" size={28} color="#ffffff" />
                      </Pressable>
                      <Pressable
                        role="button"
                        aria-label="送る"
                        disabled={sending}
                        style={[s.recordSendBtn, sending && s.disabled]}
                        onPress={finishRecording}>
                        <MaterialIcons name="send" size={24} color={c.onAccent} />
                      </Pressable>
                    </View>
                  </>
                ) : (
                  <>
                    {recorded && Platform.OS === 'web' && (
                      <audio
                        ref={previewAudioRef}
                        src={recorded.url}
                        onPlay={() => setPreviewPlaying(true)}
                        onPause={() => setPreviewPlaying(false)}
                        onEnded={() => setPreviewPlaying(false)}
                        style={{ display: 'none' }}
                      />
                    )}
                    <Text style={s.recordStoppedTime}>{clock(recorded?.duration ?? recordingSec)}</Text>
                    <View style={s.recordControls}>
                      <Pressable
                        role="button"
                        aria-label="削除"
                        style={s.recordSideBtn}
                        onPress={cancelRecording}>
                        <MaterialIcons name="delete" size={24} color={c.text} />
                      </Pressable>
                      <Pressable
                        role="button"
                        aria-label={previewPlaying ? '一時停止' : '再生'}
                        style={[s.recordBigBtn, s.recordPlayBtn]}
                        onPress={togglePreview}>
                        <MaterialIcons name={previewPlaying ? 'pause' : 'play-arrow'} size={28} color={c.onAccent} />
                      </Pressable>
                      <Pressable
                        role="button"
                        aria-label="送る"
                        disabled={sending}
                        style={[s.recordSendBtn, sending && s.disabled]}
                        onPress={finishRecording}>
                        <MaterialIcons name="send" size={24} color={c.onAccent} />
                      </Pressable>
                    </View>
                  </>
                )}
              </View>
            ) : (
              <View style={[s.composer, wide && s.composerWide]}>
                {draft.length > 0 && !toolsShown ? (
                <Pressable
                  role="button"
                  aria-label="ボタンを表示"
                  style={s.barIconBtn}
                  onPress={() => setToolsShown(true)}>
                  <MaterialIcons name="chevron-right" size={28} color={c.muted} />
                </Pressable>
                ) : (
                <>
                <Pressable
                  role="button"
                  aria-label="その他"
                  disabled={sending}
                  style={[s.barIconBtn, sending && s.disabled]}
                  onPress={() => {
                    setPlusOpen((v) => !v);
                    setStampsOpen(false);
                    setStampDeleting(null);
                  }}>
                  <MaterialIcons name="add" size={24} color={c.muted} />
                </Pressable>
                <Pressable
                  role="button"
                  aria-label="カメラ"
                  disabled={sending}
                  style={[s.barIconBtn, sending && s.disabled]}
                  onPress={takePhoto}>
                  <MaterialIcons name="photo-camera" size={24} color={c.muted} />
                </Pressable>
                <Pressable
                  role="button"
                  aria-label="写真"
                  disabled={sending}
                  style={[s.barIconBtn, sending && s.disabled]}
                  onPress={pickPhoto}>
                  <MaterialIcons name="image" size={24} color={c.muted} />
                </Pressable>
                </>
                )}
                <View style={s.inputWrap}>
                  <TextInput
                    ref={input}
                    style={s.input}
                    value={draft}
                    onChangeText={(t) => {
                      setDraft(t);
                      setToolsShown(false);
                    }}
                    placeholder="メッセージ"
                    placeholderTextColor={c.muted}
                    multiline
                    numberOfLines={1}
                    onKeyPress={(e) => {
                      const ne = e.nativeEvent as unknown as { key: string; shiftKey?: boolean; isComposing?: boolean };
                      if (Platform.OS === 'web' && ne.key === 'Enter' && !ne.shiftKey && !ne.isComposing) {
                        (e as unknown as { preventDefault: () => void }).preventDefault();
                        void submit();
                      }
                    }}
                  />
                  <Pressable
                    role="button"
                    aria-label="スタンプ"
                    disabled={sending}
                    style={[s.stampTrigger, sending && s.disabled]}
                    onPress={() => {
                      setStampsOpen((v) => !v);
                      setPlusOpen(false);
                      setStampDeleting(null);
                    }}>
                    <MaterialIcons name="insert-emoticon" size={24} color={c.muted} />
                  </Pressable>
                </View>
                {draft.trim().length > 0 ? (
                  <Pressable
                    role="button"
                    aria-label="送る"
                    disabled={sending}
                    style={[s.sendBtn, sending && s.disabled]}
                    onPress={submit}>
                    <MaterialIcons name="send" size={24} color={c.onAccent} />
                  </Pressable>
                ) : (
                  Platform.OS === 'web' && (
                    <Pressable
                      role="button"
                      aria-label="録音"
                      disabled={sending}
                      style={[s.barIconBtn, sending && s.disabled]}
                      onPress={openRecordPanel}>
                      <MaterialIcons name="mic" size={24} color={c.muted} />
                    </Pressable>
                  )
                )}
              </View>
            )}

            {stampsOpen && !recordPanel && (
              <View style={s.stampPanel}>
                {recentStamps.length > 0 && (
                  <View style={s.stampRecent} accessibilityLabel="最近使ったスタンプ" testID="stamp-recent-row">
                    <MaterialIcons name="history" size={20} color={c.muted} />
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.stampRecentRow}>
                      {recentStamps.map((st) => (
                        <Stamp key={st.sha256} file={st} max={48} testID="stamp-recent" onPress={() => pickStamp(st)} />
                      ))}
                    </ScrollView>
                  </View>
                )}
                <ScrollView style={s.stampScroll} contentContainerStyle={s.stampGrid}>
                  {stamps.map((st, i) => (
                    <View key={st.sha256} style={s.stampCell}>
                      <Stamp
                        file={st}
                        max={72}
                        testID="stamp-item"
                        onPress={() => pickStamp(st)}
                        // Opens (never toggles): on a computer a right click can arrive twice.
                        onLongPress={() => setStampDeleting(st.sha256)}
                      />
                      {stampDeleting === st.sha256 && (
                        <View style={s.stampMenu}>
                          {i > 0 && (
                            <Pressable
                              role="button"
                              style={s.cancel}
                              onPress={() => {
                                moveStampToFront(st.sha256);
                                setStampDeleting(null);
                              }}>
                              <Text style={s.cancelText}>先頭へ</Text>
                            </Pressable>
                          )}
                          <Pressable
                            role="button"
                            style={s.cancel}
                            onPress={() => {
                              removeStamp(st.sha256);
                              setStampDeleting(null);
                            }}>
                            <Text style={s.cancelText}>削除</Text>
                          </Pressable>
                        </View>
                      )}
                    </View>
                  ))}
                </ScrollView>
                <View style={s.forwardButtons}>
                  <Pressable role="button" style={[s.forwardCancel, sending && s.disabled]} disabled={sending} onPress={createStamp}>
                    <Text style={s.callText}>スタンプを作る</Text>
                  </Pressable>
                  <Pressable
                    role="button"
                    style={s.forwardCancel}
                    onPress={() => {
                      setStampsOpen(false);
                      setStampDeleting(null);
                    }}>
                    <Text style={s.callText}>閉じる</Text>
                  </Pressable>
                </View>
              </View>
            )}
          </>
        )}
      </View>

      {aiNotice && (
        <Dialog
          title="AIにトークを読ませますか？"
          text={`新しいメッセージを${AI_DRAFT_MESSAGES}通まで、${personName(aiNotice, contacts)}に渡します。AIの種類によっては、暗号化していないメッセージがAIの会社に届きます。${
            contact?.noai
              ? `相手の設定により、${displayName(contact)}さんのメッセージは渡しません。`
              : '「AIに読ませない」の印が付いたメッセージは渡しません。'
          }`}
          onClose={() => setAiNotice(null)}
          buttons={[
            { label: 'キャンセル', variant: 'outlined', onPress: () => setAiNotice(null) },
            {
              label: '読ませる',
              onPress: () => {
                const ai = aiNotice;
                markReadNoticeSeen();
                setAiNotice(null);
                void askDraft(ai);
              },
            },
          ]}
        />
      )}

      {phoneNotice && (
        <Dialog
          title={`${getProvider(phoneNotice).name}にトークを送りますか？`}
          text={`返事の下書きを作るため、このトークの新しいメッセージを${DRAFT_MESSAGES}通まで、保存したAPIキーを使って${getProvider(phoneNotice).name}に送ります。${getProvider(phoneNotice).name}も読めます。${
            contact?.noai
              ? `相手の設定により、${displayName(contact)}さんのメッセージは送りません。`
              : '「AIに読ませない」の印が付いたメッセージは送りません。'
          }`}
          onClose={() => setPhoneNotice(null)}
          buttons={[
            { label: 'キャンセル', variant: 'outlined', onPress: () => setPhoneNotice(null) },
            {
              label: '許可して送る',
              onPress: () => {
                givePhoneConsent('draft', phoneNotice);
                setPhoneNotice(null);
                void phoneAsk();
              },
            },
          ]}
        />
      )}

      {aiNothing && (
        <Dialog
          title="下書きを頼めません"
          text={aiNothing}
          onClose={() => setAiNothing(null)}
          buttons={[{ label: '閉じる', onPress: () => setAiNothing(null) }]}
        />
      )}

      {aiInviting && (
        <Dialog
          title={group ? `${personName(aiInviting, contacts)}をこのグループに招待しますか？` : `${personName(aiInviting, contacts)}をこのトークに呼びますか？`}
          text={group ? `全員が同意すると、このグループのメッセージが${personName(aiInviting, contacts)}にも届くようになります。` : `相手が同意すると、このトークのメッセージが${personName(aiInviting, contacts)}にも届くようになります。`}
          onClose={() => setAiInviting(null)}
          buttons={[
            { label: 'キャンセル', variant: 'outlined', onPress: () => setAiInviting(null) },
            {
              label: group ? '招待' : '呼ぶ',
              onPress: () => {
                const ai = aiInviting;
                setAiInviting(null);
                if (peer) void inviteAiToGroup(peer, ai).catch(() => showToast(group ? '招待できませんでした' : '呼べませんでした'));
              },
            },
          ]}
        />
      )}

      {aiConfirm && (
        <Dialog
          title={`${personName(aiConfirm, contacts)}にこのトークを読ませますか？`}
          onClose={() => setAiConfirm(null)}
          buttons={[
            { label: 'キャンセル', variant: 'outlined', onPress: () => setAiConfirm(null) },
            {
              label: '今回だけ読ませる',
              onPress: () => {
                const ai = aiConfirm;
                setAiConfirm(null);
                void askDraft(ai, true);
              },
            },
          ]}
        />
      )}

      {deletingId && (
        <Dialog
          text="このメッセージはこの端末からだけ削除します。相手の端末からは消えません。"
          onClose={() => setDeletingId(null)}
          buttons={[
            {
              label: 'キャンセル',
              variant: 'outlined',
              onPress: () => setDeletingId(null),
            },
            {
              label: 'この端末から削除',
              variant: 'danger',
              onPress: () => {
                deleteMessage(deletingId);
                setDeletingId(null);
              },
            },
          ]}
        />
      )}

      {blockingPeer && (
        <Dialog
          title={`${personName(blockingPeer, contacts)}をブロックしますか？`}
          text="ブロックした相手とはメッセージのやり取りができなくなります。ブロックしたことは相手に知らされません。"
          stacked
          onClose={() => setBlockingPeer(null)}
          buttons={[
            {
              label: 'ブロック',
              variant: 'danger',
              onPress: () => {
                block(blockingPeer);
                setReplying(null);
                setForwarding(null);
                setBlockingPeer(null);
              },
            },
            {
              label: 'ブロックして通報',
              variant: 'outlined',
              onPress: () => {
                const target = blockingPeer;
                block(target);
                setReplying(null);
                setForwarding(null);
                setBlockingPeer(null);
                setReportTarget({ peer: target });
              },
            },
            {
              label: 'キャンセル',
              variant: 'outlined',
              onPress: () => setBlockingPeer(null),
            },
          ]}
        />
      )}

      {unblocking && peer && (
        <Dialog
          title="ブロックを解除しますか？"
          text="この相手からのメッセージを受け取るようになります。"
          onClose={() => setUnblocking(false)}
          buttons={[
            {
              label: 'キャンセル',
              variant: 'outlined',
              onPress: () => setUnblocking(false),
            },
            {
              label: 'ブロック解除',
              variant: 'danger',
              onPress: () => {
                unblock(peer);
                setUnblocking(false);
              },
            },
          ]}
        />
      )}

      {reportTarget && !group && (
        <ReportSheet
          peer={reportTarget.peer}
          messageId={reportTarget.messageId}
          onClose={() => setReportTarget(null)}
          onRequestBlock={() => {
            const target = reportTarget.peer;
            setReportTarget(null);
            setBlockingPeer(target);
          }}
        />
      )}

      {viewing && <PhotoViewer uri={viewing} onClose={() => setViewing(null)} />}
      {viewingVideo && <VideoViewer uri={viewingVideo} onClose={() => setViewingVideo(null)} />}

      {dragging && (
        <View style={s.dropZone} pointerEvents="none" testID="drop-zone">
          <MaterialIcons name="upload-file" size={40} color={c.accent} />
          <Text style={s.dropText}>{title}に送る</Text>
        </View>
      )}
      {dropped && (
        <Dialog
          title={`${title}に送りますか？`}
          text={dropped.map((f) => f.name).join('、')}
          onClose={() => setDropped(null)}
          buttons={[
            { label: 'キャンセル', variant: 'outlined', onPress: () => setDropped(null) },
            { label: '送る', variant: 'outlined', onPress: () => void sendDropped(dropped) },
          ]}
        />
      )}
    </KeyboardAvoidingView>
    {wide && infoOpen && peer && (
      <View style={[s.infoPanel, windowWidth < INFO_BESIDE_MIN && s.infoOver]} role="complementary">
        <PageStack key={peer} first={infoFirst} root={<ChatInfo peer={peer} panel onClose={() => setInfoOpen(false)} />} />
      </View>
    )}
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    fill: { flex: 1, backgroundColor: c.background },
    hoverTools: {
      position: 'absolute',
      top: 0,
      zIndex: 40,
      flexDirection: 'row',
      backgroundColor: c.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.line,
      borderRadius: 10,
      boxShadow: '0 2px 8px rgba(0,0,0,0.12)',
    },
    // Beside the bubble, never over it: a click on the message still reaches the message.
    hoverToolsMine: { right: '100%', marginRight: 6 },
    hoverToolsTheirs: { left: '100%', marginLeft: 6 },
    hoverTool: { width: 44, height: 44, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
    withInfo: { flex: 1, flexDirection: 'row', backgroundColor: c.background },
    // The wide header is told from the messages by a soft shadow, not a line.
    headerWide: { minHeight: 60, paddingLeft: 16, paddingRight: 8, gap: 8, borderBottomWidth: 0, zIndex: 1, boxShadow: '0 1px 4px rgba(0,0,0,0.14)' },
    headerTitleWide: { fontSize: 16 },
    headerIconRound: { borderRadius: 10 },
    hoverBg: { backgroundColor: c.hover },
    onBg: { backgroundColor: c.selected },
    infoPanel: { width: 320, backgroundColor: c.pane },
    infoOver: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      zIndex: 60,
      boxShadow: '0 0 24px rgba(0,0,0,0.18)',
    },
    dropZone: {
      position: 'absolute',
      top: 8,
      left: 8,
      right: 8,
      bottom: 8,
      zIndex: 80,
      borderRadius: 12,
      borderWidth: 2,
      borderStyle: 'dashed',
      borderColor: c.accent,
      backgroundColor: c.selected,
      opacity: 0.94,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
    },
    dropText: { fontSize: 18, fontWeight: '600', color: c.accent },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 4,
      minHeight: 48,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.line,
      backgroundColor: c.background,
    },
    headerIconBtn: {
      width: 44,
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    headerTitleBox: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 8 },
    headerTitleText: { flex: 0, flexGrow: 0, flexShrink: 1, flexBasis: 'auto' },
    headerTitle: {
      flex: 1,
      minWidth: 0,
      fontSize: 17,
      fontWeight: '600',
      color: c.text,
      paddingHorizontal: 4,
    },
    headerActions: {
      flexDirection: 'row',
      alignItems: 'center',
      flexShrink: 0,
    },
    callMenuBackdrop: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 20 },
    callMenu: {
      position: 'absolute',
      top: 52,
      right: 8,
      zIndex: 21,
      minWidth: 180,
      backgroundColor: c.surface,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: c.line,
      paddingVertical: 4,
      shadowColor: '#000',
      shadowOpacity: 0.15,
      shadowRadius: 12,
      shadowOffset: { width: 0, height: 4 },
    },
    callMenuRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 48, paddingHorizontal: 16 },
    callMenuText: { fontSize: 16, color: c.text },
    listArea: { flex: 1 },
    list: { paddingHorizontal: 8, paddingVertical: 8 },
    dayRow: { paddingBottom: 12 },
    itemWrap: { width: '100%', gap: 4 },
    itemWrapMine: { alignSelf: 'flex-end', alignItems: 'flex-end' },
    itemWrapTheirs: { alignSelf: 'flex-start', alignItems: 'flex-start' },
    // Full width, so the bubble's max width is a share of the screen, not of its own content.
    swipeLine: { flexDirection: 'row', alignItems: 'center', width: '100%' },
    // The avatar and the messages of one row: they slide together when the row is swiped.
    line: { flexDirection: 'row', alignItems: 'flex-start', maxWidth: '100%', userSelect: 'none' },
    lineMine: { paddingRight: 6 },
    // The bubble and its time: what the mouse and a long press act on. The tools of the mouse sit outside it.
    content: { flexDirection: 'row', alignItems: 'flex-end', flexShrink: 1, position: 'relative' },
    swipeLineMine: { justifyContent: 'flex-end' },
    swipeReplyIcon: {
      width: 32,
      height: 32,
      borderRadius: 16,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.line,
      alignItems: 'center',
      justifyContent: 'center',
      position: 'absolute',
      left: 8,
      top: 2,
      opacity: 0.65,
    },
    swipeReplyIconReady: {
      backgroundColor: c.accent,
      borderColor: c.accent,
      opacity: 1,
    },
    highlight: { boxShadow: `0 0 0 2px ${c.accent}` },
    messagePanel: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      maxWidth: 268,
      backgroundColor: '#1b211d',
      borderRadius: 12,
      padding: 6,
      zIndex: 50,
    },
    messagePanelMine: {
      alignSelf: 'flex-end',
      marginRight: 6,
    },
    messagePanelTheirs: {
      alignSelf: 'flex-start',
      marginLeft: 36,
    },
    panelCell: {
      width: 64,
      minHeight: 52,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 6,
      paddingHorizontal: 2,
      gap: 2,
    },
    panelLabel: {
      fontSize: 11,
      color: '#ffffff',
      fontWeight: '600',
    },
    copiedToast: {
      alignSelf: 'center',
      backgroundColor: '#1b211d',
      borderRadius: 16,
      paddingHorizontal: 14,
      paddingVertical: 6,
      marginTop: 6,
    },
    copiedText: {
      fontSize: 13,
      color: '#ffffff',
      fontWeight: '600',
    },
    // The quoted message at the top of the bubble: avatar, name and one line, a thin rule, then the text.
    quote: { marginBottom: 7 },
    quoteHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    quoteBody: { flexShrink: 1 },
    quoteRule: { height: StyleSheet.hairlineWidth, backgroundColor: c.muted, opacity: 0.3, marginTop: 7, marginHorizontal: -14 },
    quoteName: { fontSize: 12, color: c.accent, fontWeight: '600' },
    // The name in a quote inside a bubble.
    quoteInName: { fontSize: 12, color: c.text, fontWeight: '700' },
    quoteText: { fontSize: 13, color: c.muted },
    replyBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      marginHorizontal: 8,
      marginTop: 6,
      paddingLeft: 10,
      borderLeftWidth: 3,
      borderLeftColor: c.accent,
    },
    replyBody: { flex: 1 },
    replyClose: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
    text: { fontSize: 16, color: c.text, lineHeight: 22, userSelect: 'none' },
    noAiMark: { flexDirection: 'row', alignItems: 'center', gap: 3, marginTop: 4 },
    aiMarkInline: { fontSize: 11, color: c.muted },
    aiGroupBtn: { minHeight: 36, borderRadius: 18, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: c.line },
    aiGroupBtnMain: { backgroundColor: c.accent, borderColor: c.accent },
    aiGroupBtnText: { fontSize: 13, fontWeight: '600', color: c.text },
    aiGroupBtnTextMain: { color: c.onAccent },
    waiting: { opacity: 0.6 },
    theirsWrap: { width: '100%' },
    offer: { flexDirection: 'row', justifyContent: 'flex-end', gap: 4, marginRight: 6 },
    offerTheirs: { justifyContent: 'flex-start', marginLeft: 36, marginRight: 0 },
    stampPanel: {
      gap: 10,
      padding: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.line,
      backgroundColor: c.surface,
    },
    stampGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, alignItems: 'center' },
    stampScroll: { maxHeight: 280 },
    stampCell: { alignItems: 'center', gap: 4 },
    stampMenu: { flexDirection: 'row', gap: 4 },
    stampRecent: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingBottom: 10,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.line,
    },
    stampRecentRow: { gap: 10, alignItems: 'center' },
    cancel: {
      minHeight: 44,
      minWidth: 44,
      paddingHorizontal: 12,
      paddingVertical: 10,
      alignItems: 'center',
      justifyContent: 'center',
    },
    cancelText: { fontSize: 14, color: c.accent, fontWeight: '600' },
    addBar: {
      flexDirection: 'row',
      gap: 8,
      padding: 8,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.line,
      backgroundColor: c.surface,
    },
    addButton: { flex: 1, alignItems: 'center', backgroundColor: c.accent, borderRadius: 20, paddingHorizontal: 14, minHeight: 44, justifyContent: 'center' },
    error: { fontSize: 13, color: c.danger, paddingHorizontal: 16, paddingBottom: 4 },
    blockedBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      paddingVertical: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.line,
      backgroundColor: c.surface,
    },
    blockedText: { fontSize: 14, color: c.muted },
    unblockBtn: {
      minHeight: 44,
      minWidth: 44,
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 22,
      borderWidth: 1,
      borderColor: c.line,
      backgroundColor: c.background,
      alignItems: 'center',
      justifyContent: 'center',
    },
    unblockBtnText: { fontSize: 14, color: c.accent, fontWeight: '600' },
    forwardPanel: {
      gap: 10,
      padding: 12,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.line,
      backgroundColor: c.surface,
    },
    forwardTitle: { fontSize: 15, color: c.text, fontWeight: '600' },
    forwardList: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    forwardTarget: {
      minHeight: 44,
      minWidth: 44,
      borderRadius: 22,
      borderWidth: 1,
      borderColor: c.line,
      paddingHorizontal: 16,
      paddingVertical: 10,
      backgroundColor: c.background,
      alignItems: 'center',
      justifyContent: 'center',
    },
    forwardTargetText: { fontSize: 14, color: c.text },
    forwardButtons: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    forwardCancel: {
      minHeight: 44,
      minWidth: 44,
      paddingHorizontal: 12,
      paddingVertical: 8,
      alignItems: 'center',
      justifyContent: 'center',
    },
    cautionWrap: { alignSelf: 'stretch', gap: 8 },
    cautionCard: {
      alignSelf: 'center',
      width: '100%',
      maxWidth: 360,
      backgroundColor: c.surface,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: c.line,
      padding: 14,
      gap: 8,
    },
    cautionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    cautionTitle: {
      flex: 1,
      fontSize: 15,
      fontWeight: '700',
      color: c.text,
    },
    cautionBody: {
      fontSize: 13,
      lineHeight: 19,
      color: c.muted,
    },
    cautionButtons: {
      flexDirection: 'row',
      gap: 8,
      marginTop: 4,
    },
    cautionButton: {
      flex: 1,
      minHeight: 44,
      borderRadius: 22,
      borderWidth: 1,
      borderColor: c.line,
      backgroundColor: c.background,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 12,
    },
    cautionButtonDanger: {
      borderColor: c.danger,
    },
    cautionButtonText: {
      fontSize: 14,
      fontWeight: '600',
      color: c.text,
    },
    cautionButtonDangerText: {
      color: c.danger,
    },
    plusPanel: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      flexGrow: 0,
      flexShrink: 0,
      gap: 16,
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.line,
      backgroundColor: c.surface,
    },
    plusItem: {
      alignItems: 'center',
      gap: 4,
      minWidth: 56,
      minHeight: 44,
    },
    plusIcon: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: c.background,
      borderWidth: 1,
      borderColor: c.line,
      alignItems: 'center',
      justifyContent: 'center',
    },
    plusIconOn: { backgroundColor: c.accent, borderColor: c.accent },
    plusLabel: {
      fontSize: 12,
      color: c.text,
      fontWeight: '500',
      textAlign: 'center',
      maxWidth: 96,
    },
    composerWide: { borderTopWidth: 0 },
    composer: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      paddingHorizontal: 2,
      paddingVertical: 6,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.line,
      backgroundColor: c.background,
    },
    barIconBtn: {
      width: 44,
      height: 44,
      minWidth: 44,
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    inputWrap: {
      flex: 1,
      minWidth: 0,
      position: 'relative',
      justifyContent: 'center',
    },
    input: {
      width: '100%',
      maxHeight: INPUT_MAX_HEIGHT,
      minHeight: 44,
      backgroundColor: c.surface,
      borderRadius: 22,
      borderWidth: 1,
      borderColor: c.line,
      paddingLeft: 14,
      paddingRight: 44,
      paddingVertical: 10,
      fontSize: 16,
      lineHeight: 22,
      color: c.text,
    },
    stampTrigger: {
      position: 'absolute',
      right: 0,
      bottom: 0,
      width: 44,
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
    },
    sendBtn: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: c.accent,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    recordPanel: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.line,
      backgroundColor: c.surface,
      paddingHorizontal: 16,
      paddingTop: 8,
      paddingBottom: 24,
      alignItems: 'center',
      gap: 14,
    },
    recordPanelTop: {
      alignSelf: 'stretch',
      flexDirection: 'row',
      justifyContent: 'flex-end',
    },
    recordCloseBtn: {
      width: 44,
      height: 44,
      minWidth: 44,
      minHeight: 44,
      borderRadius: 22,
      alignItems: 'center',
      justifyContent: 'center',
    },
    recordHint: {
      fontSize: 14,
      color: c.muted,
      textAlign: 'center',
    },
    recordElapsed: {
      fontSize: 20,
      fontWeight: '700',
      color: c.accent,
      textAlign: 'center',
    },
    recordStoppedTime: {
      fontSize: 20,
      fontWeight: '700',
      color: c.text,
      textAlign: 'center',
    },
    recordControls: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 28,
    },
    recordBigBtn: {
      width: 68,
      height: 68,
      borderRadius: 34,
      alignItems: 'center',
      justifyContent: 'center',
    },
    recordStartBtn: {
      backgroundColor: c.danger,
    },
    recordStopBtn: {
      backgroundColor: c.danger,
    },
    recordPlayBtn: {
      backgroundColor: c.accent,
    },
    recordSideBtn: {
      width: 48,
      height: 48,
      borderRadius: 24,
      backgroundColor: c.background,
      borderWidth: 1,
      borderColor: c.line,
      alignItems: 'center',
      justifyContent: 'center',
    },
    recordSendBtn: {
      width: 48,
      height: 48,
      borderRadius: 24,
      backgroundColor: c.accent,
      alignItems: 'center',
      justifyContent: 'center',
    },
    disabled: { opacity: 0.4 },
    callText: { fontSize: 15, color: c.accent, fontWeight: '600' },
    sendText: { color: c.onAccent, fontSize: 15, fontWeight: '600' },
  });
