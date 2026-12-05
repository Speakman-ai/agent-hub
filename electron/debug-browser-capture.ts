/**
 * The debug browser's recorder. It lives in shared/ so the Hub's cloud
 * browser records with the same code; Electron supplies the transport
 * (`webContents.debugger`, which already has the `CaptureWebContents` shape).
 */
export * from '../shared/utils/devtoolsRecorder.js';
