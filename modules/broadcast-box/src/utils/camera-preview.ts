/**
 * Live preview in the picture settings: the device answers
 * `camera.preview.frame` with one still picture (`jpeg`, base64) in its ack.
 */

export function isCameraPreview(action: unknown): boolean {
  return typeof action === 'string' && action.startsWith('camera.preview.');
}

/**
 * Whether a device message holds a camera picture. Judged by its content, not
 * by the command it answers: that one may have timed out and be forgotten.
 */
export function carriesPicture(message: unknown, depth = 0): boolean {
  if (!message || typeof message !== 'object') return false;
  if ('jpeg' in message) return true;
  // Acks wrap their result at most twice (`payload.result`).
  return (
    depth < 4 &&
    Object.values(message).some((value) => carriesPicture(value, depth + 1))
  );
}
