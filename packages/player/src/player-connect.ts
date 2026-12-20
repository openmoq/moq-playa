/**
 * Pure functions for MoQ connection setup.
 *
 * Extracted from MoqtPlayer to keep the orchestrator thin.
 * Each function takes config as a parameter (no class state).
 *
 * @see draft-ietf-moq-transport-16 §3.3 (CLIENT_SETUP / SERVER_SETUP)
 * @see draft-ietf-moq-transport-16 §9.2.2 (Subscription Parameters)
 * @see draft-ietf-moq-transport-16 §9.3.1 (Setup Parameters)
 * @module
 */

import type { SubscriptionFilter } from '@openmoq/transport';
import { AuthorizationError, type ConnectOptions } from '@openmoq/webtransport';
import { isRequestStreamDraft, varint } from '@openmoq/transport';
import type { MoqtPlayerConfig } from './config.js';

/**
 * Build the WebTransport connect URL from config.
 *
 * Format: `${url}/?ns=${encodeURIComponent(namespace)}`
 *
 * @param config - Player configuration
 * @param urlOverride - Optional URL override (e.g. from GOAWAY migration)
 */
export function buildConnectUrl(config: MoqtPlayerConfig, urlOverride?: string): string {
  // Use the relay URL as-is. Namespace is communicated via SUBSCRIBE (§9.7),
  // not the connection URL. Some relays (moquito) accept ?ns= but others
  // (Red5, Akamai) reject unrecognized URL paths/query params.
  return urlOverride ?? config.url;
}

/**
 * Why a GOAWAY New Session URI cannot be used as a migration target, or null
 * if it can. The field is peer-controlled text (a misbehaving relay has been
 * observed placing its own error string there), so it must be validated
 * before any candidate connection or transport is created. WebTransport
 * targets are https-only.
 */
export function invalidGoawayUriReason(uri: string): string | null {
  const shown = uri.length > 120 ? `${uri.slice(0, 120)}…` : uri;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return `GOAWAY New Session URI is not a valid URL: "${shown}"`;
  }
  if (parsed.protocol !== 'https:') {
    return `GOAWAY New Session URI has unsupported scheme "${parsed.protocol}" (WebTransport requires https): "${shown}"`;
  }
  // The W3C WebTransport constructor fails on any URL whose fragment is
  // non-null — which includes a bare trailing '#' (URL.hash is '' for it, so
  // check the raw text too).
  if (parsed.hash !== '' || uri.includes('#')) {
    return `GOAWAY New Session URI contains a fragment (WebTransport forbids fragments): "${shown}"`;
  }
  return null;
}

/**
 * Build SetupOptions from player config for CLIENT_SETUP.
 *
 * @see draft-ietf-moq-transport-16 §9.3.1 (Setup Parameters)
 * @see draft-ietf-moq-transport-16 §9.3.1.3 (MAX_REQUEST_ID)
 */
export function buildSetupOptions(config: MoqtPlayerConfig, urlOverride?: string): ConnectOptions {
  const options: ConnectOptions = {
    maxRequestId: varint(config.maxRequestId!),
  };

  if (config.moqtImplementation) {
    options.implementation = config.moqtImplementation;
  }

  if (config.authority) {
    options.authority = config.authority;
  }

  // URL.origin is "null" for moqt URLs; preserve the actual authority.
  const origin = (url: string) => {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  };

  if (config.authTokens) {
    // Static tokens were minted for the ORIGINAL origin. A GOAWAY destination
    // is peer-supplied, so forwarding them to a different origin would hand a
    // relay's credentials to whatever host it names. They are not silently
    // dropped either — an anonymous retry is not what the caller configured —
    // so the move fails explicitly. A destination that genuinely should receive
    // credentials belongs on the scoped `authorization` provider, which obtains
    // them per destination.
    // NONEMPTY only: an empty list carries no credentials, so an anonymous
    // cross-origin move must stay allowed. (`[]` is truthy, so the outer check
    // does not distinguish it.)
    if (config.authTokens.length > 0
        && urlOverride !== undefined && origin(urlOverride) !== origin(config.url)) {
      throw new AuthorizationError(
        'Static authTokens cannot be forwarded to a different origin; '
        + 'use the authorization provider to obtain credentials for the destination',
      );
    }
    options.authTokens = config.authTokens;
  }

  if (config.authorization) {
    if (config.authTokens !== undefined) throw new AuthorizationError('Specify authorization or authTokens, not both');
    const relayUrl = buildConnectUrl(config, urlOverride);
    const originalOrigin = origin(config.url);
    const destinationOrigin = origin(relayUrl);
    if (destinationOrigin !== originalOrigin && !config.authorization.allowedRelayOrigins?.includes(destinationOrigin)) {
      throw new AuthorizationError('GOAWAY destination is not authorized for credential forwarding');
    }
    options.authorization = {
      relayUrl,
      getTokens: config.authorization.getTokens,
      ...(config.authorization.timeoutMs !== undefined ? { timeoutMs: config.authorization.timeoutMs } : {}),
    };
  }

  return options;
}

