// The settings parts drawn as cards: the browser and Android version of settings-ui, and the plain
// cards for screens that are not a settings list (on the iPhone too).
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Children, isValidElement, type ComponentType, type ReactElement, type ReactNode } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import { Dropdown } from '@/components/dropdown';
import { footerLines, settingsStyles, type ActionRowProps, type ChoiceRowProps, type InlineActionProps, type LinkRowProps, type PersonRowProps, type PickerRowProps, type SectionProps, type SwitchRowProps, type ThemeRowProps, type ValueRowProps } from '@/components/settings-shared';
import { SystemSwitch } from '@/components/system-switch';
import { ThemeSwitch } from '@/components/theme-switch';
import { usePalette } from '@/constants/theme';
import { tapSelect } from '@/lib/haptics';

export { settingsStyles };

/** The scrolling page every settings screen sits in. */
export function SettingsPage({ children, after }: { children: ReactNode; after?: ReactNode }) {
  const s = settingsStyles(usePalette());
  return (
    <View style={s.fill}>
      <ScrollView style={s.fill} contentContainerStyle={s.body}>
        {children}
        <View style={{ height: 40 }} />
      </ScrollView>
      {after}
    </View>
  );
}

/** Rows inside one card, with a line between them. */
export function Group({ children }: { children: ReactNode }) {
  const s = settingsStyles(usePalette());
  const rows = (Array.isArray(children) ? children : [children]).flat().filter(Boolean);
  return (
    <View style={s.group}>
      {rows.map((child, i) => (
        <View key={i} style={i > 0 ? s.rowBorder : undefined}>
          {child}
        </View>
      ))}
    </View>
  );
}

// Rows that sit in a card; anything else in a section (text, a custom card) is drawn as it is.
const CARD_ROW = Symbol.for('tegami.settings-row');
function isCardRow(child: ReactNode): child is ReactElement {
  return isValidElement(child) && !!(child.type as unknown as Record<symbol, boolean>)[CARD_ROW];
}
/** Marks a screen's own row component as a row of the card (a row that reads its own state must be marked). */
export function cardRow<P extends object>(component: ComponentType<P>) {
  (component as unknown as Record<symbol, boolean>)[CARD_ROW] = true;
  return component;
}

/**
 * One block of the page: a small heading, then its rows (the card rows in one card), then the
 * notes under it. On the iPhone this is a section of the system's list.
 */
export function SettingsSection({ title, footer, headingRole, children }: SectionProps) {
  const s = settingsStyles(usePalette());
  const out: ReactNode[] = [];
  let run: ReactElement[] = [];
  const flush = () => {
    if (run.length) out.push(<Group key={`group-${out.length}`}>{run}</Group>);
    run = [];
  };
  Children.toArray(children).forEach((child) => {
    if (isCardRow(child)) run.push(child);
    else {
      flush();
      out.push(child);
    }
  });
  flush();
  return (
    <>
      {title ? (
        <Text style={s.heading} role={headingRole ? 'heading' : undefined}>
          {title}
        </Text>
      ) : null}
      {out}
      {footerLines(footer).map((line, i) => (
        <Text key={`footer-${i}`} style={s.note}>
          {line}
        </Text>
      ))}
    </>
  );
}

/** A line of plain text in a section. */
export function TextRow({ children }: { children: string }) {
  const s = settingsStyles(usePalette());
  return <Text style={s.value}>{children}</Text>;
}

/** Something of our own in a section (a QR card, a text field). The iPhone hosts it inside its list. */
export function CustomRow({ children }: { children: ReactElement }) {
  return children;
}

/** A bracketed end (「…と同じ（表示する）」) stays in one piece: a short line moves it down whole. */
function keepBracket(value: string) {
  const at = value.indexOf('（');
  if (at < 1 || !value.endsWith('）')) return value;
  return (
    <>
      {value.slice(0, at)}
      <Text style={{ whiteSpace: 'nowrap' } as object}>{value.slice(at)}</Text>
    </>
  );
}

/** A row that opens another screen: its name, what it is set to now, and an arrow. */
export const LinkRow = cardRow(function LinkRow({ label, value, onPress, testID, icon }: LinkRowProps) {
  const c = usePalette();
  const s = settingsStyles(c);
  return (
    <Pressable style={({ pressed }) => [s.groupRow, pressed && { backgroundColor: c.hover }]} onPress={onPress} role="button" aria-label={label}>
      {icon ? <MaterialIcons name={icon} size={22} color={c.muted} /> : null}
      {/* A value that does not fit beside the name goes under it: neither is squeezed into a column or cut. */}
      <View style={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 12, rowGap: 4 }}>
        <Text style={[s.label, { flexBasis: 'auto', flexShrink: 1 }]}>{label}</Text>
        {value ? (
          <Text style={[s.rowValue, { marginLeft: 'auto' }]} numberOfLines={2} testID={testID}>
            {keepBracket(value)}
          </Text>
        ) : null}
      </View>
      <MaterialIcons name="chevron-right" size={22} color={c.muted} />
    </Pressable>
  );
});

