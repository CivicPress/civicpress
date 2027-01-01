/**
 * CivicPress Broadcast Box Module
 *
 * Remote control and monitoring of Broadcast Box devices for civic session recording
 */

export * from './broadcast-box-services.js';
export * from './types/index.js';
export * from './models/index.js';
export * from './services/device-manager.js';
export * from './services/redaction-worker.js';
export * from './services/published-closed-parts.js';
export * from './services/redaction-ffmpeg.js';
export * from './services/recordings-backfill.js';
export * from './services/manifest-signature.js';
export * from './services/device-auth.js';
export * from './services/device-command-service.js';
export * from './services/session-controller.js';
export * from './services/upload-processor.js';
export * from './services/device-connection-tracker.js';
export * from './services/recording-status.js';
export * from './services/display-settings.js';
export * from './services/display-image.js';
export * from './services/display-service.js';
export * from './services/device-websocket-auth.js';
export * from './middleware/device-auth.js';
export * from './api/index.js';
export * from './websocket/index.js';
export * from './realtime/index.js';

// Explicitly export the registration function for dynamic imports
export { registerBroadcastBoxServices } from './broadcast-box-services.js';
export { registerBroadcastBoxRoutes } from './api/index.js';
export * from './services/operator-alerts.js';
