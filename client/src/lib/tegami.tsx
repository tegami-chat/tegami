import * as nip17 from 'nostr-tools/nip17';
import * as nip19 from 'nostr-tools/nip19';
import * as nip59 from 'nostr-tools/nip59';
import { SimplePool } from 'nostr-tools/pool';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type EventTemplate, type NostrEvent } from 'nostr-tools/pure';

import { alreadyOpened, createInbox, rememberOpened, shortIds, type Opened } from '@/lib/inbox';
import { bytesToHex, hexToBytes } from 'nostr-tools/utils';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';

import { accounts, addAccount, cancelAdd, describeAccount, hasKey, newAccountId, onOpenedElsewhere, readyAccounts, removeAccountHere, tellOpened } from './accounts';
import { passkeyStoreName } from './passkey-stores';
import { deleteMailbox, MOVE_KIND, MOVE_MAX_AGE_SECONDS, UnsentError, clearPendingMove, discardMoveFrom, getPendingMove, mergeMoved, missingMoved, movedContacts, movedHistory, readFromOldMailbox, readMailbox, readMove, runMove, setPendingMove, signMove, type MoveSteps } from './move';
import { FEEDBACK_NAME, FEEDBACK_PUBKEY } from './feedback';
import { joinCards, judgeCard, settleCard, type CardClock } from './card-order';
import { AI_DRAFT_ASK_KIND, AI_DRAFT_KIND, draftAsk, parseDraft, wrapExpiring } from './ai-draft';
import { pairWrap } from './ai-pair';
import { AI_ALIVE_ASK_KIND, AI_ALIVE_KIND, ALIVE_ASK_TTL, asked as aliveAsked, askFailed as aliveAskFailed, mayAsk as aliveMayAsk, takeAlive, takeMessageFrom, takeStop } from './ai-alive';
import { rumorIdMatches } from './rumor-id';
import { writtenBeforeAdded } from './added-since';
import { aboutOfInvite, sameAbout, type AiAbout } from './ai-about';
import { OWNER_CARD_KIND, OWNER_CARD_RENEW, aiSelfOf, ownerCardTemplate, ownerOfMessage, type AiSelf, type OwnerMark } from './ai-owner';
import { aiReadable, allowedForAi, chatReadChoice, keptFromAi, myNoAi, nothingToRead, profileNoAi, saveMyNoAi, withNoAi, withReadOk, type NothingToRead, type ReadChoice } from './ai-optout';
import {
  aiStageAllows,
  aiWidened,
  askAi,
  checkAi,
  decideAi,
  gateAi,
  getAiPermissions,
  loadAiSent,
  logAiStop,
  overAiLimit,
  recordAiSent,
  endAiGrants,
  removePeerAi,
  stopAllAi,
  type GrantEnd,
} from './ai-permissions';
import {
  AI_ACTION_KINDS,
  AI_CONTACTS_ASK_KIND,
  AI_CONTACTS_KIND,
  AI_GROUP_KIND,
  AI_HOLD_ASK_KIND,
  AI_PEER_ASK_KIND,
  AI_PEER_RESULT_KIND,
  AI_SEND_ASK_KIND,
  AI_SEND_RESULT_KIND,
  PEER_AI_DAILY_LIMIT,
  AI_ALLOW_KIND,
  AI_STOP_KIND,
  ALLOW_RENEW,
  aiOf,
  aiTag,
  applyAiGroup,
  approvedAis,
  everyoneIn,
  freshAsk,
  groupOfAiMessage,
  handledAsk,
  loadAiGroups,
  loadProposals,
  takeSent,
  markHandled,
  myAiMayRead,
  parseAiGroup,
  parsePeerAsk,
  parseSendAsk,
  peopleAiMayAnswer,
  rememberPeerAi,
  saveProposals,
  type AiGroups,
  type AiProposal,
} from './ai-actions';
import { aiMarkWanted, getAiMark, markedBy, rememberMarked, replaceAiMark, useAiMark, type AiBy } from './ai-mark';
import {
  AI_HOLD_RESULT_KIND,
  HOLD_TTL,
  acceptHold,
  declineHold,
  expireHolds,
  freshHold,
  loadHolds,
  receiveHold, withoutSent,
  saveHolds,
  type AiHold,
  type HoldResult,
} from './ai-hold';
import { clearNewMark } from './sw-store';
import { createDeviceVault, deviceVaultAvailable, openDeviceVault, type DeviceVault } from './device-vault';
import { createStampDeletes } from './stamp-delete';
import { setCrashReports } from './crash';
import { MAX_FILE_BYTES, deleteStampFile, encryptAndUpload, fileFromRumor, fileTags, forgetFile, isKeptStamp, isStampRumor, keepSent, keepSentHeld, keptFile, findKept, openFile, sealLegacyFiles, shrinkAvatar, shrinkImage, shrinkStamp, uploadStamp, validFileName, validFileRef, type FileRef, copyKept } from './files';
import { announceOutbox, followNotice, lookBeforeSend, noticeQueue, otherTabsPossible, collectNotices, readCopy, type FollowNotice, type OutboxChange, announcePhoto, backoff, holdLock, leaveSend, judgedNotice, loadOutbox, onPhotoTaken, photoLock, publishKept, publishNoted, publishOne, tooLarge, readyToSend, receiveLateSends, saveOutbox, sendRound, storedBox, takenPhoto, unseenWait, type Outgoing, type PhotoTaken, type Tried, type Unseen, writtenOrLate, storedElsewhere, lateRests, cancelledOf } from './outbox';
import { isScopeClosed, keyFor, load, openScope, rawOf, save as saveDeviceWide, setAside, watchKeySlot, type Scope } from './storage';
import { DeviceKeyUnreadable } from './store-names';
import { moveToDeviceVault, rewriteVaultIfUnchanged, saveKeyRecord } from './key-record';
import { checkAtRest, closeAtRest, flushAtRest, heldText, holdAtRest, openAtRest, openedOwnRecords, SEALED_NAMES, type Held, peekStored, peekStoredLater, readStored, written , cancelledHere, cancelledStored, markCancelled, unmarkCancelled } from './at-rest';
import { replaceAiPermissions, useAiPermissionsNow } from './ai-permissions';
import { adoptChatDefaults, chatDefaultsDone, freezeBeforeAccountChange, migrateChatDefaults } from './ai-chat-defaults';
import { chatReadTable, onChatReadChanged, replaceChatReadTable } from './ai-optout';
import { downloadHistory, joinDeleted, uploadHistory } from './history';
import {
  ACCOUNT_SYNC_KIND,
  SYNC_RESEND_SECONDS,
  chatReadFromLedger,
  cleanEntries,
  ledgerForBundle,
  aiMarkFromLedger,
  materialize,
  merge,
  readSyncPart,
  stamp,
  stampAll,
  syncParts,
  type AccountLists,
  type Ledger,
  type Section,
  joinDevice,
  groupRemoved,
  isTegamiGroup,
} from './own-sync';
import { arrival, bundleSecret, cleanStamps, sendTransfer, type Bundle } from './transfer';
import { disablePush, enablePush, refreshPush, replaceSubscription, watchPushToken, type PushState } from './push';
import { DEVICE_KIND, DEVICE_LOGOUT_KIND, DEVICE_REFRESH_MS, DEVICE_SHOW_SECONDS, deviceId, mergeDevice, parseDevice, parseLogout, thisDevice, type DeviceInfo } from './devices';
import { SIGNAL_KIND, freshSignal, wrapQuiet, wrapSignal } from './signal';
import type { Page } from './catch-up';
import { inboxReading, inboxWire, POOL_ANSWER_MS, whileMoving } from './inbox-read';
import {
  BackupGoneError,
  type BackupRef,
  type LocalRecovery,
  RecoveryError,
  type RecoveryKeys,
  clearLocal,
  deleteBackup,
  deriveKeys,
  formatCode,
  loadLocal,
  makeCode,
  putBackup,
  putWrap,
  recoveryOnHere,
  restoreFromCode,
  saveLocal,
  setRestoredKeys,
  takeRestoredKeys,
} from './recovery';
import { backupIsMine, restoreWithPasskey, slotFor, wrapCode } from './passkey-login';
import { type Attachment, type Ceremony, PasskeyUnsupportedError, createPasskey, evaluateBoth, forgetPasskey, passkeysAvailable, renamePasskey, seal, unlockVaultWithHandle, type Vault } from './vault';
import { canVerifyOwner, verifyOwner } from './export-auth';
import { exportEncryptedKey as sealKey } from './key-export';
import { TURNSTILE_SITEKEY, askRelay, forgetInviteCode, keptInviteCode, type Registration } from './register';
import { signedFetch } from './relay-http';
import { STUN, iceServers } from './turn';
import { RELAYS } from './relays';
import { GROUP_KIND, GROUP_TAG, acceptsMessage, aheadOf, applyGroupState, canManage, changeText, clearedUpTo, everyone, gidOf, groupRoom, groupTagOf, judgeGroupState, leftElsewhere, leftTime, newGid, parseGroupState, readMovedStates, rekeyed, sendTime, stateOf, type GroupMode, type GroupOp } from './groups';

export type Message = {
  id: string;
  from: string; // hex pubkey of the author
  // The chat this message belongs to: the other participants' hex pubkeys, sorted and
  // joined with ','. For a 1:1 chat that is just the other person's pubkey.
  peer: string;
  text: string;
  at: number; // unix seconds
  /** A photo or file (NIP-17 kind 15). text is empty then. */
  file?: FileRef;
  /** True when file is a stamp (kind 15 with a ["t", "stamp"] tag). */
  stamp?: true;
  /** A call, recorded on this device only (never sent). text holds what the chat shows. */
  call?: CallRecord;
  /** When this device received it (ms). Only for messages from others. */
  got?: number;
  /** My message not yet accepted by the relay: being sent now, or waiting for the connection. */
  pending?: 'sending' | 'unsent';
  /** The "local:…" id a photo of mine had before it was uploaded. On this device only. */
  was?: string;
  /** The id of the message this one replies to (NIP-17 `e` tag). It may not be on this device. */
  replyTo?: string;
  /** A line about a change to the group (someone added, the name changed). text holds it. */
  notice?: true;
  /** Written by an AI in the sender's name (lib/ai-actions.ts): shown as the AI mark. */
  ai?: { pubkey: string; model?: string; name?: string };
  /** Never given to an AI: marked「AIに読ませない」or meant not to stay (lib/ai-optout.ts). */
  noai?: true;
  /** The sender set this chat to 「読ませる」: given to an AI even when their profile card says noai. */
  aiok?: true;
};

/** done: we talked. missed: they called, I did not answer. unanswered: I called, no answer. */
export type CallRecord = { video: boolean; result: 'done' | 'missed' | 'unanswered'; seconds?: number };

/** A reply draft from an AI friend, answering my ask `re` (lib/ai-draft.ts). Never a message. */
export type AiDraft = { ai: string; re: string; text: string };

/** Thrown when the AI gate does not let this AI read this friend's chat. */
export class AiNotAllowedError extends Error {}

/** Taking back a permission waits on the relay as long as a permission may last: the AI's computer may be off. */
const REVOKE_TTL = 30 * 24 * 60 * 60;
/** Thrown when the AI gate wants the person to confirm this one ask first (askAiDraft with confirmed). */
export class AiConfirmNeededError extends Error {}
/** Thrown when nothing in the chat may be given to the AI (lib/ai-optout.ts): reason says why. */
export class AiNothingToReadError extends Error {
  constructor(public reason: NothingToRead) {
    super(reason);
  }
}

/** A call signal from someone (or from my other device: from === me). See lib/signal.ts. */
export type Signal = { id: string; from: string; to: string; at: number; data: Record<string, unknown> };

/** Rumor kind for a private profile card (Tegami's own, not a standard NIP). */
export const PROFILE_KIND = 10100;

/**
 * model: for an AI friend, which company's which model as its invite link said (always shown,
 * philosophy #93, but only what the AI says of itself). mine: my own AI. Set only when I paired
 * with it by its QR code or chose it in its screen, and synced to my other devices. Only an AI
 * with this mark may ask this app for anything (lib/ai-actions.ts); a model name never counts.
 *
 * noai: this friend keeps their words away from my AI (from their profile card, lib/ai-optout.ts).
 *
 * owner: for an AI friend, who signed this AI's key as theirs (lib/ai-owner.ts), from the card on
 * the AI's own newest message. Checked with the owner's key; kept on this device only. An empty
 * pubkey means the AI's newest message said "no owner" (at is that message's time).
 *
 * self: for an AI friend, what its newest own message says of it: the name its maker gave it and
 * the model that wrote its last reply. Its own word. Kept on this device only.
 *
 * name: what I call them (may be empty). profileName: the name in their own profile card. What
 * the screen shows is displayName(): my name for them, else their own, else a short id.
 */
export type Contact = { pubkey: string; name: string; profileName?: string; model?: string; avatar?: FileRef; mine?: true; noai?: true; owner?: OwnerMark; self?: AiSelf; about?: AiAbout; since?: number; cardAt?: number; clock?: CardClock };
// since: when I added them (unix seconds). Messages a sender registered without an invite wrote
// before that are not shown, as the site says (「友だちに追加したあとに届くメッセージから」). The relay
// hands the old envelopes out again at every start, so being a friend now is not enough.

/** My own AI (the mark I set), not someone who only says they are an AI. */
export const isMyAi = (c: Contact) => c.mine === true;
/** A person: not an AI by its own word, and not my AI. */
export const isPerson = (c: Contact) => !c.model && !c.mine;

/** A stamp in my list (`k('stamps')`): an uploaded file and when it was uploaded (unix seconds). */
// uploadedAt: only stamps from before the stamp storage (2026-11-15) have it; they are moved
// into the stamp storage when the app opens (see keepStamps).
export type Stamp = FileRef & { uploadedAt?: number };
/** My stamp list, sent quietly to my own key so my other devices show the same list (Tegami's own kind). */
export const STAMPS_KIND = 10101;
/** How many recently used stamps the stamp panel shows first. */
export const RECENT_STAMPS = 8;

/**
 * A group chat. members: the other people in it (not me). Without gid it is a NIP-17 group: a
 * fixed set of people (id = their keys), and a different set is a different chat. With gid it is
 * a Tegami group (id = `g-<gid>`) that stays the same chat when members change (lib/groups.ts).
 */
export type Group = {
  id: string;
  name: string;
  members: string[];
  gid?: string;
  /** admin: only admins change it. open: any member does (philosophy #86). */
  mode?: GroupMode;
  admins?: string[];
  avatar?: FileRef;
  /** The time and rumor id of the state I have (the newest wins). */
  v?: number;
  vid?: string;
  /** When I was added: earlier messages are not shown. */
  since?: number;
  /** People who were in it and are not any more. */
  past?: string[];
  /** I am no longer in it (removed by someone). */
  left?: true;
  /** The line the chat shows for the state I have (to show it again if it was lost). */
  note?: string;
};

/** The chat id for a set of other participants. */
export function roomOf(members: string[]) {
  return [...new Set(members)].sort().join(',');
}
export function isGroup(room: string) {
  return room.includes(',') || gidOf(room) !== null;
}

// Legacy, unprotected account. Moved into a device vault on first load;
// still used only when this browser has no IndexedDB or Web Crypto.
type PlainAccount = { secretHex: string };

/** Failed backup refreshes in a row (across app starts) before settings says so. */
const RECOVERY_FAILURES_SHOWN = 3;

export type Status = 'loading' | 'new' | 'locked' | 'open';

/**
 * Whether this account's key is registered with the relay (lib/register.ts).
 * checking: not known yet (or the relay cannot be reached and nothing is remembered).
 * needed: not registered; the web app shows the Turnstile check. blocked: the key was stopped.
 */
export type RegistrationState = 'checking' | 'needed' | 'ok' | 'blocked' | 'deleted';

/** Why someone is reported to the relay's operator (POST /report). */
export type ReportReason = 'spam' | 'scam' | 'impersonation' | 'harassment' | 'other';

/** Recent messages attached to a report: at most this many, each cut to this length. */
const REPORT_MESSAGES = 20;
const REPORT_TEXT = 2000;
/** Deleted message ids kept per account so the relay's 30-day replay does not bring them back. */
const MAX_DELETED_IDS = 500;
/** A move gives up starting when the reading of the inbox has not moved for this long. */
const INBOX_MS = 20_000;
/** And when it is not over after this long, even while something keeps arriving. */
const INBOX_MOST_MS = 3 * 60_000;
/** When to go on reading the mailbox after a page was refused or did not come. */
const UNREAD_RETRY_MS = 60_000;

/** The messages from `pubkey` that a report will attach (around `messageId` when given, else the latest 20). */
export function reportMessagesFor(all: Message[], pubkey: string, messageId?: string): Message[] {
  // Only what they wrote in the chat being reported: the 1:1 chat, or the chat of the chosen
  // message (a group). Other chats the person is in are not the reporter's to hand over.
  const target = messageId ? all.find((m) => m.id === messageId) : undefined;
  const room = target?.peer ?? pubkey;
  const theirTexts = all.filter((m) => m.peer === room && m.from === pubkey && !m.file && !m.call && !m.notice && m.text);
  if (!target) return theirTexts.slice(-REPORT_MESSAGES);
  const idx = theirTexts.findIndex((m) => m.id === messageId);
  if (idx >= 0) return theirTexts.slice(Math.max(0, idx - 9), idx + 10);
  // The chosen message itself is not text (a photo): the texts around it in time.
  const before = theirTexts.filter((m) => m.at <= target.at).slice(-9);
  const after = theirTexts.filter((m) => m.at > target.at).slice(0, 9);
  return [...before, ...after];
}

type TegamiState = {
  status: Status;
  me: string | null; // hex pubkey
  protectedByPasskey: boolean;
  /** Where the passkey is kept (Windows Hello, iCloud キーチェーン, 1Password and so on), when it said so as it was made. */
  passkeyStore?: string;
  /** Where the passkey sat the last time it opened this account ('platform' this device, 'cross-platform' a phone or a security key), when known. */
  passkeyAttachment?: Attachment;
  npub: string | null;
  contacts: Contact[];
  groups: Group[];
  blocked: string[];
  block: (pubkey: string) => void;
  unblock: (pubkey: string) => void;
  /**
   * Reports a person to the relay's operator. With attach, the selected message and up to 9
   * messages before and after it (or the last 20 text messages they wrote) go along.
   * Nothing is sent to them. Throws when it did not go through.
   */
  report: (pubkey: string, reason: ReportReason, attach: boolean, messageId?: string) => Promise<void>;
  messages: Message[];
  /** Deletes one message on this device only and remembers its id so the relay replay skips it. */
  deleteMessage: (id: string) => void;
  /**
   * Makes a group with these contacts and returns its chat id. With admin, only admins (me at
   * first) may change who is in it; otherwise anyone in it may (philosophy #86).
   */
  createGroup: (name: string, members: string[], admin?: boolean) => string;
  /** Adds people to a group (lib/groups.ts). They do not get the messages from before. */
  addGroupMembers: (room: string, pubkeys: string[]) => void;
  /** Takes someone out of a group. */
  removeGroupMember: (room: string, pubkey: string) => void;
  /** Makes someone in a group with admins an admin too. */
  makeGroupAdmin: (room: string, pubkey: string) => void;
  /** Changes a group's name. */
  renameGroup: (room: string, name: string) => void;
  /** Changes (or with null removes) a group's picture. */
  setGroupAvatar: (room: string, photo: Blob | null) => Promise<void>;
  /** Leaves a group: the others are told, and the chat is removed from this device. */
  leaveGroup: (room: string) => void;
  /** Names and pictures from cards of people who are not my friends. */
  strangerCards: Record<string, StrangerCard>;
  /** My own name, shared through my invite link and my profile card. */
  myName: string;
  setMyName: (name: string) => void;
  /** My「自分のメッセージを相手のAIに読ませない」(lib/ai-optout.ts). Told to friends, synced to my devices. */
  myNoAi: boolean;
  setMyNoAi: (on: boolean) => Promise<void>;
  /** My own profile picture, shared privately with contacts only. */
  myAvatar: FileRef | null;
  setMyAvatar: (photo: Blob | null) => Promise<void>;
  /**
   * Creates a key protected by a new passkey. Throws PasskeyUnsupportedError when not possible.
   * With a bundle (an account moved from another device), uses that key, name and contacts.
   */
  start: (moved?: Bundle, login?: Ceremony) => Promise<void>;
  /**
   * The recovery code made with a new account, shown (7 groups of 4) until the person says it is kept.
   * While it is set, the app shows only the code screen.
   */
  newCode: string | null;
  dismissNewCode: () => void;
  /**
   * Before logging out: 'pending' when the first backup could not be uploaded (so nothing is safe to log out of
   * yet). Never asks for the passkey.
   */
  prepareLogout: () => Promise<'ok' | 'pending'>;
  /** The recovery code shown by 「復旧コードを表示」 in the logout window: this device's code, or a new one. */
  codeForLogout: () => Promise<string>;
  /** Creates a key kept on this device only (no passkey can protect it). */
  startWithoutPasskey: (moved?: Bundle) => Promise<void>;
  /** Sends this account to another device. Returns a 10-minute link to open there. */
  makeTransferLink: () => Promise<{ link: string; expiresAt: number }>;
  /** Asks for the passkey and opens the account. */
  unlock: () => Promise<void>;
  /** Opens a locked account with the backup a recovery code opened, when its key is this account's, and makes a new passkey for it. Throws 'other-account' when it is not. */
  unlockWithRecovery: (restored: Bundle, keys: RecoveryKeys) => Promise<void>;
  addContact: (pubkey: string, name: string, model?: string, profileName?: string, about?: AiAbout) => void;
  /** Sets what I call a friend (empty: their own name from their card shows again). */
  renameContact: (pubkey: string, name: string) => void;
  removeContact: (pubkey: string) => void;
  /** Removes every message of this chat (and the group entry for a group) from this device. */
  deleteChat: (room: string) => void;
  /** Sends a text message, as a reply to the message with id replyTo when given. keep: marked "not for AIs" (a forward). */
  send: (peer: string, text: string, replyTo?: string, keep?: boolean) => Promise<void>;
  /** Whether crash reports are sent (off unless the person turns it on). */
  crashReports: boolean;
  setCrashReportsOn: (on: boolean) => void;
  /** Everything on this device except the key, as JSON (philosophy #88). */
  exportChats: () => string;
  /** Makes a photo smaller (or keeps a video as-is), encrypts, uploads and sends it. */
  sendPhoto: (peer: string, photo: Blob, replyTo?: string) => Promise<void>;
  /** Encrypts a general file on this device, uploads it with its original name, and sends it. */
  sendFile: (peer: string, file: Blob, name: string, replyTo?: string) => Promise<void>;
  /** Encrypts a recorded voice message on this device, uploads it with its duration, and sends it. */
  sendVoice: (peer: string, audio: Blob, duration: number, replyTo?: string) => Promise<void>;
  /** Sends an already-uploaded photo or file to another chat without uploading again. */
  forwardFile: (peer: string, file: FileRef, stamp?: boolean, keep?: boolean) => Promise<void>;
  /** My stamps, in my order. Kept per account, and the same on all my devices. */
  stamps: Stamp[];
  /** My stamps I sent most recently on this device, newest first. */
  recentStamps: Stamp[];
  /** Moves a stamp to the front of my stamps. */
  moveStampToFront: (sha256: string) => void;
  /** Shrinks an image, encrypts and uploads it, and adds it to my stamps. */
  makeStamp: (image: Blob) => Promise<Stamp>;
  /** Adds someone else's stamp to my stamps: the image is fetched and kept again as my own. */
  addStamp: (file: FileRef) => Promise<void>;
  /** Removes a stamp from my stamps (and from the stamp storage). */
  removeStamp: (sha256: string) => void;
  /** Sends a stamp (one from before the stamp storage is moved there first). */
  sendStamp: (peer: string, stamp: Stamp, replyTo?: string) => Promise<void>;
  /** Turns notifications for this device on or off. Returns the new state. */
  setNotifications: (on: boolean) => Promise<PushState>;
  /** Sends a call signal to one person, and to my other devices when alsoMe. */
  sendSignal: (to: string, data: Record<string, unknown>, alsoMe?: boolean) => Promise<void>;
  /** Where a call looks for a path (STUN, plus TURN when the relay hands out credentials). Never throws. */
  callIceServers: () => Promise<RTCIceServer[]>;
  /**
   * Asks an AI friend for a reply draft in a 1:1 chat with a friend. The gate must allow both
   * reading and drafting (each logged); else throws AiNotAllowedError. When the gate wants the
   * person asked first, throws AiConfirmNeededError until called again with confirmed.
   * Returns the ask's id.
   */
  askAiDraft: (ai: string, friend: string, confirmed?: boolean) => Promise<string>;
  /**
   * The messages and friends to decide on before words of others go to an AI: after what waits on the
   * relay is read, so that a mark against AIs still on its way counts. Without an answer in 10 seconds,
   * or offline, what is on this device. Throws when the account was closed meanwhile.
   */
  chatForAi: () => Promise<{ messages: Message[]; contacts: Contact[] }>;
  /** Answers the one-time code in an AI's invite link (lib/ai-pair.ts): the AI then replies to me. */
  pairAi: (ai: string, code: string, myInvite: string) => Promise<void>;
  /** Listens for drafts coming back from AI friends. Returns the function that stops listening. */
  onAiDraft: (fn: (d: AiDraft) => void) => () => void;
  /** Messages my AI friends wrote for a friend, waiting for me to press 送る (lib/ai-actions.ts). */
  aiProposals: AiProposal[];
  /** Sends a waiting AI message in my name (the gate is asked again). False when the gate stops it. */
  acceptAiProposal: (id: string) => Promise<boolean>;
  declineAiProposal: (id: string) => void;
  /** Replies my AI friends may not send with their own key, waiting for me (lib/ai-hold.ts). */
  aiHolds: AiHold[];
  /** Sends a waiting reply in my name, with the mark that an AI wrote it. The result is what the AI is told. */
  acceptAiHold: (id: string) => Promise<HoldResult | undefined>;
  declineAiHold: (id: string) => void;
  /** AIs invited to my groups, and every member's answer (philosophy #72). */
  aiGroups: AiGroups;
  /** The people an AI in this chat is agreed with: everyone but me (for a g-<gid> group, its members now). */
  aiMembersOf: (room: string) => string;
  /** Invites one of my AI friends into a group chat. Every member must say yes. */
  inviteAiToGroup: (room: string, ai: string) => Promise<void>;
  /** Says yes or no (or takes a yes back) to an AI in a group chat. */
  answerAiInGroup: (room: string, ai: string, yes: boolean) => Promise<void>;
  /** Takes back my AI's permission to talk to another person's AI, and tells my AI. */
  revokePeerAi: (ai: string, peer: string) => Promise<void>;
  /** Marks a friend as my own AI (only my AIs may ask this app for anything), or takes the mark away. */
  setMyAi: (pubkey: string, on: boolean) => void;
  /** すべての友だちAIを止める: every AI switch off, other AIs' permissions taken back, and my AIs told to stop. */
  stopAi: () => Promise<void>;
  /** Whether I stopped my AIs (the same on every device of mine; only resumeAi ends it). */
  aiStopped: boolean;
  /** My AIs the stop did not reach yet (no connection): sent again until it does. */
  aiStopUnreached: string[];
  /** The stop button pressed again: my AIs may go on (what I allowed before stays as it is). */
  resumeAi: () => Promise<void>;
  /** Asks each of my AIs whether it is running now (lib/ai-alive.ts); an AI asked within a minute is left alone. */
  askAlive: () => boolean;
  /** When my other device last let AIs do more; 0 once I have seen it. */
  aiWidenedAt: number;
  seenAiWidened: () => void;
  /** Listens for fresh call signals. Returns the function that stops listening. */
  onSignal: (fn: (s: Signal) => void) => () => void;
  /** Adds a call record to a chat on this device. */
  recordCall: (peer: string, from: string, record: CallRecord, id: string) => void;
  /** Whether this device keeps a recovery backup on the relay up to date. */
  recoveryOn: boolean;
  /** Makes a new recovery code and uploads the backup; an earlier code stops working. Returns the code (shown once). */
  makeRecoveryCode: () => Promise<string>;
  /** Whether this device can prove the owner is present before the key is written out (a passkey in the browser; Face ID or the passcode on a phone). */
  canExportKey: boolean;
  /** Asks the owner to prove it, then returns the secret key as NIP-49 text (ncryptsec1...). Shown once by the caller; never stored. */
  exportEncryptedKey: (password: string, again: string) => Promise<string>;
  /** Deletes the backup from the relay and turns recovery off. */
  turnOffRecovery: () => Promise<void>;
  /** The backup has not been refreshed for several tries in a row (offline, relay refused). */
  recoveryBehind: boolean;
  /** Unread messages per chat id (only chats with some). Empty when counts are hidden. */
  unread: Record<string, number>;
  /** What picking the chat of a tapped notification needs: when each chat was last read (ms) and when this account was set up (unix seconds). */
  readAt: Record<string, number>;
  setupAt: number;
  /** When (ms) the relay last finished answering the subscription, with its messages already in `messages`. 0 until then. */
  syncedAt: number;
  /** Whether unread counts are shown (philosophy #112: the person's choice, on by default). */
  showUnread: boolean;
  setShowUnread: (on: boolean) => void;
  /** Marks a chat as read up to now. Stays on this device; nothing is sent (philosophy #17). */
  markRead: (peer: string) => void;
  /** Stops sending a message that is still waiting, and removes it from this device. */
  cancelSend: (id: string) => void;
  /** Tries to send what is waiting now, without waiting for the next automatic try. */
  retrySend: (id?: string) => void;
  registration: RegistrationState;
  /** Registered with an invite (or before registration existed): my messages reach strangers. */
  trusted: boolean;
  /** My invite code, put into my invite link. Null while unknown or when I may not invite. */
  inviteCode: string | null;
  /** Registers with a Turnstile token (web) or, with invite, upgrades with a friend's code. Returns whether it worked. */
  registerWith: (body: { turnstile?: string; invite?: string }) => Promise<boolean>;
  /**
   * Removes an account (the open one when no id is given) from this device only: it stays on
   * other devices and on the relay. Removing the open one opens another, or the first screen.
   */
  removeFromDevice: (id?: string) => Promise<void>;
  /**
   * Deletes the open account everywhere: the recovery backup, everything the relay keeps under
   * the key (DELETE /account), then this device's copy. Throws when the relay did not confirm.
   */
  deleteAccount: () => Promise<void>;
  /**
   * Moves to a new key (lib/move.ts): makes the new key and what goes into the new account, then opens the
   * first screen for it. Nothing is sent or deleted until the new account is open here.
   */
  startMove: () => Promise<void>;
  /** A move to a new key that did not finish here ('running' while it is tried again). */
  moveUnfinished: null | 'failed' | 'running';
  retryMove: () => void;
  /** Friends who told me they moved to a new key, by their old key (the contact is not changed until I accept). */
  moves: Record<string, { to: string; at: number }>;
  /** Switches the contact to the new key and keeps the chat; returns the new key. */
  acceptMove: (old: string) => string | undefined;
  /** Forgets a friend's move notice without switching. */
  dismissMove: (old: string) => void;
  /** The devices logged in to the open account that were heard from in the last 30 days, newest first (this one included). */
  devices: DeviceInfo[];
  /** This device's id in `devices`. */
  thisDeviceId: string;
  /** Ids of devices I asked to log out, with the time (seconds). */
  deviceLogoutAsked: Record<string, number>;
  /** Asks another of my devices to remove the account from itself. */
  askDeviceLogout: (id: string) => Promise<void>;
};

const Ctx = createContext<TegamiState | null>(null);

export function useTegami() {
  const value = useContext(Ctx);
  if (!value) throw new Error('useTegami must be used inside TegamiProvider');
  return value;
}

// Invite links: https://app.tegami.chat/i#<npub>&n=<name>&c=<invite code>
// Everything sits after '#', so the key, the name and the code never reach any server.
// The code lets the person who opens the link register as invited (lib/register.ts).
export const APP_ORIGIN = 'https://app.tegami.chat';

