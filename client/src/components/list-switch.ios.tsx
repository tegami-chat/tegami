// The switch at the top left of the トーク tab: the system's segmented control (SwiftUI Picker),
// like LINE's トーク and 友だち. The chosen one is filled.
import { Host, Picker, Text } from '@expo/ui/swift-ui';
import { accessibilityIdentifier, fixedSize, pickerStyle, tag } from '@expo/ui/swift-ui/modifiers';

import { useMode } from '@/constants/theme';
import { tapSelect } from '@/lib/haptics';

import type { ListSwitchProps } from './list-switch.shared';

export function ListSwitch({ value, onChange }: ListSwitchProps) {
  const mode = useMode();
  return (
    <Host matchContents colorScheme={mode}>
      <Picker
        selection={value}
        onSelectionChange={(v: 'chats' | 'friends') => {
          tapSelect();
          onChange(v);
        }}
        modifiers={[pickerStyle('segmented'), fixedSize(), accessibilityIdentifier('list-switch')]}>
        <Text modifiers={[tag('chats')]}>トーク</Text>
        <Text modifiers={[tag('friends')]}>友だち</Text>
      </Picker>
    </Host>
  );
}
