// Videos on the phone (expo-video). The uri is the short-lived plain copy from
// lib/file-cache.native.ts: nothing here writes the video anywhere else (useCaching stays off,
// and the still picture is made in memory only).

import { useEvent } from 'expo';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useEffect, useRef } from 'react';
import { StyleSheet } from 'react-native';

import type { VideoPosterProps } from './video-player';

/**
 * Reads the first frame and the length of a video, then is taken off the screen (which releases
 * its player). The generated still has the phone's rotation applied, so its size gives the shape
 * of the bubble.
 */
export function VideoPosterLoader({ uri, onPoster, onError }: VideoPosterProps) {
  const player = useVideoPlayer(uri, (p) => {
    p.muted = true;
  });
  const { status } = useEvent(player, 'statusChange', { status: player.status });

  useEffect(() => {
    if (status === 'error') onError();
    if (status !== 'readyToPlay') return;
    let alive = true;
    const duration = player.duration;
    player
      .generateThumbnailsAsync(0, { maxWidth: 720, maxHeight: 720 })
      .then(([still]) => alive && onPoster(still ? { image: still, width: still.width, height: still.height } : { image: null, width: 0, height: 0 }, duration))
      // A video that loads but gives no still can still be played.
      .catch(() => alive && onPoster({ image: null, width: 0, height: 0 }, duration));
    return () => {
      alive = false;
    };
  }, [status, player, onPoster, onError]);

  return null;
}

/** Opens iOS's own full-screen player at once, with sound. Closing it closes the viewer. */
export function VideoFullscreen({ uri, onClose }: { uri: string; onClose: () => void }) {
  const player = useVideoPlayer(uri, (p) => {
    p.play();
  });
  const view = useRef<VideoView>(null);
  const entered = useRef(false);

  return (
    <VideoView
      ref={view}
      player={player}
      style={StyleSheet.absoluteFill}
      contentFit="contain"
      nativeControls
      fullscreenOptions={{ enable: true }}
      allowsPictureInPicture={false}
      onFirstFrameRender={() => {
        // Fires again if the video track changes: enter only once.
        if (entered.current) return;
        entered.current = true;
        void view.current?.enterFullscreen();
      }}
      onFullscreenExit={onClose}
    />
  );
}
