import type { Tascam244DspKernel } from '../dsp/tape/TapeCoreKernel';
import { isExternalChannelInput } from '../machines/Machine';
import type { PortastudioHardwareConfig } from '../machines/MachineHardwareConfig';
import { computeClarion5500MonitorDelayBreakdown } from '../machines/clarion5500/Clarion5500System';
import type { Clarion5500SystemSessionExtension } from '../machines/clarion5500/Clarion5500Types';
import {
  createDefaultMm30SessionState,
  type Mm30SessionState,
} from '../machines/yamahaMt44/Mm30MixerUnit';
import {
  createDefaultPb44SessionState,
  type Pb44SessionState,
} from '../machines/yamahaMt44/Pb44PatchbayUnit';
import { computeYamahaMt44MonitorDelayBreakdown } from '../machines/yamahaMt44/YamahaMt44System';
import type { YamahaMt44SystemSessionExtension } from '../machines/yamahaMt44/YamahaMt44Types';
import {
  hasActiveUniversalSourceSendToMaster,
  type RoutingConfigLatencySummary,
  SOURCE_IDX_CH_BASE,
  SOURCE_IDX_TAPE_BASE,
} from '../routing/UniversalRoutingEngine';
import type { Tascam244Session } from '../session/Session';

export interface MonitorDelayBreakdown {
  readonly activeMonitorPlaybackDelaySamples: number;
  readonly activeMonitorInputChannelDelaySamples: number;
}

export interface ActiveMonitorDelayContext {
  readonly hardwareConfig: PortastudioHardwareConfig;
  readonly session: Tascam244Session;
  readonly phonesLevelState: number;
  readonly kernel: Tascam244DspKernel | null;
  readonly getYamahaMt44Extension: () => YamahaMt44SystemSessionExtension;
  readonly getClarion5500Extension: () => Clarion5500SystemSessionExtension;
}

export function buildRoutingSummaryFromActiveKernel(
  kernel: Tascam244DspKernel,
  hardwareConfig: PortastudioHardwareConfig
): RoutingConfigLatencySummary {
  const chCount = hardwareConfig.controls.channelCount;
  const trkCount = hardwareConfig.controls.trackCount;
  const re = kernel.routingEngine;
  const lat = kernel.getLatencyBreakdownSamples();
  const chPre: number[] = [];
  const chEq: number[] = [];
  const chPreFader: number[] = [];
  const chPreFaderSendLat: number[] = [];
  const chAllSendLat: number[] = [];
  const chAll: number[] = [];
  let maxCh = 0;
  for (let ch = 1; ch <= chCount; ch++) {
    const pre = re.getChannelInsertLatencySamples(ch, 'post-preamp');
    const eq = re.getChannelInsertLatencySamples(ch, 'post-eq');
    const preFader = re.getChannelInsertLatencySamples(ch, 'pre-fader');
    const preFaderSend = re.getChannelPreFaderSendLatencySamples(ch);
    const allSend = re.getChannelSendToMasterLatencySamples(ch, true);
    const all = re.getChannelInsertLatencySamples(ch, 'all');
    chPre.push(pre);
    chEq.push(eq);
    chPreFader.push(preFader);
    chPreFaderSendLat.push(preFaderSend);
    chAllSendLat.push(allSend);
    chAll.push(all);
    if (all > maxCh) maxCh = all;
  }
  const tapeLat: number[] = [];
  for (let trk = 1; trk <= trkCount; trk++) {
    tapeLat.push(re.getTapePlaybackInsertLatencySamples(trk));
  }
  return {
    pdcLatencySamples: lat.pdcLatencySamples,
    limiterLookaheadSamples: lat.limiterLookaheadSamples,
    masterLatencySamples: lat.masterLatencySamples,
    mainBusCompensatorSamples: re.getMainBusCompensatorSamples(),
    machineBusLatencySamples: re.getMachineBusLatencySamples(),
    maxChInsertLatencySamples: maxCh,
    channelInsertUpToPostPreamp: chPre,
    channelInsertUpToPostEq: chEq,
    channelInsertUpToPreFader: chPreFader,
    channelPreFaderSendLatency: chPreFaderSendLat,
    channelAllSendLatency: chAllSendLat,
    channelInsertAll: chAll,
    tapePlaybackInsertLatency: tapeLat,
  };
}

