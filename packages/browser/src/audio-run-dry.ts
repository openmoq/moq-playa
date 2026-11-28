// Package-internal measurement boundary; never changes queued audio.
export const resetAudioRunDry = new WeakMap<object, () => void>();
