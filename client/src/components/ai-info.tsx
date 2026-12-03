import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Text, View } from 'react-native';

import { usePalette } from '@/constants/theme';
import { aboutRows, type AiAbout } from '@/lib/ai-about';
import { liveOwner } from '@/lib/ai-owner';
import type { AiAction } from '@/lib/ai-permissions';
import { personName, type Contact } from '@/lib/tegami';

export const AI_ACTION_LABEL: Record<AiAction, string> = {
  contacts: '友だちの一覧を見る',
  read: 'トークを読む',
  draft: '返事の下書きを作る',
  send: '確認してから送る',
  autosend: '確認なしで送る',
  otherAi: '相手のAIと話す',
};

/**
 * The service an AI gives for itself in its invite link (philosophy #93): the value, and a grey
 * tag 自己申告 so it reads as the AI's own word next to the owner's checked signature.
 */
export function ModelTag({ model, style, center }: { model: string; style?: object; center?: boolean }) {
  const c = usePalette();
  return (
    <View
      accessible
      aria-label={`${model}。自己申告です`}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, ...(center ? { justifyContent: 'center' } : {}) }}>
      <Text style={[style, { flexShrink: 1 }]} numberOfLines={1}>
        {model}
      </Text>
      <View style={{ borderRadius: 4, borderWidth: 1, borderColor: c.line, paddingHorizontal: 5, paddingVertical: 1 }}>
        <Text style={{ fontSize: 11, color: c.muted }}>自己申告</Text>
      </View>
    </View>
  );
}

/**
 * The four facts about an AI (kind, model, app, company) as rows under its name, with the grey tag
 * 自己申告 once: they are the AI's own word. Nothing when none is known.
 */
export function AboutRows({ about, style }: { about: AiAbout | undefined; style?: object }) {
  const c = usePalette();
  const rows = aboutRows(about);
  if (!rows.length) return null;
  return (
    <View accessible aria-label="このAIについて。自己申告です" style={{ alignSelf: 'stretch', maxWidth: 320, width: '100%', gap: 4, marginTop: 4 }}>
      {rows.map((r) => (
        <View key={r.label} style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
          <Text style={[style, { color: c.muted }]}>{r.label}</Text>
          <Text style={[style, { flexShrink: 1, textAlign: 'right' }]} numberOfLines={1}>
            {r.value}
          </Text>
        </View>
      ))}
      <View style={{ alignSelf: 'center', borderRadius: 4, borderWidth: 1, borderColor: c.line, paddingHorizontal: 5, paddingVertical: 1, marginTop: 2 }}>
        <Text style={{ fontSize: 11, color: c.muted }}>自己申告</Text>
      </View>
    </View>
  );
}

/**
 * Whose AI this friend is, by its owner's signature on its key (lib/ai-owner.ts, concern 4).
 * A name is shown only when the signature checked out, after a green shield; with no good card,
 * 未確認 after a grey crossed-out shield. Nothing for my own AI or for a person.
 */
export function OwnerRow({ contact, contacts, me, style }: { contact: Contact | undefined; contacts: Contact[]; me: string | null; style?: object }) {
  const c = usePalette();
  if (!contact || contact.mine) return null;
  const o = liveOwner(contact.owner);
  if (!o && !contact.model) return null;
  const name = o ? (o.pubkey === me ? '自分' : personName(o.pubkey, contacts)) : '';
  return (
    <View
      testID={o ? 'owner-signed' : 'owner-unknown'}
      accessible
      aria-label={o ? `動かしている人は${name}。署名を確かめました` : '動かしている人は未確認。署名がありません'}
      style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4 }}>
      <MaterialIcons name={o ? 'verified-user' : 'remove-moderator'} size={16} color={o ? c.accent : c.muted} />
      <Text style={[style, o ? { color: c.text } : null]}>{o ? `動かしている人：${name}` : '動かしている人：未確認'}</Text>
    </View>
  );
}