/** A row with an on and off switch. */
export const SwitchRow = cardRow(function SwitchRow({ label, value, onChange, disabled, icon }: SwitchRowProps) {
  const c = usePalette();
  const s = settingsStyles(c);
  return (
    <View style={s.groupRow}>
      {icon ? <MaterialIcons name={icon} size={22} color={c.muted} /> : null}
      <Text style={s.label}>{label}</Text>
      <SystemSwitch
        value={value}
        onValueChange={(on) => {
          tapSelect();
          onChange(on);
        }}
        disabled={disabled}
        aria-label={label}
      />
    </View>
  );
});

/** A row that does something right away (no other screen). */
export const ActionRow = cardRow(function ActionRow({ label, onPress, danger, disabled }: ActionRowProps) {
  const c = usePalette();
  const s = settingsStyles(c);
  return (
    <Pressable style={({ pressed }) => [s.groupRow, disabled && s.busy, pressed && { backgroundColor: c.hover }]} onPress={onPress} disabled={disabled} role="button" aria-label={label}>
      <Text style={danger ? s.dangerAction : s.action}>{label}</Text>
    </Pressable>
  );
});

/** A row that only shows a value (no screen behind it). */
export const ValueRow = cardRow(function ValueRow({ label, value, icon }: ValueRowProps) {
  const c = usePalette();
  const s = settingsStyles(c);
  return (
    <View style={s.groupRow}>
      {icon ? <MaterialIcons name={icon} size={22} color={c.muted} /> : null}
      <View style={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 12, rowGap: 4 }}>
        <Text style={[s.label, { flexBasis: 'auto', flexShrink: 1 }]}>{label}</Text>
        <Text style={[s.rowValue, { marginLeft: 'auto' }]}>{typeof value === 'string' ? keepBracket(value) : value}</Text>
      </View>
    </View>
  );
});

/** A row with a name and one button at its end (unblock, switch off). */
export const PersonRow = cardRow(function PersonRow({ label, actionLabel, onAction, testID, actionAriaLabel, detail, side }: PersonRowProps) {
  const s = settingsStyles(usePalette());
  return (
    <View style={s.groupRow} testID={testID}>
      <View style={{ flex: 1 }}>
        <Text style={[s.label, { flex: 0 }]} numberOfLines={1}>
          {label}
        </Text>
        {detail ? <Text style={s.note}>{detail}</Text> : null}
      </View>
      {side ? <Text style={s.rowValue}>{side}</Text> : null}
      {actionLabel && onAction ? (
        <Pressable style={s.inlineBtn} onPress={onAction} role="button" aria-label={actionAriaLabel}>
          <Text style={s.action}>{actionLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
});

/** One choice of a few: its name, and a check at the end when it is picked. */
export const ChoiceRow = cardRow(function ChoiceRow({ label, selected, onPress, disabled, testID }: ChoiceRowProps) {
  const c = usePalette();
  const s = settingsStyles(c);
  return (
    <Pressable
      style={({ pressed }) => [s.groupRow, disabled && s.busy, pressed && { backgroundColor: c.hover }]}
      onPress={onPress}
      disabled={disabled}
      role="radio"
      aria-checked={selected}
      aria-label={label}
      testID={testID}>
      <Text style={[s.label, disabled && { color: c.muted }]}>{label}</Text>
      {selected ? <MaterialIcons name="check" size={22} color={c.accent} /> : null}
    </Pressable>
  );
});

/** The light or dark choice, as a row. */
export const ThemeRow = cardRow(function ThemeRow({ icon }: ThemeRowProps) {
  const c = usePalette();
  const s = settingsStyles(c);
  return (
    <View style={s.groupRow}>
      {icon ? <MaterialIcons name={icon} size={22} color={c.muted} /> : null}
      <Text style={s.label}>画面の色</Text>
      <ThemeSwitch />
    </View>
  );
});

/** One choice out of a few. The iPhone shows the system's menu picker. */
export function PickerRow({ label, options, value, onChange, testID, optionTestID }: PickerRowProps) {
  return <Dropdown label={label} options={options} value={value} onChange={onChange} testID={testID} optionTestID={optionTestID} />;
}

/** A button that is not in a card: it sits on the page (the browser) or is a button row in the list (iPhone). */
export function InlineAction({ label, onPress, danger, disabled, testID }: InlineActionProps) {
  const s = settingsStyles(usePalette());
  return (
    <Pressable style={[s.inlineBtn, disabled && s.busy]} onPress={onPress} disabled={disabled} role="button" testID={testID}>
      <Text style={danger ? s.dangerAction : s.action}>{label}</Text>
    </Pressable>
  );
}
