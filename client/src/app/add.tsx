import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { router } from 'expo-router';
import jsQR from 'jsqr';
import makeQr from 'qrcode-generator';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Image, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { SystemSwitch } from '@/components/system-switch';
import { PageStack } from '@/components/page-stack';
import { LinkRow, SettingsPage, SettingsSection } from '@/components/settings-ui';
import { desktopBridge } from '@/lib/desktop-bridge';
import { useWide } from '@/lib/layout';
import { useGo } from '@/lib/page-nav';

import { ModelTag } from '@/components/ai-info';
import { Avatar } from '@/components/avatar';
import { Palette, usePalette } from '@/constants/theme';
import { NativeQrScanner, scanQrFromLibrary } from '@/components/qr-scanner';
import { pairCodeOf } from '@/lib/ai-pair';
import { aiFeaturesShown } from '@/lib/features';
import { keepInviteCode } from '@/lib/register';
import {
  inviteCodeOf,
  inviteFromQr,
  inviteLink,
  inviteModel,
  displayName,
  inviteName,
  parsePubkey,
  shortId,
  takePendingInvite,
  useTegami,
} from '@/lib/tegami';

export { inviteFromQr };

/** Decodes a QR code from an ImageData buffer using jsQR. */
export function decodeQrImage(image: { data: Uint8ClampedArray; width: number; height: number }): string | null {
  const hit = jsQR(image.data, image.width, image.height);
  return hit?.data ?? null;
}

let ownCodeAsked: Promise<string> | null = null;

if (typeof window !== 'undefined') {
  const w = window as unknown as Record<string, unknown>;
  w.inviteFromQr = inviteFromQr;
  w.decodeQrImage = decodeQrImage;
  w.makeQr = makeQr;
}

function makeQrPng(text: string): string {
  const qr = makeQr(0, 'M');
  qr.addData(text);
  qr.make();
  if (typeof document !== 'undefined') {
    const count = qr.getModuleCount();
    const cell = 6;
    const margin = 2 * cell;
    const size = count * cell + margin * 2;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = '#000000';
      for (let r = 0; r < count; r++) {
        for (let col = 0; col < count; col++) {
          if (qr.isDark(r, col)) ctx.fillRect(margin + col * cell, margin + r * cell, cell, cell);
        }
      }
      return canvas.toDataURL('image/png');
    }
  }
  return qr.createDataURL(6, 2);
}

type BarcodeDetectorLike = {
  detect: (source: CanvasImageSource) => Promise<{ rawValue?: string }[]>;
};

function pickImageFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const el = document.createElement('input');
    el.type = 'file';
    el.accept = 'image/*';
    el.style.display = 'none';
    document.body.appendChild(el);
    const done = (file: File | null) => {
      el.remove();
      resolve(file);
    };
    el.addEventListener('change', () => done(el.files?.[0] ?? null), { once: true });
    el.addEventListener('cancel', () => done(null), { once: true });
    el.click();
  });
}

