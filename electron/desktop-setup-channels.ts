/** IPC between first-run setup in the local UI and main. Mirrored in preload.cjs. */
export const DESKTOP_SETUP_CHANNELS = {
  /** True once: the import row may ask (shared shown-once flag with Code mode). */
  importOffer: 'desktop-setup:import-offer',
  /** Open the Import Editor Settings window with its preview. */
  openImport: 'desktop-setup:open-import',
} as const;
