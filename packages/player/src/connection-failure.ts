// Fatal playback retirement must not write before the adapter commits CLOSED.
export const failedConnections = new WeakSet<object>();
