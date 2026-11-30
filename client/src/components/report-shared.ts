// What the two versions of the report sheet (report-sheet.tsx and report-sheet.ios.tsx) share.
import type { ReportReason } from '@/lib/tegami';

export const REPORT_REASONS: [ReportReason, string][] = [
  ['spam', '迷惑なメッセージ'],
  ['scam', '詐欺'],
  ['impersonation', 'なりすまし'],
  ['harassment', '嫌がらせ'],
  ['other', 'その他'],
];

export type ReportSheetProps = {
  peer: string;
  messageId?: string;
  onClose: () => void;
  onRequestBlock: () => void;
};

/** The line under the "attach messages" switch. */
export function attachNote(attach: boolean, messageId: string | undefined, count: number): string {
  return `${attach ? '' : 'オンにすると、'}${
    messageId ? `選んだメッセージと前後のメッセージ（${count}件）を送ります` : `直近のメッセージ（${count}件）を送ります`
  }`;
}