export function computeYamahaExtensionMonitorDelayBreakdown(
  ctx: Pick<ActiveMonitorDelayContext, 'session' | 'phonesLevelState' | 'kernel'>,
  yamahaExt: YamahaMt44SystemSessionExtension,
  routingSummary: RoutingConfigLatencySummary
): MonitorDelayBreakdown {
  const mm30 = (yamahaExt.mm30 as Mm30SessionState | undefined) ?? createDefaultMm30SessionState();
  const pb44 = (yamahaExt.pb44 as Pb44SessionState | undefined) ?? createDefaultPb44SessionState();
  const cordIdx: [number, number, number, number] = [-1, -1, -1, -1];
  const pbSrcToIdx: Record<string, number> = {
    'mm30-tape-out-1': 0,
    'mm30-tape-out-2': 1,
    'mm30-tape-out-3': 2,
    'mm30-tape-out-4': 3,
    'mm30-line-out-l': 4,
    'mm30-line-out-r': 5,
    'mt44-line-out-1': 6,
    'mt44-line-out-2': 7,
    'mt44-line-out-3': 8,
    'mt44-line-out-4': 9,
  };
  const pbDestToIdx: Record<string, number> = {
    'mm30-tape-in-1': 0,
    'mm30-tape-in-2': 1,
    'mm30-tape-in-3': 2,
    'mm30-tape-in-4': 3,
  };
  for (let i = 0; i < (pb44.patchCords?.length ?? 0); i++) {
    const cord = pb44.patchCords[i];
    const dst = pbDestToIdx[cord.to];
    const src = pbSrcToIdx[cord.from];
    if (dst !== undefined && src !== undefined) {
      cordIdx[dst] = src;
    }
  }

  const trackModes: ['play' | 'rec', 'play' | 'rec', 'play' | 'rec', 'play' | 'rec'] = [
    yamahaExt.mt44.tracks[0]?.mode ?? 'play',
    yamahaExt.mt44.tracks[1]?.mode ?? 'play',
    yamahaExt.mt44.tracks[2]?.mode ?? 'play',
    yamahaExt.mt44.tracks[3]?.mode ?? 'play',
  ];
  const mmChannels = [0, 1, 2, 3].map((idx) => {
    const ch = mm30.channels?.[idx];
    return {
      inputSource: ch?.inputSource ?? 'tape',
      fader: ch?.fader ?? 0.75,
      mute: Boolean(ch?.mute),
    };
  });

  const re = ctx.kernel?.routingEngine;
  const cfg = ctx.session.universalRouting;
  const hasTapeSend = [0, 1, 2, 3].map((i) =>
    re
      ? re.hasActiveSourceSendToMaster(SOURCE_IDX_TAPE_BASE + i, true)
      : hasActiveUniversalSourceSendToMaster(cfg, `tape-${i + 1}`, true)
  );
  const hasChPreSend = [0, 1, 2, 3].map((i) =>
    re
      ? re.hasActiveSourceSendToMaster(SOURCE_IDX_CH_BASE + i, false)
      : hasActiveUniversalSourceSendToMaster(cfg, `ch-${i + 1}`, false)
  );

  const chPreFader =
    routingSummary.channelInsertUpToPreFader ?? routingSummary.channelInsertUpToPostEq;
  const mainBusAndMasterDelaySamples =
    routingSummary.mainBusCompensatorSamples +
    routingSummary.machineBusLatencySamples +
    routingSummary.masterLatencySamples;

  return computeYamahaMt44MonitorDelayBreakdown({
    monitoringMode: ctx.session.monitoringMode,
    hostPhonesLevel: ctx.phonesLevelState,
    mm30PhonesLevel: mm30.phonesLevel ?? 0.7,
    mm30MasterFader: mm30.masterFader ?? 0.75,
    hasReflectiveFoil: yamahaExt.mt44.hasReflectiveFoil !== false,
    mt44TrackModes: trackModes,
    pb44ReplayCordSourceIdx: cordIdx,
    mm30Channels: mmChannels,
    tapePlaybackInsertLatency: routingSummary.tapePlaybackInsertLatency,
    channelInsertUpToPreFader: chPreFader,
    chPreFaderSendLatency: routingSummary.channelPreFaderSendLatency ?? chPreFader,
    channelInsertAll: routingSummary.channelInsertAll,
    hasTapeDirectSendToMaster: hasTapeSend,
    hasChPreFaderSendToMaster: hasChPreSend,
    mainBusAndMasterDelaySamples,
  });
}

