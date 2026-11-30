// The iPhone's short choice: the system's segmented control (UISegmentedControl).
// https://docs.expo.dev/versions/latest/sdk/segmented-control.md
import SegmentedControl from '@react-native-segmented-control/segmented-control';
import { View } from 'react-native';

import type { ChoiceSegmentsProps } from '@/components/choice-segments';
import { useMode } from '@/constants/theme';

export type { Segment } from '@/components/choice-segments';

export function ChoiceSegments<T extends string>({ options, value, onChange, ariaLabel }: ChoiceSegmentsProps<T>) {
  const mode = useMode();
  return (
    <View style={{ paddingVertical: 12 }}>
      <SegmentedControl
        values={options.map((o) => o.label)}
        selectedIndex={Math.max(0, options.findIndex((o) => o.value === value))}
        onChange={(e) => {
          const o = options[e.nativeEvent.selectedSegmentIndex];
          if (o) onChange(o.value);
        }}
        appearance={mode}
        aria-label={ariaLabel}
      />
    </View>
  );
}
