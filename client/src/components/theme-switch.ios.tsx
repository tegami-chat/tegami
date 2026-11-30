import SegmentedControl from '@react-native-segmented-control/segmented-control';

import { setMode, useMode, type Mode } from '@/constants/theme';

const MODES: [Mode, string][] = [
  ['light', 'ライト'],
  ['dark', 'ダーク'],
];

/** The light and dark choice on iPhone: the system's segmented control (UISegmentedControl). */
export function ThemeSwitch() {
  const mode = useMode();
  return (
    <SegmentedControl
      style={{ width: 160 }}
      values={MODES.map(([, label]) => label)}
      selectedIndex={MODES.findIndex(([m]) => m === mode)}
      onValueChange={(label) => {
        const next = MODES.find(([, l]) => l === label);
        if (next) setMode(next[0]);
      }}
      appearance={mode}
      aria-label="画面の色"
    />
  );
}