export function computeClarionExtensionMonitorDelayBreakdown(
  ctx: Pick<ActiveMonitorDelayContext, 'session' | 'phonesLevelState' | 'kernel'>,
  clarionExt: Clarion5500SystemSessionExtension,
  routingSummary: RoutingConfigLatencySummary,
  hostPhonesLevelOverride?: number
): MonitorDelayBreakdown {
  const re = ctx.kernel?.routingEngine;
  const cfg = ctx.session.universalRouting;
  const hasChSend = [0, 1, 2, 3].map((i) =>
    re
      ? re.hasActiveSourceSendToMaster(SOURCE_IDX_CH_BASE + i, true)
      : hasActiveUniversalSourceSendToMaster(cfg, `ch-${i + 1}`, true)
  );
  const hasChPreSend = [0, 1, 2, 3].map((i) =>
    re
      ? re.hasActiveSourceSendToMaster(SOURCE_IDX_CH_BASE + i, false)
      : hasActiveUniversalSourceSendToMaster(cfg, `ch-${i + 1}`, false)
  );
  const xdModes = [0, 1, 2, 3].map((i) => clarionExt.xd5500.channels[i]?.mode ?? 'play');
  const xdIoLevels = [0, 1, 2, 3].map(
    (i) => clarionExt.xd5500.channels[i]?.inputOutputLevel ?? 0.75
  );
  const xaChannels = [0, 1, 2, 3].map((i) => {
    const ch = clarionExt.xa5500.channels[i];
    return {
      inputSource: ch?.inputSource ?? 'xd-tape',
      fader: ch?.fader ?? 0.75,
      monitorLevel: ch?.monitorLevel ?? 0.7,
      mute: Boolean(ch?.mute),
      solo: Boolean(ch?.solo),
    };
  });
  const masterOnlyDelaySamples =
    routingSummary.mainBusCompensatorSamples + routingSummary.masterLatencySamples;

  return computeClarion5500MonitorDelayBreakdown({
    monitoringMode: ctx.session.monitoringMode,
    xdPowerOn: clarionExt.xd5500.powerOn !== false,
    xaPowerOn: clarionExt.xa5500.powerOn !== false,
    speakerMonitorEnabled: Boolean(clarionExt.xa5500.speakerMonitorEnabled),
    hostPhonesLevel: hostPhonesLevelOverride ?? ctx.phonesLevelState,
    xaPhonesLevel: clarionExt.xa5500.phonesLevel ?? 0.7,
    monitorFromStereoDeck: Boolean(clarionExt.xa5500.stereoDeck?.monitorFromDeck),
    xaMasterLevel: clarionExt.xa5500.masterLevel ?? 0.8,
    xdTracksToXaChannels: clarionExt.interconnect?.xdTracksToXaChannels !== false,
    xdMixOutToXaAux: Boolean(clarionExt.interconnect?.xdMixOutToXaAux),
    xdSendLoopToXaEcho: clarionExt.interconnect?.xdSendLoopToXaEcho !== false,
    xdMixDownEnabled: Boolean(clarionExt.xd5500.mixDownEnabled),
    xdOutputMasterLevel: clarionExt.xd5500.outputMasterLevel ?? 0.8,
    xaEchoActive:
      clarionExt.xa5500.echo.mode !== 'off' && clarionExt.xa5500.echo.level > 0.005,
    xdChannelModes: xdModes,
    xdIoLevels,
    xaChannels,
    chInsertUpToPostEq: routingSummary.channelInsertUpToPostEq,
    chPreFaderSendLatency:
      routingSummary.channelPreFaderSendLatency ?? routingSummary.channelInsertUpToPostEq,
    chAllSendLatency:
      routingSummary.channelAllSendLatency ?? routingSummary.channelInsertUpToPostEq,
    hasChSendToMaster: hasChSend,
    hasChPreFaderSendToMaster: hasChPreSend,
    masterOnlyDelaySamples,
  });
}

