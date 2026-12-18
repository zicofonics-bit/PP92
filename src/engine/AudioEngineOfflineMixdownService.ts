import { PROJECT_PCM_BIT_DEPTH, PROJECT_SAMPLE_RATE } from '../audio/AudioStandard';
import { encodePcmWav } from '../audio/wavEncoder';
import type { CassetteState, SparseTapeMedium } from '../cassette/Cassette';
import type { TapeCompatibilityAnalysis } from '../cassette/TapeCompatibility';
import { metersToNominalSeconds } from '../cassette/TapePosition';
import {
  type CalibrationOscillatorKernelState,
  Tascam244DspKernel,
} from '../dsp/tape/TapeCoreKernel';
import { isExternalChannelInput } from '../machines/Machine';
import type { PortastudioHardwareConfig } from '../machines/MachineHardwareConfig';
import type { Clarion5500SystemSessionExtension } from '../machines/clarion5500/Clarion5500Types';
import type { CutecMr402SystemSessionExtension } from '../machines/cutecMr402/CutecMr402Types';
import type { FostexX15SystemSessionExtension } from '../machines/fostexX15/FostexX15Types';
import type { Mm30SessionState } from '../machines/yamahaMt44/Mm30MixerUnit';
import type { YamahaMt44SystemSessionExtension } from '../machines/yamahaMt44/YamahaMt44Types';
import {
  cloneUniversalRoutingConfig,
  type UniversalRoutingGraphConfig,
} from '../routing/UniversalRoutingTypes';
import {
  type AutomationHardwareContext,
  type CaseAutomationState,
  resolveAutomationStateForOfflinePlayback,
  sanitizeCaseAutomationState,
} from '../session/CaseAutomation';
import { createExternalStereoSupport, type ExternalStereoSupport } from '../session/ExternalMixdown';
import {
  normalizeClarion5500SystemSessionExtension,
  normalizeFostexX15SystemSessionExtension,
  normalizeYamahaMt44SystemSessionExtension,
} from '../session/MachineSessionExtensions';
import {
  measureStereoAudioMetrics,
  type MixdownAudioMetrics,
  type MixdownExportConfig,
  type MixdownVersionRecord,
} from '../session/MixdownExporter';
import type { Tascam244Session } from '../session/Session';
import type { OfflineMixdownProgress, OfflineMixdownReadiness } from './AudioEngineTypes';
import { renderKernelOffline, renderKernelOfflineAsync } from './OfflineRenderer';
import { extractTransportControls, TransportEngine } from './TransportEngine';

export interface OfflineMixdownOptions {
  versionNumber?: number;
  mixName?: string;
  notes?: string;
  includeEffectTails?: boolean;
  exportConfig?: MixdownExportConfig;
}

export interface OfflineMixdownAsyncOptions extends OfflineMixdownOptions {
  signal?: AbortSignal;
  onProgress?: (progress: OfflineMixdownProgress) => void;
}

export interface OfflineMixdownResult {
  wavBlob: Blob;
  externalSupport: ExternalStereoSupport;
  versionRecord: MixdownVersionRecord;
  metrics: MixdownAudioMetrics;
  warnings: string[];
  tailSecondsAdded: number;
}

export interface PreparedOfflineMixdownContext {
  startedAtIso: string;
  readiness: OfflineMixdownReadiness;
  maxEndMeters: number;
  programSamples: number;
  offKernel: Tascam244DspKernel;
  estimatedTailSec: number;
}

export interface OfflineMixdownHost {
  readonly hardwareConfig: PortastudioHardwareConfig;
  readonly session: Tascam244Session;
  readonly cassette: CassetteState;
  readonly secondaryCassette: CassetteState | null;
  readonly tape: SparseTapeMedium;
  readonly secondaryTape: SparseTapeMedium | null;
  readonly transport: TransportEngine;
  readonly auxReturnGainState: number;
  readonly auxLoopbackState: boolean;
  getActiveNominalSpeedMetersPerSec(): number;
  getCassetteCompatibilityAnalysis(): TapeCompatibilityAnalysis;
  ensureUniversalRouting(): UniversalRoutingGraphConfig;
  getHeadCouplingPayload(): Parameters<Tascam244DspKernel['configureHeadCoupling']>[0];
  getCalibrationOscillatorPayload?(): CalibrationOscillatorKernelState | null;
  getAutomationState(): CaseAutomationState;
  getAutomationContext(): AutomationHardwareContext;
  getEffectiveCassetteBiasOffset(): number;
  isPrimaryTapeWriteProtected(): boolean;
  isSecondaryTapeWriteProtected(): boolean;
  getYamahaMt44Extension(): YamahaMt44SystemSessionExtension;
  getClarion5500Extension(): Clarion5500SystemSessionExtension;
  getFostexX15Extension(): FostexX15SystemSessionExtension;
  getCutecMr402Extension(): CutecMr402SystemSessionExtension;
  onMixdownFinalized(): void;
}

