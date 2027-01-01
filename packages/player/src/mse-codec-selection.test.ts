import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogState, CatalogTrack } from '@openmoq/msf';
import { buildCatalogSelection, resolveSelection } from './catalog-selection.js';
import { QualityController } from './quality-controller.js';
import { composeSelection } from './selection-composition.js';

const av1: CatalogTrack = {
  name: 'av1', role: 'video', codec: 'av01.0.08M.10', packaging: 'cmaf',
  isLive: true, altGroup: 1, bitrate: 300_000,
};
const avc: CatalogTrack = { ...av1, name: 'avc', codec: 'avc1.4d401e', bitrate: 600_000 };
const opus: CatalogTrack = {
  name: 'opus', role: 'audio', codec: 'opus', packaging: 'cmaf',
  isLive: true, altGroup: 2, lang: 'nl',
};
const aac: CatalogTrack = { ...opus, name: 'aac', codec: 'mp4a.40.2', lang: 'en' };
const catalog = (tracks: CatalogTrack[]): CatalogState => ({ version: 1, tracks });
const options = { catalogNamespace: 'live/test' };
const program = catalog([av1, avc, opus, aac]);

function managedOnly() {
  const calls: string[] = [];
  class Managed {
    static isTypeSupported(mime: string) {
      expect(this).toBe(Managed);
      calls.push(mime);
      return mime === 'video/mp4; codecs="avc1.4d401e"' || mime === 'audio/mp4; codecs="mp4a.40.2"';
    }
  }
  vi.stubGlobal('MediaSource', undefined);
  vi.stubGlobal('ManagedMediaSource', Managed);
  return calls;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('CMAF codec selection', () => {
  it('uses the full video profile and audio codec when only ManagedMediaSource exists', () => {
    const calls = managedOnly();
    const model = buildCatalogSelection(program, options);
    const resolved = resolveSelection(model, { videoAltGroup: 1, audioAltGroup: 2 });
    if (!resolved.ok) throw new Error(resolved.reason);
    expect(resolved.video?.track.id.name).toBe('avc');
    expect(resolved.audio?.track.id.name).toBe('aac');
    expect(calls).toContain('video/mp4; codecs="av01.0.08M.10"');
    expect(calls).toContain('audio/mp4; codecs="opus"');
    expect(calls).toContain('audio/mp4; codecs="mp4a.40.2"');
  });

  it('keeps the usable tracks through quality and language selection', () => {
    managedOnly();
    const controller = new QualityController();
    const result = composeSelection(program, { ...options, controller, audioLanguages: ['nl'] });
    if (!result.ok) throw new Error(result.reason);
    expect(result.video.state === 'selected' && result.video.track.id.name).toBe('avc');
    expect(result.audio.state === 'selected' && result.audio.track.id.name).toBe('aac');
    expect(controller.currentVideoTrack?.name).toBe('avc');
  });

  it('keeps explicit identities and never borrows a track from another render group', () => {
    managedOnly();
    const id = (name: string) => ({ name, namespaceFields: ['live', 'test'] });
    const result = composeSelection(program, {
      ...options, controller: new QualityController(), intent: { videoTrack: id('av1'), audioTrack: id('opus') },
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.video.state === 'selected' && result.video.track.id.name).toBe('av1');
    expect(result.audio.state === 'selected' && result.audio.track.id.name).toBe('opus');
    const groups = catalog([{ ...av1, renderGroup: 1 }, { ...avc, renderGroup: 2 }]);
    const resolved = resolveSelection(buildCatalogSelection(groups, options), { scope: { kind: 'render-group', renderGroup: 1 } });
    expect(resolved.ok && resolved.video?.track.id.name).toBe('av1');
  });

  it('never substitutes a different camera for the default or requested video group', () => {
    managedOnly();
    const model = buildCatalogSelection(catalog([av1, { ...avc, altGroup: 3 }]), options);
    const automatic = resolveSelection(model);
    const explicit = resolveSelection(model, { videoAltGroup: 1 });
    expect(automatic.ok && automatic.video?.track.id.name).toBe('av1');
    expect(explicit.ok && explicit.video?.track.id.name).toBe('av1');
    const otherCamera = resolveSelection(model, { videoAltGroup: 3 });
    expect(otherCamera.ok && otherCamera.video?.track.id.name).toBe('avc');
  });

  it('honors the resolution cap before testing codecs and keeps exact audio constraints', () => {
    managedOnly();
    const controller = new QualityController({
      startLevel: 'auto', autoQuality: true, qualitySwitchCooldownMs: 0, clock: { now: () => 0 },
      capLevelToResolution: { width: 640, height: 360 },
    });
    const tracks = [{ ...av1, width: 640, height: 360 }, { ...avc, width: 1920, height: 1080 }, opus, aac];
    const result = composeSelection(catalog(tracks), { ...options, controller, audioConstraints: { lang: 'de' } });
    if (!result.ok) throw new Error(result.reason);
    expect(result.video.state === 'selected' && result.video.track.id.name).toBe('av1');
    expect(result.audio.state).toBe('unsatisfied');
  });

  it('leaves automatic quality changes within the supported profiles of the chosen family', () => {
    vi.stubGlobal('MediaSource', undefined);
    vi.stubGlobal('ManagedMediaSource', { isTypeSupported: (mime: string) => !mime.includes('08M.10') });
    const eight = { ...av1, name: 'eight', codec: 'av01.0.08M.08', bitrate: 350_000 };
    const controller = new QualityController();
    const selected = controller.selectEligibleMembers({ videoLadder: [av1, eight], audioCandidates: [] });
    expect(selected.video?.name).toBe('eight');
    controller.commitVideoTrackRef(eight);
    expect(controller.alternatives.map(t => t.name)).toEqual(['eight']);
  });

  it('uses the standard probe first and the managed probe if the standard one is missing', () => {
    const calls = managedOnly();
    const standard = vi.fn((mime: string) => !mime.includes('opus'));
    vi.stubGlobal('MediaSource', { isTypeSupported: standard });
    const controller = new QualityController();
    expect(controller.selectInitialTracks(program).audio?.name).toBe('aac');
    expect(standard).toHaveBeenCalledWith('audio/mp4; codecs="opus"');
    expect(calls).toHaveLength(0);
    vi.stubGlobal('MediaSource', class {});
    const selected = controller.selectInitialTracks(program);
    expect(selected.video?.name).toBe('avc');
    expect(selected.audio?.name).toBe('aac');
  });

  it('preserves defaults without a probe or usable alternative and does not probe LOC or missing codecs', () => {
    vi.stubGlobal('MediaSource', undefined);
    vi.stubGlobal('ManagedMediaSource', undefined);
    const controller = new QualityController();
    expect(controller.selectInitialTracks(program).audio?.name).toBe('opus');
    const probe = vi.fn(() => false);
    vi.stubGlobal('ManagedMediaSource', { isTypeSupported: probe });
    expect(controller.selectInitialTracks(program).audio?.name).toBe('opus');
    probe.mockClear();
    const other = catalog([{ ...av1, packaging: 'loc' }, { name: 'unknown', packaging: 'cmaf', role: 'audio', isLive: true }]);
    const selected = controller.selectInitialTracks(other);
    expect(selected.video?.name).toBe('av1');
    expect(selected.audio?.name).toBe('unknown');
    expect(probe).not.toHaveBeenCalled();
  });

  it('distinguishes an unsupported Dutch track from a missing language', () => {
    managedOnly();
    for (const extra of [{}, { audioLanguages: ['en', 'nl'] }]) {
      const result = composeSelection(program, {
        ...options, ...extra, controller: new QualityController(), audioConstraints: { lang: 'nl' },
      });
      if (!result.ok) throw new Error(result.reason);
      // Keep the exact match so the adapter can report CodecUnsupportedError.
      expect(result.audio.state === 'selected' && result.audio.track.id.name).toBe('opus');
    }
    const absent = composeSelection(program, {
      ...options, controller: new QualityController(), audioConstraints: { lang: 'de' },
    });
    expect(absent.ok && absent.audio.state).toBe('unsatisfied');
  });

  it('applies exact audio constraints before checking for playable alternatives', () => {
    managedOnly();
    const nl = { ...aac, name: 'aac-nl', lang: 'nl', bitrate: 64_000 };
    const result = composeSelection(catalog([avc, { ...opus, bitrate: 128_000 }, aac, nl]), {
      ...options, controller: new QualityController(), audioConstraints: { lang: 'nl' },
      audioLanguages: ['en'],
    });
    expect(result.ok && result.audio.state === 'selected' && result.audio.track.id.name).toBe('aac-nl');
  });

  it('falls back within the selected video group for a rejected startup codec', () => {
    managedOnly();
    const controller = new QualityController();
    const result = composeSelection(program, {
      ...options, controller, videoConstraints: { codec: av1.codec! },
    });
    expect(result.ok && result.video.state === 'selected' && result.video.track.id.name).toBe('avc');
    expect(controller.alternatives.map(t => t.name)).toEqual(['avc']);
  });

  it('keeps the original view, other limits and genuinely absent codecs binding', () => {
    managedOnly();
    const select = (tracks: CatalogTrack[], codec: string) => composeSelection(catalog(tracks), {
      ...options, controller: new QualityController(), videoConstraints: { codec, maxWidth: 640 },
    });
    const bounded = select([{ ...av1, width: 640 }, { ...avc, width: 1920 }], av1.codec!);
    expect(bounded.ok && bounded.video.state).toBe('unsatisfied');
    const missing = select([avc], av1.codec!);
    expect(missing.ok && missing.video.state).toBe('unsatisfied');
    const otherView = select([av1, { ...avc, altGroup: 3 }], av1.codec!);
    expect(otherView.ok && otherView.video.state === 'selected' && otherView.video.track.id.name).toBe('av1');
  });

  it('uses the same rules in the legacy selection path', () => {
    managedOnly();
    const result = new QualityController().selectInitialTracks(program, {
      audioConstraints: { lang: 'nl' }, videoConstraints: { codec: av1.codec! },
    });
    expect(result.audio?.name).toBe('opus');
    expect(result.video?.name).toBe('avc');
  });

  it('allows a different language by default when only its audio codec works', () => {
    managedOnly();
    const result = composeSelection(program, { ...options, controller: new QualityController() });
    expect(result.ok && result.audio.state === 'selected' && result.audio.track.id.name).toBe('aac');
  });

  it('uses the normal automatic starting level when only the startup codec was requested', () => {
    managedOnly();
    const tracks = [av1, ...[300_000, 600_000, 1_200_000].map(bitrate => ({
      ...avc, name: String(bitrate), bitrate,
    }))];
    const start = (codec?: string) => new QualityController().selectInitialTracks(
      catalog(tracks), codec ? { videoConstraints: { codec } } : {},
    ).video?.name;
    expect(start(av1.codec!)).toBe('600000');
    expect(start(av1.codec!)).toBe(start());
  });

  it('keeps the usual starting quality when the browser can play it', () => {
    // Highest bitrate first: the two AV1 members are rejected, above or below the AVC members.
    const member = (base: CatalogTrack, bitrate: number) => ({ ...base, name: String(bitrate), bitrate });
    const ladders = {
      above: [member(av1, 5_000_000), member(av1, 4_000_000), ...[3_000_000, 2_000_000, 1_000_000].map(b => member(avc, b))],
      below: [...[5_000_000, 4_000_000, 3_000_000].map(b => member(avc, b)), member(av1, 2_000_000), member(av1, 1_000_000)],
    };
    const controller = (startLevel: number | 'lowest' | 'auto') => new QualityController({
      startLevel, autoQuality: true, qualitySwitchCooldownMs: 0, clock: { now: () => 0 },
    });
    const starts = (tracks: CatalogTrack[]) => (['auto', 'lowest', 0, 1, 2, 3, 4, 9] as const).map(startLevel => {
      const composed = composeSelection(catalog(tracks), { ...options, controller: controller(startLevel) });
      const legacy = controller(startLevel).selectInitialTracks(catalog(tracks));
      if (!composed.ok || composed.video.state !== 'selected') throw new Error('nothing selected');
      expect(legacy.video?.name).toBe(composed.video.track.id.name);
      return legacy.video!;
    });
    for (const tracks of Object.values(ladders)) {
      vi.unstubAllGlobals();
      const before = starts(tracks);
      managedOnly();
      const after = starts(tracks);
      expect(after.every(track => track.codec === avc.codec)).toBe(true);
      before.forEach((track, i) => { if (track.codec === avc.codec) expect(after[i]!.name).toBe(track.name); });
      // Both kinds of start occur, so neither half of the rule passes unseen.
      expect(new Set(before.map(track => track.codec)).size).toBe(2);
    }
  });

  it('keeps quality changes among playable members after a constrained start', () => {
    managedOnly();
    const member = (base: CatalogTrack, bitrate: number) => ({ ...base, name: String(bitrate), bitrate });
    const tracks = [member(av1, 5_000_000), member(avc, 4_000_000), member(avc, 3_000_000), member(av1, 2_000_000), member(avc, 1_000_000)];
    const controller = new QualityController();
    const start = controller.selectInitialTracks(catalog(tracks), { videoConstraints: { maxBitrate: 3_500_000 } });
    expect(start.video?.name).toBe('3000000');
    expect(controller.currentVideoTrack?.name).toBe('3000000');
    expect(controller.alternatives.map(t => t.name)).toEqual(['4000000', '3000000', '1000000']);
  });
});