export function computeActiveMonitorDelayBreakdown(
  ctx: ActiveMonitorDelayContext,
  routingSummary: RoutingConfigLatencySummary
): MonitorDelayBreakdown {
  const masterDelay =
    routingSummary.mainBusCompensatorSamples +
    routingSummary.machineBusLatencySamples +
    routingSummary.masterLatencySamples;
  const machineId = ctx.hardwareConfig.identity.machineId;
  const chCount = Math.min(
    ctx.hardwareConfig.controls.channelCount,
    ctx.session.mixer.channels.length
  );

  let maxTapeChInsert = 0;
  let maxExtChInsertAll = 0;
  for (let i = 0; i < chCount; i++) {
    const ch = ctx.session.mixer.channels[i];
    if (!ch || ch.mute) continue;
    if (ch.inputSelect === 'tape') {
      const lat = routingSummary.channelInsertAll[i] ?? 0;
      if (lat > maxTapeChInsert) maxTapeChInsert = lat;
    } else if (isExternalChannelInput(ch.inputSelect)) {
      const lat = routingSummary.channelInsertAll[i] ?? 0;
      if (lat > maxExtChInsertAll) maxExtChInsertAll = lat;
    }
  }

  let maxTapePbInsert = 0;
  for (let trk = 0; trk < routingSummary.tapePlaybackInsertLatency.length; trk++) {
    const lat = routingSummary.tapePlaybackInsertLatency[trk] ?? 0;
    if (lat > maxTapePbInsert) maxTapePbInsert = lat;
  }

  const phonesOn = ctx.phonesLevelState > 0.005;

  if (machineId === 'fostex-250') {
    const phonesSource = ctx.session.fostexPhonesSource ?? 'monmix';
    if (phonesSource === 'off' || !phonesOn) {
      return {
        activeMonitorPlaybackDelaySamples: 0,
        activeMonitorInputChannelDelaySamples: 0,
      };
    }
    if (phonesSource === 'monmix') {
      const recStates = ctx.session.trackRecStates ?? ['safe', 'safe', 'safe', 'safe'];
      let maxRecChDelay = 0;
      for (let i = 0; i < chCount; i++) {
        const ch = ctx.session.mixer.channels[i];
        if (!ch || !isExternalChannelInput(ch.inputSelect)) continue;
        const busL = ch.busLAssign;
        const busR = ch.busRAssign;
        const armedViaBus =
          (busL !== 'off' && recStates[busL - 1] !== 'safe') ||
          (busR !== 'off' && recStates[busR - 1] !== 'safe') ||
          ch.recArmed;
        if (!armedViaBus) continue;
        const chLat = routingSummary.channelInsertAll[i] ?? 0;
        const busLat = ch.directOutToRecordIn ? 0 : routingSummary.machineBusLatencySamples;
        const total = chLat + busLat;
        if (total > maxRecChDelay) maxRecChDelay = total;
      }
      return {
        activeMonitorPlaybackDelaySamples: maxTapePbInsert,
        activeMonitorInputChannelDelaySamples: maxRecChDelay,
      };
    }
    // BUS 1-4 taps pre-Master
    return {
      activeMonitorPlaybackDelaySamples:
        maxTapeChInsert + maxTapePbInsert + routingSummary.machineBusLatencySamples,
      activeMonitorInputChannelDelaySamples:
        maxExtChInsertAll + routingSummary.machineBusLatencySamples,
    };
  }

  if (machineId === 'yamaha-mt44') {
    return computeYamahaExtensionMonitorDelayBreakdown(
      ctx,
      ctx.getYamahaMt44Extension(),
      routingSummary
    );
  }

  if (machineId === 'fostex-x15') {
    const fostexExt = ctx.session.machineExtensions?.['fostex-x15'];
    let x15TapeChInsert = 0;
    let x15ExtChInsert = 0;
    let hasExtInput = false;
    for (let i = 0; i < Math.min(2, chCount); i++) {
      const xCh = fostexExt?.channels?.[i];
      const sessCh = ctx.session.mixer.channels[i];
      if (sessCh?.mute) continue;
      const mode = xCh
        ? xCh.inputSelect
        : !sessCh || sessCh.inputSelect === 'off'
        ? 'off'
        : sessCh.inputSelect === 'tape'
        ? 'remix'
        : 'mic';
      const lat = routingSummary.channelInsertAll[i] ?? 0;
      if (mode === 'remix') {
        if (lat > x15TapeChInsert) x15TapeChInsert = lat;
      } else if (mode === 'mic' || mode === 'line') {
        hasExtInput = true;
        if (lat > x15ExtChInsert) x15ExtChInsert = lat;
      }
    }
    return {
      activeMonitorPlaybackDelaySamples: masterDelay + x15TapeChInsert + maxTapePbInsert,
      activeMonitorInputChannelDelaySamples: hasExtInput ? masterDelay + x15ExtChInsert : 0,
    };
  }

  if (machineId === 'cutec-mr402') {
    const cutecExt = ctx.session.machineExtensions?.['cutec-mr402'];
    const cutecMode = cutecExt?.monitorMode ?? 'mixdown';
    const monTracks = cutecExt?.monitorTracks;
    let anyMonitoredRecTrack = false;
    for (let i = 0; i < Math.min(4, chCount); i++) {
      const cCh = cutecExt?.channels?.[i];
      const status = cCh
        ? cCh.status
        : ctx.session.mixer.channels[i]?.recArmed
        ? 'record'
        : 'play';
      const monOn = monTracks ? monTracks[i] !== false : true;
      if (status === 'record' && monOn) {
        anyMonitoredRecTrack = true;
        break;
      }
    }

    let maxPlayDelay = 0;
    let maxRecChDelay = 0;
    for (let i = 0; i < Math.min(4, chCount); i++) {
      const cCh = cutecExt?.channels?.[i];
      const status = cCh
        ? cCh.status
        : ctx.session.mixer.channels[i]?.recArmed
        ? 'record'
        : 'play';
      const monOn = monTracks ? monTracks[i] !== false : true;
      const postPreLat = routingSummary.channelInsertUpToPostPreamp[i] ?? 0;
      const postEqUpToLat = routingSummary.channelInsertUpToPostEq[i] ?? 0;
      const postEqOnlyLat = Math.max(0, postEqUpToLat - postPreLat);
      const tapePbLat = routingSummary.tapePlaybackInsertLatency[i] ?? 0;

      if (cutecMode === 'mixdown') {
        if (status === 'play') {
          const pbDelay = tapePbLat + postEqOnlyLat;
          if (pbDelay > maxPlayDelay) maxPlayDelay = pbDelay;
        }
      } else {
        if (
          (status === 'play' && monOn) ||
          (status === 'send' && (monOn || anyMonitoredRecTrack))
        ) {
          const pbDelay = tapePbLat + postEqOnlyLat;
          if (pbDelay > maxPlayDelay) maxPlayDelay = pbDelay;
        }
        if (status === 'record' && monOn) {
          if (postEqUpToLat > maxRecChDelay) maxRecChDelay = postEqUpToLat;
        } else if (status === 'send' && anyMonitoredRecTrack) {
          if (postPreLat > maxRecChDelay) maxRecChDelay = postPreLat;
        }
      }
    }
    return {
      activeMonitorPlaybackDelaySamples:
        cutecMode === 'mixdown' ? masterDelay + maxPlayDelay : maxPlayDelay,
      activeMonitorInputChannelDelaySamples: cutecMode === 'monitor' ? maxRecChDelay : 0,
    };
  }

  if (machineId === 'clarion-5500') {
    return computeClarionExtensionMonitorDelayBreakdown(
      ctx,
      ctx.getClarion5500Extension(),
      routingSummary
    );
  }

  // Classic 4/6-ch Portastudios (teac-144, tascam-244, tascam-246)
  const mode = ctx.session.monitoringMode;
  let activeMonitorPlaybackDelaySamples = 0;
  if (mode === 'remix') {
    activeMonitorPlaybackDelaySamples = masterDelay + maxTapeChInsert + maxTapePbInsert;
  } else if (mode === 'cue') {
    activeMonitorPlaybackDelaySamples = maxTapePbInsert;
  }

  let activeMonitorInputChannelDelaySamples = 0;
  const extChannels = ctx.session.mixer.channels
    .slice(0, chCount)
    .map((c, idx) => ({ c, idx }))
    .filter(({ c }) => Boolean(c) && isExternalChannelInput(c.inputSelect));

  for (let k = 0; k < extChannels.length; k++) {
    const { c, idx } = extChannels[k];
    if (c.monitorEnabled) {
      if ((c.monitorLevel ?? 0) > 0.005) {
        const d =
          c.monitorSource === 'channel' ? (routingSummary.channelInsertUpToPostEq[idx] ?? 0) : 0;
        if (d > activeMonitorInputChannelDelaySamples) {
          activeMonitorInputChannelDelaySamples = d;
        }
      }
    } else if (mode === 'remix' && !c.mute) {
      const d = masterDelay + (routingSummary.channelInsertAll[idx] ?? 0);
      if (d > activeMonitorInputChannelDelaySamples) {
        activeMonitorInputChannelDelaySamples = d;
      }
    }
  }

  return {
    activeMonitorPlaybackDelaySamples,
    activeMonitorInputChannelDelaySamples,
  };
}
