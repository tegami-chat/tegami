// The phone apps play videos with expo-video (video-player.native.tsx). The browser and the
// desktop app use a <video> element in photo.tsx, so there is nothing here for them.

export type VideoPosterProps = {
  uri: string;
  onPoster: (poster: { image: object | null; width: number; height: number }, duration: number) => void;
  onError: () => void;
};

export function VideoPosterLoader(_props: VideoPosterProps) {
  return null;
}

export function VideoFullscreen(_props: { uri: string; onClose: () => void }) {
  return null;
}
