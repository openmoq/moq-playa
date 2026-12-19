// Local demand for the browser example, which advertises a namespace rather than pushing tracks.
import assert from 'node:assert/strict';
import { startServer } from '../../../examples/node-relay/src/server.js';

let runs = 0;
const server = await startServer({
  onEstablished(conn) {
    const run = ++runs;
    conn.onPublishNamespace = (_, { trackNamespace }) => {
      // The binding has acknowledged PUBLISH_NAMESPACE (draft-18 §10.15).
      async function subscribe() {
        assert.deepEqual(trackNamespace.map(part => new TextDecoder().decode(part)), [process.argv[2]]);
        for (const name of ['catalog', 'video']) {
          let received = false;
          await conn.subscribeTrack(trackNamespace, new TextEncoder().encode(name), {
            onObject(object) {
              if (received || object.kind !== 'data' || !object.payload.byteLength) return;
              received = true;
              console.log(`received ${run} ${name} ${object.payload.byteLength} bytes`);
            },
          });
        }
      }
      subscribe().catch(error => { console.error(error); process.exit(1); });
    };
  },
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void server.stop().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
  });
}
