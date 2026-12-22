// The screens that can open inside a stack of their own (components/page-stack.tsx): the address each one has as a route,
// the screen, and the title its header shows until the screen sets its own.
import type { ComponentType } from 'react';

import { AiAboutScreen } from '@/app/ai-about/[id]';
import { AiLevelScreen } from '@/app/ai/level';
import { AiMarkScreen } from '@/app/ai/mark';
import { ChatAiScreen } from '@/app/ai/chat';
import AiCustom from '@/app/ai/custom';
import AiLog from '@/app/ai/log';
import DesktopNeeded from '@/app/ai/desktop-needed';
import { MyAiScreen } from '@/app/ai/mine/[id]';
import { AiPeopleScreen } from '@/app/ai/people';
import PhoneAi from '@/app/ai/phone';
import CallNetwork from '@/app/call-network';
import { AI_PEOPLE_WORDS } from '@/lib/ai-people';
import BlockedSettings from '@/app/settings/blocked';
import AccountSettings from '@/app/settings/account';
import DevicesSettings from '@/app/settings/devices';
import ExportKey from '@/app/settings/export-key';
import Policy from '@/app/settings/policy';
import PrivacySettings from '@/app/settings/privacy';
import ProfileSettings from '@/app/settings/profile';
import TalkSettings from '@/app/settings/talk';
import Terms from '@/app/settings/terms';

// The props are what the address carries (layer, id).
type Page = { title: string; component: ComponentType<any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

export const PAGES: Record<string, Page> = {
  '/settings/profile': { title: 'プロフィール', component: ProfileSettings },
  '/settings/account': { title: 'ログイン中の端末と復旧', component: AccountSettings },
  '/settings/export-key': { title: '秘密鍵を書き出す', component: ExportKey },
  '/settings/devices': { title: 'ほかの端末で使う', component: DevicesSettings },
  '/settings/privacy': { title: 'プライバシー', component: PrivacySettings },
  '/settings/blocked': { title: 'ブロックした人', component: BlockedSettings },
  '/settings/talk': { title: 'トーク', component: TalkSettings },
  '/settings/terms': { title: '利用規約', component: Terms },
  '/settings/policy': { title: 'プライバシーポリシー', component: Policy },
  '/call-network': { title: '通話の中継', component: CallNetwork },
  '/ai/level': { title: 'AIに任せること', component: AiLevelScreen },
  '/ai/mark': { title: 'AIが書いたと表示する', component: AiMarkScreen },
  '/ai/custom': { title: '個別の設定', component: AiCustom },
  '/ai/log': { title: 'AIがしたことの記録', component: AiLog },
  '/ai/mine/[id]': { title: '', component: MyAiScreen },
  '/ai/people': { title: AI_PEOPLE_WORDS.title, component: AiPeopleScreen },
  '/ai/phone': { title: 'APIキーで追加', component: PhoneAi },
  '/ai/desktop-needed': { title: 'デスクトップ版で追加', component: DesktopNeeded },
  '/ai/chat': { title: 'AI', component: ChatAiScreen },
  '/ai-about/[id]': { title: 'AIの詳しい情報', component: AiAboutScreen },
};