const TIME_FX_TYPES = new Set([
  'bbd-delay',
  'digital-pingpong-delay',
  'reverse-delay',
  'spring-reverb',
  'studio-plate-reverb',
  'reverse-reverb',
  'boss-rv3',
  'ehx-holy-grail',
  'alesis-midiverb-ii',
  'digitech-whammy-ips',
]);

export function estimateActiveEffectTailSeconds(host: OfflineMixdownHost): number {
  let maxTailSec = 0;
  const routing = host.ensureUniversalRouting();
  for (const slot of routing.processorSlots) {
    if (slot.bypassed || !TIME_FX_TYPES.has(slot.processorType)) continue;
    if (
      slot.processorType === 'spring-reverb' ||
      slot.processorType === 'studio-plate-reverb' ||
      slot.processorType === 'reverse-reverb' ||
      slot.processorType === 'ehx-holy-grail' ||
      slot.processorType === 'alesis-midiverb-ii' ||
      slot.processorType === 'boss-rv3'
    ) {
      const decay = Number(
        slot.params?.decay ?? slot.params?.reverb ?? slot.params?.decaySeconds ?? 0.55
      );
      maxTailSec = Math.max(maxTailSec, Math.min(5.0, 1.2 + decay * 2.8));
    } else {
      const delayMs = Number(
        slot.params?.delayMs ??
          slot.params?.timeMs ??
          Number(slot.params?.delayTime ?? 0.45) * 1200
      );
      const fb = Number(slot.params?.feedback ?? 0.4);
      const repeatsTail =
        (Math.max(80, delayMs) / 1000) * (1 + Math.min(0.9, Math.max(0, fb)) * 5.0);
      maxTailSec = Math.max(maxTailSec, Math.min(5.0, repeatsTail));
    }
  }
  if (host.hardwareConfig.identity.machineId === 'clarion-5500') {
    const clarion = host.getClarion5500Extension();
    if (clarion.xa5500.echo.mode !== 'off' && clarion.xa5500.echo.level > 0.01) {
      const delaySec = Math.max(0.05, clarion.xa5500.echo.delayMs / 1000);
      const rep = Math.max(0, Math.min(0.95, clarion.xa5500.echo.repeat));
      maxTailSec = Math.max(maxTailSec, Math.min(4.5, delaySec * (2 + rep * 6)));
    }
  } else if (host.hardwareConfig.identity.machineId === 'yamaha-mt44') {
    const yamaha = host.getYamahaMt44Extension();
    const mm30 = yamaha.mm30 as unknown as Mm30SessionState | undefined;
    if (mm30?.echo?.enabled && mm30.echo.level > 0.01) {
      maxTailSec = Math.max(maxTailSec, 2.5);
    }
  }
  if (host.auxReturnGainState > 0.02 && host.auxLoopbackState) {
    maxTailSec = Math.max(maxTailSec, 1.5);
  }
  return maxTailSec;
}

