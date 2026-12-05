/**
 * Shared YouTube / Google Drive URL helpers for recording storage.
 */

export const getYouTubeId = (url) => {
  if (!url || typeof url !== "string") return null;
  const regExp = /^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|&v=|shorts\/)([^#&?]*).*/;
  const match = url.match(regExp);
  return match && match[2].length === 11 ? match[2] : null;
};

export const getGoogleDriveFileId = (url) => {
  if (!url || typeof url !== "string") return null;
  const patterns = [
    /drive\.google\.com\/file\/d\/([^/?#]+)/,
    /drive\.google\.com\/open\?[^#]*[?&]id=([^&#]+)/,
    /drive\.google\.com\/uc\?[^#]*[?&]id=([^&#]+)/,
  ];
  for (const pattern of patterns) {
    const match = url.match(pattern);
    if (match?.[1]) return match[1];
  }
  return null;
};

export const toGoogleDrivePreviewUrl = (url) => {
  const fileId = getGoogleDriveFileId(url);
  if (!fileId) return null;
  return `https://drive.google.com/file/d/${fileId}/preview`;
};

export const normalizeVideoUrlForStorage = (url) => {
  if (!url || typeof url !== "string") return url;
  return toGoogleDrivePreviewUrl(url) || url.trim();
};

export const isValidVideoUrl = (url) =>
  Boolean(getYouTubeId(url) || getGoogleDriveFileId(url));
