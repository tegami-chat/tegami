import { useLocalSearchParams } from 'expo-router';

import { AiAbout } from '@/components/ai-about';
import { PageTitle } from '@/lib/page-nav';

export default function AiAboutRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <AiAboutScreen id={id} />;
}

export function AiAboutScreen({ id }: { id?: string }) {
  return (
    <>
      <PageTitle title="AIの詳しい情報" />
      {id ? <AiAbout id={id} /> : null}
    </>
  );
}
