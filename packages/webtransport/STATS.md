# Connection statistics (experimental)

`@openmoq/webtransport/stats` exports `createConnectionStatsSource(connection,
options?)`. The connection owns the source's lifetime; the source installs no
timers and does no collection until read, except for its final teardown capture.
The API is experimental while 0.x. `@moqt/webtransport/stats` re-exports it.

```ts
import { createConnectionStatsSource } from '@openmoq/webtransport/stats';

const source = createConnectionStatsSource(connection, {
  entries: () => [{
    id: 'audio-encoder', type: 'audio-encoder',
    timestamp: performance.timeOrigin + performance.now(),
    framesEncoded: encoderFrames,
  }],
  publicationMetadata: ({ namespace, name }) =>
    name === 'audio' && namespace?.[0] === 'live'
      ? { codecId: 'audio-codec', encoderId: 'audio-encoder' } : {},
});
const report = await source.getStats();
for (const entry of report.values()) console.log(entry.type, entry);
```

`ConnectionStatsSource.getStats(): Promise<ConnectionStatsReport>` returns a
`ReadonlyMap<string, ConnectionStatsEntry>`. Entries have `id`, `type`, and an
epoch-millisecond `timestamp`; additional application fields are unrestricted.
Every read is detached with `structuredClone`, including nested maps and arrays.
Unavailable members are absent, not zero. Measured counters start at zero and
only increase within their owner's lifetime. Gauges are current values.

Native entries have exported types `MoqTransportStats`, `MoqSessionStats`,
`MoqSubscriptionStats`, and `MoqPublicationStats`:

- `moq-transport` appears only for WebTransport bindings. Browser names retain
  their units: RTT is milliseconds, `estimatedSendRate` is bits per second.
- `moq-session` flattens receive totals, send totals and session send gauges,
  retaining request breakdowns and close facts. `lastObjectSentMs` and
  `lastObjectReceivedMs` are converted to epoch milliseconds throughout the report.
- `moq-subscription` includes native receive counters, decoded track identity,
  state, largest location when available, and end facts, without playback metadata.
- `moq-publication` represents each served subscription, with decoded identity,
  counters and live-state and backlog gauges. Ended publications omit these gauges
  but retain their last-object times. Sent means handed to transport after a write
  resolves, not delivered. FETCH/fill stay in session
  totals. The native history rings retain the latest 32 ended owners per direction;
  breakdown maps retain their original bounds and overflow counts.

`ConnectionStatsOptions.entries` is a synchronous provider of an iterable of
entries; the application owns their types, bounds, timestamps and cloneable
values. Top-level null and undefined members are omitted. All `connection-*` ids
are reserved: colliding application entries are dropped so they cannot replace
native facts or prevent a report from being read. Other duplicate ids use the
last entry. Provider exceptions reject reads; capture errors cannot interrupt
connection cleanup. A failed final collection or clone makes every later read reject
with an error whose `cause` is the original failure. Providers are not resampled
after close, and the browser cutoff still holds even when final capture fails.

With neither `entries` nor `publicationMetadata`, one source is cached per
connection. Either provider creates an independent source so callers retain
their own providers. The optional `publicationMetadata` hook receives `PublicationIdentity` (sessionId, requestId,
trackAlias, decoded namespace and name, initiatedBy) and returns only optional
`codecId` and `encoderId` strings. Transport never supplies these application ids.
Ids are stable within a source, using a per-source connection counter.

Browser refreshes run only on reads and return cached values immediately. A read
replaces a still-pending refresh after five seconds; superseded results are ignored.
`connectionStatsStatus` describes the latest completed read: `available`,
`unavailable-in-browser` (absent or unimplemented), or `unavailable` (other failure).
`not-read` means none has completed. Failures preserve values and their
`connectionStatsReadMs`; without values, that field records the failed read's time.

Terminal cleanup synchronously freezes report values, including application
entries and the last completed browser read. Pending browser results are ignored
and no further refresh starts. Later reads still update session state, close
facts and retained subscription/publication end facts, but counters stay frozen,
even when native send counters grow as writes settle after close. Session-level
`sendGauges` remain the values at teardown. Every publication loses its live-state
and backlog gauges, and every subscription reads as terminated, even if its end
record has left the 32-entry history. End fields are added only from retained
records; missing end causes or codes are never inferred.
Synchronous capture requires the same module copy as the connection. A second
bundle/version misses that seam and freezes the remaining values on its first
post-close read. Late attachment cannot recover metadata already removed.