/** The configured delivery-timeout parameters of a media SUBSCRIBE. */
export interface DeliveryTimeoutOptions {
  deliveryTimeout?: ReturnType<typeof varint>;
  subgroupDeliveryTimeout?: ReturnType<typeof varint>;
}

/**
 * The configured delivery timeouts for a SUBSCRIBE on a session of
 * `draftVersion`: the object timeout on every draft, and the subgroup timeout
 * only on draft 18 and later, which define it. Every playback media SUBSCRIBE
 * carries them, including one that sets its own start (a switch) or rejoins
 * after a recovery. The seek live catch-up omits them: it fails on a reset
 * prefix stream, so a delivery-timeout reset there would fail the seek.
 *
 * @see draft-ietf-moq-transport-16 §9.2.2.2 (DELIVERY_TIMEOUT)
 * @see draft-ietf-moq-transport-18 §10.2.3, §10.2.4 (SUBGROUP_/OBJECT_DELIVERY_TIMEOUT)
 */
export function buildDeliveryTimeoutOptions(config: MoqtPlayerConfig, draftVersion: number | undefined): DeliveryTimeoutOptions {
  const options: DeliveryTimeoutOptions = {};
  // §9.2.2.2 / §10.2.4: duration in milliseconds
  if (config.deliveryTimeoutMs !== undefined) options.deliveryTimeout = varint(BigInt(config.deliveryTimeoutMs));
  if (config.subgroupDeliveryTimeoutMs !== undefined && isRequestStreamDraft(draftVersion)) {
    options.subgroupDeliveryTimeout = varint(BigInt(config.subgroupDeliveryTimeoutMs));
  }
  return options;
}

/**
 * Build SubscribeOptions from player config, for a session of `draftVersion`.
 *
 * Returns undefined if no subscription parameters are configured,
 * so the SUBSCRIBE message uses spec defaults. A caller with a default
 * filter must merge it with {@link withDefaultFilter}, so configuring any
 * other parameter does not drop that default.
 *
 * @see draft-ietf-moq-transport-16 §9.2.2
 */
export function buildSubscribeOptions(config: MoqtPlayerConfig, draftVersion?: number): (DeliveryTimeoutOptions & {
  subscriberPriority?: ReturnType<typeof varint>;
  groupOrder?: ReturnType<typeof varint>;
  subscriptionFilter?: SubscriptionFilter;
}) | undefined {
  const timeouts = buildDeliveryTimeoutOptions(config, draftVersion);
  const hasDeliveryTimeout = Object.keys(timeouts).length > 0;
  const hasSubscriberPriority = config.subscriberPriority !== undefined;
  const hasGroupOrder = config.groupOrder !== undefined;
  const hasFilter = config.subscriptionFilter !== undefined;

  if (!hasDeliveryTimeout && !hasSubscriberPriority && !hasGroupOrder && !hasFilter) {
    return undefined;
  }

  const options: DeliveryTimeoutOptions & {
    subscriberPriority?: ReturnType<typeof varint>;
    groupOrder?: ReturnType<typeof varint>;
    subscriptionFilter?: SubscriptionFilter;
  } = { ...timeouts };
  if (hasSubscriberPriority) {
    // §9.2.2.3: range 0-255
    options.subscriberPriority = varint(BigInt(config.subscriberPriority!));
  }
  if (hasGroupOrder) {
    // §9.2.2.4: Ascending (0x1) or Descending (0x2)
    const value = config.groupOrder === 'ascending' ? 0x1n : 0x2n;
    options.groupOrder = varint(value);
  }
  if (hasFilter) {
    // §9.2.2.5: Convert player config filter to transport SubscriptionFilter
    const f = config.subscriptionFilter!;
    switch (f.type) {
      case 'NextGroupStart':
        options.subscriptionFilter = { type: 'NextGroupStart' };
        break;
      case 'LargestObject':
      case 'LatestObject':
        options.subscriptionFilter = { type: 'LargestObject' };
        break;
      case 'AbsoluteStart':
        options.subscriptionFilter = {
          type: 'AbsoluteStart',
          startGroup: varint(BigInt(f.startGroup ?? 0)),
          startObject: varint(BigInt(f.startObject ?? 0)),
        };
        break;
      case 'AbsoluteRange':
        options.subscriptionFilter = {
          type: 'AbsoluteRange',
          startGroup: varint(BigInt(f.startGroup ?? 0)),
          startObject: varint(BigInt(f.startObject ?? 0)),
          endGroup: varint(BigInt(f.endGroup ?? 0)),
        };
        break;
    }
  }

  return options;
}

/**
 * Merge configured subscribe options over a default filter: the configured
 * filter wins when set, and any other configured parameter (a delivery
 * timeout, a priority) no longer drops the default.
 */
export function withDefaultFilter<O extends object, D extends { subscriptionFilter: SubscriptionFilter }>(
  options: O | undefined, defaults: D,
): D & O {
  return { ...defaults, ...(options ?? {}) } as D & O;
}