export function analyzeOfflineMixdownReadiness(host: OfflineMixdownHost): OfflineMixdownReadiness {
  const compat = host.getCassetteCompatibilityAnalysis();
  const blockedReason =
    !compat.canMountNormally && !compat.canMountWithExperimentalLab
      ? compat.blockedReason ??
        'No es posible realizar mixdown offline de un soporte físicamente incompatible.'
      : undefined;

  const externalLiveWarnings: string[] = [];
  const machineId = host.hardwareConfig.identity.machineId;
  if (machineId === 'fostex-x15') {
    const x15 = host.getFostexX15Extension();
    x15.channels.forEach((ch, idx) => {
      if (ch.inputSelect !== 'remix' && ch.fader > 0.005) {
        externalLiveWarnings.push(
          `Canal ${idx === 0 ? 'A' : 'B'} (Fostex X-15) está en entrada externa "${ch.inputSelect.toUpperCase()}": el render offline no procesa entradas en vivo no grabadas en cinta.`
        );
      }
    });
  } else if (machineId === 'yamaha-mt44') {
    const ym = host.getYamahaMt44Extension();
    const mm30 = ym.mm30 as unknown as Mm30SessionState | undefined;
    mm30?.channels.forEach((ch, idx) => {
      if (ch.inputSource === 'mic-line' && !ch.mute && ch.fader > 0.005) {
        externalLiveWarnings.push(
          `MM30 Canal ${idx + 1} tiene entrada externa (${ch.inputSource.toUpperCase()}) activa sin grabar en cinta.`
        );
      }
    });
    if ((mm30?.auxInLevel ?? 0) > 0.01) {
      externalLiveWarnings.push(
        'MM30 AUX IN tiene nivel activo: las señales externas en vivo requieren grabarse en cinta o usar Mixdown en Tiempo Real.'
      );
    }
  } else if (machineId === 'clarion-5500') {
    const cl = host.getClarion5500Extension();
    cl.xa5500.channels.forEach((ch, idx) => {
      if (
        (ch.inputSource === 'mic-line' ||
          ch.inputSource === 'guitar-hi-z' ||
          ch.inputSource === 'aux') &&
        !ch.mute &&
        ch.fader > 0.005
      ) {
        externalLiveWarnings.push(
          `XA-5500 Canal ${idx + 1} tiene entrada externa (${ch.inputSource.toUpperCase()}) activa sin grabar en cinta.`
        );
      }
    });
  } else if (machineId === 'cutec-mr402') {
    const cutec = host.getCutecMr402Extension();
    cutec.channels.forEach((ch, idx) => {
      if (ch.status === 'record' && ch.recordLevel > 0.005) {
        externalLiveWarnings.push(
          `CUTEC MR402 Canal ${idx + 1} está en RECORD: grabá en tiempo real o pasalo a PLAY para mezclarlo al MIXDOWN OUT offline.`
        );
      } else if (ch.status === 'send' && ch.outputLevel > 0.005) {
        externalLiveWarnings.push(
          `CUTEC MR402 Canal ${idx + 1} está en SEND y no ingresa al bus estéreo MIXDOWN OUT.`
        );
      }
    });
  } else {
    host.session.mixer.channels.forEach((ch, idx) => {
      const activeRouting =
        ch.fader > 0.005 ||
        ch.auxGain > 0.005 ||
        (ch.aux2Gain ?? 0) > 0.005 ||
        Boolean(ch.monitorEnabled);
      if (!ch.mute && isExternalChannelInput(ch.inputSelect) && activeRouting) {
        externalLiveWarnings.push(
          `Canal ${idx + 1} está en entrada externa (${ch.inputSelect.toUpperCase()}): grabá su señal en una pista o usá Mixdown en Tiempo Real para incluirla.`
        );
      }
    });
    if (
      host.hardwareConfig.controls.hasDualAuxIn &&
      ((host.session.mixer.auxIn1Level ?? 0) > 0.01 ||
        (host.session.mixer.auxIn2Level ?? 0) > 0.01) &&
      !host.auxLoopbackState
    ) {
      externalLiveWarnings.push(
        'Entradas AUX IN 1/2 activas sin retorno interno: si usás procesadores externos en vivo, capturá en tiempo real o grabá el retorno en cinta.'
      );
    }
  }

  const maxEndMeters = host.session.tracks.reduce(
    (acc, tr) => Math.max(acc, ...tr.recordings.map((r) => r.endPosition), 0),
    0
  );
  const hasRecordedTracks = maxEndMeters > 0;
  if (!hasRecordedTracks) {
    externalLiveWarnings.push('No hay pasajes grabados en las pistas del casete actual.');
  }

  return {
    ready: !blockedReason,
    blockedReason,
    externalLiveWarnings,
    activeTailSecondsEstimate: estimateActiveEffectTailSeconds(host),
    hasRecordedTracks,
  };
}

