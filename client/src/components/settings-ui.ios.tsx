// The iPhone version of the settings parts (the browser and Android use settings-ui.tsx, with the
// same props). A page is the system's inset grouped list, the one the Settings app uses: a SwiftUI
// Form hosted in the screen, a Section for each block, and the system's own Toggle, Picker, Button
// and Label for the rows. https://docs.expo.dev/versions/v57.0.0/sdk/ui/swift-ui/form/
import { Button, Form, HStack, Host, Image, Label, Picker, RNHostView, Section, Spacer, Text, Toggle, VStack } from '@expo/ui/swift-ui';
import { accessibilityIdentifier, accessibilityLabel, background, buttonStyle, disabled, font, foregroundStyle, labelsHidden, lineLimit, listSectionMargins, listSectionSpacing, pickerStyle, scrollContentBackground, tag, tint } from '@expo/ui/swift-ui/modifiers';
import { type ReactElement, type ReactNode } from 'react';
import { View } from 'react-native';

import { footerLines, settingsStyles, type ActionRowProps, type ChoiceRowProps, type InlineActionProps, type LinkRowProps, type PersonRowProps, type PickerRowProps, type SectionProps, type SwitchRowProps, type ThemeRowProps, type ValueRowProps } from '@/components/settings-shared';
import { setMode, useMode, usePalette, type Mode } from '@/constants/theme';
import { tapSelect } from '@/lib/haptics';

export { settingsStyles };
/** The SwiftUI list draws every child as a row, so a row component needs no mark. */
export const cardRow = <C,>(component: C): C => component;

/** Points between two blocks, and above the first one (iOS 26; the system's own are about 35 and 40). */
const SECTION_GAP = 20;
const FIRST_GAP = 12;

const secondary = foregroundStyle({ type: 'hierarchical', style: 'secondary' });
const tertiary = foregroundStyle({ type: 'hierarchical', style: 'tertiary' });

/**
 * The page every settings screen sits in. The Form scrolls itself (it is the screen's scroll
 * view, so there is no ScrollView around it).
 */
export function SettingsPage({ children, after }: { children: ReactNode; after?: ReactNode }) {
  const c = usePalette();
  const mode = useMode();
  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <Host style={{ flex: 1 }} colorScheme={mode}>
        {/* Tegami's own background behind the list, so it matches the talk and friends tabs and the header above it (the rows keep the system's cells). */}
        <Form modifiers={[scrollContentBackground('hidden'), background(c.background), listSectionSpacing(SECTION_GAP)]}>{children}</Form>
      </Host>
      {after}
    </View>
  );
}

/** One section of the list: a heading above it, the rows, and the notes under it. */
export function SettingsSection({ first, title, footer, children }: SectionProps) {
  const lines = footerLines(footer);
  return (
    <Section title={title} modifiers={first ? [listSectionMargins({ edges: 'top', length: FIRST_GAP })] : []} footer={lines.length ? <Text modifiers={[secondary]}>{lines.join('\n')}</Text> : undefined}>
      {children}
    </Section>
  );
}

/** A line of plain text in a section. */
export function TextRow({ children }: { children: string }) {
  return <Text>{children}</Text>;
}

/** Something of our own in a section (a QR card, a text field): a React Native view inside the list. */
export function CustomRow({ children }: { children: ReactElement }) {
  return <RNHostView matchContents={{ vertical: true }}>{children}</RNHostView>;
}

function RowLabel({ label, symbol }: { label: string; symbol?: LinkRowProps['symbol'] }) {
  // The icon takes the app's green on every row (a row inside a button would otherwise draw it in the system blue).
  const c = usePalette();
  return symbol ? <Label title={label} systemImage={symbol} modifiers={[tint(c.accent)]} /> : <Text>{label}</Text>;
}

/** About how many full-width letters fit beside each other in a row; a longer value goes under the label, whole. */
const ROW_LETTERS = 16;
const letters = (t: string) => [...t].reduce((n, ch) => n + (ch.charCodeAt(0) < 0x80 ? 0.6 : 1), 0);

/** A row that opens another screen: its name, what it is set to now, and the system's chevron. */
export function LinkRow({ label, value, onPress, testID, symbol }: LinkRowProps) {
  const under = !!value && !symbol && letters(label) + letters(value) > ROW_LETTERS;
  return (
    <Button onPress={onPress} modifiers={[buttonStyle('plain'), accessibilityLabel(label), ...(testID ? [accessibilityIdentifier(testID)] : [])]}>
      <HStack spacing={8}>
        {under ? (
          <VStack alignment="leading" spacing={2}>
            <Text>{label}</Text>
            <Text modifiers={[secondary, font({ size: 15 })]}>{value}</Text>
          </VStack>
        ) : (
          <RowLabel label={label} symbol={symbol} />
        )}
        <Spacer />
        {value && !under ? <Text modifiers={[secondary, lineLimit(1)]}>{value}</Text> : <></>}
        <Image systemName="chevron.right" size={13} modifiers={[tertiary]} />
      </HStack>
    </Button>
  );
}

