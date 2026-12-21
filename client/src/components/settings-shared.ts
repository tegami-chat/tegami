// What the two versions of the settings parts (settings-ui.tsx for the browser and Android,
// settings-ui.ios.tsx for the iPhone's own list) have in common: the styles and the props.
import type MaterialIcons from '@expo/vector-icons/MaterialIcons';
import type { ReactNode } from 'react';
import { StyleSheet } from 'react-native';
import type { SFSymbol } from 'sf-symbols-typescript';

import type { Palette } from '@/constants/theme';

export type MaterialIconName = keyof typeof MaterialIcons.glyphMap;

/** A footer under a section: one note, or several (empty ones are skipped). */
export type Footer = string | false | null | undefined | (string | false | null | undefined)[];

export function footerLines(footer: Footer): string[] {
  return (Array.isArray(footer) ? footer : [footer]).filter((f): f is string => !!f);
}

/** `first`: the first block of a page, with no title (the iPhone draws it closer to the bar). */
export type SectionProps = { first?: boolean; title?: string; footer?: Footer; headingRole?: boolean; children?: ReactNode };
/** `icon` is the Material icon (browser, Android); `symbol` is the SF Symbol the iPhone's list shows. */
type Icons = { icon?: MaterialIconName; symbol?: SFSymbol };
export type LinkRowProps = Icons & { label: string; value?: string; onPress: () => void; testID?: string };
export type SwitchRowProps = Icons & { label: string; value: boolean; onChange: (on: boolean) => void; disabled?: boolean };
export type ActionRowProps = { label: string; onPress: () => void; danger?: boolean; disabled?: boolean };
export type InlineActionProps = { label: string; onPress: () => void; danger?: boolean; disabled?: boolean; testID?: string };
export type ValueRowProps = Icons & { label: string; value: string };
/** `detail` is a small second line under the name; `side` is plain text at the end where the action would be (a row with no action). */
export type PersonRowProps = { label: string; actionLabel?: string; onAction?: () => void; testID?: string; actionAriaLabel?: string; detail?: string; side?: string };
export type PickerOption = { value: string; label: string };
export type PickerRowProps = { label: string; options: PickerOption[]; value: string; onChange: (value: string) => void; testID: string; optionTestID?: string };
export type ThemeRowProps = Icons;
/** One choice of a few, shown with a check when it is the one picked. */
export type ChoiceRowProps = { label: string; selected: boolean; onPress: () => void; disabled?: boolean; testID?: string };

export const settingsStyles = (c: Palette) =>
  StyleSheet.create({
    fill: { flex: 1, backgroundColor: c.background },
    body: { padding: 16, gap: 10, maxWidth: 560, width: '100%', alignSelf: 'center' },
    heading: { fontSize: 14, color: c.muted, marginTop: 14 },
    card: { backgroundColor: c.surface, borderRadius: 12, borderWidth: 1, borderColor: c.line, paddingHorizontal: 14, paddingVertical: 14 },
    group: { backgroundColor: c.surface, borderRadius: 12, borderWidth: 1, borderColor: c.line, overflow: 'hidden' },
    groupRow: { minHeight: 52, paddingHorizontal: 14, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', gap: 12 },
    rowBorder: { borderTopWidth: 1, borderTopColor: c.line },
    row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
    inlineBtn: {
      minHeight: 44,
      minWidth: 44,
      paddingHorizontal: 10,
      paddingVertical: 8,
      alignItems: 'center',
      justifyContent: 'center',
    },
    label: { fontSize: 16, color: c.text, flex: 1 },
    rowValue: { fontSize: 15, color: c.muted, flexShrink: 1, textAlign: 'right' },
    value: { fontSize: 15, color: c.text, paddingHorizontal: 4, lineHeight: 22 },
    action: { fontSize: 15, color: c.accent, fontWeight: '600' },
    dangerAction: { fontSize: 15, color: c.danger, fontWeight: '600' },
    note: { fontSize: 13, color: c.muted, lineHeight: 20 },
    subheading: { fontSize: 13, color: c.muted, marginTop: 6 },
    busy: { opacity: 0.5 },
  });
