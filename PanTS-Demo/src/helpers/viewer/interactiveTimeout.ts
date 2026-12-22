// A cold nnInteractive request can take five minutes including volume upload.
// Allow a minute of headroom.
export const INTERACTIVE_TIMEOUT_MS = 6 * 60 * 1000;
