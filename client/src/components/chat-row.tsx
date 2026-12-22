import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { openChat, type PressState } from '@/lib/layout';
import type { ReactNode } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { AiOnline, AiTag, DesktopAiTag } from '@/components/ai-online';
import { Avatar } from '@/components/avatar';
import { Palette, usePalette } from '@/constants/theme';
import type { FileRef } from '@/lib/files';
import { isMyAi, useTegami, type Message } from '@/lib/tegami';

function time(at: number) {
  const d = new Date(at * 1000);
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'numeric', day: 'numeric' });
}

export function ChatRow({
  peer,
  name,
  model,
  avatar,
  last,
  mark,
  tag,
  onPress,
  unread = 0,
  selected = false,
  inset = false,
  onLongPress,
}: {
  peer: string;
  name: string;
  model?: string;
  avatar?: FileRef;
  last?: Pick<Message, 'at' | 'text'> & Partial<Pick<Message, 'file' | 'ai'>>;
  mark?: string;
  /** Shown where an AI friend's 「動いている」 would be (the phone's AI says it runs on an API key). */
  tag?: ReactNode;
  /** Opens something other than the chat with `peer`. */
  onPress?: () => void;
  unread?: number;
  /** The chat open beside the list (desktop layout). */
  selected?: boolean;
  /** Desktop list column: rounded rows set in from the edges, without dividing lines. */
  inset?: boolean;
  onLongPress?: () => void;
}) {
  const c = usePalette();
  // The own desktop AI shows the tag 「デスクトップ版」 in place of its model, like the API-key AI shows 「APIキー」.
  const ownAi = useTegami().contacts.some((x) => x.pubkey === peer && isMyAi(x));
  const s = styles(c);
  const webMenu =
    Platform.OS === 'web' && onLongPress
      ? {
          onContextMenu: (e: { preventDefault: () => void }) => {
            e.preventDefault();
            onLongPress();
          },
        }
      : {};
  return (
    <Pressable
      style={({ hovered }: PressState) => [s.row, inset && s.rowInset, hovered && s.hovered, selected && s.selected]}
      aria-current={selected ? 'page' : undefined}
      onPress={onPress ?? (() => openChat(peer))}
      onLongPress={onLongPress}
      {...webMenu}>
      <Avatar name={mark ?? name} file={avatar} size={inset ? 40 : 36} />
      <View style={[s.body, inset && s.bodyInset]}>
        <View style={s.top}>
          <View style={s.nameRow}>
            <Text style={s.name} numberOfLines={1}>
              {name}
              {model && !ownAi ? <Text style={s.model}>  {model}</Text> : null}
            </Text>
            {tag ?? (
              <>
                {inset ? ownAi && <AiTag testID="ai-tag-row" /> : <DesktopAiTag pubkey={peer} testID="desktop-ai-tag-row" />}
                <AiOnline pubkey={peer} testID="ai-online-row" />
              </>
            )}
          </View>
          {last && <Text style={s.time}>{time(last.at)}</Text>}
        </View>
        <View style={s.bottom}>
          {last?.ai ? <AiMark /> : null}
          <Text style={s.preview} numberOfLines={1}>
            {last ? previewText(last) : ''}
          </Text>
          {unread > 0 && <Badge count={unread} />}
        </View>
      </View>
    </Pressable>
  );
}

/** A message in one line: its words, or what kind of file it is. */
export function previewText({ text, file }: Pick<Message, 'text' | 'file'>) {
  if (!file) return text;
  return file.name || (file.type.startsWith('video/') ? '動画' : file.type.startsWith('audio/') ? '音声メッセージ' : '写真');
}

/** The mark before a message an AI wrote. */
export function AiMark() {
  const c = usePalette();
  const s = styles(c);
  return (
    <View style={s.aiMark} aria-label="AIマーク" testID="ai-written">
      <MaterialIcons name="smart-toy" size={14} color={c.muted} />
      <Text style={s.aiMarkText}>AI</Text>
    </View>
  );
}

/** The number of unread messages, in a small round mark. */
export function Badge({ count }: { count: number }) {
  const c = usePalette();
  const s = styles(c);
  return (
    <View style={s.badge} aria-label={`未読 ${count}件`} testID="unread">
      <Text style={s.badgeText}>{count > 99 ? '99+' : count}</Text>
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12, gap: 12 },
    rowInset: { marginHorizontal: 8, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, minHeight: 64 },
    bodyInset: { borderBottomWidth: 0, paddingBottom: 0 },
    hovered: { backgroundColor: c.hover },
    selected: { backgroundColor: c.selected },
    body: { flex: 1, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line, paddingBottom: 12 },
    top: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
    nameRow: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, minWidth: 0 },
    name: { flexShrink: 1, fontSize: 16, fontWeight: '600', color: c.text },
    model: { fontSize: 13, fontWeight: '400', color: c.muted },
    time: { fontSize: 13, color: c.muted },
    bottom: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 2 },
    preview: { flex: 1, fontSize: 14, color: c.muted },
    aiMark: { flexDirection: 'row', alignItems: 'center', gap: 2, borderWidth: 1, borderColor: c.line, borderRadius: 6, paddingHorizontal: 4 },
    aiMarkText: { fontSize: 11, color: c.muted, fontWeight: '600' },
    badge: { minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 6, backgroundColor: c.accent, alignItems: 'center', justifyContent: 'center' },
    badgeText: { fontSize: 12, lineHeight: 16, color: c.onAccent, fontWeight: '700' },
  });