export function prepareOfflineMixdownContext(
  host: OfflineMixdownHost,
  options?: { includeEffectTails?: boolean }
): PreparedOfflineMixdownContext {
  const startedAtIso = new Date().toISOString();
  const readiness = analyzeOfflineMixdownReadiness(host);
  if (!readiness.ready) {
    throw new Error(
      readiness.blockedReason ??
        'No es posible realizar mixdown offline de un soporte físicamente incompatible.'
    );
  }
  const maxEndMeters = host.session.tracks.reduce(
    (acc, tr) => Math.max(acc, ...tr.recordings.map((r) => r.endPosition), 0),
    0
  );
  const snap = host.transport.getSnapshot();
  const effectivePitch =
    !host.hardwareConfig.controls.hasPitchEnableSwitch || snap.pitchEnabled !== false
      ? snap.pitchFraction
      : 0;
  const rate = Math.max(0.25, 1 + effectivePitch);
  const activeSpeed = host.getActiveNominalSpeedMetersPerSec();
  const durationSec = Math.max(2, metersToNominalSeconds(maxEndMeters, activeSpeed) / rate);
  const programSamples = Math.ceil(durationSec * host.session.sampleRate);

  const offTransport = new TransportEngine(
    host.cassette.totalLengthMeters,
    host.hardwareConfig.transport,
    host.hardwareConfig.cassette.defaultFormatSpec,
    extractTransportControls(host.hardwareConfig.controls)
  );
  offTransport.setPitch(snap.pitchFraction);
  if (host.hardwareConfig.controls.hasPitchEnableSwitch && snap.pitchEnabled !== undefined) {
    offTransport.setPitchEnabled(snap.pitchEnabled);
  }
  if (host.hardwareConfig.controls.hasDualTapeSpeed) {
    offTransport.setTapeSpeedIps(host.transport.getTapeSpeedIps());
  }
  const offKernel = new Tascam244DspKernel(
    host.session.sampleRate,
    host.tape,
    offTransport,
    host.hardwareConfig,
    host.secondaryTape
  );
  offKernel.setMonitoringMode('remix');
  offKernel.setDbxEnabled(host.session.mixer.dbxGlobalEnabled);
  offKernel.setDbxTrackSwitches(
    host.session.mixer.dbxTracks12Enabled ?? true,
    host.session.mixer.dbxTracks34Enabled ?? true,
    Boolean(host.session.mixer.dbxTrack4SyncBypass)
  );
  offKernel.setDolbyCServiceBypass(Boolean(host.session.mixer.dolbyCServiceBypass));
  offKernel.setFostexAuxInLevels(
    host.session.mixer.auxIn1Level ?? 1,
    host.session.mixer.auxIn2Level ?? 1,
    true
  );
  offKernel.setMasterFader(host.session.mixer.masterFader, true);
  offKernel.setAuxReturnGain(host.auxReturnGainState, true);
  offKernel.aux.setLoopbackEnabled(host.auxLoopbackState);
  offKernel.aux2.setLoopbackEnabled(host.auxLoopbackState);
  offKernel.setUniversalRoutingConfig(host.ensureUniversalRouting(), true);
  offKernel.configureHeadCoupling(host.getHeadCouplingPayload());
  offKernel.setCalibrationOscillatorState(host.getCalibrationOscillatorPayload?.() ?? null);
  offKernel.setAutomationState(resolveAutomationStateForOfflinePlayback(host.getAutomationState()));
  if (host.hardwareConfig.identity.machineId === 'yamaha-mt44') {
    const mixExt = normalizeYamahaMt44SystemSessionExtension(host.getYamahaMt44Extension());
    // En mixdown offline desde cinta, todas las pistas del MT44 deben reproducirse en modo PLAY
    const offExt: YamahaMt44SystemSessionExtension = {
      ...mixExt,
      mt44: {
        ...mixExt.mt44,
        recMuteActive: false,
        tracks: mixExt.mt44.tracks.map((tr) => ({
          ...tr,
          mode: 'play',
        })) as YamahaMt44SystemSessionExtension['mt44']['tracks'],
      },
    };
    offKernel.applyYamahaMt44Extension(offExt);
  } else if (host.hardwareConfig.identity.machineId === 'clarion-5500') {
    const mixClarion = normalizeClarion5500SystemSessionExtension(host.getClarion5500Extension());
    // En mixdown offline desde cinta, todas las pistas del XD-5500 deben reproducirse sin punch-in ni monitorización de entrada
    const offClarion: Clarion5500SystemSessionExtension = {
      ...mixClarion,
      xd5500: {
        ...mixClarion.xd5500,
        punchInArmed: false,
        channels: mixClarion.xd5500.channels.map((ch) => ({
          ...ch,
          mode: ch.mode === 'rec' ? 'play' : ch.mode,
        })) as Clarion5500SystemSessionExtension['xd5500']['channels'],
      },
      interconnect: {
        ...mixClarion.interconnect,
        xaMasterOutToXdRecord: false,
      },
    };
    offKernel.applyClarion5500Extension(offClarion);
  } else if (host.hardwareConfig.identity.machineId === 'fostex-x15') {
    const mixX15 = normalizeFostexX15SystemSessionExtension(host.getFostexX15Extension());
    // En mixdown offline desde cinta, ninguna pista del X-15 debe quedar armada en grabación (evitar silenciamiento 2-head)
    const offX15: FostexX15SystemSessionExtension = {
      ...mixX15,
      channels: [
        { ...mixX15.channels[0], recAssign: 'safe' },
        { ...mixX15.channels[1], recAssign: 'safe' },
      ],
    };
    offKernel.applyFostexX15Extension(offX15, true);
  } else if (host.hardwareConfig.identity.machineId === 'cutec-mr402') {
    const mixCutec = host.getCutecMr402Extension();
    // En mixdown offline desde cinta, todas las pistas RECORD del MR402 deben reproducirse en PLAY sin punch remoto
    const offCutec: CutecMr402SystemSessionExtension = {
      ...mixCutec,
      powerOn: true,
      cassetteInserted: true,
      remotePunchActive: false,
      channels: mixCutec.channels.map((ch) => ({
        ...ch,
        status: ch.status === 'record' ? 'play' : ch.status,
      })) as CutecMr402SystemSessionExtension['channels'],
    };
    offKernel.applyCutecMr402Extension(offCutec, true);
  }
  offKernel.setCassetteProfile(
    host.cassette.formulationId,
    host.getEffectiveCassetteBiasOffset(),
    host.cassette.magneticState.coercivityRetention,
    host.cassette.defects,
    host.cassette.recordedCalibrationTrimDb ?? 0,
    host.isPrimaryTapeWriteProtected()
  );
  if (host.hardwareConfig.controls.hasSecondaryStereoDeck && host.secondaryCassette) {
    offKernel.setSecondaryCassetteProfile(
      host.secondaryCassette.magneticState.coercivityRetention,
      host.secondaryCassette.defects,
      host.isSecondaryTapeWriteProtected(),
      host.secondaryCassette.recordedCalibrationTrimDb ?? 0
    );
  }
  for (let i = 0; i < host.session.mixer.channels.length; i++) {
    offKernel.setChannelState(
      i,
      {
        ...host.session.mixer.channels[i],
        monitorEnabled: false,
        monitorLevel: 0,
      },
      true
    );
  }

  offTransport.pressPlay();
  const estimatedTailSec =
    options?.includeEffectTails === false ? 0 : readiness.activeTailSecondsEstimate;

  return {
    startedAtIso,
    readiness,
    maxEndMeters,
    programSamples,
    offKernel,
    estimatedTailSec,
  };
}