export default function Add() {
  const c = usePalette();
  const s = styles(c);
  const { npub, me, contacts, addContact, myName, setMyName, myAvatar, inviteCode, trusted, registration, registerWith, pairAi } = useTegami();
  const [opened] = useState(takePendingInvite);
  const [tab, setTab] = useState<'qr' | 'scan' | 'ai'>('qr');
  // The desktop layout adds a friend AI here too (the third choice), so the settings need no way in for it.
  const aiChoice = useWide() && aiFeaturesShown;
  const [invite, setInvite] = useState(opened);
  const [cameraError, setCameraError] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  // A link with a one-time pairing code (tegami-agent pair) makes the AI my own AI, which may
  // ask this app for things in my name. On only when I read the QR code on my own computer
  // with the camera or a picture of it; a link that was pasted or opened starts off.
  // The desktop app is the one exception: the link it opened itself for "connect in Tegami"
  // (its code matches the one the app remembers) starts on. Nothing in the address can do that.
  const [asMine, setAsMine] = useState(false);
  useEffect(() => {
    const own = (window as { tegamiDesktop?: { ownPairCode?: () => Promise<string> } }).tegamiDesktop?.ownPairCode;
    const code = pairCodeOf(opened);
    if (Platform.OS !== 'web' || !own || !code) return;
    let alive = true;
    // Asked once per page (the app gives the code only once, and an effect may run twice).
    ownCodeAsked ??= own();
    void ownCodeAsked.then((mine) => alive && mine === code && setAsMine(true), () => {});
    return () => {
      alive = false;
    };
  }, [opened]);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const peer = parsePubkey(invite);
  const model = inviteModel(invite);
  const known = contacts.find((x) => x.pubkey === peer);
  // The name an invite link carries is their own name (shown until their card arrives), not mine for them.
  const invitedName = inviteName(invite);
  const canAdd = !!peer && peer !== me;
  const myInvite = npub ? inviteLink(npub, myName, inviteCode) : '';
  const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
  const qrUri = useMemo(() => (myInvite ? makeQrPng(myInvite) : ''), [myInvite]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(myInvite);
    } catch {}
  }

  async function share() {
    try {
      await navigator.share({ title: 'Tegami', text: 'Tegamiで話そう', url: myInvite });
    } catch {
      // Cancelled by the user.
    }
  }

  function saveQr() {
    if (!qrUri || typeof document === 'undefined') return;
    const a = document.createElement('a');
    a.href = qrUri;
    a.download = 'tegami-qr.png';
    a.click();
  }

  function changeInvite(text: string) {
    setInvite(text);
    setAsMine(false);
  }

  function add() {
    if (!peer || !canAdd) return;
    // A friend I already have is only opened (their name stays as it is).
    // An AI keeps the name it gave itself as its name; a person's name is their own (profileName).
    if (!known) {
      if (model || pairCodeOf(invite)) addContact(peer, invitedName || shortId(peer), model || undefined);
      else addContact(peer, '', undefined, invitedName || undefined);
    }
    // Registered without an invite: a friend's code makes my messages reach strangers too.
    const code = inviteCodeOf(invite);
    if (code && registration === 'ok' && !trusted) void registerWith({ invite: code });
    // An AI on my computer showed a one-time code: tell it I am its owner (lib/ai-pair.ts).
    const pair = pairCodeOf(invite);
    if (pair && asMine) void pairAi(peer, pair, myInvite).catch(() => {});
    router.replace({ pathname: '/chat/[peer]', params: { peer } });
  }

  function applyScannedQr(raw: string): boolean {
    const link = inviteFromQr(raw);
    if (!link) {
      setScanError('Tegamiの招待リンクではありません');
      return false;
    }
    keepInviteCode(inviteCodeOf(link));
    setInvite(link);
    // Off even when the code carries a pairing code: a picture someone else handed me must not
    // make their AI mine. Only my own switch turns it on.
    setAsMine(false);
    setScanError(null);
    setTab('qr');
    return true;
  }

  async function pickQrImage() {
    if (Platform.OS !== 'web') {
      setScanError(null);
      try {
        const raw = await scanQrFromLibrary();
        if (raw === undefined) return;
        if (!raw) setScanError('招待リンクを読み取れません');
        else applyScannedQr(raw);
      } catch {
        setScanError('招待リンクを読み取れません');
      }
      return;
    }
    const file = await pickImageFile();
    if (!file) return;
    setScanError(null);
    try {
      let raw: string | null = null;
      const Detector = (window as unknown as { BarcodeDetector?: new (opts: { formats: string[] }) => BarcodeDetectorLike })
        .BarcodeDetector;
      const bitmap = await createImageBitmap(file);
      try {
        if (Detector) {
          try {
            const detector = new Detector({ formats: ['qr_code'] });
            const hits = await detector.detect(bitmap);
            raw = hits[0]?.rawValue ?? null;
          } catch {
            // Fall back to jsQR on the canvas below.
          }
        }
        if (!raw) {
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            raw = decodeQrImage(ctx.getImageData(0, 0, canvas.width, canvas.height));
          }
        }
      } finally {
        bitmap.close();
      }
      if (!raw) {
        setScanError('招待リンクを読み取れません');
        return;
      }
      applyScannedQr(raw);
    } catch {
      setScanError('招待リンクを読み取れません');
    }
  }

  useEffect(() => {
    if (tab !== 'scan' || Platform.OS !== 'web') return;
    setCameraError(false);
    setScanError(null);
    if (!navigator?.mediaDevices?.getUserMedia) {
      setCameraError(true);
      return;
    }
    let alive = true;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = undefined;
      stream?.getTracks().forEach((t) => t.stop());
      stream = null;
      if (videoRef.current) videoRef.current.srcObject = null;
    };

    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      } catch {
        if (alive) setCameraError(true);
        return;
      }
      if (!alive) {
        stop();
        return;
      }
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        void videoRef.current.play().catch(() => {});
      }
      const Detector = (window as unknown as { BarcodeDetector?: new (opts: { formats: string[] }) => BarcodeDetectorLike }).BarcodeDetector;
      let detector: BarcodeDetectorLike | null = null;
      if (Detector) {
        try {
          detector = new Detector({ formats: ['qr_code'] });
        } catch {
          detector = null;
        }
      }
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      let busy = false;

      timer = setInterval(async () => {
        if (!alive || busy) return;
        const video = videoRef.current;
        if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
        busy = true;
        try {
          let raw: string | null = null;
          if (detector) {
            try {
              const hits = await detector.detect(video);
              raw = hits[0]?.rawValue ?? null;
            } catch {
              detector = null;
            }
          }
          if (!raw && ctx) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            raw = decodeQrImage(ctx.getImageData(0, 0, canvas.width, canvas.height));
          }
          if (!alive || !raw) return;
          if (applyScannedQr(raw)) stop();
        } finally {
          busy = false;
        }
      }, 200);
    })();

    return () => {
      alive = false;
      stop();
    };
  }, [tab]);

  const tabBar = (
      <View style={s.tabs}>
        <Pressable
          role="button"
          aria-label="マイQRコード"
          style={[s.tab, tab === 'qr' && s.tabActive]}
          onPress={() => setTab('qr')}>
          <MaterialIcons name="qr-code" size={24} color={tab === 'qr' ? c.onAccent : c.muted} />
          <Text style={[s.tabText, tab === 'qr' && s.tabTextActive]}>マイQRコード</Text>
        </Pressable>
        <Pressable
          role="button"
          aria-label="QRコードスキャン"
          style={[s.tab, tab === 'scan' && s.tabActive]}
          onPress={() => setTab('scan')}>
          <MaterialIcons name="qr-code-scanner" size={24} color={tab === 'scan' ? c.onAccent : c.muted} />
          <Text style={[s.tabText, tab === 'scan' && s.tabTextActive]}>QRコードスキャン</Text>
        </Pressable>
        {aiChoice && (
          <Pressable
            role="button"
            aria-label="友だちAI"
            style={[s.tab, tab === 'ai' && s.tabActive]}
            onPress={() => setTab('ai')}>
            <MaterialIcons name="smart-toy" size={24} color={tab === 'ai' ? c.onAccent : c.muted} />
            <Text style={[s.tabText, tab === 'ai' && s.tabTextActive]}>友だちAI</Text>
          </Pressable>
        )}
      </View>
  );

  if (tab === 'ai' && aiChoice) {
    return (
      <View style={s.fill}>
        <View style={s.aiTabs}>{tabBar}</View>
        <PageStack root={<AddAiChoices />} />
      </View>
    );
  }

  return (
    <ScrollView style={s.fill} contentContainerStyle={s.body} keyboardShouldPersistTaps="handled">
      {tabBar}

      {tab === 'qr' ? (
        <>
          <View style={s.card}>
            <View style={s.profileRow}>
              <Avatar name={myName || '自分'} file={myAvatar} size={44} />
              <TextInput
                style={[s.input, s.nameInput]}
                value={myName}
                onChangeText={setMyName}
                placeholder="自分の名前"
                aria-label="自分の名前"
                placeholderTextColor={c.muted}
              />
            </View>
            {qrUri ? (
              <View style={s.qrBox}>
                <Image source={{ uri: qrUri }} style={s.qr} testID="invite-qr" />
              </View>
            ) : null}
            <Text style={s.srOnly} numberOfLines={1}>
              {myInvite}
            </Text>
            <View style={s.qrActions}>
              <Pressable onPress={copy} role="button" aria-label="リンクをコピー" style={s.qrAction}>
                <MaterialIcons name="link" size={24} color={c.text} />
                <Text style={s.qrActionText}>リンクをコピー</Text>
              </Pressable>
              {canShare && (
                <Pressable onPress={share} role="button" aria-label="シェア" style={s.qrAction}>
                  <MaterialIcons name="share" size={24} color={c.text} />
                  <Text style={s.qrActionText}>シェア</Text>
                </Pressable>
              )}
              <Pressable onPress={saveQr} role="button" aria-label="保存" style={s.qrAction}>
                <MaterialIcons name="download" size={24} color={c.text} />
                <Text style={s.qrActionText}>保存</Text>
              </Pressable>
            </View>
          </View>

          <TextInput
            style={s.input}
            value={invite}
            onChangeText={changeInvite}
            placeholder="https://app.tegami.chat/i#npub…"
            placeholderTextColor={c.muted}
            autoCapitalize="none"
            autoCorrect={false}
          />
          {invite.length > 0 && !peer && <Text style={s.error}>招待リンクを読み取れません</Text>}
          {peer && peer === me && <Text style={s.error}>自分の招待リンクです</Text>}
          {known && <Text style={s.error}>{displayName(known)} さんは、もう友だちです</Text>}
          {peer && model ? <ModelTag model={model} style={s.model} /> : null}
          {aiFeaturesShown && peer && pairCodeOf(invite) ? (
            <View style={s.mineRow}>
              <View style={{ flex: 1 }}>
                <Text style={s.mineLabel}>自分の友だちAIとして追加</Text>
                <Text style={s.model}>自分のパソコンに出たQRコードのときだけオン</Text>
              </View>
              <SystemSwitch
                value={asMine}
                onValueChange={setAsMine}
                aria-label="自分の友だちAIとして追加"
              />
            </View>
          ) : null}
          <Pressable style={[s.primary, !canAdd && s.disabled]} onPress={add} disabled={!canAdd} role="button">
            <Text style={s.primaryText}>{known ? 'トークへ' : '追加'}</Text>
          </Pressable>
        </>
      ) : (
        <View style={s.scanWrap}>
          {cameraError ? (
            <Text style={s.error}>カメラを使えません</Text>
          ) : (
            <View style={s.cameraFrame}>
              {Platform.OS === 'web' && (
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                />
              )}
              {Platform.OS !== 'web' && <NativeQrScanner onScan={applyScannedQr} />}
              <View style={s.squareOverlay} pointerEvents="none" />
            </View>
          )}
          <Pressable role="button" aria-label="画像から読み取る" style={s.pickImageBtn} onPress={pickQrImage}>
            <MaterialIcons name="image" size={20} color={c.text} />
            <Text style={s.pickImageText}>画像から読み取る</Text>
          </Pressable>
          <Text style={s.scanNote}>QRコードを読み取ると、友だち追加の画面が開きます。</Text>
          {scanError && <Text style={s.error}>{scanError}</Text>}
        </View>
      )}
      <View style={{ height: 40 }} />
    </ScrollView>
  );
}

