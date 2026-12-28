import React, { useState } from 'react';
import { Image, ScrollView, StyleSheet, Text, TouchableOpacity } from 'react-native';
import { artifactRenderKind, isGenericArtifactType } from '@shared/utils/artifactView';
import { colors } from '../theme/colors';
import { buildArtifactContentUrl } from '../utils/artifactContent';
import { getApiBaseUrl, getAuthHeaders } from '../utils/config';
import SessionArtifactViewerModal from './SessionArtifactViewerModal';

export interface GalleryScreenshot {
  id: string;
  filename: string;
  contentType: string;
  /** Where under the API base the image is, when not a session artifact. */
  contentPath?: string;
}

function ScreenshotThumb({
  sessionId,
  shot,
  onOpen,
}: {
  sessionId: string;
  shot: GalleryScreenshot;
  onOpen: (contentType: string) => void;
}) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const base = getApiBaseUrl();
  // Screenshots uploaded from a host without `file` were stored as generic
  // `.dat` blobs; the content route sniffs their bytes, so try those as images
  // too and fall back to the filename tile on error.
  const generic = isGenericArtifactType(shot.contentType);
  const isImage = artifactRenderKind(shot.contentType, shot.filename) === 'image' || generic;
  const uri = !base
    ? ''
    : shot.contentPath
      ? `${base}${shot.contentPath}`
      : buildArtifactContentUrl(base, sessionId, shot.id);
  // The viewer only needs a raster image type to pick its image renderer.
  const openType = generic && loaded ? 'image/png' : shot.contentType;
  return (
    <TouchableOpacity
      onPress={() => onOpen(openType)}
      style={styles.thumb}
      accessibilityLabel={shot.filename}
      testID={`qa-screenshot-${shot.id}`}
    >
      {isImage && uri && !failed ? (
        <Image
          source={{ uri, headers: getAuthHeaders() as Record<string, string> }}
          style={styles.thumbImage}
          resizeMode="cover"
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
        />
      ) : (
        <Text style={styles.thumbName} numberOfLines={2}>
          {shot.filename}
        </Text>
      )}
    </TouchableOpacity>
  );
}

/** Screenshot strip for one result; tapping opens the session artifact viewer. */
export function QaScreenshotGallery({
  sessionId,
  screenshots,
}: {
  sessionId: string | null;
  screenshots: GalleryScreenshot[];
}) {
  const [open, setOpen] = useState<GalleryScreenshot | null>(null);
  if (!sessionId || screenshots.length === 0) return null;
  return (
    <>
      <ScrollView horizontal contentContainerStyle={styles.gallery} testID="qa-screenshot-gallery">
        {screenshots.map((shot) => (
          <ScreenshotThumb
            key={shot.id}
            sessionId={sessionId}
            shot={shot}
            onOpen={(contentType) => setOpen({ ...shot, contentType })}
          />
        ))}
      </ScrollView>
      {open && (
        <SessionArtifactViewerModal
          sessionId={sessionId}
          artifact={open}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  );
}

const styles = StyleSheet.create({
  gallery: { gap: 8, paddingVertical: 2 },
  thumb: {
    width: 112,
    height: 80,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray900,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  thumbImage: { width: '100%', height: '100%' },
  thumbName: { fontSize: 10, color: colors.gray400, paddingHorizontal: 4, textAlign: 'center' },
});