export function muteOfflineTailSources(
  host: OfflineMixdownHost,
  offKernel: Tascam244DspKernel
): void {
  // Mute tape read cleanly so reverb/delay/echo tails ring out without tape hiss
  offKernel.setOfflineTapeReadMuted(true);
  offKernel.setCalibrationOscillatorState(null);
  if (host.hardwareConfig.identity.machineId === 'yamaha-mt44') {
    const mixExt = normalizeYamahaMt44SystemSessionExtension(host.getYamahaMt44Extension());
    const mm30State = mixExt.mm30 as unknown as Mm30SessionState | undefined;
    offKernel.applyYamahaMt44Extension({
      ...mixExt,
      mt44: {
        ...mixExt.mt44,
        recMuteActive: false,
        tracks: mixExt.mt44.tracks.map((tr) => ({
          ...tr,
          mode: 'play',
        })) as YamahaMt44SystemSessionExtension['mt44']['tracks'],
      },
      mm30: mm30State
        ? ({
            ...mm30State,
            channels: mm30State.channels.map((ch) => ({
              ...ch,
              inputSource: 'off' as const,
            })),
          } as unknown as Record<string, unknown>)
        : mixExt.mm30,
    });
  } else if (host.hardwareConfig.identity.machineId === 'clarion-5500') {
    const mixClarion = normalizeClarion5500SystemSessionExtension(host.getClarion5500Extension());
    offKernel.applyClarion5500Extension({
      ...mixClarion,
      xd5500: {
        ...mixClarion.xd5500,
        punchInArmed: false,
        channels: mixClarion.xd5500.channels.map((ch) => ({
          ...ch,
          mode: ch.mode === 'rec' ? 'play' : ch.mode,
        })) as Clarion5500SystemSessionExtension['xd5500']['channels'],
      },
      xa5500: {
        ...mixClarion.xa5500,
        channels: mixClarion.xa5500.channels.map((ch) => ({
          ...ch,
          inputSource: 'off' as const,
        })) as unknown as Clarion5500SystemSessionExtension['xa5500']['channels'],
      },
      interconnect: {
        ...mixClarion.interconnect,
        xaMasterOutToXdRecord: false,
      },
    });
  } else if (host.hardwareConfig.identity.machineId === 'cutec-mr402') {
    const mixCutec = host.getCutecMr402Extension();
    offKernel.applyCutecMr402Extension(
      {
        ...mixCutec,
        powerOn: true,
        cassetteInserted: true,
        remotePunchActive: false,
        channels: mixCutec.channels.map((ch) => ({
          ...ch,
          status: 'play' as const,
          outputLevel: 0,
        })) as CutecMr402SystemSessionExtension['channels'],
      },
      true
    );
  }
}

