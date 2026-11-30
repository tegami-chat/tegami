import { Platform, Switch, type SwitchProps } from 'react-native';

import { usePalette } from '@/constants/theme';

/**
 * The on and off switch. iPhone: the system's own switch in its system colours (green when on).
 * The browser and Android keep Tegami's colours.
 */
export function SystemSwitch(props: SwitchProps) {
  const c = usePalette();
  if (Platform.OS === 'ios') return <Switch style={{ alignSelf: 'center' }} {...props} />;
  return (
    <Switch
      style={{ alignSelf: 'center' }}
      trackColor={{ false: c.line, true: c.accent }}
      thumbColor="#ffffff"
      {...({ activeThumbColor: '#ffffff', activeTrackColor: c.accent } as object)}
      {...props}
    />
  );
}