export function inviteLink(npub: string, name: string, code?: string | null) {
  const n = name.trim();
  return `${APP_ORIGIN}/i#${npub}${n ? `&n=${encodeURIComponent(n)}` : ''}${code ? `&c=${code}` : ''}`;
}

/** Reads the invite code carried by an invite link, if any. */
export function inviteCodeOf(input: string): string {
  const code = inviteParam(input, 'c');
  return /^[a-z2-9]{6,32}$/.test(code) ? code : '';
}

// An invite opened through /i, waiting for the add screen. Kept in memory only.
let pendingInvite = '';
export function setPendingInvite(text: string) {
  pendingInvite = text;
}
export function takePendingInvite() {
  const text = pendingInvite;
  pendingInvite = '';
  return text;
}

function inviteParam(input: string, key: string): string {
  const m = input.match(new RegExp(`[#&]${key}=([^&\\s]*)`));
  if (!m) return '';
  try {
    return decodeURIComponent(m[1]).slice(0, 60);
  } catch {
    return '';
  }
}

/** Reads the name carried by an invite link, if any. */
export function inviteName(input: string): string {
  return inviteParam(input, 'n').slice(0, 40);
}

/** Reads the AI model carried by an AI friend's invite link, if any. */
export function inviteModel(input: string): string {
  return inviteParam(input, 'm');
}

/** Reads the four facts about an AI (model, app, company, kind) carried by its invite link, if any. */
export function inviteAbout(input: string): AiAbout | undefined {
  return aboutOfInvite((key) => inviteParam(input, key));
}

/** A short, stable label for someone who is not in my contacts. */
export function shortId(pubkey: string) {
  const npub = nip19.npubEncode(pubkey);
  return `${npub.slice(0, 9)}…${npub.slice(-4)}`;
}

/** What the screen calls a friend: my name for them, else the name in their card, else a short id. */
export function displayName(c: Contact) {
  return c.name || c.profileName || shortId(c.pubkey);
}

const STRANGER_CARDS = 200;

/**
 * Cards from people who are not my friends (name, picture, mark against AIs), kept for their chat and for adding
 * them. at and clock: which of their profile cards holds (lib/card-order.ts).
 */
export type StrangerCard = { name?: string; avatar?: FileRef; noai?: true; at?: number; clock?: CardClock };
let strangerCardsNow: Record<string, StrangerCard> = {};

/** All that stays of a person who is removed or blocked: their mark against AIs, and which card it came from. */
function markOnly(at?: number, clock?: CardClock): StrangerCard {
  return { noai: true, ...(at ? { at } : {}), ...(clock ? { clock } : {}) };
}

/** What a friend's row keeps of their profile cards (lib/card-order.ts). */
const cardRecordOf = (c: Contact) => ({ at: c.cardAt, noai: c.noai, clock: c.clock });

/** A friend's row with its card times made sane (settleCard); the same object when nothing is off. */
function settledContact(c: Contact, now: number): Contact {
  const rec = cardRecordOf(c);
  const out = settleCard(rec, now);
  return out === rec ? c : { ...c, cardAt: out.at, clock: out.clock };
}

/** The cards with this person's one as the newest, or without it when it says nothing. At most STRANGER_CARDS. */
function withStrangerCard(cards: Record<string, StrangerCard>, pubkey: string, card: StrangerCard) {
  const { [pubkey]: had, ...others } = cards;
  if (!card.name && !card.avatar && !card.noai && !card.clock) return had ? others : cards;
  const keys = Object.keys(others);
  for (const old of keys.slice(0, Math.max(0, keys.length - (STRANGER_CARDS - 1)))) delete others[old];
  return { ...others, [pubkey]: card };
}

/** What to call a person: my name for them, their own name, or a short id. */
export function personName(pubkey: string, contacts: Contact[]) {
  const c = contacts.find((x) => x.pubkey === pubkey);
  if (c) return displayName(c);
  return strangerCardsNow[pubkey]?.name || (pubkey === FEEDBACK_PUBKEY ? FEEDBACK_NAME : shortId(pubkey));
}

/** The name in a profile card: trimmed and cut at 40. Undefined when the card says nothing about it, '' when it clears it. */
export function profileNameOf(data: { name?: unknown }): string | undefined {
  return typeof data.name === 'string' ? data.name.trim().slice(0, 40) : undefined;
}

/** What to call a chat: the contact, the group's name, or its members' names. */
export function chatName(room: string, contacts: Contact[], groups: Group[]) {
  if (!isGroup(room)) return personName(room, contacts);
  const g = groups.find((x) => x.id === room);
  return g?.name || (g ? g.members : room.split(',')).map((k) => personName(k, contacts)).join('、');
}

/** Chats that are neither a contact nor a group I know, newest first. */
export function strangers(contacts: Contact[], messages: Message[], groups: Group[] = [], blocked: string[] = []) {
  // The chat with Tegami's official account ("Tegamiへの意見") is never a stranger's.
  const known = new Set([...contacts.map((c) => c.pubkey), ...groups.map((g) => g.id), ...blocked, FEEDBACK_PUBKEY]);
  const last = new Map<string, Message>();
  for (const m of messages) if (!known.has(m.peer)) last.set(m.peer, m);
  return [...last.entries()].map(([peer, m]) => ({ peer, last: m })).sort((a, b) => b.last.at - a.last.at);
}

/**
 * Unread messages per chat: from someone else, received after the chat was last read.
 * My own messages (also from my other devices) never count; of call records only missed calls.
 * Messages written before this device's account was set up (brought back from the relay
 * after moving to a new device) count as read. readAt and got are ms, setupAt is unix seconds.
 */
export function countUnread(
  messages: Message[],
  me: string | null,
  readAt: Record<string, number>,
  setupAt: number,
  blocked: string[] = [],
) {
  const skip = new Set(blocked);
  const out: Record<string, number> = {};
  for (const m of messages) {
    if (m.from === me || m.at < setupAt || skip.has(m.peer)) continue;
    if (m.call && m.call.result !== 'missed') continue;
    if (m.notice) continue;
    if ((m.got ?? m.at * 1000) <= (readAt[m.peer] ?? 0)) continue;
    out[m.peer] = (out[m.peer] ?? 0) + 1;
  }
  return out;
}

/** Accepts an npub, a hex pubkey or an invite link that contains an npub. */
export function parsePubkey(input: string): string | null {
  const text = input.trim();
  const npub = text.match(/npub1[02-9ac-hj-np-z]+/)?.[0];
  if (npub) {
    try {
      const decoded = nip19.decode(npub);
      return decoded.type === 'npub' ? decoded.data : null;
    } catch {
      return null;
    }
  }
  return /^[0-9a-f]{64}$/.test(text) ? text : null;
}