export function trimAndMergeOfflineTail(
  renderedProgram: { left: Float32Array; right: Float32Array },
  tailRes: { left: Float32Array; right: Float32Array },
  programSamples: number,
  maxTailSamples: number
): { finalLeft: Float32Array; finalRight: Float32Array; tailSamplesAdded: number } {
  // Find last sample above -78 dBFS (~0.000125 linear) so we preserve full decay without dead silence
  const silenceThresh = 0.000125;
  let lastAudibleIdx = -1;
  for (let i = maxTailSamples - 1; i >= 0; i--) {
    if (Math.abs(tailRes.left[i]) > silenceThresh || Math.abs(tailRes.right[i]) > silenceThresh) {
      lastAudibleIdx = i;
      break;
    }
  }
  if (lastAudibleIdx < 0) {
    return {
      finalLeft: renderedProgram.left,
      finalRight: renderedProgram.right,
      tailSamplesAdded: 0,
    };
  }
  const tailSamplesAdded = Math.min(maxTailSamples, lastAudibleIdx + 1);
  const finalLeft = new Float32Array(programSamples + tailSamplesAdded);
  const finalRight = new Float32Array(programSamples + tailSamplesAdded);
  finalLeft.set(renderedProgram.left, 0);
  finalRight.set(renderedProgram.right, 0);
  finalLeft.set(tailRes.left.subarray(0, tailSamplesAdded), programSamples);
  finalRight.set(tailRes.right.subarray(0, tailSamplesAdded), programSamples);
  return { finalLeft, finalRight, tailSamplesAdded };
}

