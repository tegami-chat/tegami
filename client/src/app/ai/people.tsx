import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useLocalSearchParams } from 'expo-router';
import { Platform, Pressable, Text, View } from 'react-native';

import { Avatar } from '@/components/avatar';
import { cardRow, CustomRow, SettingsPage, SettingsSection, settingsStyles } from '@/components/settings-ui';
import { usePalette } from '@/constants/theme';
import { AI_PEOPLE_WORDS as W, splitAiPeople } from '@/lib/ai-people';
import { useAiPermissions } from '@/lib/ai-permissions';
import { PageTitle, useGo } from '@/lib/page-nav';
import { displayName, useTegami, type Contact } from '@/lib/tegami';
import type { FileRef } from '@/lib/files';

const SIZE = 36;

/** `other`: a kind of people, not one person. `empty`: nobody on this side (no picture, the name still lines up). */
type RowProps = { name: string; file?: FileRef | null; other?: boolean; empty?: boolean; side?: string; onPress?: () => void };

/** A person in the list: picture and name, and an arrow where pressing opens that friend's step. */
const Row = cardRow(function Row({ name, file, other, empty, side, onPress }: RowProps) {
  const c = usePalette();
  const s = settingsStyles(c);
  // The iPhone's list already insets its rows.
  const row = [s.groupRow, Platform.OS === 'ios' && { paddingHorizontal: 0 }];
  const inside = (
    <>
      {empty ? (
        <View style={{ width: SIZE, height: SIZE }} />
      ) : other ? (
        <View style={{ width: SIZE, height: SIZE, alignItems: 'center', justifyContent: 'center' }}>
          <MaterialIcons name="person-outline" size={24} color={c.muted} />
        </View>
      ) : (
        <Avatar name={name} file={file} size={SIZE} />
      )}
      <Text style={[s.label, (other || empty) && { color: c.muted }]} numberOfLines={1}>
        {name}
      </Text>
      {side ? <Text style={[s.rowValue, { flexShrink: 0 }]}>{side}</Text> : null}
      {onPress ? <MaterialIcons name="chevron-right" size={22} color={c.muted} /> : null}
    </>
  );
  return (
    <CustomRow>
      {onPress ? (
        <Pressable style={({ pressed }) => [row, pressed && { backgroundColor: c.hover }]} onPress={onPress} role="button" aria-label={name}>
          {inside}
        </Pressable>
      ) : (
        <View style={row}>{inside}</View>
      )}
    </CustomRow>
  );
});

/** Whom one of my AIs answers at once, whom it drafts for, and whom it leaves alone: a friend's row opens what AI may do in that chat. */
export default function AiPeopleRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <AiPeopleScreen id={id} />;
}

export function AiPeopleScreen({ id }: { id?: string }) {
  const go = useGo();
  const p = useAiPermissions();
  const { contacts, blocked, aiStopped, myName, myAvatar } = useTegami();
  const ai = contacts.find((x) => x.pubkey === id);
  if (!id || !ai) return null;

  const { me, may, not } = splitAiPeople(p, id, contacts, blocked, aiStopped);
  const self = <Row key="me" name={W.me} file={myAvatar} />;
  const row = (x: Contact) => {
    const out = blocked.includes(x.pubkey);
    return (
      <Row
        key={x.pubkey}
        name={displayName(x)}
        file={x.avatar}
        side={out ? W.blocked : undefined}
        onPress={out ? undefined : () => go({ pathname: '/ai/level', params: { layer: 'friend', id: x.pubkey } })}
      />
    );
  };

  return (
    <SettingsPage>
      <PageTitle title={W.title} />
      <SettingsSection title={W.nowHeading(displayName(ai))} headingRole>
        {me ? self : <Row name={W.none} empty />}
      </SettingsSection>
      <SettingsSection title={W.mayHeading(displayName(ai))} headingRole>
        {may.map(row)}
        {may.length === 0 && <Row name={W.none} empty />}
      </SettingsSection>
      <SettingsSection title={W.notHeading(displayName(ai))} headingRole>
        {!me && self}
        {not.map(row)}
        <Row name={W.others} other />
      </SettingsSection>
    </SettingsPage>
  );
}