/** The friend AIs that can be added: one that runs on an API key, one that runs on this computer (the desktop app). */
function AddAiChoices() {
  const go = useGo();
  return (
    <SettingsPage>
      <SettingsSection>
        <LinkRow icon="vpn-key" label="APIキーで追加" testID="add-ai-key" onPress={() => go('/ai/phone')} />
        <LinkRow
          icon="computer"
          label="デスクトップ版で追加"
          testID="add-ai-desktop"
          onPress={() => {
            const open = desktopBridge()?.openAi;
            if (typeof open === 'function') open('add');
            else go('/ai/desktop-needed');
          }}
        />
      </SettingsSection>
    </SettingsPage>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    fill: { flex: 1, backgroundColor: c.background },
    body: { padding: 16, gap: 12, maxWidth: 560, width: '100%', alignSelf: 'center' },
    aiTabs: { padding: 16, paddingBottom: 0, maxWidth: 560, width: '100%', alignSelf: 'center' },
    tabs: {
      flexDirection: 'row',
      backgroundColor: c.surface,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: c.line,
      padding: 4,
      gap: 4,
    },
    tab: {
      flex: 1,
      minHeight: 44,
      borderRadius: 8,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 8,
      gap: 2,
    },
    tabActive: { backgroundColor: c.accent },
    tabText: { fontSize: 15, fontWeight: '600', color: c.muted },
    tabTextActive: { color: c.onAccent },
    card: {
      backgroundColor: c.surface,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: c.line,
      padding: 16,
      gap: 16,
      alignItems: 'center',
    },
    profileRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      width: '100%',
    },
    nameInput: { flex: 1 },
    qrBox: { alignItems: 'center', justifyContent: 'center', paddingVertical: 4 },
    qr: { width: 240, height: 240, borderRadius: 8, backgroundColor: '#ffffff' },
    srOnly: { position: 'absolute', opacity: 0, pointerEvents: 'none' },
    qrActions: {
      flexDirection: 'row',
      justifyContent: 'center',
      alignItems: 'center',
      gap: 24,
      width: '100%',
    },
    qrAction: {
      minHeight: 44,
      minWidth: 72,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 6,
      paddingHorizontal: 8,
      gap: 4,
    },
    qrActionText: { fontSize: 13, color: c.text, fontWeight: '600' },
    input: {
      minHeight: 44,
      backgroundColor: c.surface,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: c.line,
      paddingHorizontal: 14,
      paddingVertical: 10,
      fontSize: 16,
      color: c.text,
    },
    error: { fontSize: 13, color: c.danger, textAlign: 'center' },
    model: { fontSize: 14, color: c.muted },
    mineRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 6 },
    mineLabel: { fontSize: 16, color: c.text },
    primary: {
      minHeight: 44,
      backgroundColor: c.accent,
      borderRadius: 999,
      paddingVertical: 12,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: 4,
    },
    disabled: { opacity: 0.4 },
    primaryText: { color: c.onAccent, fontSize: 16, fontWeight: '600' },
    scanWrap: { alignItems: 'center', gap: 16, paddingVertical: 16 },
    cameraFrame: {
      width: 260,
      height: 260,
      borderRadius: 16,
      overflow: 'hidden',
      backgroundColor: '#000000',
      borderWidth: 2,
      borderColor: c.line,
      position: 'relative',
      alignItems: 'center',
      justifyContent: 'center',
    },
    squareOverlay: {
      position: 'absolute',
      width: 200,
      height: 200,
      borderRadius: 12,
      borderWidth: 2,
      borderColor: '#ffffff',
    },
    pickImageBtn: {
      minHeight: 44,
      minWidth: 44,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      paddingHorizontal: 18,
      paddingVertical: 10,
      borderRadius: 22,
      borderWidth: 1,
      borderColor: c.line,
      backgroundColor: c.surface,
    },
    pickImageText: { fontSize: 15, fontWeight: '600', color: c.text },
    scanNote: { fontSize: 14, color: c.muted, textAlign: 'center' },
  });