export function finalizeOfflineMixdownResult(
  host: OfflineMixdownHost,
  params: {
    deviceUsed: string;
    options?: OfflineMixdownOptions;
    startedAtIso: string;
    readiness: OfflineMixdownReadiness;
    maxEndMeters: number;
    offKernel: Tascam244DspKernel;
    finalLeft: Float32Array;
    finalRight: Float32Array;
    tailSamplesAdded: number;
  }
): OfflineMixdownResult {
  const {
    deviceUsed,
    options,
    startedAtIso,
    readiness,
    maxEndMeters,
    offKernel,
    finalLeft,
    finalRight,
    tailSamplesAdded,
  } = params;
  const totalSamples = finalLeft.length;
  const offlineOutCfg = offKernel.routingEngine.getOutputGain('output-offline-render');
  const offlineGain = offlineOutCfg.enabled ? offlineOutCfg.gain : 0;
  if (Math.abs(offlineGain - 1) > 1e-4) {
    for (let i = 0; i < totalSamples; i++) {
      finalLeft[i] *= offlineGain;
      finalRight[i] *= offlineGain;
    }
  }

  const sampleRate = host.session.sampleRate || PROJECT_SAMPLE_RATE;
  const wavArrayBuffer = encodePcmWav(
    [finalLeft, finalRight],
    sampleRate,
    PROJECT_PCM_BIT_DEPTH
  );
  const wavBlob = new Blob([wavArrayBuffer], { type: 'audio/wav' });
  const metrics = measureStereoAudioMetrics(finalLeft, finalRight, sampleRate);
  const endedAtIso = new Date().toISOString();
  const tailSecondsAdded = tailSamplesAdded / sampleRate;
  const warnings = [...readiness.externalLiveWarnings];
  if (metrics.hasClipping) {
    warnings.push(
      `Se detectaron ${metrics.clippedSamples} muestras con clipping en la mezcla offline.`
    );
  }

  const versionNumber = options?.versionNumber ?? 1;
  const mixName =
    options?.mixName?.trim() || `${host.cassette.shellState.label} — Mix Estéreo v${versionNumber}`;

  const externalSupport = createExternalStereoSupport({
    id: `ext-${Date.now()}`,
    title: mixName,
    deviceUsed,
    sourceMachineId: host.session.machineId,
    sourceCassetteId: host.cassette.id,
    sampleRate,
    left: finalLeft,
    right: finalRight,
  });

  const versionRecord: MixdownVersionRecord = {
    id: `mix-off-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    versionNumber,
    name: mixName,
    notes: options?.notes?.trim() ?? '',
    createdAtIso: endedAtIso,
    startedAtIso,
    endedAtIso,
    startMeters: 0,
    endMeters: maxEndMeters,
    captureMode: 'offline',
    machineId: host.session.machineId,
    sessionId: host.session.id,
    cassetteId: host.cassette.id,
    cassetteLabel: host.cassette.shellState.label,
    deviceUsed,
    sampleRate,
    bitDepth: 24,
    durationSeconds: totalSamples / sampleRate,
    leftChannel: finalLeft,
    rightChannel: finalRight,
    metrics,
    warnings,
    mixerSnapshot: JSON.parse(JSON.stringify(host.session.mixer)),
    routingSnapshot: cloneUniversalRoutingConfig(host.ensureUniversalRouting()),
    automationSnapshot: sanitizeCaseAutomationState(
      host.getAutomationState(),
      host.getAutomationContext()
    ),
    machineExtensionsSnapshot: host.session.machineExtensions
      ? JSON.parse(JSON.stringify(host.session.machineExtensions))
      : undefined,
    auxReturnGain: host.auxReturnGainState,
    auxLoopback: host.auxLoopbackState,
    tailSecondsAdded,
    externalLiveInputWarnings: readiness.externalLiveWarnings,
    ...(options?.exportConfig
      ? { exportConfig: JSON.parse(JSON.stringify(options.exportConfig)) }
      : {}),
    exports: [],
  };

  host.session.history.push({
    id: `op-mix-${Date.now()}`,
    timestampIso: endedAtIso,
    type: 'export-mixdown',
    detail: `Mixdown estéreo offline renderizado (${deviceUsed}, ${(totalSamples / sampleRate).toFixed(2)}s, pico ${metrics.peakDbfs.toFixed(1)} dBFS, ${sampleRate / 1000}kHz 24-bit PCM).`,
  });
  host.onMixdownFinalized();

  return {
    wavBlob,
    externalSupport,
    versionRecord,
    metrics,
    warnings,
    tailSecondsAdded,
  };
}

export function renderStereoMixdown(
  host: OfflineMixdownHost,
  deviceUsed = 'Grabador Estéreo Externo (CrO₂)',
  options?: OfflineMixdownOptions
): OfflineMixdownResult {
  const ctx = prepareOfflineMixdownContext(host, options);
  try {
    // Render with exact 128-sample AudioWorklet quantum for block-level parity
    const renderedProgram = renderKernelOffline({
      kernel: ctx.offKernel,
      totalSamples: ctx.programSamples,
      blockSize: 128,
      useLineOut: true,
    });

    let finalLeft = renderedProgram.left;
    let finalRight = renderedProgram.right;
    let tailSamplesAdded = 0;

    if (ctx.estimatedTailSec > 0) {
      muteOfflineTailSources(host, ctx.offKernel);
      const maxTailSamples = Math.ceil(ctx.estimatedTailSec * host.session.sampleRate);
      const tailRes = renderKernelOffline({
        kernel: ctx.offKernel,
        totalSamples: maxTailSamples,
        blockSize: 128,
        useLineOut: true,
      });
      const merged = trimAndMergeOfflineTail(
        renderedProgram,
        tailRes,
        ctx.programSamples,
        maxTailSamples
      );
      finalLeft = merged.finalLeft;
      finalRight = merged.finalRight;
      tailSamplesAdded = merged.tailSamplesAdded;
    }

    return finalizeOfflineMixdownResult(host, {
      deviceUsed,
      options,
      startedAtIso: ctx.startedAtIso,
      readiness: ctx.readiness,
      maxEndMeters: ctx.maxEndMeters,
      offKernel: ctx.offKernel,
      finalLeft,
      finalRight,
      tailSamplesAdded,
    });
  } finally {
    ctx.offKernel.dispose();
  }
}

export async function renderStereoMixdownAsync(
  host: OfflineMixdownHost,
  deviceUsed = 'Grabador Estéreo Externo (CrO₂)',
  options?: OfflineMixdownAsyncOptions
): Promise<OfflineMixdownResult> {
  if (options?.signal?.aborted) {
    throw typeof DOMException !== 'undefined'
      ? new DOMException('Mixdown offline cancelado por el usuario.', 'AbortError')
      : Object.assign(new Error('Mixdown offline cancelado por el usuario.'), {
          name: 'AbortError',
        });
  }
  const ctx = prepareOfflineMixdownContext(host, options);
  try {
    const hasTail = ctx.estimatedTailSec > 0;
    const maxTailSamples = hasTail
      ? Math.ceil(ctx.estimatedTailSec * host.session.sampleRate)
      : 0;
    const totalEstimatedSamples = ctx.programSamples + maxTailSamples;

    const renderedProgram = await renderKernelOfflineAsync({
      kernel: ctx.offKernel,
      totalSamples: ctx.programSamples,
      blockSize: 128,
      useLineOut: true,
      signal: options?.signal,
      onProgress: (done) => {
        options?.onProgress?.({
          phase: 'render',
          fraction: Math.min(0.92, (done / Math.max(1, totalEstimatedSamples)) * 0.92),
        });
      },
    });

    let finalLeft = renderedProgram.left;
    let finalRight = renderedProgram.right;
    let tailSamplesAdded = 0;

    if (hasTail && maxTailSamples > 0) {
      muteOfflineTailSources(host, ctx.offKernel);
      const tailRes = await renderKernelOfflineAsync({
        kernel: ctx.offKernel,
        totalSamples: maxTailSamples,
        blockSize: 128,
        useLineOut: true,
        signal: options?.signal,
        onProgress: (done) => {
          options?.onProgress?.({
            phase: 'tail',
            fraction: Math.min(
              0.94,
              ((ctx.programSamples + done) / Math.max(1, totalEstimatedSamples)) * 0.94
            ),
          });
        },
      });
      const merged = trimAndMergeOfflineTail(
        renderedProgram,
        tailRes,
        ctx.programSamples,
        maxTailSamples
      );
      finalLeft = merged.finalLeft;
      finalRight = merged.finalRight;
      tailSamplesAdded = merged.tailSamplesAdded;
    }

    if (options?.signal?.aborted) {
      throw typeof DOMException !== 'undefined'
        ? new DOMException('Mixdown offline cancelado por el usuario.', 'AbortError')
        : Object.assign(new Error('Mixdown offline cancelado por el usuario.'), {
            name: 'AbortError',
          });
    }

    options?.onProgress?.({ phase: 'encode', fraction: 0.96 });
    const result = finalizeOfflineMixdownResult(host, {
      deviceUsed,
      options,
      startedAtIso: ctx.startedAtIso,
      readiness: ctx.readiness,
      maxEndMeters: ctx.maxEndMeters,
      offKernel: ctx.offKernel,
      finalLeft,
      finalRight,
      tailSamplesAdded,
    });
    options?.onProgress?.({ phase: 'encode', fraction: 1 });
    return result;
  } finally {
    ctx.offKernel.dispose();
  }
}
