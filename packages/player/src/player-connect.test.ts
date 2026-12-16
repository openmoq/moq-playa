/**
 * Tests for player-connect.ts — pure functions for connection setup.
 *
 * @see draft-ietf-moq-transport-16 §3.3 (CLIENT_SETUP / SERVER_SETUP)
 * @see draft-ietf-moq-transport-16 §9.2.2 (Subscription Parameters)
 * @see draft-ietf-moq-transport-16 §9.3.1 (Setup Parameters)
 * @module
 */

import { describe, it, expect } from 'vitest';
import { varint } from '@openmoq/transport';
import { buildConnectUrl, buildDeliveryTimeoutOptions, buildSetupOptions, buildSubscribeOptions, withDefaultFilter } from './player-connect.js';
import type { MoqtPlayerConfig } from './config.js';

/** Minimal config for testing — only the fields these functions read. */
function minimalConfig(overrides: Partial<MoqtPlayerConfig> = {}): MoqtPlayerConfig {
  return {
    url: 'https://relay.example.com/moq',
    namespace: 'live/broadcast',
    createTransport: async () => ({}) as any,
    createConnection: () => ({}) as any,
    maxRequestId: 100,
    ...overrides,
  } as MoqtPlayerConfig;
}

// ─── buildConnectUrl ─────────────────────────────────────────────────

describe('buildConnectUrl', () => {
  it('returns relay URL as-is (namespace via SUBSCRIBE, not URL)', () => {
    const config = minimalConfig();
    expect(buildConnectUrl(config)).toBe('https://relay.example.com/moq');
  });

  it('preserves existing query params', () => {
    const config = minimalConfig({
      url: 'https://relay.example.com/moq?token=abc',
    });
    expect(buildConnectUrl(config)).toBe('https://relay.example.com/moq?token=abc');
  });

  it('uses urlOverride when provided', () => {
    const config = minimalConfig();
    expect(buildConnectUrl(config, 'https://new-relay.example.com')).toBe(
      'https://new-relay.example.com',
    );
  });
});

// ─── buildSetupOptions ───────────────────────────────────────────────

describe('buildSetupOptions', () => {
  const getTokens = () => [{ tokenType: 1n, value: new Uint8Array([1]) }];

  it('binds the credential provider to the actual relay URL', () => {
    const config = minimalConfig({ authorization: { getTokens, timeoutMs: 50 } });
    expect(buildSetupOptions(config).authorization).toEqual({ relayUrl: config.url, getTokens, timeoutMs: 50 });
    expect(buildSetupOptions(config, 'https://relay.example.com/other').authorization?.relayUrl)
      .toBe('https://relay.example.com/other');
  });

  it('rejects cross-origin credential forwarding unless the destination is explicitly allowed', () => {
    const config = minimalConfig({ authorization: { getTokens } });
    expect(() => buildSetupOptions(config, 'https://untrusted.example/moq')).toThrow('not authorized');
    const allowed = minimalConfig({ authorization: { getTokens, allowedRelayOrigins: ['https://trusted.example'] } });
    expect(buildSetupOptions(allowed, 'https://trusted.example/moq').authorization?.relayUrl)
      .toBe('https://trusted.example/moq');
  });

  it('does not combine a provider with raw SETUP tokens', () => {
    const config = minimalConfig({ authTokens: [], authorization: { getTokens } });
    expect(() => buildSetupOptions(config)).toThrow('not both');
  });

  it('does not treat distinct raw QUIC authorities as the same origin', () => {
    const config = minimalConfig({ url: 'moqt://relay.example/moq', authorization: { getTokens } });
    expect(() => buildSetupOptions(config, 'moqt://untrusted.example/moq')).toThrow('not authorized');
  });

  it('includes maxRequestId as varint (§9.3.1.3)', () => {
    const config = minimalConfig({ maxRequestId: 200 });
    const options = buildSetupOptions(config);
    expect(options.maxRequestId).toEqual(varint(200));
  });

  it('passes maxRequestId through to SetupOptions', () => {
    const config = minimalConfig({ maxRequestId: 10_000 });
    const options = buildSetupOptions(config);
    expect(options.maxRequestId).toEqual(varint(10_000));
  });

  it('includes implementation when configured', () => {
    const config = minimalConfig({ moqtImplementation: 'proto-moq' });
    const options = buildSetupOptions(config);
    expect(options.implementation).toBe('proto-moq');
  });

  it('includes authority when configured (§9.3.1.1)', () => {
    const config = minimalConfig({ authority: 'proto-moq' });
    const options = buildSetupOptions(config);
    expect(options.authority).toBe('proto-moq');
  });

  it('omits authority when not configured', () => {
    const config = minimalConfig({ authority: undefined });
    const options = buildSetupOptions(config);
    expect(options.authority).toBeUndefined();
  });

  it('omits implementation when not configured', () => {
    const config = minimalConfig({ moqtImplementation: undefined });
    const options = buildSetupOptions(config);
    expect(options.implementation).toBeUndefined();
  });

  it('includes authTokens when configured (§9.2.2.1)', () => {
    const token = new Uint8Array([1, 2, 3]);
    const config = minimalConfig({ authTokens: [token] });
    const options = buildSetupOptions(config);
    expect(options.authTokens).toEqual([token]);
  });
});

// ─── buildSubscribeOptions ───────────────────────────────────────────

