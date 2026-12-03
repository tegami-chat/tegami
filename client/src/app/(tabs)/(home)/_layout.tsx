import { Platform } from 'react-native';

import { TabStack } from '@/components/tab-stack';

// The phone has no large title here: the switch between the chats and the friends is the bar's left, and the search field sits right under it.
export default function HomeLayout() {
  return <TabStack title="Tegami" largeTitle={Platform.OS === 'web'} />;
}
