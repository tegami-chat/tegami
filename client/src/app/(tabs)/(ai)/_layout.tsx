import { Platform } from 'react-native';

import { TabStack } from '@/components/tab-stack';

export default function AiTabLayout() {
  return <TabStack title="AI" alwaysHeader solidHeader largeTitle={Platform.OS === 'web'} />;
}