/** Checks whether scanned QR text is a Tegami invite link and returns it, or null. */
export function inviteFromQr(text: string): string | null {
  const trimmed = text.trim();
  if (!/^https:\/\/(?:app\.)?tegami\.chat\/i#\S+$/.test(trimmed)) return null;
  return parsePubkey(trimmed) ? trimmed : null;
}

/** The kept files (lib/files.ts) for one account: after a switch they read nothing and keep nothing. */
function filesOf(scope: Scope) {
  return {
    openFile: async (id: string, f: FileRef) => {
      scope.check();
      const blob = await openFile(id, f);
      scope.check();
      return blob;
    },
    keptFile: async (id: string) => {
      if (!scope.alive()) return undefined;
      const blob = await keptFile(id);
      return scope.alive() ? blob : undefined;
    },
    keepSent: async (id: string, bytes: Uint8Array<ArrayBuffer>, type: string) => {
      if (scope.alive()) await keepSent(id, bytes, type);
    },
    forgetFile: async (id: string) => {
      if (scope.alive()) await forgetFile(id);
    },
  };
}

export function TegamiProvider({ children }: { children: React.ReactNode }) {
  // The account this provider was made for (lib/storage.ts, openScope). Work that waits (a passkey, the
  // network) can come back after a switch: everything stored from here goes through this scope, so nothing
  // lands in another account. k, save, remove and the kept files below are this account's, not the open one's.
  const [scope] = useState(openScope);
  const { k, save, remove } = scope;
  const [{ openFile, keptFile, keepSent, forgetFile }] = useState(() => filesOf(scope));
  const [keySlot] = useState(() => watchKeySlot(scope));
  const [secret, setSecret] = useState<Uint8Array | null>(null);
  const [vault, setVault] = useState<Vault | null>(null);
  const vaultRef = useRef<Vault | null>(null);
  vaultRef.current = vault;
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [blocked, setBlocked] = useState<string[]>([]);
  // What AI friends may do: moves with the account, and a change rewrites the recovery backup.
  const aiPermissions = useAiPermissionsNow();
  const aiMark = useAiMark();
  const [messages, setMessages] = useState<Message[]>([]);
  const [myName, setMyNameState] = useState('');
  const myNameRef = useRef('');
  myNameRef.current = myName;
  const [myAvatar, setMyAvatarState] = useState<FileRef | null>(null);
  const myAvatarRef = useRef<FileRef | null>(null);
  myAvatarRef.current = myAvatar;
  // My「自分のメッセージを相手のAIに読ませない」(lib/ai-optout.ts): in my profile card and my ledger.
  const [myNoAiState, setMyNoAiState] = useState(false);
  // I stopped my AIs (`ai.stopped`, kept in the ledger as "p:stopped" so every device of mine agrees).
  const [aiStoppedState, setAiStoppedState] = useState(false);
  const [aiStopUnreached, setAiStopUnreached] = useState<string[]>([]);
  const [aiStopRetry, setAiStopRetry] = useState(0);
  const myNoAiRef = useRef(false);
  myNoAiRef.current = myNoAiState;
  const [stamps, setStamps] = useState<Stamp[]>([]);
  const [stampDeletes] = useState(() => createStampDeletes(scope.alive));
  const stampsRef = useRef<Stamp[]>([]);
  stampsRef.current = stamps;
  const [stampsUsed, setStampsUsed] = useState<Record<string, number>>({});
  const profileAt = useRef(new Map<string, number>());
  // Cards from people who are not my friends. Kept on this device (encrypted), at most STRANGER_CARDS.
  const [strangerCards, setStrangerCards] = useState<Record<string, StrangerCard>>({});
  const strangerCardsRef = useRef<Record<string, StrangerCard>>({});
  strangerCardsRef.current = strangerCards;
  strangerCardsNow = strangerCards;
  /** Tells the other tabs at once that a person's mark against AIs changed (followMark). */
  const tellMark = (pubkey: string, noai: boolean, at: number, clock?: CardClock) =>
    announceOutbox({ account: scope.id, added: [], gone: [], changed: true, mark: { pubkey, noai, at, ...(clock ? { clock } : {}) } });
  const keepStrangerCards = useCallback((next: Record<string, StrangerCard>) => {
    if (next === strangerCardsRef.current) return;
    strangerCardsRef.current = next;
    save(k('strangerCards'), next);
    setStrangerCards(next);
  }, []);
  // The name last sent in my profile card (what the debounced effect below compares with).
  const sentNameRef = useRef<string | null>(null);
  const sendProfileToRef = useRef<(recipients: string[], avatar: FileRef | null) => Promise<void>>(async () => {});
  const lastProfileAt = useRef(0);
  const [crashReports, setCrashReportsState] = useState(false);
  const [recoveryOn, setRecoveryOn] = useState(false);
  const [newCode, setNewCode] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [readAt, setReadAt] = useState<Record<string, number>>({});
  const [setupAt, setSetupAt] = useState(0);
  const [syncedAt, setSyncedAt] = useState(0);
  const [showUnread, setShowUnreadState] = useState(true);
  const pool = useRef<SimplePool | null>(null);
  const authRef = useRef<((t: EventTemplate) => Promise<ReturnType<typeof finalizeEvent>>) | null>(null);
  const outbox = useRef<Outgoing[]>([]);
  const flushRef = useRef<() => Promise<void>>(async () => {});
  // When each friend, group, block and AI switch last changed on any of my devices (lib/own-sync.ts).
  const ledgerRef = useRef<Ledger | null>(null);
  // A ledger from my other device: applied by the code below the receiving effect.
  const applySyncRef = useRef<(remote: Ledger) => void>(() => {});
  // A device record or a logout request from my own key (set by the code below deleteAccount).
  const moveRumorRef = useRef<(rumor: ReturnType<typeof nip59.createRumor>) => void>(() => {});
  const deviceRumorRef = useRef<(rumor: ReturnType<typeof nip59.createRumor>) => void>(() => {});
  // My「AIに読ませない」as my other device changed it (set by the code after setMyNoAi).
  const takeMyNoAiRef = useRef<(on: boolean) => void>(() => {});

  /** Before the device is read: what another tab says from here on waits for the screen. */
  const listen = () => {
    heard.current?.close();
    heard.current = collectNotices();
  };

  /** Puts what the open records hold on the screen. */
  const showStored = useCallback(() => {
    // Card times from the future are settled once and saved, or their time of arrival would move on with every load.
    const now = Math.floor(Date.now() / 1000);
    const storedContacts = load<Contact[]>(k('contacts'), []);
    const loadedContacts = storedContacts.map((c) => settledContact(c, now));
    if (loadedContacts.some((c, i) => c !== storedContacts[i])) save(k('contacts'), loadedContacts);
    contactsRef.current = loadedContacts;
    setContacts(loadedContacts);
    const loadedGroups = load<Group[]>(k('groups'), []);
    setGroups(loadedGroups);
    const storedCards = load<Record<string, StrangerCard>>(k('strangerCards'), {});
    const loadedCards = Object.fromEntries(Object.entries(storedCards).map(([key, card]) => [key, settleCard(card, now)]));
    if (Object.entries(loadedCards).some(([key, card]) => card !== storedCards[key])) save(k('strangerCards'), loadedCards);
    strangerCardsRef.current = loadedCards;
    setStrangerCards(loadedCards);
    const loadedAvatar = load<FileRef | null>(k('avatar'), null);
    myAvatarRef.current = loadedAvatar;
    setMyAvatarState(loadedAvatar);
    const loadedStamps = load<Stamp[]>(k('stamps'), []);
    setStamps(loadedStamps);
    setStampsUsed(load<Record<string, number>>(k('stampsUsed'), {}));
    const loadedBlocked = load<string[]>(k('blocked'), []);
    blockedRef.current = loadedBlocked;
    setBlocked(loadedBlocked);
    // Messages waiting to be sent: the outbox is what counts. A message still marked as
    // being sent when the app closed is now waiting; a mark without an outbox entry is stale.
    const deletedSet = new Set(load<string[]>(k('deleted'), []));
    deletedRef.current = deletedSet;
    // Cancelled entries stay out, also when a tab that missed the word of it saved them again.
    const cancelled = (o: { id: string; was?: string }) => cancelledHere(o.id) || (!!o.was && cancelledHere(o.was));
    const all = loadOutbox();
    const box = all.filter((o) => !cancelled(o));
    const unsent = new Set(all.filter(cancelled).map((o) => o.id));
    clearedRef.current = load<Record<string, number>>(k('cleared'), {});
    // A tab that missed the word of a cleared chat may have saved its old rows again.
    const wasCleared = (m: Message) => !m.pending && !box.some((o) => o.id === m.id) && m.at <= (clearedRef.current[m.peer] ?? 0);
    const stored = load<Message[]>(k('messages'), []).filter((m) => !deletedSet.has(m.id) && !wasCleared(m) && !unsent.has(m.id) && !(m.pending && cancelled(m)));
    const ids = new Set(stored.map((m) => m.id));
    // Leaving a group has no message left on this device (lib/groups.ts), but must still go.
    outbox.current = box.filter((o) => ids.has(o.id) || o.peer.endsWith('#leave'));
    if (outbox.current.length !== all.length) saveOutbox(outbox.current);
    loadedBox.current = outbox.current.map((o) => o.id);
    for (const o of box) storedIds.current.add(o.id);
    const waiting = new Set(outbox.current.map((o) => o.id));
    setMessages(
      stored.map((m) => {
        if (waiting.has(m.id)) return m.pending === 'unsent' ? m : { ...m, pending: 'unsent' };
        if (!m.pending) return m;
        const { pending: _, ...rest } = m;
        return rest;
      }),
    );
    setReadAt(load<Record<string, number>>(k('readAt'), {}));
    ledgerRef.current = load<Ledger | null>(k('sync'), null);
    setMoves(load<Record<string, { to: string; at: number }>>(k('moves'), {}));
    // What my AI friends asked for and the AIs in groups (lib/ai-actions.ts) are encrypted too.
    setAiGroups(loadAiGroups());
    setAiProposals(loadProposals());
    setAiHolds(loadHolds());
    // Photos kept before they were encrypted are encrypted now (lib/files.ts).
    const fileIds: string[] = [];
    for (const m of stored) if (m.file) fileIds.push(m.id);
    for (const o of box) if (o.photo) fileIds.push(o.id);
    for (const st of loadedStamps) if (st.sha256) fileIds.push(`stamp:${st.sha256}`);
    for (const c of loadedContacts) if (c.avatar?.sha256) fileIds.push(`avatar:${c.avatar.sha256}`);
    for (const g of loadedGroups) if (g.avatar?.sha256) fileIds.push(`avatar:${g.avatar.sha256}`);
    if (loadedAvatar?.sha256) fileIds.push(`avatar:${loadedAvatar.sha256}`);
    void sealLegacyFiles(
      fileIds,
      readyAccounts().map((a) => a.id),
    );
  }, []);

  // What the account keeps on this device (messages, friends, groups …) is encrypted with a key
  // made from its secret key (lib/at-rest.ts). So it can be read only once the secret key is
  // here: this opens the encrypted records and puts what they hold on the screen. Everything
  // that sets the secret key calls it first, and sets the secret key only after it finishes, so
  // nothing can be saved from a screen that has not loaded yet.
  const loadPrivate = useCallback(async (sk: Uint8Array) => {
    // Not after a switch: opening this account again would close the one now on the screen.
    scope.check();
    listen();
    await openAtRest(scope.id, sk);
    scope.check();
    showStored();
  }, [showStored]);

  useEffect(() => {
    let alive = true;
    // Thrown while rendering: the failure screen (app/_layout.tsx), whose 「もう一度」 reads again.
    const fail = (e: unknown) =>
      setLoaded(() => {
        throw e;
      });
    (async () => {
      const v = load<Vault | null>(k('vault'), null);
      const device = load<DeviceVault | null>(k('device'), null);
      const plain = load<PlainAccount | null>(k('account'), null);
      let sk: Uint8Array | null = null;
      if (!v && device) {
        try {
          sk = await openDeviceVault(device);
        } catch (e) {
          // The key in the old plain record, where one is still there, opens the account all the same.
          if (plain) sk = hexToBytes(plain.secretHex);
          // Could not be read just now: the failure screen below, as for the records. Nothing is written.
          else if (e instanceof DeviceKeyUnreadable) {
            if (alive) fail(e);
            return;
          }
          // Otherwise the device key is gone (site data partly cleared). Nothing can open this account.
        }
      } else if (!v && plain) {
        sk = hexToBytes(plain.secretHex);
      }
      if (!v && plain && sk && deviceVaultAvailable()) {
        // Unless a device record is stored and opens, the old record stays and this is tried again next time.
        await moveToDeviceVault(scope, sk);
        // Moved here or by another tab meanwhile: either way this screen has the key.
        keySlot.refresh();
      }
      if (!alive) return;
      // The secret key is here (no passkey, or the device key): load what it protects first.
      // With a passkey it is not here yet, and unlock() does this once the passkey is used.
      if (sk) {
        try {
          await loadPrivate(sk);
        } catch (e) {
          if (isScopeClosed(e)) return;
          fail(e);
          return;
        }
      }
      if (!alive || !scope.alive()) return;
      setVault(v);
      if (sk) setSecret(sk);
      myNoAiRef.current = myNoAi();
      setMyNoAiState(myNoAiRef.current);
      setAiStoppedState(load<boolean>(k('ai.stopped'), false) === true);
      setShowUnreadState(load<boolean>(k('showUnread'), true));
      // Accounts made before unread counts existed: what is already here counts as read.
      let setup = load<number>(k('setupAt'), 0);
      if (!setup && (v || device || plain)) save(k('setupAt'), (setup = Math.floor(Date.now() / 1000)));
      setSetupAt(setup);
      const loadedName = load<string>(k('myName'), '');
      sentNameRef.current = loadedName;
      setMyNameState(loadedName);
      // A choice for the whole device, not for one account.
      const crash = load<boolean>('tegami.crashReports', false);
      setCrashReportsState(crash);
      setCrashReports(crash);
      setRecoveryOn(recoveryOnHere(scope));
      setLoaded(true);
    })();
    return () => {
      alive = false;
    };
  }, [loadPrivate]);

  const status: Status = !loaded ? 'loading' : secret ? 'open' : vault ? 'locked' : 'new';
  const me = useMemo(() => (secret ? getPublicKey(secret) : null), [secret]);
  // The account list (lib/accounts.ts) shows each account's name without opening it.
  useEffect(() => {
    // describeAccount writes on the open account's entry.
    if (me && scope.alive()) describeAccount(me, myName);
  }, [me, myName]);
  // The open account has nothing new waiting in the account list: its chats are on screen.
  useEffect(() => {
    if (!me) return;
    void clearNewMark(me);
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
    const onMessage = (e: MessageEvent) => {
      if (e.data?.tegami === 'new' && e.data.p === me) void clearNewMark(me);
    };
    sw?.addEventListener('message', onMessage);
    return () => {
      sw?.removeEventListener('message', onMessage);
      void clearNewMark(me);
    };
  }, [me]);

  const saveGroups = useCallback((update: (prev: Group[]) => Group[]) => {
    setGroups((prev) => {
      const next = update(prev);
      if (next !== prev) {
        groupsRef.current = next;
        save(k('groups'), next);
      }
      return next;
    });
  }, []);

  // A group shows up in my list when someone I know writes in it (or I made it).
  // Its name follows the latest subject tag. Groups started by strangers stay in
  // the strangers box.
  const contactsRef = useRef<Contact[]>([]);
  contactsRef.current = contacts;
  const groupsRef = useRef<Group[]>([]);
  groupsRef.current = groups;
  const blockedRef = useRef<string[]>([]);
  // Chats deleted on this device: room -> the time up to which their messages stay deleted.
  const clearedRef = useRef<Record<string, number>>({});
  // Individual messages deleted on this device, kept small so relay replays skip them.
  const deletedRef = useRef<Set<string>>(new Set());
  blockedRef.current = blocked;
  /**
   * Stores what was deleted and cleared together with what is on the device: another tab of this account may
   * have stored more than this one has heard of.
   */
  const saveErased = useCallback(async () => {
    const read = () =>
      Promise.all([peekStored(k('deleted')), peekStored(k('cleared'))])
        .then(([d, c]) => ({ deleted: JSON.parse(d ?? '[]') as string[], cleared: JSON.parse(c ?? '{}') as Record<string, number> }))
        .catch(() => null);
    const write = () => {
      save(k('deleted'), [...deletedRef.current]);
      save(k('cleared'), clearedRef.current);
    };
    // Asked for before this tab's own write below, which would cover theirs.
    const before = read();
    write();
    const release = await holdLock(`tegami-follow:${scope.id}`, false, 5000);
    try {
      const theirs = [await before, await read()];
      if (!scope.alive()) return;
      let more = false;
      const deleted = joinDeleted(deletedRef.current, theirs.map((t) => t?.deleted ?? []), MAX_DELETED_IDS);
      const cleared = { ...clearedRef.current };
      for (const t of theirs) {
        for (const [room, at] of Object.entries(t?.cleared ?? {})) if (at > (cleared[room] ?? 0)) ((cleared[room] = at), (more = true));
      }
      if (!more && deleted.every((id) => deletedRef.current.has(id))) return;
      deletedRef.current = new Set(deleted);
      clearedRef.current = cleared;
      write();
      await written(k('deleted'), k('cleared'));
    } finally {
      await release?.();
    }
  }, []);
  const rememberGroup = useCallback(
    (id: string, subject: string | undefined, author: string) => {
      saveGroups((prev) => {
        const known = prev.find((g) => g.id === id);
        if (known) {
          if (!subject || subject === known.name) return prev;
          return prev.map((g) => (g.id === id ? { ...g, name: subject } : g));
        }
        if (author !== me && !contactsRef.current.some((c) => c.pubkey === author)) return prev;
        return [...prev, { id, name: subject ?? '', members: id.split(',') }];
      });
    },
    [me, saveGroups],
  );

  // Group states (lib/groups.ts), handled further down; the receiver calls it through this ref.
  const takeGroupStateRef = useRef<(rumor: { id: string; pubkey: string; created_at: number; content: string }) => string | null>(() => null);
  // Resolves once the relay has answered and what it sent is opened: a move takes the history only then.
  const inboxRead = useRef<() => Promise<void>>(() => new Promise<void>(() => {}));
  /** When an envelope of the mailbox was last opened. */
  const inboxMovedAt = useRef(0);
  // Messages of a group I do not know yet wait here for its state (envelopes come in any order).
  const waitingForGroup = useRef(new Map<string, Parameters<typeof nip17.unwrapEvent>[0][]>());
  const deleteChatRef = useRef<(room: string, until?: number, leftAt?: number) => void>(() => {});

  // Call signals go to whoever listens (lib/calls.tsx). Each is handled once.
  const signalListeners = useRef(new Set<(s: Signal) => void>());
  const seenSignals = useRef(new Set<string>());
  const onSignal = useCallback((fn: (s: Signal) => void) => {
    signalListeners.current.add(fn);
    return () => {
      signalListeners.current.delete(fn);
    };
  }, []);

  // Drafts from AI friends go to whoever listens (the chat screen that asked).
  const draftListeners = useRef(new Set<(d: AiDraft) => void>());
  const onAiDraft = useCallback((fn: (d: AiDraft) => void) => {
    draftListeners.current.add(fn);
    return () => {
      draftListeners.current.delete(fn);
    };
  }, []);

  // ---------- what AI friends ask this app to do (lib/ai-actions.ts) ----------
  const [aiGroups, setAiGroups] = useState<AiGroups>({});
  const aiGroupsRef = useRef<AiGroups>(aiGroups);
  aiGroupsRef.current = aiGroups;
  const [aiProposals, setAiProposals] = useState<AiProposal[]>([]);
  const aiProposalsRef = useRef<AiProposal[]>(aiProposals);
  // When my other device last let AIs do more (lib/ai-permissions.ts aiWidened); 0 when seen.
  const [aiWidenedAt, setAiWidenedAt] = useState(() => load<number>(k('ai.widened'), 0));
  aiProposalsRef.current = aiProposals;
  const [aiHolds, setAiHolds] = useState<AiHold[]>([]);
  const aiHoldsRef = useRef<AiHold[]>(aiHolds);
  aiHoldsRef.current = aiHolds;
  // Set below, once the functions it needs exist: handles an AI ask or a group answer.
  const aiRumorRef = useRef<(rumor: ReturnType<typeof nip59.createRumor>) => void>(() => {});
  const holdAsksRef = useRef(false);
  const heldAsksRef = useRef<ReturnType<typeof nip59.createRumor>[]>([]);
  /**
   * The AIs a group message also goes to: every member said yes (as far as this device knows).
   * One of my own AI friends also needs my switches to let it read at all.
   */
  /**
   * AIs in a group are keyed by the people in it (lib/ai-actions.ts): everyone but me, sorted and
   * joined with ','. For a Tegami group (g-<gid>) that is its members now, so when someone is
   * added or removed, every member has to say yes again before the AI gets anything more.
   */
  const aiMembersOf = useCallback(
    (room: string) => aiMembers(groupsRef.current, room, me ?? ''),
    [me],
  );
  const groupAiCopies = useCallback(
    (room: string) => {
      if (!me) return [];
      const key = aiMembersOf(room);
      if (!key) return [];
      // AI in a group is a later stage (lib/ai-permissions.ts AI_STAGE): no copies at all.
      if (!aiStageAllows('group')) return [];
      const p = getAiPermissions();
      return approvedAis(aiGroupsRef.current, key, me).filter((ai) => {
        const mine = contactsRef.current.find((c) => c.pubkey === ai && isMyAi(c));
        return !mine || myAiMayRead(p, mine);
      });
    },
    [me, aiMembersOf],
  );

  // Ids of my messages built with the noai tag, so the chat shows the mark at once.
  const noAiSent = useRef(new Set<string>());
  const addMessage = useCallback((m0: Message) => {
    const m: Message = !m0.noai && noAiSent.current.has(m0.id) ? { ...m0, noai: true } : m0;
    setMessages((prev) => {
      if (prev.some((p) => p.id === m.id)) return prev;
      const next = [...prev, m].sort((a, b) => a.at - b.at);
      save(k('messages'), next);
      return next;
    });
  }, []);

  /** Changes or removes messages already in the list (update returns null to remove). */
  const editMessages = useCallback((ids: string[], update: (m: Message) => Message | null) => {
    setMessages((prev) => {
      let changed = false;
      const next: Message[] = [];
      for (const m of prev) {
        if (!ids.includes(m.id)) {
          next.push(m);
          continue;
        }
        const u = update(m);
        if (u !== m) changed = true;
        if (u) next.push(u);
      }
      if (!changed) return prev;
      save(k('messages'), next);
      return next;
    });
  }, []);
  const setPending = useCallback(
    (ids: string[], pending: Message['pending']) =>
      editMessages(ids, (m) => {
        if (m.pending === pending) return m;
        if (pending) return { ...m, pending };
        const { pending: _, ...rest } = m;
        return rest;
      }),
    [editMessages],
  );

  // ---------- unread counts ----------
  const unread = useMemo(
    () => (showUnread ? countUnread(messages, me, readAt, setupAt, blocked) : {}),
    [showUnread, messages, me, readAt, setupAt, blocked],
  );
  const messagesRef = useRef<Message[]>([]);
  messagesRef.current = messages;
  const markRead = useCallback((room: string) => {
    let latest = 0;
    for (const m of messagesRef.current) if (m.peer === room) latest = Math.max(latest, m.got ?? m.at * 1000);
    setReadAt((prev) => {
      if ((prev[room] ?? 0) >= latest) return prev;
      const next = { ...prev, [room]: Math.max(latest, Date.now()) };
      save(k('readAt'), next);
      return next;
    });
  }, []);
  const setShowUnread = useCallback((on: boolean) => {
    save(k('showUnread'), on);
    setShowUnreadState(on);
  }, []);
  // The browser tab shows the total, like "(3) Tegami".
  const totalUnread = Object.values(unread).reduce((a, b) => a + b, 0);
  useEffect(() => {
    const doc = globalThis.document;
    if (!doc) return;
    const base = doc.title.replace(/^\(\d+\+?\) /, '') || 'Tegami';
    doc.title = totalUnread ? `(${totalUnread > 99 ? '99+' : totalUnread}) ${base}` : base;
  }, [totalUnread]);

  // Receive gift-wrapped messages addressed to me.
  useEffect(() => {
    if (!secret || !me) return;
    // The Tegami relay asks every connection to log in (NIP-42) with its key.
    const onauth = async (t: EventTemplate) => finalizeEvent(t, secret);
    authRef.current = onauth;
    // Envelopes are opened in their turn (lib/inbox.ts), and that is also when their signature is checked:
    // checking a whole mailbox as it arrives would keep the app from answering taps.
    const options = { enableReconnect: true, verifyEvent: (ev: NostrEvent) => ev.kind === 1059 || verifyEvent(ev) };
    const p = new SimplePool(options);
    const inbox = createInbox({ hidden: () => globalThis.document?.visibilityState === 'hidden' });
    const opened = new Map(Object.entries(load<Opened>(k('opened'), {})));
    let openedNew = false;
    let here: { of: Message[]; ids: Set<string> } | null = null;
    /** Opens an envelope in its turn, unless its message is already here. */
    const take = (wrap: NostrEvent) =>
      inbox.add(() => {
        if (!scope.alive()) return;
        inboxMovedAt.current = Date.now();
        if (here?.of !== messagesRef.current) here = { of: messagesRef.current, ids: shortIds(messagesRef.current) };
        if (!alreadyOpened(opened, wrap.id, here.ids) && verifyEvent(wrap)) onevent(wrap);
      });
    /** Runs after the envelopes that came before it have been opened. */
    const afterThese = (then: () => void) =>
      inbox.add(() => {
        if (openedNew) save(k('opened'), Object.fromEntries(opened));
        openedNew = false;
        then();
      });
    p.automaticallyAuth = () => onauth;
    // The pool ends a subscription's stored events by itself after a few seconds. A large answer on a slow
    // network takes longer, and what had not come yet would count as not there (lib/inbox-read.ts).
    const ensureRelay = p.ensureRelay.bind(p);
    p.ensureRelay = async (url, params) => Object.assign(await ensureRelay(url, params), { baseEoseTimeout: POOL_ANSWER_MS });
    pool.current = p;
    const reading = inboxReading();
    inboxRead.current = () => reading.whenRead().then(() => new Promise<void>(afterThese));
    const onevent = (wrap: Parameters<typeof nip17.unwrapEvent>[0]) => {
      {
        try {
          const reader: Reader = {
            me,
            contacts: contactsRef.current,
            groups: groupsRef.current,
            blocked: blockedRef.current,
            cleared: clearedRef.current,
            deleted: deletedRef.current,
            aiGroups: aiGroupsRef.current,
          };
          const rumor = openEnvelope(wrap, secret, reader);
          if (!rumor) return;
          if (rumor.kind === SIGNAL_KIND) {
            // Late envelopes (delivered again after a reconnect) must not ring.
            if (!freshSignal(rumor.created_at) || seenSignals.current.has(rumor.id)) return;
            seenSignals.current.add(rumor.id);
            const to = rumor.tags.find((t) => t[0] === 'p')?.[1] ?? '';
            const data = JSON.parse(rumor.content);
            if (!data || typeof data !== 'object' || !/^[0-9a-f]{64}$/.test(to)) return;
            for (const fn of signalListeners.current) fn({ id: rumor.id, from: rumor.pubkey, to, at: rumor.created_at, data });
            return;
          }
          if (AI_ACTION_KINDS.includes(rumor.kind)) {
            aiRumorRef.current(rumor);
            return;
          }
          if (rumor.kind === AI_ALIVE_KIND) {
            // Only my own AI says whether it runs; never a person, never shown as a message.
            if (contactsRef.current.some((c) => c.pubkey === rumor.pubkey && isMyAi(c))) takeAlive(rumor.pubkey, rumor.content);
            return;
          }
          if (rumor.kind === AI_ALIVE_ASK_KIND) return;
          if (rumor.kind === AI_DRAFT_KIND) {
            // Only from an AI friend; the chat screen matches it to the ask it made.
            if (!contactsRef.current.some((c) => c.pubkey === rumor.pubkey && isMyAi(c))) return;
            const d = parseDraft(rumor.content);
            if (d) for (const fn of draftListeners.current) fn({ ai: rumor.pubkey, ...d });
            return;
          }
          if (rumor.kind === STAMPS_KIND) {
            // My list from my other device. The newest list wins.
            if (rumor.pubkey !== me) return;
            if (rumor.created_at <= load<number>(k('stampsAt'), 0)) return;
            const list = cleanStamps((JSON.parse(rumor.content) as { stamps?: unknown })?.stamps);
            save(k('stampsAt'), rumor.created_at);
            save(k('stamps'), list);
            stampsRef.current = list;
            setStamps(list);
            for (const st of list) void stampDeletes.cancel(st.sha256); // added again on another device
            for (const st of list) void openFile(`stamp:${st.sha256}`, st).catch(() => {});
            return;
          }
          if (rumor.kind === MOVE_KIND) {
            moveRumorRef.current(rumor);
            return;
          }
          if (rumor.kind === DEVICE_KIND || rumor.kind === DEVICE_LOGOUT_KIND) {
            // My devices' records, and a request from one of them to log out another. Only from my own key.
            if (rumor.pubkey !== me) return;
            deviceRumorRef.current(rumor);
            return;
          }
          if (rumor.kind === ACCOUNT_SYNC_KIND) {
            // My friends, groups, blocks and AI switches from my other device: merged entry by entry.
            if (rumor.pubkey !== me) return;
            const remote = readSyncPart(rumor.content);
            if (remote) applySyncRef.current(remote);
            return;
          }
          if (rumor.kind === PROFILE_KIND) {
            if (rumor.pubkey === me || blockedRef.current.includes(rumor.pubkey)) return;
            const data = JSON.parse(rumor.content) as { name?: unknown; avatar?: unknown; noai?: unknown };
            if (!data || typeof data !== 'object') return;
            // A picture that cannot be read leaves the old one (undefined); the rest of the card,
            // 「AIに読ませない」 included, is still taken.
            const avatar = data.avatar === null ? null : (validFileRef(data.avatar) ?? undefined);
            // A card from before the name was in it says nothing: the name stays as it was.
            const pname = profileNameOf(data);
            // The relay gives old cards again, in any order, and a friend's clock may run ahead: which card holds
            // is judged against what is kept with the record (lib/card-order.ts). A card from before
            // 「AIに読ませない」says nothing about it: the friend's choice stays as it was.
            const incoming = { id: rumor.id, at: rumor.created_at, noai: profileNoAi(data) };
            const now = Math.floor(Date.now() / 1000);
            // Only for a record that keeps no time of its own.
            const heldAt = profileAt.current.get(rumor.pubkey);
            if (!contactsRef.current.some((c) => c.pubkey === rumor.pubkey)) {
              // Not a friend: remember the name and picture, so the chat shows them and adding keeps them.
              const prevCard = strangerCardsRef.current[rumor.pubkey];
              const judged = judgeCard({ at: prevCard?.at ?? heldAt, noai: prevCard?.noai, clock: prevCard?.clock }, incoming, now);
              if (!judged) return;
              profileAt.current.set(rumor.pubkey, judged.at);
              const newName = judged.show ? pname : undefined;
              const newAvatar = judged.show ? avatar : undefined;
              const card: StrangerCard = {
                ...(newName === undefined ? (prevCard?.name ? { name: prevCard.name } : {}) : newName ? { name: newName } : {}),
                ...(newAvatar ? { avatar: newAvatar } : newAvatar === undefined && prevCard?.avatar ? { avatar: prevCard.avatar } : {}),
                ...(judged.noai ? { noai: true as const } : {}),
                at: judged.at,
                ...(judged.clock ? { clock: judged.clock } : {}),
              };
              keepStrangerCards(withStrangerCard(strangerCardsRef.current, rumor.pubkey, card));
              if (judged.noai !== (prevCard?.noai === true) || JSON.stringify(judged.clock) !== JSON.stringify(prevCard?.clock)) tellMark(rumor.pubkey, judged.noai, judged.at, judged.clock);
              return;
            }
            // Judged on the row as it is when the change is made: two cards close together are taken in order.
            setContacts((prev) => {
              const row = prev.find((c) => c.pubkey === rumor.pubkey);
              if (!row) return prev;
              const judged = judgeCard({ ...cardRecordOf(row), at: row.cardAt ?? heldAt }, incoming, now);
              if (!judged) return prev;
              profileAt.current.set(rumor.pubkey, judged.at);
              const { avatar: oldAvatar, noai: was, profileName: oldName, clock: oldClock, ...rest } = row;
              const shown = !judged.show || pname === undefined ? oldName : pname || undefined;
              const picture = !judged.show || avatar === undefined ? oldAvatar : (avatar ?? undefined);
              // Fetch it now: the file server deletes files after 30 days.
              if (judged.show && avatar) void openFile(`avatar:${avatar.sha256}`, avatar).catch(() => {});
              const updated: Contact = { ...rest, ...(shown ? { profileName: shown } : {}), ...(picture ? { avatar: picture } : {}), ...(judged.noai ? { noai: true as const } : {}), cardAt: judged.at, ...(judged.clock ? { clock: judged.clock } : {}) };
              const next = prev.map((c) => (c === row ? updated : c));
              contactsRef.current = next;
              save(k('contacts'), next);
              // A changed mark against AIs is written now: a hidden page runs timers late.
              if (judged.noai !== (was === true) || JSON.stringify(judged.clock) !== JSON.stringify(oldClock)) {
                void flushAtRest();
                tellMark(rumor.pubkey, judged.noai, judged.at, judged.clock);
              }
              return next;
            });
            return;
          }
          if (rumor.kind === GROUP_KIND) {
            const room = takeGroupStateRef.current(rumor);
            // Messages of this group that came before its state.
            const gid = room ? gidOf(room) : null;
            const waiting = gid ? waitingForGroup.current.get(gid) : undefined;
            if (gid && waiting) {
              waitingForGroup.current.delete(gid);
              for (const w of waiting) onevent(w);
            }
            return;
          }
          if (rumor.kind !== 14 && rumor.kind !== 15) return;
          // My other device already sent what my AI asked: the same waiting message here goes. Looked at also
          // when the chat was cleared since and the copy itself is not shown.
          if (rumor.pubkey === me && rumor.kind === 14 && (aiProposalsRef.current.length || aiHoldsRef.current.length)) {
            const copy = chatMessage(rumor, { ...reader, cleared: {}, deleted: new Set() });
            if (copy && !('waitFor' in copy)) {
              const { peer: to, ai: marked } = copy.message;
              // A reply that waited for me (lib/ai-hold.ts) is sent with the time the AI asked, so the same
              // words at that time are the reply already sent: it stops waiting here too.
              const held = aiHoldsRef.current.filter((h) => !(h.to === to && h.text === rumor.content && h.askAt === rumor.created_at));
              if (held.length !== aiHoldsRef.current.length) {
                aiHoldsRef.current = held;
                saveHolds(held);
                setAiHolds(held);
              }
              const taken = takeSent(aiProposalsRef.current, { to, text: rumor.content, at: rumor.created_at, ai: marked?.pubkey });
              if (taken) {
                const { gone, left } = taken;
                // A copy without the mark names no AI: this device keeps the mark itself.
                if (!marked) {
                  const ai = contactsRef.current.find((c) => c.pubkey === gone.ai);
                  rememberMarked(rumor.id, { pubkey: gone.ai, ...(ai?.model ? { model: ai.model } : {}), ...(ai?.name ? { name: ai.name } : {}) });
                }
                aiProposalsRef.current = left;
                saveProposals(left);
                setAiProposals(left);
              }
            }
          }
          const read = chatMessage(rumor, reader);
          if (!read) return;
          if ('waitFor' in read) {
            const list = waitingForGroup.current.get(read.waitFor) ?? [];
            if (list.length < 200) waitingForGroup.current.set(read.waitFor, [...list, wrap]);
            return;
          }
          const { message: m, byAi } = read;
          const peer = m.peer;
          // An AI friend writing as itself: its owner's card, or none (concern 4).
          if (byAi && byAi.pubkey === rumor.pubkey && rumor.pubkey !== me) takeOwnerRef.current(rumor.pubkey, rumor.tags, rumor.created_at);
          if (isGroup(peer) && !gidOf(peer)) {
            const subject = rumor.tags.find((t) => t[0] === 'subject')?.[1]?.slice(0, 60);
            rememberGroup(peer, subject, rumor.pubkey);
          }
          addMessage(m);
          // Next time this envelope can be skipped. One from an AI also says which AI runs, so it is read every time.
          if (!byAi) {
            rememberOpened(opened, wrap.id, rumor.id);
            openedNew = true;
          }
          // My AI wrote just now: it is running.
          if (rumor.pubkey !== me && byAi?.pubkey === rumor.pubkey && contactsRef.current.some((c) => c.pubkey === rumor.pubkey && isMyAi(c))) takeMessageFrom(rumor.pubkey, rumor.created_at);
        } catch {
          // Not for us or malformed. Ignore.
        }
      }
    };

    // Keep receiving. When the connection drops (a phone puts the browser away), the
    // library reconnects and asks again before logging in, the relay refuses, and the
    // subscription ends for good. So whenever it ends, and whenever the app comes back
    // to the screen or the network returns, subscribe again (the pool logs in first).
    const wire = inboxWire({
      pool: p,
      relays: RELAYS,
      me,
      onauth,
      reading,
      afterThese,
      take,
      retryMs: UNREAD_RETRY_MS,
      connected: () => void flushRef.current(),
      hold: () => (holdAsksRef.current = true),
      synced: setSyncedAt,
      release: () => {
        holdAsksRef.current = false;
        for (const rumor of heldAsksRef.current.splice(0)) aiRumorRef.current(rumor);
      },
    });
    const open = wire.open;
    open();
    const onVisible = () => {
      if (globalThis.document?.visibilityState === 'visible') {
        open();
        void flushRef.current();
      }
    };
    const onOnline = () => {
      open();
      void flushRef.current();
    };
    globalThis.document?.addEventListener?.('visibilitychange', onVisible);
    globalThis.addEventListener?.('online', onOnline);
    // The phone apps have no visibilitychange. iOS stops the app in the background and its connection may be dead
    // without saying so: back in front, connect anew and ask for what came meanwhile.
    let away = false;
    const app =
      Platform.OS === 'web'
        ? undefined
        : AppState.addEventListener('change', (state) => {
            if (state === 'background') away = true;
            if (state !== 'active' || !away) return;
            away = false;
            p.close(RELAYS);
            open();
            void flushRef.current();
          });
    return () => {
      inbox.close();
      app?.remove();
      wire.dispose();
      globalThis.document?.removeEventListener?.('visibilitychange', onVisible);
      globalThis.removeEventListener?.('online', onOnline);
      p.destroy();
      pool.current = null;
    };
  }, [secret, me, addMessage, rememberGroup]);

  // ---------- registration with the relay ----------
  const [registration, setRegistration] = useState<RegistrationState>('checking');
  const [trusted, setTrusted] = useState(false);
  const [inviteCode, setInviteCode] = useState<string | null>(null);
  const applyRegistration = useCallback((r: Registration) => {
    if (r.deleted) {
      setRegistration('deleted');
      return;
    }
    if (r.banned) {
      setRegistration('blocked');
      return;
    }
    if (!r.member) {
      setRegistration('needed');
      return;
    }
    const known = { trusted: !!r.trusted, code: r.code ?? null };
    save(k('registration'), known);
    setTrusted(known.trusted);
    setInviteCode(known.code);
    setRegistration('ok');
  }, []);
  const registerWith = useCallback(
    async (body: { turnstile?: string; invite?: string }) => {
      if (!secret) return false;
      try {
        const r = await askRelay(secret, body);
        if (r.member && body.invite && !r.inviteError) forgetInviteCode();
        if (r.member || r.banned || r.deleted) applyRegistration(r);
        return r.member;
      } catch {
        return false;
      }
    },
    [secret, applyRegistration],
  );
  useEffect(() => {
    if (!secret) return;
    let alive = true;
    // What the relay said last time: the app works offline meanwhile.
    const known = load<{ trusted: boolean; code: string | null } | null>(k('registration'), null);
    if (known) {
      setTrusted(known.trusted);
      setInviteCode(known.code);
      setRegistration('ok');
    }
    (async () => {
      // A code from an invite link opened here registers this key as invited (or upgrades
      // a key registered without one). Without a Turnstile site key (tests), 'dev-pass'.
      const code = keptInviteCode();
      for (let attempt = 0; alive; attempt++) {
        try {
          let r = await askRelay(secret, code ? { invite: code } : {});
          if (!r.member && !r.banned && !TURNSTILE_SITEKEY) r = await askRelay(secret, { turnstile: 'dev-pass' });
          if (!alive) return;
          if (code && (r.member || r.error === 'invite-invalid')) forgetInviteCode();
          applyRegistration(r);
          return;
        } catch {
          // The relay cannot be reached: try again, less and less often.
          await new Promise((res) => setTimeout(res, Math.min(60_000, 2000 * 2 ** attempt)));
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [secret, applyRegistration]);

  /** Takes off the screen what showStored and adopt put there. Saves nothing. */
  const clearShown = useCallback(() => {
    heard.current?.close();
    heard.current = null;
    outbox.current = [];
    loadedBox.current = [];
    storedIds.current.clear();
    tookOut.current.clear();
    dropped.current.clear();
    messagesRef.current = [];
    setMessages([]);
    deletedRef.current = new Set();
    clearedRef.current = {};
    setReadAt({});
    setMoves({});
    ledgerRef.current = null;
    contactsRef.current = [];
    setContacts([]);
    groupsRef.current = [];
    setGroups([]);
    blockedRef.current = [];
    setBlocked([]);
    strangerCardsRef.current = {};
    setStrangerCards({});
    myAvatarRef.current = null;
    setMyAvatarState(null);
    stampsRef.current = [];
    setStamps([]);
    setStampsUsed({});
    setAiGroups({});
    setAiProposals([]);
    setAiHolds([]);
    sentNameRef.current = '';
    setMyNameState('');
    myNoAiRef.current = false;
    setMyNoAiState(false);
    setAiStoppedState(false);
    setSetupAt(0);
  }, []);

  // An account moved from another device brings its name, contacts and groups.
  // A new account: nothing from an earlier account on this browser applies.
  // A new account starts from nothing. A restore that failed on this screen has already put that account's
  // lists on the screen and its plain values on the device (adopt below), and nothing of it may go on.
  // A sealed record that the new key cannot read is removed; what it can read (kept from before
  // encryption) is put aside.
  const startEmpty = useCallback(async () => {
    clearShown();
    clearLocal(scope);
    setRecoveryOn(false);
    // Nothing of an earlier account on this browser is synced either.
    ledgerRef.current = null;
    const lists = ['contacts', 'groups', 'blocked', 'stamps', 'ai.permissions', 'ai.mark', 'noaiChats', 'sync', 'syncSent', 'historyPending'];
    // What the new key cannot read is removed.
    const unreadable = lists.filter((name) => rawOf(k(name)) === null);
    // A key of the earlier one is not put aside: nothing would ever use it.
    remove(k('ai.apiKeys'));
    await setAside(scope, SEALED_NAMES.filter((name) => name !== 'aside'));
    for (const name of unreadable) remove(k(name));
    for (const name of ['myName', 'noai', 'ai.stopped', 'ai.chatDefaults', 'stampsAt']) remove(k(name));
    sentNameRef.current = '';
  }, [clearShown]);

  // An account restored with a recovery code keeps recovery on with the same code.
  // restored: the keys of the code the account was restored with. wrap: this device's new passkey's wrapped
  // code, put on the relay once the backup upload goes through.
  const adopt = useCallback(async (moved: Bundle & { localMarks?: Ledger }, sk: Uint8Array, restored: RecoveryKeys | null, wrap?: { id: string; body: string }, same = false) => {
    save(k('myName'), moved.myName);
    save(k('contacts'), moved.contacts);
    save(k('groups'), moved.groups);
    save(k('blocked'), moved.blocked ?? []);
    save(k('stamps'), moved.stamps ?? []);
    // Lists my other devices sent before this move are older than the one it brought. Not on the device
    // that held the account: the backup may be the older one there.
    if (!same) save(k('stampsAt'), Math.floor(Date.now() / 1000));
    stampsRef.current = moved.stamps ?? [];
    setStamps(moved.stamps ?? []);
    // Keep the images on this device now, while the file server still has them. One that is
    // gone shows as expired in the stamp list and can be removed there.
    for (const st of moved.stamps ?? []) {
      void openFile(`stamp:${st.sha256}`, st).catch(() => {});
    }
    sentNameRef.current = moved.myName;
    setMyNameState(moved.myName);
    setContacts(moved.contacts);
    setGroups(moved.groups);
    blockedRef.current = moved.blocked ?? [];
    setBlocked(moved.blocked ?? []);
    replaceAiPermissions(moved.ai);
    adoptChatDefaults(moved.chatDefaults === true);
    // When each item last changed, so later changes on my other devices merge in correctly.
    // Without it (an older version), what came along counts as the oldest state.
    ledgerRef.current = moved.sync ? cleanEntries(moved.sync) : null;
    if (moved.localMarks && Object.keys(moved.localMarks).length) ledgerRef.current = { ...ledgerRef.current, ...moved.localMarks };
    // My「自分のメッセージを相手のAIに読ませない」comes along in the ledger (lib/ai-optout.ts).
    replaceChatReadTable(chatReadFromLedger(ledgerRef.current));
    replaceAiMark(aiMarkFromLedger(ledgerRef.current));
    const movedNoAi = ledgerRef.current?.['p:noai']?.v === 1;
    saveMyNoAi(movedNoAi);
    myNoAiRef.current = movedNoAi;
    setMyNoAiState(movedNoAi);
    const movedStopped = ledgerRef.current?.['p:stopped']?.v === 1;
    save(k('ai.stopped'), movedStopped);
    // With the time it was made: told again with the time of now, it would overrule a resume made elsewhere since.
    const stoppedAt = Math.floor((ledgerRef.current?.['p:stopped']?.at ?? 0) / 1000);
    if (movedStopped && stoppedAt) save(k('ai.stoppedAt'), stoppedAt);
    setAiStoppedState(movedStopped);
    if (ledgerRef.current) save(k('sync'), ledgerRef.current);
    else remove(k('sync'));
    remove(k('syncSent'));
    // Every message of the old device, fetched once the account is open (lib/history.ts).
    if (moved.history?.length) save(k('historyPending'), moved.history);
    // On the device that held the account, what an earlier move left to fetch is still to fetch.
    else if (!same) remove(k('historyPending'));
    const movedCode = ledgerRef.current?.['r:code']?.v;
    if (restored) {
      // With a new passkey's wrapped code to put on the relay, the upload is done again (the create path).
      await saveLocal(sk, { keys: restored, stale: [], ...(wrap ? { pending: true, wrap } : {}) }, scope);
      return true;
    } else if (typeof movedCode === 'string') {
      // The link brought my current recovery code (the ledger's r:code): this device keeps the backup up to date too.
      await saveLocal(sk, { keys: await deriveKeys(movedCode), stale: [], pending: true, ...(wrap ? { wrap } : {}) }, scope);
      return true;
    } else {
      // An account moved by link without a code starts without recovery on this device.
      clearLocal(scope);
      setRecoveryOn(false);
    }
    return false;
  }, []);

  // From now on, messages count as unread. Older ones (brought back from the relay on a
  // new device) are read. Envelopes still waiting from an earlier account here are dropped.
  // The same account back on the device that held it keeps what waits to be sent, and since when messages count.
  const beginAccount = useCallback((same = false) => {
    const since = (same && load<number>(k('setupAt'), 0)) || Math.floor(Date.now() / 1000);
    save(k('setupAt'), since);
    setSetupAt(since);
    if (same) return;
    setPending(outbox.current.map((o) => o.id), undefined);
    outbox.current = [];
    saveOutbox([]);
  }, [setPending]);

  /** How many account keys have been saved from here. A failed run does not close what another saved meanwhile. */
  const keysSaved = useRef(0);
  // A new account's key until it is saved. Records from before encryption are sealed with it at the first
  // try, so a try again has to use the same one.
  const unsavedKeys = useRef(new Map<string, Uint8Array>());
  const newKey = () => {
    const kept = unsavedKeys.current.get(scope.id) ?? generateSecretKey();
    unsavedKeys.current.set(scope.id, kept);
    return kept;
  };

  /**
   * After openAtRest, for an account received from a backup or a link. On a device that holds records
   * sealed with its key (only the key record was lost), they are shown first, as an unlock shows them,
   * and what only this device has stays. Returns what to adopt.
   */
  const takeBack = useCallback(
    (moved: Bundle) => {
      if (!openedOwnRecords()) return { bundle: moved, same: false };
      showStored();
      const device = {
        contacts: load<Contact[]>(k('contacts'), []),
        groups: load<Group[]>(k('groups'), []),
        blocked: load<string[]>(k('blocked'), []),
        ai: getAiPermissions(),
        stamps: load<Stamp[]>(k('stamps'), []),
        ledger: ledgerRef.current,
      };
      return { bundle: joinDevice(moved, device), same: true };
    },
    [showStored],
  );

  const start = useCallback(
    async (moved?: Bundle, login?: Ceremony) => {
      const savedBefore = keysSaved.current;
      const sk = moved ? bundleSecret(moved) : newKey();
      // When what is kept here cannot be read, no passkey is made. Nothing is opened or written until the
      // passkey has gone through: a cancelled one leaves everything as it was.
      keySlot.check();
      await checkAtRest(scope.id);
      scope.check();
      // Logging in with an existing passkey seals the key with that passkey; otherwise a new passkey is made
      // (named after the account when it is known).
      const c = login ?? (await createPasskey(moved?.myName));
      scope.check();
      const v = await seal(sk as Uint8Array<ArrayBuffer>, c.prf1, c.credentialId, c.userId, c.aaguid);
      keySlot.check();
      // adopt() and the code after it save into the encrypted records. Before the restored keys are taken,
      // so that a try after a failed read still finds them.
      if (moved) listen();
      await openAtRest(scope.id, sk);
      let restored: RecoveryKeys | null = null;
      try {
        scope.check();
        restored = takeRestoredKeys(getPublicKey(sk), scope.id);
        // A new passkey's wrapped copy of the current recovery code, so this passkey can log in later.
        let wrap: { id: string; body: string } | undefined;
        const known = restored?.code ?? ((moved?.sync?.['r:code'] as [number, unknown] | undefined)?.[1] as string | undefined);
        if (!login && c.prf2 && known) {
          try {
            const slot = await slotFor(c.prf2);
            wrap = { id: slot.slotId, body: await wrapCode(known, slot) };
          } catch {
            // Not a code: no wrapped copy.
          }
        }
        keySlot.check();
        let recovery = false;
        /** A new account's recovery code, shown once its key is saved. */
        let shown: string | null = null;
        let same = false;
        if (moved) {
          const back = takeBack(moved);
          same = back.same;
          recovery = await adopt(back.bundle, sk, restored, wrap, same);
        } else {
          await startEmpty();
          // A new account gets a recovery code at once. The upload waits for the relay to know the account (the
          // pending flag), and the code is shown until the person says they kept it.
          const code = makeCode();
          const keys = await deriveKeys(code);
          let first: { id: string; body: string } | undefined;
          if (c.prf2) {
            const slot = await slotFor(c.prf2);
            first = { id: slot.slotId, body: await wrapCode(code, slot) };
          }
          await saveLocal(sk, { keys, stale: [], pending: true, ...(first ? { wrap: first } : {}) }, scope);
          shown = formatCode(keys.code ?? code);
        }
        scope.check();
        beginAccount(same);
        keySlot.check();
        saveKeyRecord(scope, 'vault', v);
        keysSaved.current++;
        unsavedKeys.current.delete(scope.id);
        // Only now is there an account for these. No await between the key and the note that its code is unsaved.
        if (shown) {
          save(k('codeUnsaved'), true);
          setNewCode(shown);
        }
        if (recovery || shown) setRecoveryOn(true);
        setVault(v);
        setSecret(sk);
      } catch (e) {
        // For the next try.
        if (restored) setRestoredKeys(restored, getPublicKey(sk), scope.id);
        // No key was saved: what was opened is closed again (not once another account is open).
        if (scope.alive() && keysSaved.current === savedBefore) {
          clearShown();
          closeAtRest();
        }
        throw e;
      }
      // A passkey chosen at login or made for a moved account gets that account's name now. Not myNameRef:
      // while another account is open here (adding an account), it still holds that other account's name.
      void renamePasskey(v.userId, moved?.myName ?? '');
    },
    [adopt, startEmpty, beginAccount, takeBack, clearShown],
  );

  const startWithoutPasskey = useCallback(
    async (moved?: Bundle) => {
      const savedBefore = keysSaved.current;
      const sk = moved ? bundleSecret(moved) : newKey();
      // The data first, the key last: a switch in between leaves no account that opens empty.
      keySlot.check();
      // Sealed before anything is opened: when the device key cannot be read, nothing is touched. Saved last.
      const device = deviceVaultAvailable() ? await createDeviceVault(sk as Uint8Array<ArrayBuffer>) : null;
      scope.check();
      keySlot.check();
      if (moved) listen();
      await openAtRest(scope.id, sk);
      let restored: RecoveryKeys | null = null;
      try {
        // As start() does: nothing is written once another tab has made an account here.
        keySlot.check();
        let recovery = false;
        let same = false;
        if (moved) {
          restored = takeRestoredKeys(getPublicKey(sk), scope.id);
          const back = takeBack(moved);
          same = back.same;
          recovery = await adopt(back.bundle, sk, restored, undefined, same);
        } else await startEmpty();
        scope.check();
        beginAccount(same);
        await flushAtRest();
        keySlot.check();
        if (device) saveKeyRecord(scope, 'device', device);
        else saveKeyRecord(scope, 'account', { secretHex: bytesToHex(sk) });
        keysSaved.current++;
        unsavedKeys.current.delete(scope.id);
        if (recovery) setRecoveryOn(true);
        setSecret(sk);
      } catch (e) {
        if (restored) setRestoredKeys(restored, getPublicKey(sk), scope.id);
        if (scope.alive() && keysSaved.current === savedBefore) {
          clearShown();
          closeAtRest();
        }
        throw e;
      }
    },
    [adopt, startEmpty, beginAccount, takeBack, clearShown],
  );

  const makeTransferLink = useCallback(async () => {
    if (!secret || !pool.current || !authRef.current) throw new Error('not open');
    // Stamps from before the stamp storage are moved there first, so the new device can fetch them.
    const fresh = await keepStampsRef.current();
    // Every message here, not only the relay's last 30 days. When the upload fails, the account still moves.
    const history = await uploadHistory(
      { messages: messagesRef.current, cleared: clearedRef.current, deleted: [...deletedRef.current] },
      secret,
    ).catch(() => []);
    const bundle: Bundle = {
      v: 1,
      secretHex: bytesToHex(secret),
      myName,
      contacts,
      groups,
      blocked,
      ai: aiPermissions,
      ...(chatDefaultsDone() ? { chatDefaults: true as const } : {}),
      stamps: fresh,
      sync: ledgerForBundle(ledgerRef.current),
      ...(history.length ? { history } : {}),
    };
    return sendTransfer(pool.current, RELAYS, authRef.current, bundle, globalThis.location?.origin ?? APP_ORIGIN);
  }, [secret, myName, contacts, groups, blocked, aiPermissions]);

  const unlock = useCallback(async () => {
    if (!vault) return;
    const { secret: sk, userId, attachment } = await unlockVaultWithHandle(vault);
    scope.check();
    // A vault from before user handles were kept learns its passkey's handle here, and where the passkey sits (an assertion
    // carries no AAGUID, so this is all an older vault can learn). The encrypted parts stay as they are.
    const current = { ...vault, ...(userId && !vault.userId ? { userId } : {}), ...(attachment && vault.attachment !== attachment ? { attachment } : {}) };
    const changed = current.userId !== vault.userId || current.attachment !== vault.attachment;
    // A rewrite that does not take is not a reason to stay locked: the vault stays as it was.
    if (changed && rewriteVaultIfUnchanged(scope, keySlot, current, vault)) {
      keySlot.refresh();
      setVault(current);
    }
    // What the passkey protects is read now, before anything can save (see loadPrivate).
    await loadPrivate(sk);
    setSecret(sk);
    void renamePasskey(current.userId, myNameRef.current);
  }, [vault, loadPrivate]);

  const unlockWithRecovery = useCallback(
    async (restored: Bundle, keys: RecoveryKeys) => {
      const cur = vaultRef.current;
      if (!cur) throw new Error('not locked');
      const sk = bundleSecret(restored);
      const mine = accounts().list.find((a) => a.id === scope.id)?.pubkey;
      if (!mine || getPublicKey(sk) !== mine) throw new Error('other-account');
      // The records are read first: when they cannot be, no passkey is made. They are opened after it.
      await checkAtRest(scope.id);
      scope.check();
      // A new passkey for this account (the old one stays where it is; the vault now points at the new one).
      const c = await createPasskey(restored.myName || myNameRef.current);
      scope.check();
      const v = await seal(sk as Uint8Array<ArrayBuffer>, c.prf1, c.credentialId, c.userId, c.aaguid);
      keySlot.check();
      // What was kept on this device stays: it is read as an unlock reads it, and the backup is not adopted over it.
      const savedBefore = keysSaved.current;
      try {
        await loadPrivate(sk);
        let wrap: { id: string; body: string } | undefined;
        if (c.prf2) {
          try {
            const slot = await slotFor(c.prf2);
            wrap = { id: slot.slotId, body: await wrapCode(keys.code ?? '', slot) };
          } catch {
            // Not a code: no wrapped copy.
          }
        }
        await saveLocal(sk, { keys, stale: [], pending: true, ...(wrap ? { wrap } : {}) }, scope);
        keySlot.check();
        saveKeyRecord(scope, 'vault', v);
        keysSaved.current++;
        setRecoveryOn(true);
        setVault(v);
        setSecret(sk);
      } catch (e) {
        if (scope.alive() && keysSaved.current === savedBefore) closeAtRest();
        throw e;
      }
      void renamePasskey(v.userId, restored.myName || myNameRef.current);
    },
    [loadPrivate],
  );

  // A ceremony that returns the passkey's user handle teaches an older vault its handle.
  const learnHandle = useCallback((c: Ceremony) => {
    const cur = vaultRef.current;
    if (!c.userId || !cur || cur.userId || cur.credentialId !== c.credentialId || !scope.alive()) return;
    const v = { ...cur, userId: c.userId };
    try {
      if (!rewriteVaultIfUnchanged(scope, keySlot, v, cur)) return;
    } catch {
      // Another key is kept there now: nothing is written.
      return;
    }
    keySlot.refresh();
    setVault(v);
  }, []);

  const setCrashReportsOn = useCallback((on: boolean) => {
    saveDeviceWide('tegami.crashReports', on);
    setCrashReportsState(on);
    setCrashReports(on);
  }, []);

  const setMyName = useCallback((name: string) => {
    const n = name.slice(0, 40);
    save(k('myName'), n);
    setMyNameState(n);
  }, []);

  // My name changed: tell every friend in my profile card, once I stop typing (setMyName runs per key).
  useEffect(() => {
    if (!secret || !loaded || sentNameRef.current === null || sentNameRef.current === myName) return;
    const timer = setTimeout(() => {
      sentNameRef.current = myNameRef.current;
      void sendProfileToRef.current(
        contactsRef.current.map((c) => c.pubkey),
        myAvatarRef.current,
      ).catch(() => {});
      void renamePasskey(vaultRef.current?.userId, myNameRef.current);
    }, 1500);
    return () => clearTimeout(timer);
  }, [secret, loaded, myName]);

  /** Sends a private profile card to each given contact (never to strangers or groups). */
  const sendProfileTo = useCallback(
    async (recipients: string[], avatar: FileRef | null) => {
      if (!secret || !pool.current || !scope.alive()) return;
      const targets = recipients.filter((p) => !blockedRef.current.includes(p));
      if (!targets.length) return;
      const at = Math.max(Math.floor(Date.now() / 1000), lastProfileAt.current + 1);
      lastProfileAt.current = at;
      // noai: my「自分のメッセージを相手のAIに読ませない」(lib/ai-optout.ts), always said, on or off.
      const content = JSON.stringify({ name: myNameRef.current, avatar, noai: myNoAiRef.current });
      await Promise.all(
        targets.map((to) => {
          const rumor = nip59.createRumor({ kind: PROFILE_KIND, content, tags: [['p', to]], created_at: at }, secret);
          // Quiet: changing a picture must not ring "a new message" on every friend's phone.
          const wrap = wrapQuiet(rumor, secret, to);
          return publishOne(pool.current!, RELAYS, wrap, authRef.current ?? undefined);
        }),
      );
    },
    [secret],
  );

  sendProfileToRef.current = sendProfileTo;

  const setMyAvatar = useCallback(
    async (photo: Blob | null) => {
      if (!secret) throw new Error('not open');
      if (!photo) {
        const prev = myAvatarRef.current;
        remove(k('avatar'));
        myAvatarRef.current = null;
        setMyAvatarState(null);
        if (prev?.sha256) void forgetFile(`avatar:${prev.sha256}`);
        await sendProfileTo(
          contactsRef.current.map((c) => c.pubkey),
          null,
        );
        return;
      }
      const small = await shrinkAvatar(photo);
      const dim = `${small.width}x${small.height}`;
      const ref = await encryptAndUpload(small.bytes, small.type, secret, dim);
      await keepSent(`avatar:${ref.sha256}`, small.bytes, small.type);
      if (!scope.alive()) return;
      save(k('avatar'), ref);
      save(k('avatarAt'), Math.floor(Date.now() / 1000));
      myAvatarRef.current = ref;
      setMyAvatarState(ref);
      await sendProfileTo(
        contactsRef.current.map((c) => c.pubkey),
        ref,
      );
    },
    [secret, sendProfileTo],
  );

  /**
   * My「自分のメッセージを相手のAIに読ませない」(lib/ai-optout.ts): kept here, written into my ledger for
   * my other devices (the effect below stampSection), and told to every friend in my profile card.
   */
  const setMyNoAi = useCallback(
    async (on: boolean) => {
      // The account's answer is the first value of a chat made later: chats that are here keep what they have.
      freezeBeforeAccountChange(
        [...contactsRef.current.filter((c) => !c.model).map((c) => c.pubkey), ...groupsRef.current.map((g) => g.id)],
        myNoAiRef.current,
      );
      saveMyNoAi(on);
      myNoAiRef.current = on;
      setMyNoAiState(on);
      await sendProfileTo(
        contactsRef.current.filter((c) => !c.model).map((c) => c.pubkey),
        myAvatarRef.current,
      );
    },
    [sendProfileTo],
  );
  takeMyNoAiRef.current = (on: boolean) => {
    saveMyNoAi(on);
    myNoAiRef.current = on;
    setMyNoAiState(on);
  };

  // The file server deletes files after 30 days. Upload my picture again when it is 20 days
  // old, so a friend added later (or one who was away) still gets a picture that loads.
  useEffect(() => {
    if (!secret || !pool.current) return;
    const ref = myAvatarRef.current;
    const at = load<number>(k('avatarAt'), 0);
    if (!ref || Date.now() / 1000 - at < 20 * 24 * 60 * 60) return;
    void (async () => {
      const blob = await keptFile(`avatar:${ref.sha256}`).catch(() => undefined);
      if (blob) await setMyAvatar(blob).catch(() => {});
    })();
  }, [secret, me, setMyAvatar]);

  const addContact = useCallback(
    (pubkey: string, name: string, model?: string, profileName?: string, about?: AiAbout) => {
      // A stranger I add keeps the name and picture their card gave.
      const card = contactsRef.current.some((c) => c.pubkey === pubkey) ? undefined : strangerCardsRef.current[pubkey];
      if (card) {
        const { [pubkey]: _used, ...others } = strangerCardsRef.current;
        strangerCardsRef.current = others;
        save(k('strangerCards'), others);
        setStrangerCards(others);
        if (card.avatar) void openFile(`avatar:${card.avatar.sha256}`, card.avatar).catch(() => {});
      }
      setContacts((prev) => {
        const old = prev.find((c) => c.pubkey === pubkey);
        const rest = prev.filter((c) => c.pubkey !== pubkey);
        const m = model ?? old?.model;
        const avatar = old?.avatar ?? card?.avatar;
        const pname = old?.profileName ?? card?.name ?? (profileName?.trim().slice(0, 40) || undefined);
        // Their mark against AIs: the friend's own as it is, else what their card said.
        const noai = old ? old.noai : card?.noai;
        const since = old ? old.since : Math.floor(Date.now() / 1000);
        // Which card their choice came from: an older one must not undo it (PROFILE_KIND).
        const cardAt = old ? old.cardAt : card?.at;
        const clock = old ? old.clock : card?.clock;
        const next = [...rest, { pubkey, name, ...(since ? { since } : {}), ...(pname ? { profileName: pname } : {}), ...(m ? { model: m } : {}), ...(avatar ? { avatar } : {}), ...(noai ? { noai } : {}), ...(old?.mine ? { mine: true as const } : {}), ...(old?.owner ? { owner: old.owner } : {}), ...(old?.self ? { self: old.self } : {}), ...((about ?? old?.about) ? { about: about ?? old?.about } : {}), ...(cardAt ? { cardAt } : {}), ...(clock ? { clock } : {}) }];
        contactsRef.current = next;
        save(k('contacts'), next);
        return next;
      });
      if (myNameRef.current || myAvatarRef.current || myNoAiRef.current) void sendProfileTo([pubkey], myAvatarRef.current);
    },
    [sendProfileTo],
  );

  const renameContact = useCallback((pubkey: string, name: string) => {
    setContacts((prev) => {
      const next = prev.map((c) => (c.pubkey === pubkey ? { ...c, name: name.slice(0, 40) } : c));
      contactsRef.current = next;
      save(k('contacts'), next);
      return next;
    });
  }, []);

  /** Marks a friend as my own AI, or takes the mark away (synced to my other devices). */
  const setMyAi = useCallback((pubkey: string, on: boolean) => {
    setContacts((prev) => {
      const old = prev.find((c) => c.pubkey === pubkey);
      if (!old || !!old.mine === on) return prev;
      const { mine: _, ...rest } = old;
      const next = prev.map((c) => (c.pubkey === pubkey ? (on ? { ...rest, mine: true as const } : rest) : c));
      contactsRef.current = next;
      save(k('contacts'), next);
      return next;
    });
  }, []);

  /**
   * Ends the permissions one AI was given for a while (lib/ai-permissions.ts endAiGrants) and tells
   * the AI which other AIs it may no longer talk to. Set below, once tellAi exists.
   */
  const endGrantsRef = useRef<(ai: string, why: GrantEnd) => void>(() => {});

  // A permission given for a while holds only while the AI stays my AI and my friend. Watching the
  // list (not only setMyAi and removeContact) also catches a change synced from my other devices.
  // Kept per account: switching accounts or closing one is not removing friends.
  const grantsSeenRef = useRef<{ me: string; contacts: Contact[] } | null>(null);
  useEffect(() => {
    const before = grantsSeenRef.current;
    grantsSeenRef.current = me ? { me, contacts } : null;
    if (!me || !before || before.me !== me) return;
    for (const old of before.contacts) {
      const now = contacts.find((c) => c.pubkey === old.pubkey);
      if (!now) endGrantsRef.current(old.pubkey, 'removed');
      else if (isMyAi(old) && !isMyAi(now)) endGrantsRef.current(old.pubkey, 'unmarked');
    }
  }, [me, contacts]);

  /**
   * The owner a message from AI friend `ai` shows (lib/ai-owner.ts). Only a message newer than the
   * card kept here changes it, so the relay handing out older messages again changes nothing.
   */
  const takeOwnerRef = useRef<(ai: string, tags: string[][], at: number) => void>(() => {});
  const strangerAiRef = useRef(new Map<string, { tags: string[][]; at: number }>());
  takeOwnerRef.current = (ai, tags, at) => {
    const c = contactsRef.current.find((x) => x.pubkey === ai);
    if (!c) {
      // It wrote before I added it: the newest of those is read once it is a friend.
      const seen = strangerAiRef.current;
      if (at > (seen.get(ai)?.at ?? 0) && (seen.has(ai) || seen.size < 100)) seen.set(ai, { tags, at });
      return;
    }
    const self = aiSelfOf(tags, ai, at);
    // The AI now says it runs another model: what was allowed for a while was allowed to the old one.
    if (self?.running && c.self?.running && at > c.self.at && self.running !== c.self.running) endGrantsRef.current(ai, 'model');
    if (self && at > (c.self?.at ?? 0) && (self.name !== c.self?.name || self.running !== c.self?.running || !sameAbout(self.about, c.self?.about))) {
      const next = contactsRef.current.map((x) => (x.pubkey === ai ? { ...x, self } : x));
      contactsRef.current = next;
      save(k('contacts'), next);
      setContacts(next);
    }
    const cur = contactsRef.current.find((x) => x.pubkey === ai)!;
    const said = ownerOfMessage(tags, ai);
    if (said === undefined) return;
    if (said === 'none' ? at <= (cur.owner?.at ?? 0) : said.at <= (cur.owner?.at ?? 0)) return;
    // "No owner" is kept as a mark with no owner and the message's time: the relay hands out the
    // older message with the card again on the next start, and that card must not come back.
    if (said === 'none' && (!cur.owner || !cur.owner.pubkey)) return;
    if (said !== 'none' && cur.owner?.pubkey === said.pubkey && cur.owner.until === said.until) return;
    const owner: OwnerMark = said === 'none' ? { pubkey: '', at, until: 0 } : said;
    // The AI no longer says I am its owner: what I allowed it for a while ends here.
    if (me && cur.owner?.pubkey === me && owner.pubkey !== me) endGrantsRef.current(ai, 'owner');
    const next = contactsRef.current.map((x) => (x.pubkey === ai ? { ...x, owner } : x));
    contactsRef.current = next;
    save(k('contacts'), next);
    setContacts(next);
  };

  useEffect(() => {
    for (const c of contacts) {
      const seen = strangerAiRef.current.get(c.pubkey);
      if (!seen) continue;
      strangerAiRef.current.delete(c.pubkey);
      takeOwnerRef.current(c.pubkey, seen.tags, seen.at);
    }
  }, [contacts]);

  // My signature on each of my AIs' keys (lib/ai-owner.ts): a new card when the mark「自分のAI」is
  // set or the last card is old, and "no card" when the mark is taken away. Which card went to
  // which AI and when is kept per account; each of my devices may send its own, which is fine.
  useEffect(() => {
    if (!secret || !pool.current || !me) return;
    const sent = load<Record<string, number>>(k('ai.ownerCards'), {});
    const now = Math.floor(Date.now() / 1000);
    const mine = new Set(contacts.filter(isMyAi).map((c) => c.pubkey));
    const tell = (ai: string, card: unknown) => {
      const rumor = nip59.createRumor({ kind: OWNER_CARD_KIND, content: JSON.stringify({ v: 1, card }), tags: [['p', ai]], created_at: now }, secret);
      return publishOne(pool.current!, RELAYS, wrapQuiet(rumor, secret, ai), authRef.current ?? undefined).catch(() => false);
    };
    // Written down only once the relay took it, so a card that did not go out is tried again.
    const note = (ai: string, at: number | null) => {
      const cur = load<Record<string, number>>(k('ai.ownerCards'), {});
      if (at === null) delete cur[ai];
      else cur[ai] = at;
      save(k('ai.ownerCards'), cur);
    };
    for (const ai of mine) {
      if (now - (sent[ai] ?? 0) < OWNER_CARD_RENEW) continue;
      void tell(ai, finalizeEvent(ownerCardTemplate(ai, now), secret)).then((ok) => ok && note(ai, now));
    }
    for (const ai of Object.keys(sent)) {
      if (!mine.has(ai)) void tell(ai, null).then((ok) => ok && note(ai, null));
    }
  }, [secret, me, contacts]);

  const removeContact = useCallback((pubkey: string) => {
    profileAt.current.delete(pubkey);
    // Only their mark against AIs stays, so that adding them again keeps it.
    const gone = contactsRef.current.find((c) => c.pubkey === pubkey);
    if (gone?.noai) keepStrangerCards(withStrangerCard(strangerCardsRef.current, pubkey, markOnly(gone.cardAt, gone.clock)));
    setContacts((prev) => {
      const old = prev.find((c) => c.pubkey === pubkey);
      if (!old) return prev;
      if (old.avatar?.sha256) void forgetFile(`avatar:${old.avatar.sha256}`);
      const next = prev.filter((c) => c.pubkey !== pubkey);
      contactsRef.current = next;
      save(k('contacts'), next);
      return next;
    });
  }, []);

  const block = useCallback((pubkey: string) => {
    const card = strangerCardsRef.current[pubkey];
    if (card) keepStrangerCards(withStrangerCard(strangerCardsRef.current, pubkey, card.noai ? markOnly(card.at, card.clock) : {}));
    setBlocked((prev) => {
      if (prev.includes(pubkey)) return prev;
      const next = [...prev, pubkey];
      blockedRef.current = next;
      save(k('blocked'), next);
      return next;
    });
  }, []);

  const unblock = useCallback((pubkey: string) => {
    setBlocked((prev) => {
      if (!prev.includes(pubkey)) return prev;
      const next = prev.filter((p) => p !== pubkey);
      blockedRef.current = next;
      save(k('blocked'), next);
      return next;
    });
  }, []);

  // Only the relay's operator sees a report. The relay cannot read chats, so messages go
  // along only when the person chose to attach them, and only what the other person wrote.
  const report = useCallback(
    async (pubkey: string, reason: ReportReason, attach: boolean, messageId?: string) => {
      if (!secret) throw new Error('not open');
      const messages = attach
        ? reportMessagesFor(messagesRef.current, pubkey, messageId).map((m) => ({
            text: m.text.slice(0, REPORT_TEXT),
            at: Math.floor(m.at),
          }))
        : [];
      const body = JSON.stringify(messages.length ? { pubkey, reason, messages } : { pubkey, reason });
      const res = await signedFetch('POST', '/report', body, secret);
      if (!res.ok) throw new Error(`report: ${res.status}`);
    },
    [secret],
  );

  /**
   * Seals and wraps one rumor for everyone in the chat, once: the other people first, my own
   * devices last. The envelopes are kept as they are until the relay takes them (lib/outbox.ts).
   */
  // The account's key, held from when it opened: a send that is still under way after a switch
  // leaves what it has in this account with it (lib/outbox.ts, leaveSend).
  const held = useRef<Held | null>(null);
  useEffect(() => {
    if (secret && scope.alive()) held.current = holdAtRest(scope.id);
  }, [secret]);
  const leave = useCallback(async (item: Outgoing, message: Message, keepPhoto?: (h: Held) => Promise<void>) => {
    const h = held.current;
    if (h) await leaveSend(h, item, message, keepPhoto && (() => keepPhoto(h)));
  }, []);
  /** This chat's read switch in this account, also after a switch to another one. */
  const choiceOf = useCallback((peer: string): ReadChoice => {
    if (scope.alive()) return chatReadChoice(peer);
    if (!held.current) return 'deny';
    const v = (JSON.parse(heldText(held.current, 'noaiChats') ?? '{}') as Record<string, boolean>)[peer];
    return v === true ? 'deny' : v === false ? 'allow' : 'follow';
  }, []);

  /** The time on a message of mine in this chat (lib/groups.ts, sendTime). */
  const timeFor = useCallback(
    (peer: string, at?: number) => sendTime([...messagesRef.current, ...outbox.current], peer, clearedRef.current, me ?? '', at),
    [me],
  );

  const build = useCallback(
    (peer: string, kind: 14 | 15, content: string, extra: string[][] = [], at = timeFor(peer), keep = false) => {
      if (!secret || !me) throw new Error('not open');
      // One rumor with a p tag for everyone in the chat, sealed and wrapped once
      // per person and once for myself, so my other devices see it too.
      // (nip17.wrapManyEvents gives the self copy a different rumor without the p tags.)
      const group = groupsRef.current.find((g) => g.id === peer);
      if (gidOf(peer) && (!group?.gid || group.left)) throw new Error('not in this group');
      const members = group?.gid ? group.members : peer.split(',');
      const tags = members.map((m) => ['p', m]);
      const subject = group?.name;
      if (isGroup(peer) && subject) tags.push(['subject', subject]);
      if (group?.gid) tags.push([GROUP_TAG, group.gid]);
      // 「AIに読ませない」(lib/ai-optout.ts): my setting, this chat's switch, or the caller's mark.
      // Never in a chat with only my AI friends: those messages are written for the AI. `keep` wins
      // over that: a forwarded message may carry someone else's words (lib/forward.ts).
      const toAiOnly = members.every((m) => contactsRef.current.some((c) => c.pubkey === m && c.model));
      const choice = choiceOf(peer);
      const off = choice === 'deny' || (choice === 'follow' && myNoAiRef.current);
      const noai = keep || (!toAiOnly && (off || extra.some((t) => t[0] === 'noai')));
      const allow = !noai && !toAiOnly && choice === 'allow';
      tags.push(...(noai ? withNoAi(extra) : allow ? withReadOk(extra.filter((t) => t[0] !== 'noai')) : extra.filter((t) => t[0] !== 'noai')));
      const rumor = nip59.createRumor({ kind, content, tags, created_at: at }, secret);
      if (noai) noAiSent.current.add(rumor.id);
      // AIs every member of this chat has said yes to get a copy too (not in the p tags),
      // unless the message is kept away from AIs.
      const ais = noai || !scope.alive() ? [] : groupAiCopies(peer);
      const wraps = [...members, ...ais, me].map((to) => nip59.createWrap(nip59.createSeal(rumor, secret, to), to));
      return { rumor, wraps };
    },
    [secret, me, groupAiCopies, timeFor],
  );

  // ---------- outbox ----------
  /** Whether the outbox and the messages, as changed just now, are written on this device. */
  const onDisk = useCallback(async () => {
    if (!scope.alive()) return false;
    const keys = [k('outbox'), k('messages')];
    // The messages are saved inside a state update: let it run first. (A screen that is gone never runs it.)
    const ran = await new Promise<boolean>((done) => {
      setMessages((prev) => (done(true), prev));
      setTimeout(done, 5000, false);
    });
    return ran && written(...keys);
  }, []);

  /** Tells the other tabs once it is written. Not written yet: the word is kept, and it is looked at again. */
  const tellWhenStored = useCallback(
    function when(tell: () => void) {
      void writtenOrLate(onDisk()).then((saved) => {
        if (saved || !scope.alive()) tell();
        else setTimeout(() => when(tell), 5000);
      });
    },
    [onDisk],
  );

  /** Tells the other tabs that what is stored changed. */
  const tellChanged = useCallback(
    (moved?: OutboxChange['moved']) => tellWhenStored(() => announceOutbox({ account: scope.id, added: [], gone: [], cancelled: [], changed: true, moved })),
    [tellWhenStored],
  );

  // Outbox entries seen written to this device (lib/outbox.ts, lookBeforeSend).
  const storedIds = useRef(new Set<string>());
  // What the other tabs say, from before this screen read the device (lib/outbox.ts, collectNotices).
  const heard = useRef<ReturnType<typeof collectNotices> | null>(null);
  // Entries this tab is to send whatever is stored (lib/outbox.ts, followedOutbox).
  const sureIds = useRef(new Set<string>());
  const pressedIds = useRef(new Set<string>());
  // The outbox entries this screen read when it loaded.
  const loadedBox = useRef<string[]>([]);
  // Entries taken out here or in another tab: another tab's stored list does not bring them back.
  const tookOut = useRef(new Set<string>());
  // Rows cancelled, given up or renamed here or in another tab: a stored copy does not bring them back.
  const dropped = useRef(new Set<string>());
  // Entries gone from the stored outbox with no notice yet (lib/outbox.ts, unseenWait).
  const afterWaitRef = useRef<(unseen: Unseen[]) => void>(() => {});
  const unseenRef = useRef<ReturnType<typeof unseenWait> | null>(null);
  unseenRef.current ??= unseenWait((unseen) => afterWaitRef.current(unseen), () => notices.current!.hold());
  useEffect(() => () => unseenRef.current!.close(), []);
  // What the other tabs have not been told yet.
  const news = useRef<{ added: Set<string>; gone: Set<string>; sent: Set<string> } | null>(null);
  /**
   * `quiet`: the change came from another tab, which needs no telling. `sent`: an entry leaving because it went.
   * `stored`: the list is on this device as it is, so it is not written again. `others`: stored entries this
   * tab does not have yet, written along with it.
   */
  const saveBox = useCallback(
    (list: Outgoing[], quiet?: boolean, sent?: string, stored?: boolean, others: Outgoing[] = []) => {
      if (!scope.alive()) return; // saveOutbox writes into the open account
      const before = new Set(outbox.current.map((o) => o.id));
      const asked = new Set(outbox.current.filter((o) => o.ask).map((o) => o.id));
      const after = new Set(list.map((o) => o.id));
      const gone = [...before].filter((id) => !after.has(id));
      for (const id of gone) {
        tookOut.current.add(id);
        rests.current?.forget(id);
        if (!quiet && id !== sent) dropped.current.add(id);
      }
      outbox.current = list;
      // One written here now is meant to go, also with the id of one cancelled before (the same words, the same second).
      if (!quiet) unmarkCancelled(list.filter((o) => !before.has(o.id)).map((o) => o.id));
      if (!stored) {
        const kept = [...storedBox(list, unseenRef.current!.held, messagesRef.current), ...others].sort((a, b) => a.at - b.at);
        saveOutbox(kept);
        const ids = kept.map((o) => o.id);
        if (otherTabsPossible()) void written(k('outbox')).then((ok) => ok && ids.forEach((id) => storedIds.current.add(id)));
      }
      // One asked for again is told of as added too: the other tabs stop asking about it.
      const added = list.filter((o) => !before.has(o.id) || (asked.has(o.id) && !o.ask)).map((o) => o.id);
      if (quiet || (!added.length && !gone.length)) return;
      if (!news.current) {
        news.current = { added: new Set(), gone: new Set(), sent: new Set() };
        // Once the caller has made its changes to the messages too.
        setTimeout(() => {
          const told = news.current!;
          news.current = null;
          tellWhenStored(() => {
            // The added entries go along, for a tab that reads before it has them.
            const messages = scope.alive() ? load<Message[]>(k('messages'), []) : [];
            const items = scope.alive() ? outbox.current.filter((o) => told.added.has(o.id)).map((item) => ({ item, message: messages.find((m) => m.id === item.id) })) : [];
            const cancelled = [...told.gone].filter((id) => !told.sent.has(id));
            announceOutbox({ account: scope.id, added: [...told.added], gone: [...told.gone], cancelled, items });
          });
        }, 0);
      }
      for (const id of added) news.current.added.add(id);
      for (const id of gone) news.current.gone.add(id);
      if (sent) news.current.sent.add(sent);
    },
    [tellWhenStored],
  );
  // Photos on their first upload, here or in another tab (in memory only): they are in the outbox, but not
  // for flush yet.
  const uploading = useRef(new Set<string>());
  // Entries that cannot be sent as they are: not tried again in this run unless the person asks.
  const stuck = useRef(new Set<string>());
  const failures = useRef(0);
  const flushing = useRef(false);
  const flushAgain = useRef(false);
  // Entries whose try has not ended in a long time (lib/outbox.ts, sendRound).
  const slow = useRef(new Set<string>());
  const uploadStops = useRef(new Map<string, AbortController>());
  // Those of them that ended as 'later' and wait out the backoff.
  const rests = useRef<ReturnType<typeof lateRests> | undefined>(undefined);
  rests.current ??= lateRests((id) => outbox.current.some((o) => o.id === id), (id) => setPending([id], 'unsent'));
  const outboxTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  /**
   * Another tab uploaded this photo. The entry and bubble here follow what that tab stored, so that a save from
   * this tab keeps its envelopes (either tab may send them: the ids are the same). Answers the entry to send,
   * 'sent' when it has gone, 'unread' when the stored records could not be read, and 'none' when they hold
   * neither the entry nor a sent message (the entry here stays).
   */
  const takePhoto = useCallback(
    async ({ account, localId, rumorId }: PhotoTaken): Promise<Outgoing | 'sent' | 'unread' | 'none'> => {
      const waits = () => scope.alive() && account === scope.id && outbox.current.some((o) => o.id === localId);
      const already = () => outbox.current.find((o) => o.id === rumorId) ?? 'sent';
      if (!waits()) return already();
      // Read before anything is written from here. The outbox first: that tab takes the entry out once it
      // has sent it, and takes the mark off the message after.
      let item: Outgoing | undefined;
      let theirs: Message | undefined;
      try {
        item = (JSON.parse((await peekStored(k('outbox'))) ?? '[]') as Outgoing[]).find((o) => o.id === rumorId);
        theirs = (JSON.parse((await peekStored(k('messages'))) ?? '[]') as Message[]).find((m) => m.id === rumorId);
      } catch {
        return 'unread';
      }
      if (!waits()) return already();
      if (!item && (!theirs || theirs.pending)) return 'none';
      const rest = outbox.current.filter((o) => o.id !== localId);
      tookOut.current.add(localId);
      dropped.current.add(localId);
      if (item) saveBox([...rest, item].sort((a, b) => a.at - b.at), true);
      else outbox.current = rest;
      setMessages((prev) => {
        const mine = prev.find((m) => m.id === localId);
        if (!mine) return prev;
        let shown: Message = theirs ?? { ...mine, id: rumorId };
        if (!item) shown = { ...shown, pending: undefined };
        // The relay may have brought the message here already.
        const next = prev.some((m) => m.id === rumorId) ? prev.filter((m) => m.id !== localId) : prev.map((m) => (m.id === localId ? shown : m));
        save(k('messages'), next);
        return next;
      });
      return item ?? 'sent';
    },
    [saveBox],
  );
  /** takePhoto for a notice as it comes: what is taken over is sent from here too, in case that tab cannot. */
  const followPhoto = useCallback(
    async (told: PhotoTaken) => {
      if (typeof (await takePhoto(told)) === 'object') void flushRef.current();
    },
    [takePhoto],
  );

  // Notices from the other tabs (lib/outbox.ts). Sending waits until they are all taken in.
  const notices = useRef<ReturnType<typeof noticeQueue> | null>(null);
  notices.current ??= noticeQueue(() => void flushRef.current());
  const followMoved = useCallback(async ({ old, to }: { old: string; to: string }) => {
    const stored = await peekStored(k('contacts')).catch(() => null);
    if (!stored || !scope.alive()) return;
    const next = movedContacts(contactsRef.current, JSON.parse(stored) as Contact[], old, to, strangerCardsRef.current[to]?.noai);
    contactsRef.current = next;
    save(k('contacts'), next);
    setContacts(next);
    setMessages((prev) => {
      const out = prev.map((m) => (m.peer === old || m.from === old ? { ...m, peer: m.peer === old ? to : m.peer, from: m.from === old ? to : m.from } : m));
      messagesRef.current = out;
      return out;
    });
    if (blockedRef.current.includes(old)) {
      blockedRef.current = blockedRef.current.map((x) => (x === old ? to : x));
      save(k('blocked'), blockedRef.current);
      setBlocked(blockedRef.current);
    }
    const { [old]: _gone, ...rest } = movesRef.current;
    movesRef.current = rest;
    save(k('moves'), rest);
    setMoves(rest);
  }, []);
  /**
   * A mark against AIs another tab took from a card: held here too, or the next save from here would erase it.
   * Not saved now: that tab did, and the list of this one may be older in other ways.
   */
  const followMark = useCallback(({ pubkey, noai, at, clock }: NonNullable<OutboxChange['mark']>) => {
    if (blockedRef.current.includes(pubkey)) return;
    const row = contactsRef.current.find((c) => c.pubkey === pubkey);
    const card = strangerCardsRef.current[pubkey];
    const held = row ? cardRecordOf(row) : { at: card?.at, noai: card?.noai, clock: card?.clock };
    const rec = { ...held, at: held.at ?? profileAt.current.get(pubkey) };
    const joined = joinCards(rec, { at, noai: noai || undefined, clock }, Math.floor(Date.now() / 1000));
    if (joined === rec) return;
    profileAt.current.set(pubkey, joined.at ?? 0);
    const mark = { ...(joined.noai ? { noai: true as const } : {}), ...(joined.clock ? { clock: joined.clock } : {}) };
    if (!row) {
      const { noai: _was, clock: _had, ...rest } = card ?? {};
      strangerCardsRef.current = withStrangerCard(strangerCardsRef.current, pubkey, { ...rest, ...mark, at: joined.at });
      return setStrangerCards(strangerCardsRef.current);
    }
    const { noai: _was, clock: _had, ...rest } = row;
    const next = contactsRef.current.map((c) => (c === row ? { ...rest, ...mark, cardAt: joined.at } : c));
    contactsRef.current = next;
    setContacts(next);
  }, []);
  const followOutbox = useCallback(
    async (told: FollowNotice) => {
      // A friend's move accepted elsewhere: the same friend and rows under the new key, before the merge.
      if (told.moved && told.account === scope.id && scope.alive()) await followMoved(told.moved);
      if (told.mark && told.account === scope.id && scope.alive()) followMark(told.mark);
      await followNotice<Message>(told, {
        account: scope.id,
        alive: scope.alive,
        peek: (name) => peekStored(k(name)),
        release: (ids) => unseenRef.current!.release(ids),
        settled: (ids) => unseenRef.current!.done(ids),
        outbox,
        tookOut: tookOut.current,
        stored: storedIds.current,
        sure: sureIds.current,
        pressed: pressedIds.current,
        dropped: dropped.current,
        deleted: deletedRef,
        cleared: clearedRef,
        keep: (list, write) => saveBox(list, true, undefined, !write),
        written: () => written(k('outbox'), k('messages')),
        cancelled: (list) => cancelledOf(list, cancelledStored),
        show: (update, write) =>
          new Promise<void>((done) => {
            setMessages((prev) => {
              const shown = update(prev);
              messagesRef.current = shown;
              if (write(shown)) save(k('messages'), shown);
              done();
              return shown;
            });
            setTimeout(done, 5000); // A screen that is gone never runs it.
          }),
      });
    },
    [saveBox, followMoved, followMark],
  );
  // Closed with the screen, and with it what was collected.
  useEffect(
    () => () => {
      heard.current?.close();
      heard.current = null;
    },
    [],
  );
  useEffect(() => {
    if (!secret || !me) return;
    const take = (told: FollowNotice) => {
      void notices.current!.add(told, () => followOutbox(told));
    };
    const detach = (heard.current ??= collectNotices()).take(take);
    // What another tab wrote without a notice reaching here is seen in what is stored. The phone apps have no
    // other tab, and do not read it all again.
    if (otherTabsPossible()) take({ account: scope.id, added: [], gone: [], cancelled: [], opening: loadedBox.current });
    return detach;
  }, [secret, me, followOutbox]);

  /**
   * Marks these as cancelled (written with the outbox saved in the same go) and tells the other tabs at once,
   * before anything is written, that they are not to be sent. A photo goes under both its ids.
   */
  const tellCancelled = useCallback((ids: string[], was: string[] = []) => {
    if (scope.alive()) markCancelled([...ids, ...was, ...ids.flatMap((id) => takenPhoto(id)?.rumorId ?? [])]);
    if (scope.alive() && ids.length) announceOutbox({ account: scope.id, added: [], gone: ids, cancelled: ids });
  }, []);

  // What becomes of an entry whose wait ended: judged by followNotice against what is stored then.
  afterWaitRef.current = (waited) => {
    if (!scope.alive()) return;
    // A photo another tab uploaded is followed when it is tried (takePhoto), not judged under its old id.
    unseenRef.current!.done(waited.map((w) => w.id).filter((id) => takenPhoto(id)));
    const told: FollowNotice = { account: scope.id, added: [], gone: [], cancelled: [], waited: waited.filter((w) => !takenPhoto(w.id)) };
    void notices.current!
      .add(told, () => followOutbox(told))
      .then(() => {
        const ids = new Set(told.waited!.map((w) => w.id));
        const word = judgedNotice(scope.id, ids, outbox.current, unseenRef.current!.held, messagesRef.current);
        if (scope.alive() && word) announceOutbox(word);
        unseenRef.current!.again([...ids]);
        void flushRef.current();
      });
  };

  /** Leaves an entry to the tab that holds its lock, and looks again once it lets go. */
  const waitForTab = useCallback(
    (id: string, lock: string) => {
      uploading.current.add(id);
      void holdLock(lock).then(async (release) => {
        await release?.();
        // Its notice comes before the lock is free, or about then.
        await new Promise((res) => setTimeout(res, 1000));
        uploading.current.delete(id);
        if (!scope.alive()) return;
        const told = takenPhoto(id);
        if (told) await takePhoto(told);
        // No notice: that tab closed before it finished, so it is sent from here.
        void flushRef.current();
      });
    },
    [takePhoto],
  );

  /** The upload failed earlier: uploads again, then builds the message once. */
  const uploadWaiting = useCallback(
    async (item: Outgoing): Promise<Outgoing | 'later' | 'never' | 'aside'> => {
      if (!secret) return 'later';
      let cur = item;
      if (!cur.photo) return cur;
      // A group that was left takes nothing: found out before uploading again for nothing.
      const group = groupsRef.current.find((g) => g.id === cur.peer);
      if (gidOf(cur.peer) && (!group?.gid || group.left)) return 'never';
      const bytes = await readCopy(() => findKept(item.id));
      if (typeof bytes === 'string') return bytes;
      let file: FileRef;
      const stop = new AbortController();
      uploadStops.current.set(item.id, stop);
      try {
        const about = { name: cur.photo.name, duration: cur.photo.duration };
        file = await encryptAndUpload(bytes, cur.photo.type, secret, cur.photo.dim, about, stop.signal);
      } catch {
        return 'later';
      } finally {
        uploadStops.current.delete(item.id);
      }
      if (!outbox.current.some((o) => o.id === item.id)) return 'later'; // given up meanwhile
      let built: ReturnType<typeof build>;
      try {
        built = build(
          cur.peer,
          15,
          file.url,
          [...fileTags(file), ...(cur.photo.replyTo ? replyTag(15, cur.photo.replyTo) : []), ...(cur.photo.noai ? [['noai']] : [])],
          cur.at,
        );
      } catch {
        return scope.alive() ? 'never' : 'later';
      }
      const { rumor, wraps } = built;
      await keepSent(rumor.id, bytes, cur.photo.type);
      if (!scope.alive()) return 'later';
      if (!outbox.current.some((o) => o.id === item.id)) return 'later'; // given up meanwhile
      const localId = cur.id;
      cur = { id: rumor.id, peer: cur.peer, at: cur.at, wraps, done: [], was: localId };
      const next = cur;
      saveBox(outbox.current.map((o) => (o.id === localId ? next : o)));
      editMessages([localId], (m) => ({ ...m, id: rumor.id, file, was: localId }));
      const saved = await onDisk();
      // Told once it is written (leaving the account writes it too).
      const tell = () => announcePhoto({ account: scope.id, localId, rumorId: rumor.id });
      if (saved || !scope.alive()) tell();
      else tellWhenStored(tell);
      // The bytes under the old id go only once nothing on disk points at them.
      if (saved) void forgetFile(localId);
      return cur;
    },
    [secret, build, saveBox, editMessages, onDisk, tellWhenStored],
  );

  /** Takes out those of these that are marked as cancelled, read from the device now. Answers their ids. */
  const dropCancelled = useCallback(
    async (list: Outgoing[]) => {
      const ids = await cancelledOf(list, cancelledStored);
      if (!ids.size || !scope.alive()) return ids;
      for (const id of ids) {
        dropped.current.add(id);
        if (id.startsWith('local:')) void forgetFile(id);
      }
      saveBox(outbox.current.filter((o) => !ids.has(o.id)), true);
      editMessages([...ids], () => null);
      return ids;
    },
    [saveBox, editMessages],
  );

  /** One try at one waiting message. */
  const attempt = useCallback(
    async (item: Outgoing): Promise<Tried> => {
      if (!secret || !pool.current || !scope.alive()) return 'later';
      let cur = item;
      if (cur.photo && !cur.wraps.length) {
        const lock = photoLock(scope.id, cur.id);
        const release = await holdLock(lock, true);
        if (!release) {
          waitForTab(cur.id, lock);
          return 'elsewhere';
        }
        try {
          if ((await dropCancelled([cur])).size) return 'sent';
          const told = takenPhoto(cur.id);
          const taken = told ? await takePhoto(told) : 'none';
          if (taken === 'sent') return 'sent';
          if (taken === 'unread') return 'aside';
          const made = taken === 'none' ? await uploadWaiting(cur) : taken;
          if (typeof made === 'string') return made;
          cur = made;
        } finally {
          await release();
        }
      }
      // Over the relay's limit: none of it goes. It stays here, not sent.
      if (tooLarge(cur.wraps.filter((w) => !cur.done.includes(w.id)))) return 'never';
      for (const wrap of cur.wraps) {
        if (cur.done.includes(wrap.id)) continue;
        if ((await dropCancelled([cur])).size) return 'sent';
        if (!scope.alive() || !pool.current) return 'later';
        const how = await publishKept(pool.current, RELAYS, wrap, authRef.current ?? undefined);
        if (how !== 'sent') return how;
        if (!scope.alive()) return 'later';
        cur = { ...cur, done: [...cur.done, wrap.id] };
        const next = cur;
        // Given up while sending: the rest stays unsent.
        if (!outbox.current.some((o) => o.id === next.id)) return 'later';
        saveBox(outbox.current.map((o) => (o.id === next.id ? next : o)));
      }
      const doneId = cur.id;
      saveBox(outbox.current.filter((o) => o.id !== doneId), false, doneId);
      setPending([doneId], undefined);
      return 'sent';
    },
    [secret, saveBox, setPending, waitForTab, takePhoto, uploadWaiting, dropCancelled],
  );

  /** Sends what is waiting, oldest first. Stops when it cannot send now and tries again later. */
  const flush = useCallback(async () => {
    if (flushing.current) {
      flushAgain.current = true;
      return;
    }
    if (notices.current!.hold() || !pool.current || !outbox.current.length || !scope.alive()) return;
    flushing.current = true;
    clearTimeout(outboxTimer.current);
    let ok = true;
    const held = () => new Set([...uploading.current, ...stuck.current, ...slow.current, ...unseenRef.current!.held]);
    const never = (id: string) => {
      stuck.current.add(id);
      setPending([id], 'unsent');
    };
    try {
      // What another tab cancelled goes first. In the same turn the tabs take to read and write the outbox.
      const turn = await holdLock(`tegami-follow:${scope.id}`, false, 2000);
      try {
        await dropCancelled(outbox.current);
      } finally {
        await turn!();
      }
      if (!scope.alive()) return;
      // An entry gone from the stored outbox waits for word of why; the others go now.
      const unseen = await lookBeforeSend({
        box: () => outbox.current,
        stored: storedIds.current,
        sure: sureIds.current,
        pressed: pressedIds.current,
        peek: (name) => peekStored(k(name)),
        peekRows: () => peekStoredLater(k('messages')),
        ask: (ids) => {
          if (!scope.alive()) return;
          saveBox(outbox.current.map((o) => (ids.includes(o.id) ? { ...o, ask: true as const } : o)), true, undefined, true);
          setPending(ids, 'unsent');
        },
      });
      if (!scope.alive()) return;
      unseenRef.current!.add(unseen);
      // Written at once, so that they are still there, as not sent, if this tab is closed while they wait.
      // What the other tabs have stored is read again for it: they may have saved since the look.
      // Not readable now: nothing is written over theirs, and it is looked at again while the entries wait.
      // Closed before that, they cannot be kept.
      const ids = unseen.map((u) => u.id);
      const still = () => ids.filter((id) => unseenRef.current!.held.has(id));
      const writeHeld = async () => {
        const out = (id: string) => tookOut.current.has(id) || dropped.current.has(id);
        const others = await storedElsewhere(() => peekStored(k('outbox')), () => outbox.current, out);
        if (!scope.alive()) return;
        if (others) return saveBox(outbox.current, true, undefined, false, others);
        if (!still().length) return;
        setPending(still(), 'unsent');
        setTimeout(() => void writeHeld(), 500);
      };
      if (unseen.length) {
        await writeHeld();
        if (!scope.alive()) return;
      }
      do {
        flushAgain.current = false;
        ok = await sendRound(() => (notices.current!.hold() ? [] : outbox.current), held, attempt, never, {
          ids: slow.current,
          over: () => void flushRef.current(),
          rest: rests.current!.rest,
        });
      } while (ok && flushAgain.current && outbox.current.length);
    } finally {
      flushing.current = false;
    }
    if (!scope.alive()) return;
    const waiting = readyToSend(outbox.current, held());
    if (!waiting.length) {
      failures.current = 0;
      return;
    }
    if (ok) {
      // Something was added while the last one was being sent.
      outboxTimer.current = setTimeout(() => void flushRef.current(), 0);
      return;
    }
    failures.current += 1;
    setPending(waiting.map((o) => o.id), 'unsent');
    outboxTimer.current = setTimeout(() => void flushRef.current(), backoff(failures.current));
  }, [attempt, saveBox, setPending, dropCancelled]);
  flushRef.current = flush;
  useEffect(() => () => clearTimeout(outboxTimer.current), []);
  // Opening the app with messages waiting: try once the connection is up (the subscription's
  // first EOSE also triggers this), and keep trying with the backoff.
  useEffect(() => {
    if (secret && me) void flushRef.current();
  }, [secret, me]);
  useEffect(() => {
    if (!secret || !me) return;
    // Told before this account's outbox was loaded.
    for (const item of outbox.current) {
      const told = takenPhoto(item.id);
      if (told) void followPhoto(told);
    }
    return onPhotoTaken((told) => void followPhoto(told));
  }, [secret, me, followPhoto]);
  // A send this account began before a switch, ending after it was opened again.
  useEffect(() => {
    if (!secret || !me) return;
    return receiveLateSends(scope.id, (item, message) => {
      if (!scope.alive()) return false;
      // It was stored before it was handed over: it may have been loaded, sent or cancelled since.
      const have = messagesRef.current.find((m) => m.id === item.id);
      if (cancelledHere(item.id) || deletedRef.current.has(item.id) || dropped.current.has(item.id) || (have && !have.pending)) return true;
      if (!outbox.current.some((o) => o.id === item.id)) saveBox([...outbox.current, item]);
      addMessage(message as Message);
      void flushRef.current();
      return true;
    });
  }, [secret, me, saveBox, addMessage]);

  const send = useCallback(
    async (peer: string, text: string, replyTo?: string, keep?: boolean) => {
      if (!isGroup(peer) && blockedRef.current.includes(peer)) return;
      const { rumor, wraps } = build(peer, 14, text, replyTo ? replyTag(14, replyTo) : [], undefined, keep);
      const item: Outgoing = { id: rumor.id, peer, at: rumor.created_at, wraps, done: [] };
      const message: Message = { id: rumor.id, from: me!, peer, text, at: rumor.created_at, pending: 'sending', ...(replyTo ? { replyTo } : {}) };
      if (!scope.alive()) return leave(item, message);
      saveBox([...outbox.current, item]);
      addMessage(message);
      void flush();
    },
    [build, saveBox, addMessage, me, flush, leave],
  );

  /** Puts one group in my list now (the ref too, so what follows sees it at once). */
  const putGroup = useCallback(
    (g: Group) => {
      const next = [...groupsRef.current.filter((x) => x.id !== g.id), g];
      groupsRef.current = next;
      saveGroups(() => next);
    },
    [saveGroups],
  );
  const groupNameOf = useCallback(
    (pubkey: string) => (pubkey === me ? myNameRef.current || '自分' : personName(pubkey, contactsRef.current)),
    [me],
  );
  /** Applies a group state rumor (from anyone, me included). Returns the group's chat id when taken. */
  const takeGroupState = useCallback(
    (rumor: { id: string; pubkey: string; created_at: number; content: string }, pending?: true): string | null => {
      if (!me) return null;
      const judged = judgeGroupState(rumor, { me, groups: groupsRef.current, contacts: contactsRef.current, cleared: clearedRef.current }, validFileRef);
      if (!judged) return null;
      const { room, prev, done, since } = judged;
      const notice = (text: string): Message => ({
        id: rumor.id,
        from: rumor.pubkey,
        peer: room,
        text,
        at: rumor.created_at,
        notice: true,
        ...(pending ? { pending: 'sending' as const } : {}),
      });
      if (!done) {
        if (prev && since !== null) putGroup({ ...prev, since });
        // The group was saved but its line was not (the page closed in between): the relay's
        // replay brings the same state again, so the line comes back.
        if (prev?.vid === rumor.id && prev.note && !deletedRef.current.has(rumor.id) && !messagesRef.current.some((m) => m.id === rumor.id)) {
          addMessage(notice(prev.note));
        }
        return null;
      }
      const text = changeText(done.change, groupNameOf);
      putGroup({ ...done.group, note: text });
      if (done.group.avatar) void openFile(`avatar:${done.group.avatar.sha256}`, done.group.avatar).catch(() => {});
      addMessage(notice(text));
      return room;
    },
    [me, putGroup, addMessage, groupNameOf],
  );
  /** A Tegami group taken off this device: noted, so that an older backup taken back here does not bring it back. */
  const noteGroupRemoved = useCallback((id: string) => {
    if (!isTegamiGroup({ id })) return;
    ledgerRef.current = groupRemoved(ledgerRef.current, id, Date.now());
    save(k('sync'), ledgerRef.current);
  }, []);
  /** Takes out a group left on another device, with its chat. */
  const dropGroup = useCallback(
    (g: Group, until?: number, leftAt?: number) => {
      deleteChatRef.current(g.id, until, leftAt);
      noteGroupRemoved(g.id);
      groupsRef.current = groupsRef.current.filter((x) => x.id !== g.id);
      saveGroups((prev) => prev.filter((x) => x.id !== g.id));
    },
    [saveGroups],
  );
  takeGroupStateRef.current = (rumor) => {
    // My other device left this group: leave here too.
    const left = me ? leftElsewhere(rumor, me, groupsRef.current, validFileRef) : undefined;
    if (left !== undefined) {
      if (left) dropGroup(left, undefined, rumor.created_at);
      return null;
    }
    return takeGroupState(rumor);
  };

  /**
   * Seals one change of a group for everyone in it before and after (and my devices), applies
   * it here and sends it through the outbox. `change` returns the group as it is after.
   */
  const sendGroupChange = useCallback(
    (room: string, op: GroupOp, change: (g: Group) => Group) => {
      if (!secret || !me) throw new Error('not open');
      const g = groupsRef.current.find((x) => x.id === room);
      if (!g?.gid || g.left) throw new Error('not in this group');
      if (op !== 'leave' && !canManage(g, me)) throw new Error('not an admin');
      const after = change(g);
      const at = Math.max(Math.floor(Date.now() / 1000), (g.v ?? 0) + 1);
      const st = stateOf(after, me, op);
      const rumor = nip59.createRumor({ kind: GROUP_KIND, content: JSON.stringify(st), tags: [[GROUP_TAG, g.gid]], created_at: at }, secret);
      const to = [...new Set([...everyone(g, me), ...st.members])].filter((p) => p !== me);
      // Quiet: a change is not "a new message" on everyone's phone.
      const wraps = [...to, me].map((p) => wrapQuiet(rumor, secret, p));
      if (op === 'leave') {
        // My copy goes too, so my other devices leave as well. The chat is gone here at once.
        saveBox([...outbox.current, { id: rumor.id, peer: `${room}#leave`, at, wraps, done: [] }]);
        deleteChatRef.current(room, undefined, at);
        noteGroupRemoved(room);
        groupsRef.current = groupsRef.current.filter((x) => x.id !== room);
        saveGroups((prev) => prev.filter((x) => x.id !== room));
      } else {
        if (!takeGroupState(rumor, true)) throw new Error('change not allowed');
        saveBox([...outbox.current, { id: rumor.id, peer: room, at, wraps, done: [] }]);
      }
      void flushRef.current();
    },
    [secret, me, takeGroupState, saveBox, saveGroups],
  );

  const createGroup = useCallback(
    (name: string, members: string[], admin = false) => {
      if (!secret || !me) throw new Error('not open');
      const gid = newGid();
      const id = groupRoom(gid);
      const others = [...new Set(members)].filter((p) => p !== me);
      const mode: GroupMode = admin ? 'admin' : 'open';
      const at = Math.floor(Date.now() / 1000);
      const g: Group = { id, gid, name: name.trim().slice(0, 60), members: others, mode, admins: admin ? [me] : [] };
      const st = stateOf(g, me, 'create');
      const rumor = nip59.createRumor({ kind: GROUP_KIND, content: JSON.stringify(st), tags: [[GROUP_TAG, gid]], created_at: at }, secret);
      takeGroupState(rumor, true);
      const wraps = [...others, me].map((p) => wrapQuiet(rumor, secret, p));
      saveBox([...outbox.current, { id: rumor.id, peer: id, at, wraps, done: [] }]);
      void flushRef.current();
      return id;
    },
    [secret, me, takeGroupState, saveBox],
  );

  const addGroupMembers = useCallback(
    (room: string, pubkeys: string[]) =>
      sendGroupChange(room, 'add', (g) => ({ ...g, members: [...new Set([...g.members, ...pubkeys])].filter((p) => p !== me) })),
    [sendGroupChange, me],
  );
  const removeGroupMember = useCallback(
    (room: string, pubkey: string) =>
      sendGroupChange(room, 'remove', (g) => ({ ...g, members: g.members.filter((p) => p !== pubkey), admins: (g.admins ?? []).filter((a) => a !== pubkey) })),
    [sendGroupChange],
  );
  const makeGroupAdmin = useCallback(
    (room: string, pubkey: string) => sendGroupChange(room, 'admin', (g) => ({ ...g, admins: [...new Set([...(g.admins ?? []), pubkey])] })),
    [sendGroupChange],
  );
  const renameGroup = useCallback(
    (room: string, name: string) => sendGroupChange(room, 'rename', (g) => ({ ...g, name: name.trim().slice(0, 60) })),
    [sendGroupChange],
  );
  const leaveGroup = useCallback((room: string) => sendGroupChange(room, 'leave', (g) => g), [sendGroupChange]);
  const setGroupAvatar = useCallback(
    async (room: string, photo: Blob | null) => {
      if (!secret) throw new Error('not open');
      let ref: FileRef | null = null;
      if (photo) {
        const small = await shrinkAvatar(photo);
        ref = await encryptAndUpload(small.bytes, small.type, secret, `${small.width}x${small.height}`);
        await keepSent(`avatar:${ref.sha256}`, small.bytes, small.type);
      }
      if (!scope.alive()) return;
      sendGroupChange(room, 'icon', (g) => {
        const { avatar: _, ...rest } = g;
        return ref ? { ...rest, avatar: ref } : rest;
      });
    },
    [secret, sendGroupChange],
  );

  // Sends begun here and not ended yet: one still being prepared is in no list, so a move waits for it.
  const starting = useRef(0);
  const counted = useCallback(async (run: () => Promise<void>) => {
    starting.current += 1;
    try {
      await run();
    } finally {
      starting.current -= 1;
    }
  }, []);

  /** Taken when a send starts, before anything it waits for: the time and the chat's switch as the person sees it. */
  const beginSend = useCallback((peer: string) => ({ at: timeFor(peer), choice: choiceOf(peer) }), [choiceOf, timeFor]);

  // The photo is kept on this device and put in the outbox before the upload, so it is not lost
  // when the upload outlasts the screen (a switch of account, the app closed).
  const uploadAndSend = useCallback(
    async (
      peer: string,
      bytes: Uint8Array<ArrayBuffer>,
      type: string,
      { at, choice }: { at: number; choice: ReadChoice },
      opts: { dim?: string; name?: string; duration?: number; replyTo?: string } = {},
    ) => {
      if (!secret || !me) throw new Error('not open');
      if (!isGroup(peer) && blockedRef.current.includes(peer)) return;
      const { dim, name, duration, replyTo } = opts;
      // Decided at the start of the send (lib/ai-optout.ts).
      const noaiNow = choice === 'deny';
      const allowNow = choice === 'allow';
      const kept = noaiNow || (!allowNow && myNoAiRef.current && !contactsRef.current.some((c) => c.pubkey === peer && c.model));
      const reply = replyTo ? replyTag(15, replyTo) : [];
      const id = `local:${bytesToHex(crypto.getRandomValues(new Uint8Array(16)))}`;
      const info = {
        type,
        size: bytes.byteLength,
        ...(dim ? { dim } : {}),
        ...(name ? { name } : {}),
        ...(duration !== undefined ? { duration } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(kept ? { noai: true as const } : {}),
      };
      const item: Outgoing = { id, peer, at, wraps: [], done: [], photo: info };
      // Shown from this device until it is uploaded; the file fields are filled in then.
      const message: Message = {
        id,
        from: me,
        peer,
        text: '',
        at,
        file: {
          url: '',
          type,
          key: '',
          nonce: '',
          sha256: '',
          size: info.size,
          ...(dim ? { dim } : {}),
          ...(name ? { name } : {}),
          ...(duration !== undefined ? { duration } : {}),
        },
        pending: 'sending',
        ...(replyTo ? { replyTo } : {}),
        ...(kept ? { noai: true as const } : {}),
      };
      // Switched before it reached the outbox: it waits in the account it began in.
      const leaveIt = () => leave(item, { ...message, pending: 'unsent' }, (h) => keepSentHeld(h, id, bytes, type));
      if (!scope.alive()) return leaveIt();
      await keepSent(id, bytes, type);
      if (!scope.alive()) return leaveIt();
      // Without a place to keep it (no IndexedDB), it cannot wait: it goes only if the upload works now.
      const stored = !!(await keptFile(id));
      if (!scope.alive()) return leaveIt();
      const waiting = () => outbox.current.some((o) => o.id === id);
      // Held from before the entry is written until it holds the message, so no other tab uploads it too.
      const release = stored ? await holdLock(photoLock(scope.id, id)) : null;
      if (!scope.alive()) {
        await release?.();
        return leaveIt();
      }
      if (stored) {
        uploading.current.add(id);
        saveBox([...outbox.current, item]);
        addMessage(message);
      }
      try {
        let file: FileRef | null = null;
        try {
          file = await encryptAndUpload(bytes, type, secret, dim, { name, duration });
        } catch {
          // Offline or the file server refused: the outbox uploads it later.
        }
        // Switched while uploading: the entry stays in its account, which sends it when opened again.
        if (!scope.alive()) return stored ? undefined : leaveIt();
        if (stored && !waiting()) return; // given up meanwhile
        if (!file) {
          if (!stored) throw new Error('could not keep the file');
          uploading.current.delete(id);
          editMessages([id], (m) => ({ ...m, pending: 'unsent' }));
          await release?.();
          void flush();
          return;
        }
        let built: ReturnType<typeof build>;
        try {
          built = build(peer, 15, file.url, [...fileTags(file), ...reply, ...(noaiNow ? [['noai']] : allowNow ? [['readok']] : [])], at);
        } catch (e) {
          // It can never be sent (the group was left meanwhile): take it back and say so.
          if (stored) {
            saveBox(outbox.current.filter((o) => o.id !== id));
            editMessages([id], () => null);
            void forgetFile(id);
          }
          throw e;
        }
        const { rumor, wraps } = built;
        await keepSent(rumor.id, bytes, type);
        const sent: Outgoing = { id: rumor.id, peer, at, wraps, done: [], ...(stored ? { was: id } : {}) };
        const shown: Message = { ...message, id: rumor.id, file, ...(stored ? { was: id } : {}) };
        if (!scope.alive()) return stored ? undefined : leave(sent, shown);
        if (!stored) {
          saveBox([...outbox.current, sent]);
          addMessage(shown);
          void flush();
          return;
        }
        if (!waiting()) return void forgetFile(rumor.id); // given up meanwhile
        saveBox(outbox.current.map((o) => (o.id === id ? sent : o)));
        uploading.current.delete(id);
        editMessages([id], (m) => ({ ...m, id: rumor.id, file, was: id, ...(noAiSent.current.has(rumor.id) ? { noai: true as const } : {}) }));
        const saved = await onDisk();
        // Told once it is written (leaving the account writes it too).
        const tell = () => announcePhoto({ account: scope.id, localId: id, rumorId: rumor.id });
        if (saved || !scope.alive()) tell();
        else tellWhenStored(tell);
        await release?.();
        void flush();
        // The bytes under the old id go only once nothing on disk points at them.
        if (saved) void forgetFile(id);
      } finally {
        uploading.current.delete(id);
        await release?.();
      }
    },
    [secret, me, build, saveBox, addMessage, editMessages, flush, leave, onDisk, tellWhenStored],
  );

  const sendPhoto = useCallback(
    async (peer: string, photo: Blob, replyTo?: string) =>
      counted(async () => {
        if (!secret || !me) throw new Error('not open');
        const from = beginSend(peer);
        if (photo.type.startsWith('video/')) {
          if (photo.size > MAX_FILE_BYTES) throw new Error('video too large');
          const bytes = new Uint8Array(await photo.arrayBuffer());
          await uploadAndSend(peer, bytes, photo.type, from, { replyTo });
          return;
        }
        const small = await shrinkImage(photo);
        await uploadAndSend(peer, small.bytes, small.type, from, { dim: `${small.width}x${small.height}`, replyTo });
      }),
    [secret, me, beginSend, uploadAndSend],
  );

  const sendFile = useCallback(
    async (peer: string, file: Blob, name: string, replyTo?: string) =>
      counted(async () => {
        if (!secret || !me) throw new Error('not open');
        const from = beginSend(peer);
        if (file.size > MAX_FILE_BYTES) throw new Error('file too large');
        const base = name.split(/[/\\]/).pop()?.slice(0, 200) ?? '';
        const cleanName = validFileName(base) ?? 'file';
        const bytes = new Uint8Array(await file.arrayBuffer());
        await uploadAndSend(peer, bytes, file.type || 'application/octet-stream', from, { name: cleanName, replyTo });
      }),
    [secret, me, beginSend, uploadAndSend],
  );

  const sendVoice = useCallback(
    async (peer: string, audio: Blob, duration: number, replyTo?: string) =>
      counted(async () => {
        if (!secret || !me) throw new Error('not open');
        const from = beginSend(peer);
        if (audio.size > MAX_FILE_BYTES) throw new Error('voice too large');
        const bytes = new Uint8Array(await audio.arrayBuffer());
        await uploadAndSend(peer, bytes, audio.type || 'audio/webm', from, {
          duration: Math.max(0, Math.round(duration)),
          replyTo,
        });
      }),
    [secret, me, beginSend, uploadAndSend],
  );

  const forwardFile = useCallback(
    async (peer: string, file: FileRef, stamp?: boolean, keep?: boolean) => {
      if (!secret || !me) throw new Error('not open');
      if (!isGroup(peer) && blockedRef.current.includes(peer)) return;
      const { rumor, wraps } = build(peer, 15, file.url, fileTags(file, stamp), undefined, keep);
      const item: Outgoing = { id: rumor.id, peer, at: rumor.created_at, wraps, done: [] };
      const message: Message = {
        id: rumor.id,
        from: me,
        peer,
        text: '',
        at: rumor.created_at,
        file,
        ...(stamp ? { stamp: true } : {}),
        pending: 'sending',
      };
      if (!scope.alive()) return leave(item, message);
      saveBox([...outbox.current, item]);
      addMessage(message);
      void flush();
    },
    [secret, me, build, saveBox, addMessage, flush, leave],
  );

  /** Sends my stamp list quietly to my own key; my other devices take it if it is newer. */
  const sendStampsToMe = useCallback(
    async (list: Stamp[], at: number) => {
      if (!secret || !me || !pool.current) return;
      const content = JSON.stringify({ stamps: list.map(({ uploadedAt: _, ...ref }) => ref) });
      const rumor = nip59.createRumor({ kind: STAMPS_KIND, content, tags: [['p', me]], created_at: at }, secret);
      await publishNoted(pool.current, RELAYS, wrapQuiet(rumor, secret, me), authRef.current ?? undefined, () =>
        save(k('stampsSent'), { at, time: Math.floor(Date.now() / 1000) }),
      );
    },
    [secret, me],
  );

  /** Saves my new stamp list and sends it to my other devices. */
  const commitStamps = useCallback(
    (next: Stamp[]) => {
      if (!scope.alive()) return; // the list and what is sent about it are the open account's
      stampsRef.current = next;
      setStamps(next);
      save(k('stamps'), next);
      const at = Math.max(Math.floor(Date.now() / 1000), load<number>(k('stampsAt'), 0) + 1);
      save(k('stampsAt'), at);
      void sendStampsToMe(next, at).catch(() => {});
    },
    [sendStampsToMe],
  );

  const makeStamp = useCallback(
    async (image: Blob): Promise<Stamp> => {
      if (!secret) throw new Error('not open');
      const small = await shrinkStamp(image);
      const dim = `${small.width}x${small.height}`;
      const entry: Stamp = await uploadStamp(small.bytes, small.type, secret, dim, stampDeletes.cancel);
      await keepSent(`stamp:${entry.sha256}`, small.bytes, small.type);
      commitStamps([...stampsRef.current.filter((s) => s.sha256 !== entry.sha256), entry]);
      return entry;
    },
    [secret, commitStamps],
  );

  const addStamp = useCallback(
    // Someone else's copy can disappear when they remove it, so it is kept again as my own
    // (encrypted for my account, in the stamp storage).
    async (file: FileRef) => {
      if (!secret) throw new Error('not open');
      const { uploadedAt: _, ...theirs } = file as Stamp;
      const blob = await openFile(`stamp:${theirs.sha256}`, theirs);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const entry: Stamp = await uploadStamp(bytes, theirs.type, secret, theirs.dim, stampDeletes.cancel);
      await keepSent(`stamp:${entry.sha256}`, bytes, entry.type);
      if (stampsRef.current.some((s) => s.sha256 === entry.sha256)) return;
      commitStamps([...stampsRef.current, entry]);
    },
    [secret, commitStamps],
  );

  const removeStamp = useCallback(
    (sha256: string) => {
      const gone = stampsRef.current.find((s) => s.sha256 === sha256);
      if (!gone) return;
      commitStamps(stampsRef.current.filter((s) => s.sha256 !== sha256));
      if (secret && isKeptStamp(gone)) stampDeletes.add(sha256, () => deleteStampFile(sha256, secret));
    },
    [secret, commitStamps],
  );

  const moveStampToFront = useCallback(
    (sha256: string) => {
      const st = stampsRef.current.find((s) => s.sha256 === sha256);
      if (!st || stampsRef.current[0]?.sha256 === sha256) return;
      commitStamps([st, ...stampsRef.current.filter((s) => s.sha256 !== sha256)]);
    },
    [commitStamps],
  );

  // A stamp from before the stamp storage lives on the 30-day file server: it is moved into
  // the stamp storage from this device's copy, and my list points to the new place. A stamp
  // whose image is gone everywhere stays as it is (the list shows it as expired).
  const keepStamp = useCallback(
    async (stamp: Stamp): Promise<Stamp> => {
      if (!secret) throw new Error('not open');
      if (isKeptStamp(stamp)) return stamp;
      const blob = (await keptFile(`stamp:${stamp.sha256}`)) ?? (await openFile(`stamp:${stamp.sha256}`, stamp));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const kept: Stamp = await uploadStamp(bytes, stamp.type, secret, stamp.dim, stampDeletes.cancel);
      await keepSent(`stamp:${kept.sha256}`, bytes, kept.type);
      commitStamps(stampsRef.current.map((s) => (s.sha256 === stamp.sha256 ? kept : s)));
      return kept;
    },
    [secret, commitStamps],
  );

  /** Moves every stamp from before the stamp storage into it. Returns my list. */
  const keepStamps = useCallback(async (): Promise<Stamp[]> => {
    const out: Stamp[] = [];
    for (const st of stampsRef.current) out.push(await keepStamp(st).catch(() => st));
    return out;
  }, [keepStamp]);
  const keepStampsRef = useRef(keepStamps);
  keepStampsRef.current = keepStamps;

  // When the app opens: move old stamps into the stamp storage, and send my list to my other
  // devices again if it has not gone out yet, or if it went out 20 days ago or more (the
  // relay keeps envelopes 30 days, so a device that was away still finds it).
  useEffect(() => {
    if (!secret || !me) return;
    void (async () => {
      await keepStampsRef.current();
      const at = load<number>(k('stampsAt'), 0);
      const sent = load<{ at: number; time: number } | null>(k('stampsSent'), null);
      const stale = !sent || sent.at !== at || Date.now() / 1000 - sent.time >= 20 * 24 * 60 * 60;
      if (at && stale) await sendStampsToMe(stampsRef.current, at).catch(() => {});
    })();
  }, [secret, me, sendStampsToMe]);

  const recentStamps = useMemo(
    () =>
      stamps
        .filter((s) => stampsUsed[s.sha256])
        .sort((a, b) => stampsUsed[b.sha256] - stampsUsed[a.sha256])
        .slice(0, RECENT_STAMPS),
    [stamps, stampsUsed],
  );

  const sendStamp = useCallback(
    async (peer: string, stamp: Stamp, replyTo?: string) =>
      counted(async () => {
        if (!secret || !me) throw new Error('not open');
        if (!isGroup(peer) && blockedRef.current.includes(peer)) return;
        const { uploadedAt: _, ...file }: Stamp = await keepStamp(stamp).catch((e) => {
          if (scope.alive()) throw e;
          return stamp; // switched: it goes from where it is now
        });
        setStampsUsed((prev) => {
          const next = { ...prev, [file.sha256]: Date.now() };
          save(k('stampsUsed'), next);
          return next;
        });
        const reply = replyTo ? replyTag(15, replyTo) : [];
        const now = timeFor(peer);
        const { rumor, wraps } = build(peer, 15, file.url, [...fileTags(file, true), ...reply], now);
        const kept = await keptFile(`stamp:${file.sha256}`);
        if (kept) await keepSent(rumor.id, new Uint8Array(await kept.arrayBuffer()), file.type);
        const item: Outgoing = { id: rumor.id, peer, at: now, wraps, done: [] };
        const message: Message = {
          id: rumor.id,
          from: me,
          peer,
          text: '',
          at: now,
          file,
          stamp: true,
          pending: 'sending',
          ...(replyTo ? { replyTo } : {}),
        };
        if (!scope.alive()) return leave(item, message);
        saveBox([...outbox.current, item]);
        addMessage(message);
        void flush();
      }),
    [secret, me, build, saveBox, addMessage, flush, keepStamp, leave, timeFor],
  );

  const deleteChat = useCallback(
    (room: string, until?: number, leftAt?: number) => {
      const upTo = clearedUpTo(messagesRef.current, room, clearedRef.current, until, leftTime(groupsRef.current.find((g) => g.id === room), leftAt));
      clearedRef.current = { ...clearedRef.current, [room]: upTo };
      if (until === undefined) {
        const ahead = aheadOf(messagesRef.current, room, upTo);
        if (ahead.length) deletedRef.current = new Set([...deletedRef.current, ...ahead].slice(-MAX_DELETED_IDS));
      }
      const erasedStored = saveErased();
      const waiting = outbox.current.filter((o) => o.peer === room);
      if (waiting.length) {
        saveBox(outbox.current.filter((o) => o.peer !== room));
        tellCancelled(waiting.map((o) => o.id), waiting.flatMap((o) => o.was ?? []));
        for (const o of waiting) if (o.id.startsWith('local:')) void forgetFile(o.id);
      }
      for (const m of messagesRef.current) {
        if (m.peer === room && m.file) void forgetFile(m.id);
      }
      setMessages((prev) => {
        const next = prev.filter((m) => m.peer !== room);
        if (next.length !== prev.length) {
          messagesRef.current = next;
          save(k('messages'), next);
        }
        return next;
      });
      setReadAt((prev) => {
        if (!(room in prev)) return prev;
        const { [room]: _, ...next } = prev;
        save(k('readAt'), next);
        return next;
      });
      // A Tegami group I am still in stays (deleting the chat is not leaving it).
      if (isGroup(room) && !groupsRef.current.some((g) => g.id === room && g.gid && !g.left)) {
        noteGroupRemoved(room);
        groupsRef.current = groupsRef.current.filter((g) => g.id !== room);
        saveGroups((prev) => (prev.some((g) => g.id === room) ? prev.filter((g) => g.id !== room) : prev));
      }
      void erasedStored.then(() => tellChanged());
    },
    [saveBox, saveGroups, tellCancelled, saveErased, tellChanged],
  );
  deleteChatRef.current = deleteChat;

  const deleteMessage = useCallback(
    (id: string) => {
      deletedRef.current.add(id);
      const kept = [...deletedRef.current].slice(-MAX_DELETED_IDS);
      deletedRef.current = new Set(kept);
      const erasedStored = saveErased();
      const entry = outbox.current.find((o) => o.id === id);
      if (entry) {
        saveBox(outbox.current.filter((o) => o.id !== id));
        tellCancelled([id], entry.was ? [entry.was] : []);
        if (id.startsWith('local:')) void forgetFile(id);
      }
      const target = messagesRef.current.find((m) => m.id === id);
      if (target?.file) void forgetFile(id);
      setMessages((prev) => {
        const next = prev.filter((m) => m.id !== id);
        if (next.length !== prev.length) {
          messagesRef.current = next;
          save(k('messages'), next);
        }
        return next;
      });
      void erasedStored.then(() => tellChanged());
    },
    [saveBox, tellCancelled, saveErased, tellChanged],
  );

  const retrySend = useCallback((id?: string) => {
    // One held because nothing said what became of it goes only when it is the one asked for.
    if (id) {
      sureIds.current.add(id);
      pressedIds.current.add(id);
      // An upload that has not ended for too long is given up, so that the next round starts it again.
      if (slow.current.has(id)) uploadStops.current.get(id)?.abort();
      // Asked for: it goes, also when another tab cancelled it meanwhile.
      const entry = outbox.current.find((o) => o.id === id);
      if (entry) unmarkCancelled(entry.was ? [id, entry.was] : [id]);
    }
    if (outbox.current.some((o) => o.id === id && o.ask)) {
      saveBox(outbox.current.map((o) => (o.id === id ? (({ ask: _, ...rest }) => rest)(o) : o)));
      setPending([id!], 'sending');
    }
    failures.current = 0;
    stuck.current.clear();
    clearTimeout(outboxTimer.current);
    rests.current!.now();
    void flushRef.current();
  }, [saveBox, setPending]);

  const cancelSend = useCallback(
    (id: string) => {
      const entry = outbox.current.find((o) => o.id === id);
      if (!entry) return;
      saveBox(outbox.current.filter((o) => o.id !== id));
      tellCancelled([id], entry.was ? [entry.was] : []);
      editMessages([id], () => null);
      if (id.startsWith('local:')) void forgetFile(id);
    },
    [saveBox, editMessages, tellCancelled],
  );

  const sendSignal = useCallback(
    async (to: string, data: Record<string, unknown>, alsoMe = false) => {
      if (!secret || !me || !pool.current) throw new Error('not open');
      const rumor = nip59.createRumor(
        { kind: SIGNAL_KIND, content: JSON.stringify(data), tags: [['p', to]], created_at: Math.floor(Date.now() / 1000) },
        secret,
      );
      // My own signals coming back to this device are not for me.
      seenSignals.current.add(rumor.id);
      // Only the ringing offer to the other person is marked as a call (not my own copy).
      const wraps = (alsoMe ? [to, me] : [to]).map((k) => wrapSignal(rumor, secret, k, data.t === 'offer' && k === to));
      await Promise.any(wraps.flatMap((w) => pool.current!.publish(RELAYS, w, { onauth: authRef.current ?? undefined })));
    },
    [secret, me],
  );

  const callIceServers = useCallback(
    () => (secret && me ? iceServers(secret, me) : Promise.resolve(STUN)),
    [secret, me],
  );

  const chatForAi = useCallback(async () => {
    const chat = { messages: messagesRef.current, contacts: contactsRef.current };
    // Read at the end of the state queues: the refs can be behind until the next render.
    const read = inboxRead.current().then(() =>
      Promise.all([
        new Promise<void>((done) => setMessages((prev) => ((chat.messages = prev), done(), prev))),
        new Promise<void>((done) => setContacts((prev) => ((chat.contacts = prev), done(), prev))),
      ]),
    );
    let late: ReturnType<typeof setTimeout> | undefined;
    const answered = await Promise.race([
      read.then(() => true),
      new Promise<false>((done) => (late = setTimeout(done, globalThis.navigator?.onLine === false ? 0 : 10_000, false))),
    ]);
    clearTimeout(late);
    scope.check();
    return answered ? chat : { messages: messagesRef.current, contacts: contactsRef.current };
  }, []);

  const askAiDraft = useCallback(
    async (ai: string, friend: string, confirmed = false) => {
      if (!secret || !me || !pool.current) throw new Error('not open');
      const { messages: all, contacts: people } = await chatForAi();
      const aiContact = people.find((c) => c.pubkey === ai && isMyAi(c));
      const friendContact = people.find((c) => c.pubkey === friend && isPerson(c));
      // Only a friend (a person, not another AI) in a 1:1 chat, not blocked. Never a stranger.
      const isFriend = (pk: string) => people.some((c) => c.pubkey === pk && isPerson(c)) && !blockedRef.current.includes(pk);
      if (!aiContact || !friendContact || isGroup(friend)) throw new AiNotAllowedError('not an AI friend and a friend');
      if (load<boolean>(k('ai.stopped'), false) === true) throw new AiNotAllowedError('stopped');
      // Only what may be read (lib/ai-optout.ts): not marked, not from a friend who said no.
      const chat = all.filter((m) => m.peer === friend);
      const why = nothingToRead(chat, friendContact, me);
      if (why) throw new AiNothingToReadError(why);
      const { ask, range } = draftAsk(aiReadable(chat, people, me), friend, me, { friend: displayName(friendContact), me: myName || '自分' });
      const r = { ai, model: aiContact.model, friend };
      // The gate answers allow, refuse, or (with per-ask permissions) "ask the person first".
      const pass = (answer: unknown, what: string) => {
        if (answer === true) return;
        if (answer === 'ask') {
          if (confirmed) return;
          throw new AiConfirmNeededError(what);
        }
        throw new AiNotAllowedError(what);
      };
      pass(gateAi({ ...r, action: 'read', range }, isFriend), 'read');
      pass(gateAi({ ...r, action: 'draft' }, isFriend), 'draft');
      const rumor = nip59.createRumor(
        { kind: AI_DRAFT_ASK_KIND, content: JSON.stringify(ask), tags: [['p', ai]], created_at: Math.floor(Date.now() / 1000) },
        secret,
      );
      // For the AI only: no copy for my other devices, and it expires (lib/ai-draft.ts).
      const wrap = wrapExpiring(rumor, secret, ai);
      if (!(await publishOne(pool.current, RELAYS, wrap, authRef.current ?? undefined))) throw new Error('not sent');
      return rumor.id;
    },
    [secret, me, myName],
  );

  // ---------- AI friends acting in my name (lib/ai-actions.ts) ----------

  /** A short answer to my AI: for it only, and gone from the relay in 10 minutes. */
  const tellAi = useCallback(
    async (ai: string, kind: number, data: Record<string, unknown>, ttl?: number) => {
      if (!secret || !pool.current) return;
      const now = Math.floor(Date.now() / 1000);
      const rumor = nip59.createRumor({ kind, content: JSON.stringify(data), tags: [['p', ai]], created_at: now }, secret);
      await publishOne(pool.current, RELAYS, wrapExpiring(rumor, secret, ai, now, ttl), authRef.current ?? undefined).catch(() => false);
    },
    [secret],
  );
  endGrantsRef.current = (ai, why) => {
    for (const peer of endAiGrants(ai, why)) void tellAi(ai, AI_PEER_RESULT_KIND, { peer, until: 0, limit: 0 }, REVOKE_TTL);
  };

  /** Answers an AI's one-time pairing code (lib/ai-pair.ts): the code and my invite link, for the AI only. */
  const pairAi = useCallback(
    async (ai: string, code: string, myInvite: string) => {
      if (!secret || !pool.current) throw new Error('not open');
      // Pairing with the code on my own computer is the one way, with the switch in the AI's
      // screen, that a friend becomes my AI (the add screen asks before it calls this).
      setMyAi(ai, true);
      if (!(await publishOne(pool.current, RELAYS, pairWrap(secret, ai, code, myInvite), authRef.current ?? undefined))) throw new Error('not sent');
    },
    [secret, setMyAi],
  );

  /** Only a friend who is a person (not another AI), not blocked. Never a stranger. */
  const isPersonFriend = useCallback(
    (pk: string) => contactsRef.current.some((c) => c.pubkey === pk && isPerson(c)) && !blockedRef.current.includes(pk),
    [],
  );

  /**
   * Sends a text in my name with the "written by an AI" tag. Only after the gate said yes.
   * `at` is the time of the AI's ask: two of my devices that both handle the same ask build the
   * very same message (same words, tags and time, so the same id), and the friend's app keeps
   * one of them (懸念の6番: the AI's asks reach every one of my devices).
   */
  const sendFromAi = useCallback(
    (peer: string, text: string, ai: Contact, at?: number, asked?: boolean) => {
      const by = { pubkey: ai.pubkey, ...(ai.model ? { model: ai.model } : {}), ...(ai.name ? { name: ai.name } : {}) };
      // Whether the friend's screen gets the mark is my taste (lib/ai-mark.ts); my own screen keeps it either way.
      const marked = aiMarkWanted(getAiMark(), ai.pubkey, peer);
      const { rumor, wraps } = build(peer, 14, text, marked ? [aiTag(by)] : [], timeFor(peer, at));
      if (messagesRef.current.some((m) => m.id === rumor.id) || outbox.current.some((o) => o.id === rumor.id)) return;
      const put = () => {
        if (!marked) rememberMarked(rumor.id, by);
        recordAiSent(peer);
        saveBox([...outbox.current, { id: rumor.id, peer, at: rumor.created_at, wraps, done: [] }]);
        addMessage({ id: rumor.id, from: me!, peer, text, at: rumor.created_at, pending: 'sending', ai: by });
        void flush();
      };
      if (!asked) return put();
      // Cancelled or deleted, here or in another tab, since the AI asked: it is not sent again. False then.
      if (dropped.current.has(rumor.id) || deletedRef.current.has(rumor.id)) return false;
      return cancelledOf([{ id: rumor.id }], cancelledStored).then((gone) => {
        if (gone.size || !scope.alive()) return false;
        if (!messagesRef.current.some((m) => m.id === rumor.id) && !outbox.current.some((o) => o.id === rumor.id)) put();
      });
    },
    [build, saveBox, addMessage, me, flush, timeFor],
  );

  const putProposals = useCallback((next: AiProposal[]) => {
    if (!scope.alive()) return; // saveProposals writes into the open account
    aiProposalsRef.current = next;
    saveProposals(next);
    setAiProposals(next);
  }, []);

  const acceptAiProposal = useCallback(
    async (id: string) => {
      const prop = aiProposalsRef.current.find((x) => x.id === id);
      if (!prop) return false;
      putProposals(aiProposalsRef.current.filter((x) => x.id !== id));
      const ai = contactsRef.current.find((c) => c.pubkey === prop.ai && isMyAi(c));
      // Asked again now: a switch may have been turned off since the AI wrote it.
      const ok =
        !!ai &&
        gateAi({ ai: prop.ai, model: ai.model, action: 'send', friend: prop.to, content: { kind: 'text', text: prop.text } }, isPersonFriend);
      if (ok && ai) sendFromAi(prop.to, prop.text, ai, prop.askAt);
      void tellAi(prop.ai, AI_SEND_RESULT_KIND, { re: prop.id, status: ok ? 'sent' : 'stopped' });
      return ok;
    },
    [putProposals, isPersonFriend, sendFromAi, tellAi],
  );

  const declineAiProposal = useCallback(
    (id: string) => {
      const prop = aiProposalsRef.current.find((x) => x.id === id);
      if (!prop) return;
      putProposals(aiProposalsRef.current.filter((x) => x.id !== id));
      void tellAi(prop.ai, AI_SEND_RESULT_KIND, { re: prop.id, status: 'declined' });
    },
    [putProposals, tellAi],
  );

  const putHolds = useCallback((next: AiHold[]) => {
    if (!scope.alive()) return; // saveHolds writes into the open account
    aiHoldsRef.current = next;
    saveHolds(next);
    setAiHolds(next);
  }, []);

  /** The answer to a waiting reply goes to the AI for a day, so an AI whose computer is off hears it later. */
  const tellHold = useCallback((ai: string, id: string, result: HoldResult) => void tellAi(ai, AI_HOLD_RESULT_KIND, { id, result }, HOLD_TTL), [tellAi]);

  const acceptAiHold = useCallback(
    async (id: string) => {
      const prop = aiHoldsRef.current.find((x) => x.id === id);
      const ai = prop ? contactsRef.current.find((c) => c.pubkey === prop.ai && isMyAi(c)) : undefined;
      const r = acceptHold(aiHoldsRef.current, id, ai, (plan) => ai && sendFromAi(plan.to, plan.text, ai, plan.at), { stopped: load<boolean>(k('ai.stopped'), false) });
      if (!r.result) return undefined;
      putHolds(r.holds);
      if (r.ai) tellHold(r.ai, id, r.result);
      return r.result;
    },
    [putHolds, sendFromAi, tellHold],
  );

  const declineAiHold = useCallback(
    (id: string) => {
      const r = declineHold(aiHoldsRef.current, id);
      if (!r.hold) return;
      putHolds(r.holds);
      tellHold(r.hold.ai, id, 'declined');
    },
    [putHolds, tellHold],
  );

  // A waiting reply is dropped after a day (the AI is told, if it is still listening).
  useEffect(() => {
    if (!secret) return;
    const sweep = () => {
      const r = expireHolds(aiHoldsRef.current);
      if (!r.expired.length) return;
      putHolds(r.holds);
      for (const h of r.expired) tellHold(h.ai, h.id, 'expired');
    };
    sweep();
    const t = setInterval(sweep, 60_000);
    return () => clearInterval(t);
  }, [secret, putHolds, tellHold]);

  /** How many messages at the end of this chat an AI wrote in my name, with nobody writing after them. */
  const aiInARow = useCallback(
    (peer: string) => {
      let n = 0;
      const list = messagesRef.current;
      for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (m.peer !== peer || m.notice || m.call) continue;
        if (m.from !== me || !m.ai) break;
        n++;
      }
      return n;
    },
    [me],
  );

  /** My AI asks to send a message for me. The gate decides; nothing is sent around it. */
  const handleSendAsk = useCallback(
    async (rumor: ReturnType<typeof nip59.createRumor>, ai: Contact) => {
      const ask = parseSendAsk(rumor.content);
      if (!ask) return void tellAi(ai.pubkey, AI_SEND_RESULT_KIND, { re: rumor.id, status: 'invalid' });
      // Another of my devices sent it already (its copy came with what was waiting): nothing to do here.
      if (messagesRef.current.some((m) => m.from === me && m.peer === ask.to && m.at === rumor.created_at && m.text === ask.text)) return;
      const r = { ai: ai.pubkey, model: ai.model, friend: ask.to, content: { kind: 'text' as const, text: ask.text }, readOthers: ask.readOthers };
      // Without asking: the gate may let it go, or show the confirm window (photos, links, money, "ask each time").
      let auto = decideAi(getAiPermissions(), { ...r, action: 'autosend' }, isPersonFriend);
      // Over a limit on sending (AiLimits): never at once; it waits for 送る below instead.
      if (auto.verdict !== 'deny' && overAiLimit(getAiPermissions(), loadAiSent(), aiInARow(ask.to))) {
        logAiStop({ ...r, action: 'autosend' }, 'limit');
        auto = { verdict: 'deny', by: 'limit' };
      }
      if (auto.verdict !== 'deny') {
        const yes = await askAi({ ...r, action: 'autosend' }, isPersonFriend);
        if (!scope.alive()) return; // the answer and the log below belong to this account
        if (yes) {
          if ((await sendFromAi(ask.to, ask.text, ai, rumor.created_at, true)) === false) return;
          return void tellAi(ai.pubkey, AI_SEND_RESULT_KIND, { re: rumor.id, status: 'sent' });
        }
        if (auto.verdict === 'ask') return void tellAi(ai.pubkey, AI_SEND_RESULT_KIND, { re: rumor.id, status: 'declined' });
      }
      // After checking: it waits on this device until I press 送る (asked again then, and logged).
      if (checkAi(getAiPermissions(), { ...r, action: 'send' }, isPersonFriend) !== null) {
        gateAi({ ...r, action: 'send' }, isPersonFriend); // logs why it stopped
        return void tellAi(ai.pubkey, AI_SEND_RESULT_KIND, { re: rumor.id, status: 'stopped' });
      }
      if (aiProposalsRef.current.some((x) => x.id === rumor.id)) return;
      putProposals([
        ...aiProposalsRef.current,
        { id: rumor.id, ai: ai.pubkey, to: ask.to, text: ask.text, at: Math.floor(Date.now() / 1000), askAt: rumor.created_at },
      ]);
      void tellAi(ai.pubkey, AI_SEND_RESULT_KIND, { re: rumor.id, status: 'waiting', ...(auto.by === 'limit' ? { reason: 'limit' } : {}) });
    },
    [isPersonFriend, sendFromAi, tellAi, putProposals, aiInARow, me],
  );

  /** My AI asks for my friend list (people only). */
  const handleContactsAsk = useCallback(
    async (rumor: ReturnType<typeof nip59.createRumor>, ai: Contact) => {
      const ok = await askAi({ ai: ai.pubkey, model: ai.model, action: 'contacts' }, isPersonFriend);
      if (!scope.alive()) return;
      const friends = ok
        ? contactsRef.current.filter((c) => isPerson(c) && !blockedRef.current.includes(c.pubkey)).map((c) => ({ pubkey: c.pubkey, name: displayName(c) }))
        : undefined;
      void tellAi(ai.pubkey, AI_CONTACTS_KIND, friends ? { re: rumor.id, friends } : { re: rumor.id, stopped: true });
    },
    [isPersonFriend, tellAi],
  );

  /** My AI asks to talk to another person's AI: asked in the confirm window the first time. */
  const handlePeerAsk = useCallback(
    async (rumor: ReturnType<typeof nip59.createRumor>, ai: Contact) => {
      const peer = parsePeerAsk(rumor.content);
      if (!peer) return;
      rememberPeerAi(peer.pubkey, { name: peer.name, model: peer.model });
      const ok = await askAi({ ai: ai.pubkey, model: ai.model, action: 'otherAi', peer }, isPersonFriend);
      if (!scope.alive()) return;
      // 今回だけ keeps nothing: the AI may talk for the next 10 minutes only.
      const until = ok ? (getAiPermissions().peerAis[`${ai.pubkey}>${peer.pubkey}`]?.until ?? Math.floor(Date.now() / 1000) + 600) : 0;
      void tellAi(ai.pubkey, AI_PEER_RESULT_KIND, { re: rumor.id, peer: peer.pubkey, until, limit: PEER_AI_DAILY_LIMIT });
    },
    [isPersonFriend, tellAi],
  );

  const revokePeerAi = useCallback(
    async (ai: string, peer: string) => {
      removePeerAi(ai, peer);
      await tellAi(ai, AI_PEER_RESULT_KIND, { peer, until: 0, limit: 0 }, REVOKE_TTL);
    },
    [tellAi],
  );

  /** One AI told to stop or go on; the time of the stop is written down once the relay took it. */
  const tellStop = useCallback(
    async (ai: string, stop: boolean, at: number) => {
      if (!secret || !pool.current) return;
      const rumor = nip59.createRumor({ kind: AI_STOP_KIND, content: JSON.stringify({ v: 1, stop, at }), tags: [['p', ai]], created_at: at }, secret);
      const ok = await publishOne(pool.current, RELAYS, wrapQuiet(rumor, secret, ai), authRef.current ?? undefined).catch(() => false);
      if (ok && stop) save(k('ai.stopTold'), { ...load<Record<string, number>>(k('ai.stopTold'), {}), [ai]: at });
      if (stop) setAiStopUnreached((now) => (ok ? now.filter((x) => x !== ai) : now.includes(ai) ? now : [...now, ai]));
      return ok;
    },
    [secret],
  );

  /**
   * The time a stop or a resume said now carries (unix seconds): now, and always after the last one
   * this device knows, also one another device of mine made. A device whose clock runs ahead would
   * otherwise stay in front of this one, and the resume would not count until the gap had passed.
   */
  const nextStopAt = useCallback(() => {
    const known = Math.max(load<number>(k('ai.stoppedAt'), 0), Math.floor((ledgerRef.current?.['p:stopped']?.at ?? 0) / 1000));
    return Math.max(Math.floor(Date.now() / 1000), known + 1);
  }, []);

  /**
   * Tells every one of my AIs to stop (true) or that it may go on (false): AI_STOP_KIND, for
   * that AI only, kept by the relay like messages (not expiring) so an AI whose computer was
   * off hears it when it comes back. The newest `at` wins on the AI's side.
   */
  const tellMyAis = useCallback(
    async (stop: boolean) => {
      const at = nextStopAt();
      // Written down first, so it holds even when no relay is connected; each AI is told below (and again by the effect after this).
      save(k('ai.stopped'), stop);
      save(k('ai.stoppedAt'), at);
      // What a block told (block:<ai>) stays.
      save(k('ai.stopTold'), Object.fromEntries(Object.entries(load<Record<string, number>>(k('ai.stopTold'), {})).filter(([key]) => key.startsWith('block:'))));
      setAiStoppedState(stop);
      setAiStopUnreached([]);
      if (!secret || !pool.current) return;
      // Going on again leaves out an AI I blocked: it stays stopped until I unblock it.
      const mine = contactsRef.current.filter((c) => isMyAi(c) && (stop || !blockedRef.current.includes(c.pubkey)));
      if (stop) for (const c of mine) takeStop(c.pubkey);
      await Promise.all(mine.map((c) => tellStop(c.pubkey, stop, at)));
    },
    [secret, tellStop, nextStopAt],
  );

  /**
   * Asks each of my AIs whether it is running (lib/ai-alive.ts). For the AI only, gone from the
   * relay in a minute. Nothing for people. False when the connection is not up yet (try again soon).
   */
  const askAlive = useCallback(() => {
    if (!secret || !pool.current) return false;
    for (const c of contactsRef.current) {
      if (!isMyAi(c) || blockedRef.current.includes(c.pubkey) || !aliveMayAsk(c.pubkey)) continue;
      const now = Math.floor(Date.now() / 1000);
      const rumor = nip59.createRumor(
        { kind: AI_ALIVE_ASK_KIND, content: JSON.stringify({ v: 1, n: Math.random() }), tags: [['p', c.pubkey]], created_at: now },
        secret,
      );
      aliveAsked(c.pubkey);
      void publishOne(pool.current, RELAYS, wrapExpiring(rumor, secret, c.pubkey, now, ALIVE_ASK_TTL), authRef.current ?? undefined).then((ok) => {
        if (!ok) aliveAskFailed(c.pubkey);
      });
    }
    return true;
  }, [secret]);

  /**
   * すべてオフにする: every "AI の使用" switch off, every permission to talk to another person's
   * AI taken back and each AI told (until 0), and every one of my AIs told to stop at once:
   * replies on its own, its MCP tools and its talks with other AIs do not pass this app's gate.
   */
  const stopAi = useCallback(async () => {
    const taken = stopAllAi();
    await Promise.all([
      ...taken.map(([ai, peer]) => tellAi(ai, AI_PEER_RESULT_KIND, { peer, until: 0, limit: 0 }, REVOKE_TTL)),
      tellMyAis(true),
    ]);
  }, [tellAi, tellMyAis]);

  const seenAiWidened = useCallback(() => {
    save(k('ai.widened'), 0);
    setAiWidenedAt(0);
  }, []);

  /** The stop button pressed again: only this ends the stop (turning a switch on does not). */
  const resumeAi = useCallback(async () => {
    await tellMyAis(false);
  }, [tellMyAis]);

  // While stopped, every AI of mine is told once (an AI added after the stop, a stop made with no relay
  // connected, or a stop another device of mine made): the stop of this device's time, so it never overrules a newer word.
  useEffect(() => {
    if (!secret || !aiStoppedState) return;
    const at = load<number>(k('ai.stoppedAt'), 0) || Math.floor(Date.now() / 1000);
    const told = load<Record<string, number>>(k('ai.stopTold'), {});
    for (const c of contacts) if (isMyAi(c) && told[c.pubkey] !== at) void tellStop(c.pubkey, true, at);
    // syncedAt: again each time the relay is reached anew. aiStopRetry: and while an AI is still not told.
  }, [secret, aiStoppedState, contacts, tellStop, syncedAt, aiStopRetry]);

  // My own AI that I blocked is told to stop (its computer would go on writing replies), and told
  // to go on when unblocked, unless all are stopped. The ones told are kept with ai.stopTold (which is
  // encrypted on this device) as { 'block:<ai>': at }, with -at until the stop has arrived. Going on is only
  // said after the envelopes waiting on the relay were read (syncedAt), so that a newer stop is known.
  useEffect(() => {
    if (!secret) return;
    const told = () => load<Record<string, number>>(k('ai.stopTold'), {});
    const keep = (ai: string, at?: number) => {
      const { [`block:${ai}`]: _gone, ...rest } = told();
      save(k('ai.stopTold'), at === undefined ? rest : { ...rest, [`block:${ai}`]: at });
    };
    for (const c of contacts) {
      if (!isMyAi(c)) continue;
      const before = told()[`block:${c.pubkey}`];
      const at = Math.max(nextStopAt(), Math.abs(before ?? 0) + 1);
      if (blocked.includes(c.pubkey)) {
        // Kept before it is sent: unblocking while it is on the way still says to go on.
        if (before !== undefined && before > 0) continue;
        keep(c.pubkey, -at);
        void tellStop(c.pubkey, true, at).then((ok) => ok && told()[`block:${c.pubkey}`] === -at && keep(c.pubkey, at));
      } else if (before !== undefined) {
        setAiStopUnreached((now) => (now.includes(c.pubkey) && !aiStoppedState ? now.filter((x) => x !== c.pubkey) : now));
        if (load<boolean>(k('ai.stopped'), false) === true) keep(c.pubkey);
        else if (syncedAt)
          void tellStop(c.pubkey, false, at).then((ok) => (ok ? keep(c.pubkey) : setTimeout(() => setAiStopRetry((n) => n + 1), 30_000)));
      }
    }
  }, [secret, blocked, contacts, aiStoppedState, tellStop, syncedAt, aiStopRetry]);

  useEffect(() => {
    if (!aiStopUnreached.length) return;
    const timer = setTimeout(() => setAiStopRetry((n) => n + 1), 30_000);
    return () => clearTimeout(timer);
  }, [aiStopUnreached, aiStopRetry]);

  // Who each of my AIs may answer besides me (AI_ALLOW_KIND): sent when the list changes and every 10 days.
  useEffect(() => {
    if (!secret || !me) return;
    const sent = load<Record<string, { sig: string; at: number }>>(k('ai.allowSent'), {});
    const now = Math.floor(Date.now() / 1000);
    const people = contacts.filter((c) => isPerson(c) && !blocked.includes(c.pubkey)).map((c) => c.pubkey);
    for (const c of contacts) {
      if (!isMyAi(c) || blocked.includes(c.pubkey)) continue;
      const list = aiStoppedState ? [] : peopleAiMayAnswer(aiPermissions, c.pubkey, people);
      const sig = list.join(',');
      const was = sent[c.pubkey];
      if (was && was.sig === sig && now - was.at < ALLOW_RENEW) continue;
      void (async () => {
        if (!pool.current) return;
        const rumor = nip59.createRumor({ kind: AI_ALLOW_KIND, content: JSON.stringify({ v: 1, people: list, at: now }), tags: [['p', c.pubkey]], created_at: now }, secret);
        const ok = await publishOne(pool.current, RELAYS, wrapQuiet(rumor, secret, c.pubkey), authRef.current ?? undefined).catch(() => false);
        if (ok) save(k('ai.allowSent'), { ...load<Record<string, { sig: string; at: number }>>(k('ai.allowSent'), {}), [c.pubkey]: { sig, at: now } });
      })();
    }
  }, [secret, me, contacts, blocked, aiPermissions, aiStoppedState]);

  const putAiGroups = useCallback((update: (prev: AiGroups) => AiGroups) => {
    setAiGroups((prev) => {
      const next = update(prev);
      if (next === prev) return prev;
      aiGroupsRef.current = next;
      save(k('ai.groups'), next);
      return next;
    });
  }, []);

  /** An invitation or an answer: to every member, to the AI (so it knows when it is in), and to my other devices. */
  const sendAiGroup = useCallback(
    async (chat: string, data: Record<string, unknown>) => {
      if (!secret || !me || !pool.current) throw new Error('not open');
      // A Tegami group (g-<gid>): the people in it now (see aiMembersOf).
      const room = aiMembersOf(chat);
      if (!room) throw new Error('not in this group');
      const everyone = everyoneIn(room, me).split(',');
      const ai = String(data.ai);
      const content = JSON.stringify({ ...data, members: everyone });
      const at = Math.floor(Date.now() / 1000);
      const rumor = nip59.createRumor({ kind: AI_GROUP_KIND, content, tags: [...room.split(','), ai].map((x) => ['p', x]), created_at: at }, secret);
      const parsed = parseAiGroup(content);
      if (parsed) {
        // Applied here at once (a "no" stops my copies to the AI before anything is sent).
        const next = applyAiGroup(aiGroupsRef.current, parsed, me, at);
        aiGroupsRef.current = next;
        putAiGroups(() => next);
      }
      const wraps = [...room.split(','), ai, me].map((to) => wrapQuiet(rumor, secret, to));
      await Promise.any(wraps.map((w) => publishOne(pool.current!, RELAYS, w, authRef.current ?? undefined)));
    },
    [secret, me, putAiGroups, aiMembersOf],
  );

  const inviteAiToGroup = useCallback(
    async (room: string, ai: string) => {
      const c = contactsRef.current.find((x) => x.pubkey === ai && isMyAi(x));
      // A group, or a 1:1 chat with a friend who is a person (philosophy #94).
      if (!c || (!isGroup(room) && !isPersonFriend(room)) || !myAiMayRead(getAiPermissions(), c)) throw new AiNotAllowedError('not my AI');
      // AI in a group is a later stage (lib/ai-permissions.ts AI_STAGE): refused and logged.
      if (!aiStageAllows('group')) {
        logAiStop({ ai, model: c.model, action: 'read', friend: isGroup(room) ? undefined : room }, 'stage');
        throw new AiNotAllowedError('not at this stage');
      }
      await sendAiGroup(room, { t: 'invite', ai, name: displayName(c), ...(c.model ? { model: c.model } : {}) });
    },
    [sendAiGroup, isPersonFriend],
  );

  const answerAiInGroup = useCallback(
    (room: string, ai: string, yes: boolean) => sendAiGroup(room, { t: 'answer', ai, yes }),
    [sendAiGroup],
  );

  // What arrives from AIs and from group members about AIs. An ask is handled once and only
  // while fresh, so the relay handing it out again cannot send a message twice.
  aiRumorRef.current = (rumor) => {
    if (!me) return;
    if (rumor.kind === AI_GROUP_KIND) {
      const r = parseAiGroup(rumor.content);
      if (!r || !r.members.includes(me)) return;
      putAiGroups((prev) => applyAiGroup(prev, r, rumor.pubkey, rumor.created_at));
      return;
    }
    // Only my own AI (the mark, never the model name it gives: NIP-46 says the same of names).
    const ai = contactsRef.current.find((c) => c.pubkey === rumor.pubkey && isMyAi(c));
    if (ai && rumor.kind === AI_HOLD_ASK_KIND) {
      // A reply my AI may not send itself: it waits for me for a day (lib/ai-hold.ts).
      if (!freshHold(rumor.created_at) || handledAsk(rumor.id)) return;
      markHandled(rumor.id);
      const r = withoutSent(
        receiveHold(aiHoldsRef.current, ai, rumor, { stopped: load<boolean>(k('ai.stopped'), false) }),
        // Already sent from another of my devices (its copy came first).
        (h) => messagesRef.current.some((m) => m.from === me && m.peer === h.to && m.text === h.text && m.at === h.askAt),
      );
      if (r.holds !== aiHoldsRef.current) putHolds(r.holds);
      if (r.id && r.result) tellHold(ai.pubkey, r.id, r.result);
      return;
    }
    if (!ai || !freshAsk(rumor.created_at) || handledAsk(rumor.id)) return;
    // Not marked as handled while it waits: closing the app before then must not lose it.
    if (rumor.kind === AI_SEND_ASK_KIND && holdAsksRef.current) return void heldAsksRef.current.push(rumor);
    if (rumor.kind !== AI_SEND_ASK_KIND && rumor.kind !== AI_CONTACTS_ASK_KIND && rumor.kind !== AI_PEER_ASK_KIND) return;
    markHandled(rumor.id);
    if (rumor.kind === AI_SEND_ASK_KIND) void handleSendAsk(rumor, ai);
    else if (rumor.kind === AI_CONTACTS_ASK_KIND) void handleContactsAsk(rumor, ai);
    else void handlePeerAsk(rumor, ai);
  };

  const recordCall = useCallback(
    (peer: string, from: string, record: CallRecord, id: string) => {
      addMessage({ id: `call:${id}`, from, peer, text: callText(record), at: Math.floor(Date.now() / 1000), call: record });
    },
    [addMessage],
  );

  // Opening the app with notifications on: register this device again (keys, new address).
  useEffect(() => {
    if (!secret) return;
    void refreshPush(secret);
    return watchPushToken(secret);
  }, [secret]);

  const setNotifications = useCallback(
    async (on: boolean) => {
      if (!secret) throw new Error('not open');
      return on ? enablePush(secret) : disablePush(secret);
    },
    [secret],
  );

  // ---------- my own devices in step (lib/own-sync.ts) ----------
  const aiPermissionsRef = useRef(aiPermissions);
  aiPermissionsRef.current = aiPermissions;
  const listsNow = useCallback(
    (): AccountLists => ({
      contacts: contactsRef.current,
      groups: groupsRef.current,
      blocked: blockedRef.current,
      ai: aiPermissionsRef.current,
      noai: myNoAiRef.current,
      stopped: load<boolean>(k('ai.stopped'), false) === true,
      noaiChats: chatReadTable(),
      aiMark: getAiMark(),
    }),
    [],
  );
  const syncTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  /** Sends my ledger to my own key, unless the same ledger went out less than 20 days ago. */
  const sendSync = useCallback(async () => {
    if (!secret || !me || !pool.current || !ledgerRef.current) return;
    const parts = syncParts(ledgerRef.current);
    const hash = parts.join('\n');
    const sent = load<{ hash: string; time: number } | null>(k('syncSent'), null);
    const now = Math.floor(Date.now() / 1000);
    if (sent?.hash === hash && now - sent.time < SYNC_RESEND_SECONDS) return;
    for (const content of parts) {
      const rumor = nip59.createRumor({ kind: ACCOUNT_SYNC_KIND, content, tags: [['p', me]], created_at: now }, secret);
      if (!(await publishOne(pool.current, RELAYS, wrapQuiet(rumor, secret, me), authRef.current ?? undefined))) return;
    }
    save(k('syncSent'), { hash, time: now });
  }, [secret, me]);
  const sendSyncRef = useRef(sendSync);
  sendSyncRef.current = sendSync;
  /** Sends a moment later, so several changes (or several envelopes merged at the start) go out once. */
  const scheduleSync = useCallback(() => {
    clearTimeout(syncTimer.current);
    syncTimer.current = setTimeout(() => void sendSyncRef.current().catch(() => {}), 1500);
  }, []);
  useEffect(() => () => clearTimeout(syncTimer.current), []);

  /** Writes a change made on this device in one section into the ledger. */
  const stampSection = useCallback(
    (section: Section, lists: AccountLists) => {
      if (!loaded || !secret) return;
      const r = stamp(ledgerRef.current, section, lists, Date.now());
      // A stop or a resume made here is not written down as earlier than what the AIs were told
      // (nextStopAt may be ahead of this clock): my other devices count the next one from this.
      const stopped = r.ledger['p:stopped'];
      const said = load<number>(k('ai.stoppedAt'), 0) * 1000;
      if (stopped && stopped !== ledgerRef.current?.['p:stopped'] && stopped.at < said) r.ledger['p:stopped'] = { ...stopped, at: said };
      if (r.changed) {
        ledgerRef.current = r.ledger;
        save(k('sync'), r.ledger);
      }
      scheduleSync();
    },
    [loaded, secret, scheduleSync],
  );
  // One effect per section: a render that already has the other device's AI switches but not
  // yet its friends must not write the old friends back as a change made here.
  useEffect(() => stampSection('c', { ...listsNow(), contacts }), [contacts, stampSection, listsNow]);
  useEffect(() => stampSection('g', { ...listsNow(), groups }), [groups, stampSection, listsNow]);
  useEffect(() => stampSection('b', { ...listsNow(), blocked }), [blocked, stampSection, listsNow]);
  useEffect(() => stampSection('a', { ...listsNow(), ai: aiPermissions }), [aiPermissions, stampSection, listsNow]);
  useEffect(() => stampSection('m', { ...listsNow(), aiMark }), [aiMark, stampSection, listsNow]);
  useEffect(() => stampSection('p', { ...listsNow(), noai: myNoAiState, stopped: aiStoppedState }), [myNoAiState, aiStoppedState, stampSection, listsNow]);
  // A chat's own answer to 「相手のAIに読ませない」 changed on this device (a screen wrote it).
  useEffect(() => onChatReadChanged(() => stampSection('p', listsNow())), [stampSection, listsNow]);
  // Once per device: chats that exist now keep what they had (lib/ai-chat-defaults.ts).
  useEffect(() => {
    if (!loaded || !secret) return;
    migrateChatDefaults(
      [...contactsRef.current.filter((c) => !c.model).map((c) => c.pubkey), ...groupsRef.current.map((g) => g.id)],
      myNoAiRef.current,
    );
  }, [loaded, secret]);

  /**
   * Writes my current recovery code (or its removal) into the ledger, so my other devices keep the same code and
   * any of them can delete the backup. Only the device that makes or turns off a code calls this (and the
   * start-up check below, when the ledger has no code at all): the 'r' mark is written first so the entry gets
   * the real time, not the baseline.
   */
  const stampCode = useCallback(
    (code: string | undefined, onlyIfMissing = false) => {
      if (!loaded || !secret) return;
      const cur = ledgerRef.current;
      if (onlyIfMissing && cur?.['r:code']?.v !== undefined) return;
      const base: Ledger = { ...(cur ?? {}) };
      if (!base['#r']) base['#r'] = { at: 0, local: true };
      const r = stamp(base, 'r', { ...listsNow(), ...(code ? { code } : {}) }, Date.now());
      ledgerRef.current = r.ledger;
      save(k('sync'), r.ledger);
      scheduleSync();
    },
    [loaded, secret, scheduleSync, listsNow],
  );
  const stampCodeRef = useRef(stampCode);
  stampCodeRef.current = stampCode;
  // The code a recovery code from my other device brings (see adoptCode below).
  const adoptCodeRef = useRef<(code: string | undefined) => void>(() => {});

  applySyncRef.current = (remote: Ledger) => {
    if (!loaded || !secret) return;
    const current = listsNow();
    // What is here first goes into the ledger, so nothing here is lost by the merge.
    const { ledger, changed } = merge(stampAll(ledgerRef.current, current, Date.now()), remote);
    ledgerRef.current = ledger;
    save(k('sync'), ledger);
    if (changed.size) {
      const next = materialize(ledger, current);
      if (changed.has('c')) {
        // A friend added on my other device: this device may already hold their card as a stranger's.
        let cards = strangerCardsRef.current;
        next.contacts = next.contacts.map((c) => {
          if (current.contacts.some((o) => o.pubkey === c.pubkey)) return c;
          const card: StrangerCard = cards[c.pubkey] ?? {};
          // A move accepted there: a mark against AIs holds for the new key too, as in acceptMove.
          const off = card.noai || Object.entries(movesRef.current).some(([old, mv]) => mv.to === c.pubkey && (current.contacts.some((o) => o.pubkey === old && o.noai) || cards[old]?.noai));
          cards = withStrangerCard(cards, c.pubkey, {});
          return { ...c, ...(card.name ? { profileName: card.name } : {}), ...(card.avatar ? { avatar: card.avatar } : {}), ...(off ? { noai: true as const } : {}), ...(card.at ? { cardAt: card.at } : {}), ...(card.clock ? { clock: card.clock } : {}) };
        });
        // Removed on my other device: only their mark against AIs stays, as when removed here.
        for (const c of current.contacts) {
          if (next.contacts.some((n) => n.pubkey === c.pubkey)) continue;
          if (c.noai) cards = withStrangerCard(cards, c.pubkey, markOnly(c.cardAt, c.clock));
          if (c.avatar?.sha256) void forgetFile(`avatar:${c.avatar.sha256}`);
        }
        keepStrangerCards(cards);
        contactsRef.current = next.contacts;
        save(k('contacts'), next.contacts);
        setContacts(next.contacts);
      }
      if (changed.has('g')) {
        groupsRef.current = next.groups;
        save(k('groups'), next.groups);
        setGroups(next.groups);
      }
      if (changed.has('b')) {
        blockedRef.current = next.blocked;
        save(k('blocked'), next.blocked);
        setBlocked(next.blocked);
      }
      if (changed.has('a')) replaceAiPermissions(next.ai);
      if (changed.has('m')) replaceAiMark(next.aiMark);
      // My other device let AIs do more (a switch, a limit, or a new "my AI"): one line on the
      // list until I open the AI screen (懸念の6番).
      const newMine = next.contacts.some((c) => isMyAi(c) && !current.contacts.some((o) => o.pubkey === c.pubkey && isMyAi(o)));
      if ((changed.has('a') && aiWidened(current.ai, next.ai)) || (changed.has('c') && newMine)) {
        save(k('ai.widened'), Math.floor(Date.now() / 1000));
        setAiWidenedAt(Math.floor(Date.now() / 1000));
      }
      if (changed.has('p')) {
        takeMyNoAiRef.current(next.noai === true);
        // My other device stopped (or resumed) my AIs: this device follows; that device told the AIs itself.
        const stoppedNow = next.stopped === true;
        if (stoppedNow !== (load<boolean>(k('ai.stopped'), false) === true)) {
          save(k('ai.stopped'), stoppedNow);
          save(k('ai.stoppedAt'), Math.floor((ledger['p:stopped']?.at ?? Date.now()) / 1000));
          setAiStoppedState(stoppedNow);
        }
        replaceChatReadTable(next.noaiChats ?? {});
      }
      if (changed.has('r')) {
        const code = ledger['r:code']?.v;
        adoptCodeRef.current(typeof code === 'string' ? code : undefined);
      }
    }
    scheduleSync();
  };

  // Every message of the old device, after moving here with a link (lib/history.ts).
  useEffect(() => {
    if (!secret || !me) return;
    const refs = load<FileRef[]>(k('historyPending'), []);
    if (!refs.length) return;
    let alive = true;
    void (async () => {
      const h = await downloadHistory(refs);      if (!alive) return;
      remove(k('historyPending'));
      for (const [room, at] of Object.entries(h.cleared)) clearedRef.current[room] = Math.max(clearedRef.current[room] ?? 0, at);
      const deleted = joinDeleted(deletedRef.current, [h.deleted], MAX_DELETED_IDS);
      deletedRef.current = new Set(deleted);
      const erasedStored = saveErased();
      const gone = (m: Message) => deletedRef.current.has(m.id) || m.at <= (clearedRef.current[m.peer] ?? 0);
      setMessages((prev) => {
        const have = new Set(prev.map((m) => m.id));
        const next = [...prev.filter((m) => m.pending || !gone(m)), ...h.messages.filter((m) => !have.has(m.id) && !gone(m))].sort((a, b) => a.at - b.at);
        messagesRef.current = next;
        save(k('messages'), next);
        return next;
      });
      void erasedStored.then(() => tellChanged());
    })();
    return () => {
      alive = false;
    };
  }, [secret, me]);

  // ---------- recovery code ----------
  // Every relay call for recovery runs one after another, so turning it off cannot be
  // overtaken by a refresh that is still uploading.
  const recoveryQueue = useRef<Promise<unknown>>(Promise.resolve());
  const enqueue = useCallback(<T,>(job: () => Promise<T>): Promise<T> => {
    const run = recoveryQueue.current.then(job, job);
    recoveryQueue.current = run.catch(() => undefined);
    return run;
  }, []);
  const lastUploaded = useRef('');
  const [recoveryRetry, setRecoveryRetry] = useState(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Refreshes that failed in a row, counted across app starts. After RECOVERY_FAILURES_SHOWN
  // the settings screen says the backup is out of date; the next success clears it.
  const [recoveryFailures, setRecoveryFailures] = useState(() => load<number>(k('recovery.failures'), 0));
  const refreshed = useCallback((ok: boolean) => {
    setRecoveryFailures((n) => {
      const next = ok ? 0 : n + 1;
      if (next !== n) save(k('recovery.failures'), next);
      return next;
    });
  }, []);
  const currentBundle = useCallback(
    (sk: Uint8Array): Bundle => ({
      v: 1,
      secretHex: bytesToHex(sk),
      myName,
      contacts,
      groups,
      blocked,
      ai: aiPermissions,
      ...(chatDefaultsDone() ? { chatDefaults: true as const } : {}),
      stamps,
      sync: ledgerForBundle(ledgerRef.current),
    }),
    [myName, contacts, groups, blocked, aiPermissions, stamps],
  );

  const currentBundleRef = useRef(currentBundle);
  currentBundleRef.current = currentBundle;

  /** Uploads a backup that is still pending (the create path), then its wrapped code, then forgets the old codes' backups. */
  const finishPending = useCallback(
    async (sk: Uint8Array, rec: LocalRecovery) => {
      const bundle = currentBundleRef.current(sk);
      await putBackup(rec.keys, bundle, false, sk);
      if (rec.wrap) await putWrap(rec.keys, rec.wrap.id, rec.wrap.body);
      const left: BackupRef[] = [];
      for (const ref of rec.stale) await deleteBackup(ref).catch(() => left.push(ref));
      await saveLocal(sk, { keys: rec.keys, stale: left }, scope);
      lastUploaded.current = JSON.stringify(bundle);
      refreshed(true);
      // Changes made while it was pending go up with the next refresh.
      setRecoveryRetry((n) => n + 1);
    },
    [refreshed],
  );

  // A new account's first backup, or a code that came from my other device: uploaded as soon as the relay knows
  // this account (registration), and tried again until it works. The refresh below leaves a pending record alone.
  const pendingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (!secret || !recoveryOn || registration !== 'ok') return;
    let alive = true;
    const run = () => {
      clearTimeout(pendingTimer.current);
      void enqueue(async () => {
        const rec = await loadLocal(secret, scope);
        if (rec?.pending) await finishPending(secret, rec);
      }).catch(() => {
        if (alive) pendingTimer.current = setTimeout(run, 60_000);
      });
    };
    run();
    const online = () => run();
    globalThis.addEventListener?.('online', online);
    return () => {
      alive = false;
      clearTimeout(pendingTimer.current);
      globalThis.removeEventListener?.('online', online);
    };
  }, [secret, recoveryOn, registration, enqueue, finishPending, recoveryRetry]);

  // My code from my other device (or no code: turned off there): this device keeps the same code from now on.
  // The old code's backup was deleted by the device that made the new one; it is also listed as old here, and
  // deleting a backup that is already gone does no harm.
  const adoptCode = useCallback(
    async (code: string | undefined) => {
      if (!secret) return;
      await enqueue(async () => {
        const rec = await loadLocal(secret, scope);
        if (!code) {
          if (rec) {
            clearLocal(scope);
            lastUploaded.current = '';
            setRecoveryOn(false);
          }
          return;
        }
        if (rec?.keys.code === code) return;
        const keys = await deriveKeys(code);
        const stale = [...(rec?.stale ?? []), ...(rec ? [{ id: rec.keys.id, signer: rec.keys.signer }] : [])];
        await saveLocal(secret, { keys, stale, pending: true }, scope);
        lastUploaded.current = '';
        setRecoveryOn(true);
        setRecoveryRetry((n) => n + 1);
      }).catch(() => {});
    },
    [secret, enqueue],
  );
  adoptCodeRef.current = (code) => void adoptCode(code);

  // This device's code is in the ledger (a code made before the ledger carried it, or restored from a backup).
  useEffect(() => {
    if (!secret || !loaded || !recoveryOn) return;
    void loadLocal(secret, scope)
      .then((rec) => {
        if (rec?.keys.code) stampCodeRef.current(rec.keys.code, true);
      })
      .catch(() => {});
  }, [secret, loaded, recoveryOn]);

  // The code screen of a new account stays until the person says it is kept, also across a reload.
  useEffect(() => {
    if (!secret || !loaded || !load<boolean>(k('codeUnsaved'), false)) return;
    void loadLocal(secret, scope)
      .then((rec) => {
        if (rec?.keys.code) setNewCode(formatCode(rec.keys.code));
        else remove(k('codeUnsaved'));
      })
      .catch(() => {});
  }, [secret, loaded]);
  const dismissNewCode = useCallback(() => {
    remove(k('codeUnsaved'));
    setNewCode(null);
  }, []);

  /**
   * Asks for this device's passkey for the second PRF output (the wrapped code). Null when this device has no passkey
   * vault, the passkey does not give it, or the person cancels: the code is then made without a wrapped copy.
   */
  const passkeyWrapSlot = useCallback(async () => {
    if (!vault || !passkeysAvailable()) return null;
    try {
      const c = await evaluateBoth(vault.credentialId);
      learnHandle(c);
      return c.prf2 ? await slotFor(c.prf2) : null;
    } catch {
      return null;
    }
  }, [vault, learnHandle]);

  const makeRecoveryCode = useCallback(async () => {
    if (!secret) throw new Error('not open');
    const code = makeCode();
    const keys = await deriveKeys(code);
    const slot = await passkeyWrapSlot();
    const wrapBody = slot ? await wrapCode(code, slot) : null;
    scope.check();
    const bundle = currentBundle(secret);
    await enqueue(async () => {
      const old = await loadLocal(secret, scope);
      await putBackup(keys, bundle, false, secret);
      lastUploaded.current = JSON.stringify(bundle);
      const stale = [...(old?.stale ?? []), ...(old ? [old.keys] : [])].map(({ id, signer }) => ({ id, signer }));
      // The wrapped code of this passkey. When it cannot be put, the code still works typed in.
      let wrapDone = true;
      if (slot && wrapBody) await putWrap(keys, slot.slotId, wrapBody).catch(() => (wrapDone = false));
      await saveLocal(secret, { keys, stale, ...(slot && wrapBody && !wrapDone ? { pending: true, wrap: { id: slot.slotId, body: wrapBody } } : {}) }, scope);
      setRecoveryOn(true);
      refreshed(true);
      stampCodeRef.current(keys.code ?? code, false);
      // The old code stops working. If the relay cannot be reached now, the next refresh tries again.
      const left: BackupRef[] = [];
      for (const ref of stale) await deleteBackup(ref).catch(() => left.push(ref));
      if (left.length !== stale.length && !(slot && wrapBody && !wrapDone)) await saveLocal(secret, { keys, stale: left }, scope);
    });
    return formatCode(keys.code ?? code);
  }, [secret, currentBundle, enqueue, refreshed, passkeyWrapSlot]);

  const exportEncryptedKey = useCallback(
    async (password: string, again: string) => {
      if (!secret) throw new Error('not open');
      return sealKey({ secret, password, again, verify: () => verifyOwner(vault, secret) });
    },
    [secret, vault],
  );

  const turnOffRecovery = useCallback(async () => {
    if (!secret) throw new Error('not open');
    await enqueue(async () => {
      const rec = await loadLocal(secret, scope);
      if (rec) for (const ref of [rec.keys, ...rec.stale]) await deleteBackup(ref);
      clearLocal(scope);
      remove(k('codeUnsaved'));
      setNewCode(null);
      refreshed(true);
      lastUploaded.current = '';
      setRecoveryOn(false);
      // Tell my other devices (a tombstone on the code), so none of them brings the backup back.
      stampCodeRef.current(undefined);
    });
  }, [secret, enqueue, refreshed]);

  // Keep the backup up to date when my name, contacts, groups, blocks or AI settings change (after a pause).
  useEffect(() => {
    if (!secret || !recoveryOn) return;
    const bundle = currentBundle(secret);
    const json = JSON.stringify(bundle);
    // Back to what the relay already has: the backup is up to date again.
    if (json === lastUploaded.current) return refreshed(true);
    const t = setTimeout(() => {
      void enqueue(async () => {
        const rec = await loadLocal(secret, scope);
        if (!rec) return; // turned off meanwhile
        // Not uploaded yet: the pending upload above does it (a refresh would meet a backup that is not there and 412).
        if (rec.pending) return;
        try {
          await putBackup(rec.keys, bundle, true);
        } catch (e) {
          if (!(e instanceof BackupGoneError)) throw e;
          // Turned off, or a new code was made, on another device.
          clearLocal(scope);
          setRecoveryOn(false);
          refreshed(true);
          return;
        }
        lastUploaded.current = json;
        refreshed(true);
        if (rec.stale.length) {
          const left: BackupRef[] = [];
          for (const ref of rec.stale) await deleteBackup(ref).catch(() => left.push(ref));
          await saveLocal(secret, { keys: rec.keys, stale: left }, scope);
        }
      }).catch((e) => {
        // Offline or the relay refused (503 "not now", 507): try again in a minute, or when the relay said (Retry-After), and at the next change or start.
        refreshed(false);
        clearTimeout(retryTimer.current);
        const wait = e instanceof RecoveryError && e.retryAfterMs ? Math.max(60_000, e.retryAfterMs) : 60_000;
        retryTimer.current = setTimeout(() => setRecoveryRetry((n) => n + 1), wait);
      });
    }, 1500);
    return () => clearTimeout(t);
  }, [secret, recoveryOn, currentBundle, enqueue, refreshed, recoveryRetry]);
  useEffect(() => () => clearTimeout(retryTimer.current), []);

  // ---------- logging out ----------
  // Only the safety that keeps data from being lost: a backup that never went up cannot bring anyone back.
  const prepareLogout = useCallback(async (): Promise<'ok' | 'pending'> => {
    if (!secret || !me) return 'ok';
    const rec = await loadLocal(secret, scope);
    if (rec?.pending) {
      const done = await enqueue(() => finishPending(secret, rec)).then(
        () => true,
        () => false,
      );
      if (!done) return 'pending';
    }
    return 'ok';
  }, [secret, me, enqueue, finishPending]);

  const codeForLogout = useCallback(async () => {
    if (!secret) throw new Error('not open');
    const rec = await loadLocal(secret, scope);
    const code = rec?.keys.code;
    if (!rec || !code || rec.pending) return makeRecoveryCode();
    // This device's code: it must still open a backup, or the code on paper would be dead.
    try {
      await restoreFromCode(code);
    } catch (e) {
      if (!(e instanceof RecoveryError) || e.message !== 'not found') throw e;
      const bundle = currentBundle(secret);
      await enqueue(() => putBackup(rec.keys, bundle, false, secret));
      lastUploaded.current = JSON.stringify(bundle);
    }
    return formatCode(code);
  }, [secret, makeRecoveryCode, enqueue, currentBundle]);

  // ---------- removing and deleting the account ----------
  const removeFromDevice = useCallback(
    async (id?: string) => {
      const target = id ?? scope.id;
      // After a switch the push address is left alone: the calls below work on the open account.
      if (!scope.alive()) {
        await removeAccountHere(target);
        return;
      }
      if (target === scope.id) {
        // Tell the relay to stop notifying this device for this account (best effort: the
        // relay also forgets addresses the push service reports as gone).
        if (secret && load<string | null>(k('push'), null)) await disablePush(secret).catch(() => undefined);
      } else if (load<unknown>(keyFor(target, 'push'), null)) {
        // Another account's key is not open here: replace this browser's push address instead
        // (the iPhone removes that account's saved pair from the relay).
        await replaceSubscription(secret, target).catch(() => undefined);
      }
      await removeAccountHere(target);
    },
    [secret],
  );

  const deleteAccount = useCallback(async () => {
    if (!secret) throw new Error('not open');
    // The backup is signed with a key from the recovery code, not the account's: delete it first.
    if (recoveryOnHere(scope)) await turnOffRecovery();
    // The passkey that opens this account (none when a device key guards it): read before anything waits, and
    // before the device forgets the vault.
    const passkey = load<Vault | null>(k('vault'), null)?.credentialId;
    const res = await signedFetch('DELETE', '/account', JSON.stringify({ delete: 'account' }), secret);
    const out = res.ok ? ((await res.json().catch(() => ({}))) as { deleted?: boolean }) : {};
    if (!out.deleted) throw new Error(`relay said ${res.status}`);
    await removeFromDevice(scope.id);
    // Only here, not in "remove from this device": that passkey may still open the same account on another device.
    await forgetPasskey(passkey);
  }, [secret, turnOffRecovery, removeFromDevice]);

  // ---------- moving to a new key (lib/move.ts) ----------
  /** Part one, in the open (old) account: the new key and what goes into the new account. Nothing is removed here. */
  const startMove = useCallback(async () => {
    if (!secret || !me) throw new Error('not open');
    const unsent = () => starting.current > 0 || outbox.current.length > 0 || messagesRef.current.some((m) => m.pending);
    if (unsent()) throw new UnsentError();
    // What is already waiting at the relay goes into the history; without it the move does not start.
    await whileMoving(inboxRead.current(), () => inboxMovedAt.current, INBOX_MS, INBOX_MOST_MS);
    scope.check();
    const sk = generateSecretKey();
    const newPub = getPublicKey(sk);
    const fresh = await keepStampsRef.current();
    scope.check(); // setPendingMove and addAccount below act on the account that is open now
    // No await from here to addAccount: what is taken below is all there is.
    if (unsent()) throw new UnsentError();
    const { 'r:code': _code, ...sync } = ledgerForBundle(ledgerRef.current) ?? {};
    const bundle: Bundle = {
      v: 1,
      secretHex: bytesToHex(sk),
      myName,
      contacts: contactsRef.current,
      groups: groupsRef.current,
      blocked: blockedRef.current,
      ai: aiPermissions,
      ...(chatDefaultsDone() ? { chatDefaults: true as const } : {}),
      stamps: fresh,
      ...(ledgerRef.current ? { sync } : {}),
    };
    const newId = newAccountId();
    setPendingMove({
      oldSecret: secret,
      oldId: scope.id,
      newId,
      bundle,
      newPub,
      friends: contactsRef.current.filter((c) => isPerson(c)).map((c) => c.pubkey),
      history: movedHistory({ messages: messagesRef.current, cleared: clearedRef.current, deleted: [...deletedRef.current] }, me, newPub),
      opened: load<Opened>(k('opened'), {}),
      aiGroups: aiGroupsRef.current,
    });
    addAccount(newId, { here: true });
  }, [secret, me, myName, aiPermissions]);

  // Part two, once the new account is open here (lib/move.ts runMove).
  const [moveUnfinished, setMoveUnfinished] = useState<null | 'failed' | 'running'>(null);
  const registrationRef = useRef(registration);
  registrationRef.current = registration;
  const continueMove = useCallback(async () => {
    const job = getPendingMove(scope.id);
    if (!job || !secret || !me || job.newPub !== me) return;
    setMoveUnfinished(job.failed ? 'running' : null);
    // A run begun before a switch away and back may still be ending.
    while (job.running) await job.running;
    if (getPendingMove(scope.id) !== job || !scope.alive()) return;
    const onauth = async (t: EventTemplate) => finalizeEvent(t, job.oldSecret);
    const p = new SimplePool({ enableReconnect: false });
    p.automaticallyAuth = () => onauth;
    const stored = async <T,>(name: string, none: T): Promise<T> => {
      const raw = await readStored(k(name));
      return raw ? (JSON.parse(raw) as T) : none;
    };
    const old = { ...scope, k: (name: string) => keyFor(job.oldId, name) };
    // For collect, over its rounds: the envelopes already opened, and among them what is not taken yet.
    const seen = new Set<string>();
    const held = new Map<string, { rumor: Rumor; open: boolean }>();
    /** The messages the last collect brought: the only ones whose files are still to copy. */
    let brought: Message[] | null = null;
    /** The envelopes waiting at the relay the old account is deleted from, as of the last collect. */
    let mailbox: string[] = [];
    const steps: MoveSteps = {
      copy: async () => {
        for (const [room, at] of Object.entries(job.history.cleared)) clearedRef.current[room] = Math.max(clearedRef.current[room] ?? 0, at);
        save(k('cleared'), clearedRef.current);
        const deleted = [...new Set([...job.history.deleted, ...deletedRef.current])].slice(-MAX_DELETED_IDS);
        deletedRef.current = new Set(deleted);
        save(k('deleted'), deleted);
        await new Promise<void>((done, fail) => {
          const late = setTimeout(() => fail(new Error('not written')), 10_000);
          setMessages((prev) => {
            const next = mergeMoved(prev, job.history, { deleted: deletedRef.current, cleared: clearedRef.current });
            messagesRef.current = next;
            save(k('messages'), next);
            clearTimeout(late);
            done();
            return next;
          });
        });
      },
      verify: async () => {
        const back = { messages: await stored<Message[]>('messages', []), cleared: await stored<Record<string, number>>('cleared', {}), deleted: await stored<string[]>('deleted', []) };
        scope.check();
        if (missingMoved(job.history, back).length) throw new Error('history not stored');
      },
      files: async () => {
        const ids = new Set<string>();
        for (const m of brought ?? job.history.messages) {
          if (!m.file) continue;
          ids.add(m.id);
          if (m.stamp) ids.add(`stamp:${m.file.sha256}`);
        }
        if (!brought) {
          for (const st of job.bundle.stamps ?? []) ids.add(`stamp:${st.sha256}`);
          for (const x of [...job.bundle.contacts, ...job.bundle.groups]) if (x.avatar?.sha256) ids.add(`avatar:${x.avatar.sha256}`);
        }
        for (const id of ids) {
          scope.check();
          await copyKept(id, { account: job.oldId, secret: job.oldSecret }, scope.id);
        }
      },
      ready: async () => {
        // The new key must be registered before it can upload, and before the old account goes. While the
        // registration screen is up this waits for the person.
        for (let checking = 0; registrationRef.current !== 'ok'; ) {
          scope.check();
          const state = registrationRef.current;
          if (state === 'blocked' || state === 'deleted' || (state === 'checking' && ++checking > 60)) throw new Error('not registered');
          await new Promise((res) => setTimeout(res, 500));
        }
      },
      stamps: async () => {
        // Deleting the old account removes the stamp files it uploaded: mine are uploaded again as the new key's.
        for (const st of [...stampsRef.current]) {
          scope.check();
          let bytes: Uint8Array<ArrayBuffer>;
          try {
            const blob = (await keptFile(`stamp:${st.sha256}`)) ?? (await openFile(`stamp:${st.sha256}`, st));
            bytes = new Uint8Array(await blob.arrayBuffer());
          } catch (e) {
            if ((e as Error)?.message === 'gone') continue; // already gone everywhere: nothing to save
            throw e;
          }
          const kept: Stamp = await uploadStamp(bytes, st.type, secret, st.dim);
          scope.check();
          if (kept.sha256 === st.sha256) continue;
          await keepSent(`stamp:${kept.sha256}`, bytes, kept.type);
          scope.check();
          commitStamps(stampsRef.current.map((x) => (x.sha256 === st.sha256 ? kept : x)));
        }
      },
      collect: async () => {
        const oldPub = getPublicKey(job.oldSecret);
        const boxes = await Promise.all(RELAYS.map((url: string) => readMailbox(url, job.oldSecret)));
        const wraps = boxes.flat();
        mailbox = boxes[0].map((w: { id: string }) => w.id);
        const opened = new Map(Object.entries(job.opened ?? {}));
        const copied = shortIds(job.history.messages);
        const have = new Set(job.history.messages.map((m) => m.id));
        let n = 0;
        for (const wrap of wraps) {
          if (seen.has(wrap.id)) continue;
          // A full mailbox takes a while: let the screen answer in between.
          if (++n % 20 === 0) await new Promise((res) => setTimeout(res, 0));
          scope.check();
          seen.add(wrap.id);
          if (alreadyOpened(opened, wrap.id, copied) || !verifyEvent(wrap)) continue;
          try {
            const rumor = unwrapEnvelope(wrap, job.oldSecret);
            if (rumor && readFromOldMailbox(rumor.kind)) held.set(wrap.id, { rumor, open: (wrap as { tegami_open?: number }).tegami_open === 1 });
          } catch {
            // Not for this key or malformed.
          }
        }
        // Judged as the old key, the one these were written to: the contacts, groups and blocked people are
        // the ones the new account was given. What it keeps names the new key.
        const reader = (): Reader => ({
          me: oldPub,
          contacts: contactsRef.current,
          groups: groupsRef.current.map((g) => rekeyed(g, job.newPub, oldPub)),
          blocked: blockedRef.current,
          cleared: clearedRef.current,
          deleted: deletedRef.current,
          aiGroups: job.aiGroups ?? {},
        });
        const found: Message[] = [];
        let changes = 0;
        let regrouped = false;
        const nameOf = (pubkey: string) => (pubkey === oldPub || pubkey === job.newPub ? myNameRef.current || '自分' : personName(pubkey, contactsRef.current));
        // Group states first, oldest first, as on arrival: the messages below may belong to these groups.
        readMovedStates(held, {
          reader,
          accept: acceptEnvelope,
          validAvatar: validFileRef,
          nameOf,
          drop: (g, at, leftAt) => {
            // Cleared only up to when I left: I may have been added again since.
            dropGroup(g, at, leftAt);
            regrouped = true;
            changes++;
          },
          keep: (g) => {
            regrouped = true;
            putGroup(g);
          },
          line: (message, group) => {
            changes++;
            if (group.avatar) void openFile(`avatar:${group.avatar.sha256}`, group.avatar).catch(() => {});
            if (!have.has(message.id) && !deletedRef.current.has(message.id)) {
              have.add(message.id);
              found.push(message);
            }
          },
        });
        const to = reader();
        for (const [wrapId, { rumor, open }] of held) {
          if (rumor.kind === GROUP_KIND) continue;
          try {
            // A friend moved to a new key meanwhile: checked and kept as on arrival.
            if (rumor.kind === MOVE_KIND) {
              if (!acceptEnvelope(rumor, open, to)) continue;
              held.delete(wrapId);
              const before = movesRef.current;
              moveRumorRef.current(rumor);
              if (movesRef.current !== before) changes++;
              continue;
            }
            if (have.has(rumor.id)) {
              held.delete(wrapId);
              continue;
            }
            // One that does not count now stays: a group state read later may let it in.
            const read = acceptEnvelope(rumor, open, to) ? chatMessage(rumor, to) : null;
            if (!read || 'waitFor' in read) continue;
            held.delete(wrapId);
            have.add(rumor.id);
            found.push(read.message);
            const { peer } = read.message;
            if (isGroup(peer) && !gidOf(peer)) {
              const subject = rumor.tags.find((t) => t[0] === 'subject')?.[1]?.slice(0, 60);
              rememberGroup(peer, subject, rumor.pubkey === oldPub ? job.newPub : rumor.pubkey);
            }
          } catch {
            // Malformed.
          }
        }
        brought = movedHistory({ messages: found, cleared: {}, deleted: [] }, oldPub, job.newPub).messages;
        job.history.messages = [...job.history.messages, ...brought];
        if (!(await written(k('moves')))) throw new Error('notices not stored');
        if (regrouped) {
          // The groups are saved inside a state update: let it run first, then see that it is written.
          await new Promise<void>((done, fail) => {
            const late = setTimeout(() => fail(new Error('not written')), 10_000);
            setGroups((prev) => (clearTimeout(late), done(), prev));
          });
          if (!(await written(k('groups')))) throw new Error('groups not stored');
        }
        return found.length + changes;
      },
      tell: async (friend) => {
        job.at ??= Math.floor(Date.now() / 1000);
        const content = signMove(job.oldSecret, secret, job.at);
        const rumor = nip59.createRumor({ kind: MOVE_KIND, content, tags: [['p', friend]], created_at: job.at }, job.oldSecret);
        // A friend the relay does not know can never be told, and one whose mailbox is full only by emptying
        // it: neither may hold the move back for good. Any other refusal or no answer stops it here.
        const sent = Promise.any(p.publish(RELAYS, wrapQuiet(rumor, job.oldSecret, friend), { onauth })).then(
          () => true,
          (e: AggregateError): boolean | 'full' => {
            const why = String(e.errors?.[0]);
            if (why.includes('the recipient has too many waiting messages')) return 'full';
            return why.includes('recipient is not registered');
          },
        );
        return Promise.race([sent, new Promise<boolean>((res) => setTimeout(res, 15_000, false))]);
      },
      // The old key stops working on the relay: whoever holds it can no longer reach it or its mailbox.
      // Asking again after it is gone answers the same way (deleted: true).
      deleteRelay: () => deleteMailbox(mailbox, (body) => signedFetch('DELETE', '/account', body, job.oldSecret)),
      // The old account's recovery backup, known from its record on this device.
      deleteBackups: async () => {
        const rec = await loadLocal(job.oldSecret, old);
        for (const ref of rec ? [rec.keys, ...rec.stale] : []) await deleteBackup(ref);
      },
      removeHere: () => removeAccountHere(job.oldId),
    };
    const run = runMove(job, steps, scope.alive).finally(() => {
      job.running = undefined;
      p.close(RELAYS);
    });
    job.running = run;
    const result = await run;
    if (result === 'done') clearPendingMove();
    if (result === 'failed') job.failed = true;
    if (result !== 'stopped') setMoveUnfinished(result === 'failed' ? 'failed' : null);
  }, [secret, me, commitStamps, rememberGroup, putGroup, dropGroup]);
  const continueMoveRef = useRef(continueMove);
  continueMoveRef.current = continueMove;
  const retryMove = useCallback(() => void continueMoveRef.current(), []);
  useEffect(() => {
    if (!loaded || !secret || !me) return;
    discardMoveFrom(scope.id);
    tellOpened(scope.id);
    void continueMoveRef.current();
  }, [loaded, secret, me]);
  // The desktop app: the old account was opened in a view of its own, as discardMoveFrom above. Both accounts stay;
  // the new one goes when it has no key yet.
  useEffect(
    () =>
      onOpenedElsewhere((id) => {
        if (getPendingMove(scope.id)?.oldId !== id) return;
        if (!hasKey(scope.id)) return cancelAdd(id);
        discardMoveFrom(id);
        setMoveUnfinished(null);
      }),
    [],
  );

  // A friend's notice that they moved to a new key (only from a contact, and only when both keys signed it).
  const [moves, setMoves] = useState<Record<string, { to: string; at: number }>>({});
  const movesRef = useRef(moves);
  movesRef.current = moves;
  moveRumorRef.current = (rumor) => {
    const known = contactsRef.current.some((c) => c.pubkey === rumor.pubkey);
    if (rumor.pubkey === me || (!known && !strangerCardsRef.current[rumor.pubkey]?.noai)) return;
    const mv = readMove(rumor.content);
    if (!mv || mv.old !== rumor.pubkey || Math.floor(Date.now() / 1000) - mv.at > MOVE_MAX_AGE_SECONDS) return;
    // Accepted on my other device, whose sync came first: their mark against AIs goes to the new key, until a card
    // of the new key has said it itself (this notice comes again with every reload).
    if (contactsRef.current.some((c) => c.pubkey === mv.new && !c.noai && !c.cardAt) && (strangerCardsRef.current[mv.old]?.noai || contactsRef.current.some((c) => c.pubkey === mv.old && c.noai))) {
      const next = contactsRef.current.map((c) => (c.pubkey === mv.new ? { ...c, noai: true as const } : c));
      contactsRef.current = next;
      save(k('contacts'), next);
      setContacts(next);
      return;
    }
    if (!known || (movesRef.current[mv.old]?.at ?? 0) >= mv.at || contactsRef.current.some((c) => c.pubkey === mv.new)) return;
    const next = { ...movesRef.current, [mv.old]: { to: mv.new, at: mv.at } };
    // Also for the next notice read before the screen is drawn again.
    movesRef.current = next;
    save(k('moves'), next);
    setMoves(next);
  };
  const dismissMove = useCallback((old: string) => {
    const { [old]: _gone, ...rest } = movesRef.current;
    save(k('moves'), rest);
    setMoves(rest);
  }, []);
  const acceptMove = useCallback(
    (old: string) => {
      const mv = movesRef.current[old];
      if (!mv) return undefined;
      const to = mv.to;
      const has = contactsRef.current.some((c) => c.pubkey === to);
      // A mark against AIs holds for the new key too: the messages of the old one move under it.
      const off = contactsRef.current.find((c) => c.pubkey === old)?.noai || strangerCardsRef.current[to]?.noai;
      const moved = has ? contactsRef.current.filter((c) => c.pubkey !== old) : contactsRef.current.map((c) => {
        if (c.pubkey !== old) return c;
        // What is kept of the old key's cards says nothing about the cards of the new key.
        const { cardAt: _oldCard, clock: _oldClock, ...rest } = c;
        const { at, clock } = strangerCardsRef.current[to] ?? {};
        return { ...rest, pubkey: to, ...(at ? { cardAt: at } : {}), ...(clock ? { clock } : {}) };
      });
      const next = off ? moved.map((c) => (c.pubkey === to ? { ...c, noai: true as const } : c)) : moved;
      contactsRef.current = next;
      save(k('contacts'), next);
      setContacts(next);
      setMessages((prev) => {
        const out = prev.map((m) => (m.peer === old || m.from === old ? { ...m, peer: m.peer === old ? to : m.peer, from: m.from === old ? to : m.from } : m));
        messagesRef.current = out;
        save(k('messages'), out);
        return out;
      });
      if (blockedRef.current.includes(old)) {
        const b = blockedRef.current.map((x) => (x === old ? to : x));
        blockedRef.current = b;
        save(k('blocked'), b);
        setBlocked(b);
      }
      dismissMove(old);
      tellChanged({ old, to });
      return to;
    },
    [dismissMove, tellChanged],
  );

  // ---------- the devices logged in to this account (lib/devices.ts) ----------
  const [devices, setDevices] = useState<DeviceInfo[]>(() => load<DeviceInfo[]>(k('devices'), []));
  const [deviceLogoutAsked, setDeviceLogoutAsked] = useState<Record<string, number>>(() => load<Record<string, number>>(k('deviceLogoutAsked'), {}));
  const thisDeviceId = useMemo(() => (loaded && secret ? deviceId() : ''), [loaded, secret]);
  const devicesRef = useRef(devices);
  devicesRef.current = devices;

  /** Tells my other devices that this one is here: its name, its kind and the time. */
  const sendDeviceRecord = useCallback(async () => {
    if (!secret || !me || !pool.current || !thisDeviceId) return;
    const now = Math.floor(Date.now() / 1000);
    const { n, t } = thisDevice();
    const rumor = nip59.createRumor({ kind: DEVICE_KIND, content: JSON.stringify({ v: 1, id: thisDeviceId, n, t }), tags: [['p', me]], created_at: now }, secret);
    // This device's own row is made here, so it shows at once and without waiting for the relay.
    const next = mergeDevice(devicesRef.current, { id: thisDeviceId, n, t, at: now }, now);
    save(k('devices'), next);
    setDevices(next);
    await publishOne(pool.current, RELAYS, wrapQuiet(rumor, secret, me), authRef.current ?? undefined);
  }, [secret, me, thisDeviceId]);
  useEffect(() => {
    if (!loaded || !secret || !thisDeviceId) return;
    const send = () => void sendDeviceRecord().catch(() => {});
    // The connection may not be up yet when the app opens: try again once a little later.
    const first = setTimeout(send, 2500);
    const timer = setInterval(send, DEVICE_REFRESH_MS);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [loaded, secret, thisDeviceId, sendDeviceRecord]);

  /** Asks another of my devices to remove this account from itself. */
  const askDeviceLogout = useCallback(
    async (id: string) => {
      if (!secret || !me || !pool.current || id === thisDeviceId) return;
      const now = Math.floor(Date.now() / 1000);
      const rumor = nip59.createRumor({ kind: DEVICE_LOGOUT_KIND, content: JSON.stringify({ v: 1, to: id }), tags: [['p', me]], created_at: now }, secret);
      if (!(await publishOne(pool.current, RELAYS, wrapQuiet(rumor, secret, me), authRef.current ?? undefined))) throw new Error('not sent');
      const asked = { ...deviceLogoutAsked, [id]: now };
      save(k('deviceLogoutAsked'), asked);
      setDeviceLogoutAsked(asked);
    },
    [secret, me, thisDeviceId, deviceLogoutAsked],
  );

  deviceRumorRef.current = (rumor) => {
    if (!loaded || !thisDeviceId) return;
    if (rumor.kind === DEVICE_LOGOUT_KIND) {
      // Meant for this device, and not an old request (the relay keeps envelopes 30 days).
      if (parseLogout(rumor.content) !== thisDeviceId || Math.floor(Date.now() / 1000) - rumor.created_at > DEVICE_SHOW_SECONDS) return;
      arrival.loggedOut = true;
      setTimeout(() => (arrival.loggedOut = false), 10_000);
      void removeFromDevice().catch(() => {});
      return;
    }
    const d = parseDevice(rumor.content, rumor.created_at);
    if (!d || d.id === thisDeviceId) return;
    const next = mergeDevice(devicesRef.current, d);
    if (JSON.stringify(next) === JSON.stringify(devicesRef.current)) return;
    save(k('devices'), next);
    setDevices(next);
  };

  const value: TegamiState = {
    removeFromDevice,
    deleteAccount,
    startMove,
    moveUnfinished,
    retryMove,
    moves,
    acceptMove,
    dismissMove,
    devices,
    thisDeviceId,
    deviceLogoutAsked,
    askDeviceLogout,
    newCode,
    dismissNewCode,
    prepareLogout,
    codeForLogout,
    unread,
    readAt,
    setupAt,
    syncedAt,
    showUnread,
    setShowUnread,
    markRead,
    cancelSend,
    retrySend,
    registration,
    trusted,
    inviteCode,
    registerWith,
    recoveryOn,
    recoveryBehind: recoveryOn && recoveryFailures >= RECOVERY_FAILURES_SHOWN,
    makeRecoveryCode,
    canExportKey: canVerifyOwner(vault),
    exportEncryptedKey,
    turnOffRecovery,
    setNotifications,
    sendSignal,
    callIceServers,
    onSignal,
    askAiDraft,
    chatForAi,
    pairAi,
    onAiDraft,
    aiProposals,
    acceptAiProposal,
    declineAiProposal,
    aiHolds,
    acceptAiHold,
    declineAiHold,
    aiGroups,
    aiMembersOf,
    inviteAiToGroup,
    answerAiInGroup,
    revokePeerAi,
    setMyAi,
    stopAi,
    aiStopped: aiStoppedState,
    aiStopUnreached,
    resumeAi,
    askAlive,
    aiWidenedAt,
    seenAiWidened,
    recordCall,
    status,
    me,
    protectedByPasskey: !!vault,
    passkeyStore: passkeyStoreName(vault?.aaguid),
    passkeyAttachment: vault?.attachment,
    npub: me ? nip19.npubEncode(me) : null,
    contacts,
    strangerCards,
    groups,
    blocked,
    block,
    unblock,
    report,
    createGroup,
    addGroupMembers,
    removeGroupMember,
    makeGroupAdmin,
    renameGroup,
    setGroupAvatar,
    leaveGroup,
    messages,
    deleteMessage,
    start,
    startWithoutPasskey,
    makeTransferLink,
    unlock,
    unlockWithRecovery,
    addContact,
    renameContact,
    removeContact,
    deleteChat,
    myName,
    setMyName,
    myNoAi: myNoAiState,
    setMyNoAi,
    myAvatar,
    setMyAvatar,
    send,
    sendPhoto,
    sendFile,
    sendVoice,
    forwardFile,
    stamps,
    recentStamps,
    moveStampToFront,
    makeStamp,
    addStamp,
    removeStamp,
    sendStamp,
    crashReports,
    setCrashReportsOn,
    exportChats: () =>
      JSON.stringify(
        {
          app: 'Tegami',
          format: 1,
          exported_at: new Date().toISOString(),
          me: me ? nip19.npubEncode(me) : null,
          my_name: myName,
          contacts,
          groups,
          messages,
        },
        null,
        2,
      ),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/**
 * The reply tag, as NIP-17 writes it: ["e", <id>, <relay>] on a chat message (kind 14) and
 * ["e", <id>, <relay>, "reply"] on a file message (kind 15).
 */
export function replyTag(kind: 14 | 15, id: string): string[][] {
  return [kind === 14 ? ['e', id, RELAYS[0]] : ['e', id, RELAYS[0], 'reply']];
}

/** The message a rumor replies to: the e tag marked "reply", else the only or first e tag. */
export function replyOf(tags: string[][]): string | undefined {
  const es = tags.filter((t) => t[0] === 'e' && /^[0-9a-f]{64}$/.test(t[1] ?? ''));
  return (es.find((t) => t[3] === 'reply') ?? es[0])?.[1];
}

type Rumor = ReturnType<typeof nip17.unwrapEvent>;

/** What a received envelope is checked against: this account's records, or in a move the old key's. */
type Reader = {
  me: string;
  contacts: Contact[];
  groups: Group[];
  blocked: string[];
  cleared: Record<string, number>;
  deleted: ReadonlySet<string>;
  aiGroups: AiGroups;
};

/** The people an AI in this chat is keyed by (see aiMembersOf in the provider). */
function aiMembers(groups: Group[], room: string, me: string) {
  if (!gidOf(room)) return room;
  const g = groups.find((x) => x.id === room);
  if (!g || g.left || !me) return '';
  return [...new Set(g.members)].filter((m) => m !== me).sort().join(',');
}

/** The Tegami group (g-<gid>) I am in whose members, but me, are exactly these people. */
function groupOfMembers(groups: Group[], members: string, me: string) {
  return groups.find((g) => g.gid && !g.left && aiMembers(groups, g.id, me) === members)?.id ?? null;
}

/** Unseals an envelope. Throws when it is not for this key. */
function unwrapEnvelope(wrap: Parameters<typeof nip17.unwrapEvent>[0], secret: Uint8Array): Rumor | null {
  const rumor = nip17.unwrapEvent(wrap, secret);
  // The id comes from the sender; recompute it, or a copy of someone else's id hides the real one.
  return rumorIdMatches(rumor) ? rumor : null;
}

/** Opens an envelope and applies what holds for every kind. Throws when it is not for this key. */
function openEnvelope(wrap: Parameters<typeof nip17.unwrapEvent>[0], secret: Uint8Array, to: Reader): Rumor | null {
  const rumor = unwrapEnvelope(wrap, secret);
  return rumor && acceptEnvelope(rumor, (wrap as { tegami_open?: number }).tegami_open === 1, to) ? rumor : null;
}

/** Whether a rumor is taken at all. open: written by a key registered without an invite. */
function acceptEnvelope(rumor: Rumor, open: boolean, to: Reader) {
  if (rumor.pubkey !== to.me && to.blocked.includes(rumor.pubkey)) return false;
  // Written by a key registered without an invite: only from friends and groups I know.
  // Keys made in bulk cannot reach strangers this way (relay/src/members.ts).
  if (open && rumor.pubkey !== to.me) {
    const friend = to.contacts.find((c) => c.pubkey === rumor.pubkey);
    const beforeAdded = (rumor.kind === 14 || rumor.kind === 15) && writtenBeforeAdded(rumor.created_at, friend?.since);
    const known = !!friend && !beforeAdded;
    const room = roomOf([rumor.pubkey, ...rumor.tags.filter((t) => t[0] === 'p').map((t) => t[1])].filter((x) => x !== to.me));
    const gidHere = groupTagOf(rumor.tags);
    const inGroup = gidHere ? to.groups.some((g) => g.gid === gidHere) : isGroup(room) && to.groups.some((g) => g.id === room);
    if (!known && !inGroup && rumor.kind !== GROUP_KIND) return false;
  }
  return true;
}

/**
 * A chat message (kind 14 or 15) as this device keeps it. null: it is not shown. waitFor: it belongs to a
 * group not known yet.
 */
function chatMessage(rumor: Rumor, to: Reader): { message: Message; byAi?: AiBy } | { waitFor: string } | null {
  const { me } = to;
  const gid = groupTagOf(rumor.tags);
  let aiInGid = false;
  if (gid) {
    const g = to.groups.find((x) => x.gid === gid);
    if (!g) return { waitFor: gid };
    if (!acceptsMessage(g, rumor.pubkey, rumor.created_at, me)) {
      // An AI every member said yes to (lib/ai-actions.ts) is not a member, but may write here.
      if (g.left || !approvedAis(to.aiGroups, aiMembers(to.groups, g.id, me), me).includes(rumor.pubkey)) return null;
      aiInGid = true;
    }
  }
  const file = rumor.kind === 15 ? fileFromRumor(rumor.content, rumor.tags) : undefined;
  if (file === null) return null;
  const stamp = file && isStampRumor(rumor.tags) ? true : undefined;
  // Everyone in the chat except me: the author and every p tag.
  const others = [rumor.pubkey, ...rumor.tags.filter((t) => t[0] === 'p').map((t) => t[1])].filter(
    (k) => /^[0-9a-f]{64}$/.test(k) && k !== me,
  );
  if (!others.length) return null;
  let peer = gid ? groupRoom(gid) : roomOf(others);
  // Written by an AI in a group (lib/ai-actions.ts): it belongs to the group of the people
  // it was written for, and only while every member has said yes. The AI writes to the
  // members (p tags) without the group's tag, so a Tegami group (g-<gid>) whose members
  // are those people now takes it.
  if (rumor.pubkey !== me && !aiInGid) {
    const g = groupOfAiMessage(to.aiGroups, rumor.pubkey, others.filter((x) => x !== rumor.pubkey), me);
    if (g === 'drop') return null;
    if (g) peer = groupOfMembers(to.groups, g, me) ?? g;
  }
  // A deleted chat or message: the relay still holds its envelopes for 30 days and hands
  // them out again on the next start. Messages up to the moment of deleting stay gone.
  if (rumor.created_at <= (to.cleared[peer] ?? 0) || to.deleted.has(rumor.id)) return null;
  const replyTo = replyOf(rumor.tags);
  // Written by an AI in the sender's name (not an AI writing as itself).
  const byAi = rumor.kind === 14 ? aiOf(rumor.tags) : undefined;
  // My own message sent without the mark is still marked on this device (lib/ai-mark.ts).
  const writtenByAi = byAi && byAi.pubkey !== rumor.pubkey ? byAi : rumor.pubkey === me && rumor.kind === 14 ? markedBy(rumor.id) : undefined;
  const message: Message = {
    id: rumor.id,
    from: rumor.pubkey,
    peer,
    text: file ? '' : rumor.content,
    at: rumor.created_at,
    ...(file ? { file } : {}),
    ...(stamp ? { stamp: true } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(writtenByAi ? { ai: writtenByAi } : {}),
    ...(keptFromAi(rumor.tags) ? { noai: true as const } : {}),
    ...(allowedForAi(rumor.tags) ? { aiok: true as const } : {}),
  };
  if (rumor.pubkey !== me) message.got = Date.now();
  return { message, ...(byAi ? { byAi } : {}) };
}

/** What a call record says in the chat. */
export function callText(r: CallRecord) {
  if (r.result === 'missed') return '不在着信';
  if (r.result === 'unanswered') return '応答なし';
  return `${r.video ? 'ビデオ通話' : '音声通話'} ${clock(r.seconds ?? 0)}`;
}

/** 75 -> "1:15", 3725 -> "1:02:05" */
export function clock(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
