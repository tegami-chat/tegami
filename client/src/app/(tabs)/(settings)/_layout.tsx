import { Platform } from 'react-native';

import { TabStack } from '@/components/tab-stack';

export default function SettingsLayout() {
  return <TabStack title="設定" alwaysHeader solidHeader largeTitle={Platform.OS === 'web'} />;
}
