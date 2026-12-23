// Crash reports, sent only when the person has turned them on in settings.
//
// A report holds the error message and stack with quoted text removed, the app
// version and the platform. It never holds a key, a name or message text. The relay
// writes it to Cloudflare's logs (kept a few days) and stores nothing.

import Constants from 'expo-constants';
import * as Updates from 'expo-updates';
import { Platform } from 'react-native';

import { FILE_SERVER } from './files';

let enabled = false;
let installed = false;
const sent = new Set<string>();
let inFlight: Promise<unknown> | null = null;

// How long a crash that closes the app may wait for its report to leave the phone.
const FATAL_WAIT_MS = 2000;

/**
 * Removes anything in quotes and long hex or base64 runs, which could be someone's data, and the
 * iPhone's folder paths (they hold an ID of this install), keeping the file name.
 */
export function scrub(text: string, max: number) {
  return text
    .replace(/(?:file:\/\/)?\/(?:private\/)?var\/[^\n:()]*\//g, '')
    .replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, '$1…$1')
    .replace(/\b[0-9a-f]{32,}\b/gi, '…')
    .replace(/[A-Za-z0-9+/=_-]{40,}/g, '…')
    .slice(0, max);
}

function version() {
  // The app: the version in the store, and which JS update is running.
  if (typeof document === 'undefined') return `${Constants.expoConfig?.version ?? 'native'} ${Updates.updateId?.slice(0, 8) ?? ''}`.trim();
  const src = [...document.scripts].map((s) => s.src).find((s) => /entry-[0-9a-f]+\.js/.test(s));
  return src?.match(/entry-([0-9a-f]{8})/)?.[1] ?? 'dev';
}

/** Sends one report, if reports are on and this crash was not sent before. */
function deliver(error: unknown): Promise<unknown> | null {
  if (!enabled) return null;
  const e = error instanceof Error ? error : new Error(String(error));
  const body = {
    message: scrub(`${e.name}: ${e.message}`, 500),
    stack: scrub(e.stack ?? '', 4000),
    version: version(),
    platform: Platform.OS,
  };
  const key = body.message + body.stack.slice(0, 200);
  if (sent.has(key) || sent.size > 20) return null; // the same crash once, and not too many
  sent.add(key);
  // text/plain keeps this a simple request (no preflight).
  return fetch(`${FILE_SERVER}/crash`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain' }, keepalive: true }).catch(
    () => {},
  );
}

export function report(error: unknown) {
  deliver(error);
}

type ErrorHandler = (error: unknown, isFatal?: boolean) => void;
type Native = {
  ErrorUtils?: { getGlobalHandler: () => ErrorHandler; setGlobalHandler: (handler: ErrorHandler) => void };
  HermesInternal?: { enablePromiseRejectionTracker?: (options: { allRejections: boolean; onUnhandled: (id: number, error: unknown) => void }) => void };
  __DEV__?: boolean;
};

/** iPhone and Android: errors come to React Native's one handler, not to window events. */
function installNative({ ErrorUtils, HermesInternal, __DEV__ }: Native) {
  if (!ErrorUtils) return;
  const previous = ErrorUtils.getGlobalHandler();
  ErrorUtils.setGlobalHandler((error, isFatal) => {
    try {
      inFlight = deliver(error) ?? inFlight;
    } catch {}
    // A fatal error closes the app inside the previous handler, so let the report leave first.
    if (!isFatal || !enabled || !inFlight) return previous(error, isFatal);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      previous(error, isFatal);
    };
    const timer = setTimeout(finish, FATAL_WAIT_MS);
    void inFlight.then(finish);
  });
  // Promises nobody caught. A release build of React Native does not watch them; a development
  // build does, with its own warnings, which are left in place.
  if (!__DEV__) HermesInternal?.enablePromiseRejectionTracker?.({ allRejections: true, onUnhandled: (_id, error) => report(error) });
}

export function setCrashReports(on: boolean) {
  enabled = on;
  if (installed) return;
  if (Platform.OS !== 'web') {
    // Nothing of the app's error handling is touched until the person turns reports on.
    if (!on) return;
    installed = true;
    installNative(globalThis as Native);
    return;
  }
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  installed = true;
  window.addEventListener('error', (ev) => report(ev.error ?? ev.message));
  window.addEventListener('unhandledrejection', (ev) => report(ev.reason));
}