describe('buildSubscribeOptions', () => {
  it('returns undefined when no params configured', () => {
    const config = minimalConfig();
    expect(buildSubscribeOptions(config)).toBeUndefined();
  });

  it('includes deliveryTimeout as varint (§9.2.2.2)', () => {
    const config = minimalConfig({ deliveryTimeoutMs: 5000 });
    const options = buildSubscribeOptions(config);
    expect(options?.deliveryTimeout).toEqual(varint(5000n));
  });

  it('includes subgroupDeliveryTimeout on draft 18 and later, and omits it before (d18 §10.2.3)', () => {
    const config = minimalConfig({ subgroupDeliveryTimeoutMs: 2500 });
    for (const draft of [18, 22, 23]) {
      expect(buildSubscribeOptions(config, draft)?.subgroupDeliveryTimeout, `draft ${draft}`).toEqual(varint(2500n));
    }
    for (const draft of [14, 16, undefined]) {
      expect(buildSubscribeOptions(config, draft), `draft ${draft}`).toBeUndefined();
    }
    expect(buildSubscribeOptions(minimalConfig({ subgroupDeliveryTimeoutMs: 2500, deliveryTimeoutMs: 4000 }), 16))
      .toEqual({ deliveryTimeout: varint(4000n) });
  });

  it('buildDeliveryTimeoutOptions carries only the delivery timeouts', () => {
    const config = minimalConfig({ deliveryTimeoutMs: 4000, subgroupDeliveryTimeoutMs: 2500, subscriberPriority: 9,
      subscriptionFilter: { type: 'LargestObject' } });
    expect(buildDeliveryTimeoutOptions(config, 23)).toEqual({ deliveryTimeout: varint(4000n), subgroupDeliveryTimeout: varint(2500n) });
    expect(buildDeliveryTimeoutOptions(config, 16)).toEqual({ deliveryTimeout: varint(4000n) });
    expect(buildDeliveryTimeoutOptions(minimalConfig(), 23)).toEqual({});
  });

  it('withDefaultFilter keeps the default filter unless one is configured', () => {
    const live = { subscriptionFilter: { type: 'NextGroupStart' as const } };
    expect(withDefaultFilter(buildSubscribeOptions(minimalConfig({ deliveryTimeoutMs: 4000 }), 23), live))
      .toEqual({ subscriptionFilter: { type: 'NextGroupStart' }, deliveryTimeout: varint(4000n) });
    expect(withDefaultFilter(buildSubscribeOptions(minimalConfig({ subscriptionFilter: { type: 'LargestObject' } }), 23), live))
      .toEqual({ subscriptionFilter: { type: 'LargestObject' } });
    expect(withDefaultFilter(undefined, live)).toEqual(live);
  });

  it('includes subscriberPriority as varint (§9.2.2.3)', () => {
    const config = minimalConfig({ subscriberPriority: 128 });
    const options = buildSubscribeOptions(config);
    expect(options?.subscriberPriority).toEqual(varint(128n));
  });

  it('includes groupOrder ascending (§9.2.2.4)', () => {
    const config = minimalConfig({ groupOrder: 'ascending' });
    const options = buildSubscribeOptions(config);
    expect(options?.groupOrder).toEqual(varint(0x1n));
  });

  it('includes groupOrder descending (§9.2.2.4)', () => {
    const config = minimalConfig({ groupOrder: 'descending' });
    const options = buildSubscribeOptions(config);
    expect(options?.groupOrder).toEqual(varint(0x2n));
  });

  it('includes LargestObject filter (§9.2.2.5)', () => {
    const config = minimalConfig({
      subscriptionFilter: { type: 'LargestObject' },
    });
    const options = buildSubscribeOptions(config);
    expect(options?.subscriptionFilter).toEqual({ type: 'LargestObject' });
  });

  it('maps deprecated LatestObject to LargestObject (compat)', () => {
    const config = minimalConfig({
      subscriptionFilter: { type: 'LatestObject' },
    });
    const options = buildSubscribeOptions(config);
    expect(options?.subscriptionFilter).toEqual({ type: 'LargestObject' });
  });

  it('includes AbsoluteStart filter with start position (§9.2.2.5)', () => {
    const config = minimalConfig({
      subscriptionFilter: { type: 'AbsoluteStart', startGroup: 5, startObject: 2 },
    });
    const options = buildSubscribeOptions(config);
    expect(options?.subscriptionFilter).toEqual({
      type: 'AbsoluteStart',
      startGroup: varint(5n),
      startObject: varint(2n),
    });
  });

  it('includes AbsoluteRange filter (§9.2.2.5)', () => {
    const config = minimalConfig({
      subscriptionFilter: { type: 'AbsoluteRange', startGroup: 1, startObject: 0, endGroup: 10 },
    });
    const options = buildSubscribeOptions(config);
    expect(options?.subscriptionFilter).toEqual({
      type: 'AbsoluteRange',
      startGroup: varint(1n),
      startObject: varint(0n),
      endGroup: varint(10n),
    });
  });

  it('includes NextGroupStart filter (§9.2.2.5)', () => {
    const config = minimalConfig({
      subscriptionFilter: { type: 'NextGroupStart' },
    });
    const options = buildSubscribeOptions(config);
    expect(options?.subscriptionFilter).toEqual({ type: 'NextGroupStart' });
  });
});