/** A row with an on and off switch: the system's Toggle. */
export function SwitchRow({ label, value, onChange, disabled: off, symbol }: SwitchRowProps) {
  return (
    <Toggle
      label={label}
      systemImage={symbol}
      isOn={value}
      onIsOnChange={(on) => {
        tapSelect();
        onChange(on);
      }}
      modifiers={[disabled(!!off), accessibilityLabel(label)]}
    />
  );
}

/** A row that does something right away: a button row, red when it destroys something. */
export function ActionRow({ label, onPress, danger, disabled: off }: ActionRowProps) {
  const c = usePalette();
  // The accent color, not the system blue; a destructive button stays red through its role.
  return <Button label={label} role={danger ? 'destructive' : undefined} onPress={onPress} modifiers={[disabled(!!off), ...(danger ? [] : [tint(c.accent)])]} />;
}

/** A row that only shows a value (no screen behind it). */
export function ValueRow({ label, value, symbol }: ValueRowProps) {
  return (
    <HStack spacing={8}>
      <RowLabel label={label} symbol={symbol} />
      <Spacer />
      <Text modifiers={[secondary]}>{value}</Text>
    </HStack>
  );
}

/** A row with a name and one button at its end (unblock, switch off). */
export function PersonRow({ label, actionLabel, onAction, testID, actionAriaLabel, detail, side }: PersonRowProps) {
  return (
    <HStack spacing={8} modifiers={testID ? [accessibilityIdentifier(testID)] : []}>
      <VStack alignment="leading" spacing={2}>
        <Text modifiers={[lineLimit(1)]}>{label}</Text>
        {detail ? <Text modifiers={[secondary, font({ size: 13 })]}>{detail}</Text> : <></>}
      </VStack>
      <Spacer />
      {side ? <Text modifiers={[secondary]}>{side}</Text> : <></>}
      {actionLabel && onAction ? <Button label={actionLabel} onPress={onAction} modifiers={[buttonStyle('borderless'), ...(actionAriaLabel ? [accessibilityLabel(actionAriaLabel)] : [])]} /> : <></>}
    </HStack>
  );
}

/** One choice of a few: its name, and a check at the end when it is picked. */
export function ChoiceRow({ label, selected, onPress, disabled: off, testID }: ChoiceRowProps) {
  const c = usePalette();
  return (
    <Button onPress={onPress} modifiers={[buttonStyle('plain'), disabled(!!off), accessibilityLabel(label), ...(testID ? [accessibilityIdentifier(testID)] : [])]}>
      <HStack spacing={8}>
        <Text modifiers={off ? [secondary] : []}>{label}</Text>
        <Spacer />
        {selected ? <Image systemName="checkmark" size={15} modifiers={[foregroundStyle(c.accent)]} /> : <></>}
      </HStack>
    </Button>
  );
}

const MODES: [Mode, string][] = [
  ['light', 'ライト'],
  ['dark', 'ダーク'],
];

/** The light or dark choice: a menu row, like Settings' own appearance choice. */
export function ThemeRow({ symbol }: ThemeRowProps) {
  const mode = useMode();
  return (
    <Picker label="画面の色" systemImage={symbol} selection={mode} onSelectionChange={(m: Mode) => setMode(m)} modifiers={[pickerStyle('menu')]}>
      {MODES.map(([m, label]) => (
        <Text key={m} modifiers={[tag(m)]}>
          {label}
        </Text>
      ))}
    </Picker>
  );
}

/** One choice out of a few: the system's menu picker (the section's heading names it). */
export function PickerRow({ label, options, value, onChange, testID }: PickerRowProps) {
  return (
    <Picker label={label} selection={value} onSelectionChange={(v: string) => onChange(v)} modifiers={[pickerStyle('menu'), labelsHidden(), accessibilityLabel(label), accessibilityIdentifier(testID)]}>
      {options.map((o) => (
        <Text key={o.value} modifiers={[tag(o.value)]}>
          {o.label}
        </Text>
      ))}
    </Picker>
  );
}

/** A button row of the list. */
export function InlineAction({ label, onPress, danger, disabled: off, testID }: InlineActionProps) {
  const c = usePalette();
  return <Button label={label} role={danger ? 'destructive' : undefined} onPress={onPress} modifiers={[disabled(!!off), ...(danger ? [] : [tint(c.accent)]), ...(testID ? [accessibilityIdentifier(testID)] : [])]} />;
}
