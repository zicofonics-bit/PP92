import {
  defaultInstallableEffectRegistry,
  type InstallableEffectPackage,
  type InstallableEffectRegistry,
} from '../dsp/effects/EffectArchitecture';
import {
  DspProcessorRegistry,
  universalProcessorRegistry,
} from '../dsp/effects/ProcessorRegistry';
import type { InsertionPointLocation, MachineInsertionPointDescriptor } from '../machines/Machine';
import { defaultRomRegistry } from '../machines/rom/RomRegistry';
import type { InitialRomMachineId } from '../machines/rom/RomTypes';
import type { SignalChannelFormat } from './UniversalRoutingTypes';

export type EffectConnectionTarget =
  | { readonly kind: 'insert'; readonly pointId: string }
  | { readonly kind: 'aux-send'; readonly auxIndex: 1 | 2 }
  | { readonly kind: 'fx-return' }
  | { readonly kind: 'master-bus' };

export interface RomEffectConnectionCompatibilityResult {
  readonly compatible: boolean;
  readonly machineId: InitialRomMachineId;
  readonly effectType: string;
  readonly targetKind: EffectConnectionTarget['kind'];
  readonly targetId: string;
  readonly targetChannelFormat: SignalChannelFormat | null;
  readonly targetLocation: InsertionPointLocation | null;
  readonly connectionKind: 'physical-hardware-jack' | 'virtual-external' | 'none';
  readonly reasons: readonly string[];
}

function isFormatSupportedByPackage(
  pkg: InstallableEffectPackage,
  format: SignalChannelFormat
): boolean {
  return pkg.compatibilityRequirements.channelFormats.includes(format);
}

/**
 * Valida si un efecto (común o instalable de Nivel 3) puede conectarse físicamente
 * o mediante punto de inserción virtual en una ROM específica, respetando:
 * - puntos de inserción reales disponibles en ruta (`availableInSignalPath`),
 * - existencia y cantidad de envíos/retornos AUX de la máquina,
 * - compatibilidad mono/estéreo de ranuras y buses,
 * - restricciones declaradas por paquetes de Nivel 3.
 *
 * Nunca altera la configuración de enrutamiento de la ROM.
 */
export function validateEffectConnectionForRom(
  machineId: InitialRomMachineId,
  effectTypeOrPackage: string | InstallableEffectPackage,
  target: EffectConnectionTarget,
  registry: DspProcessorRegistry = universalProcessorRegistry,
  ecosystem: InstallableEffectRegistry = defaultInstallableEffectRegistry
): RomEffectConnectionCompatibilityResult {
  const rom = defaultRomRegistry.getRom(machineId);
  const phys = rom.physicalArchitecture;

  const pkg: InstallableEffectPackage | undefined =
    typeof effectTypeOrPackage === 'string'
      ? ecosystem.getPackageByEffectType(effectTypeOrPackage)
      : effectTypeOrPackage;

  const effectType =
    typeof effectTypeOrPackage === 'string'
      ? effectTypeOrPackage
      : effectTypeOrPackage.effectType;

  const reasons: string[] = [];

  if (typeof effectTypeOrPackage === 'string' && !registry.has(effectType) && !pkg) {
    return {
      compatible: false,
      machineId,
      effectType,
      targetKind: target.kind,
      targetId: target.kind === 'insert' ? target.pointId : target.kind,
      targetChannelFormat: null,
      targetLocation: null,
      connectionKind: 'none',
      reasons: [
        `El efecto "${effectType}" no está registrado actualmente en el motor ni instalado como paquete de Nivel 3.`,
      ],
    };
  }

  let resolvedPoint: MachineInsertionPointDescriptor | undefined;
  let targetChannelFormat: SignalChannelFormat | null = null;
  let targetLocation: InsertionPointLocation | null = null;
  let targetId = '';
  let connectionKind: 'physical-hardware-jack' | 'virtual-external' | 'none' = 'none';

  if (target.kind === 'insert') {
    targetId = target.pointId;
    resolvedPoint = phys.insertionPoints.find((p) => p.id === target.pointId);
    if (!resolvedPoint) {
      return {
        compatible: false,
        machineId,
        effectType,
        targetKind: target.kind,
        targetId,
        targetChannelFormat: null,
        targetLocation: null,
        connectionKind: 'none',
        reasons: [
          `El punto de inserción "${target.pointId}" no existe en la ROM "${rom.identity.shortName}".`,
        ],
      };
    }

    targetChannelFormat = resolvedPoint.channelFormat;
    targetLocation = resolvedPoint.location;
    connectionKind = resolvedPoint.physicalHardwareJack
      ? 'physical-hardware-jack'
      : 'virtual-external';

    if (!resolvedPoint.availableInSignalPath) {
      reasons.push(
        `El punto "${target.pointId}" (${resolvedPoint.location}) no está habilitado en el flujo de señal real de "${rom.identity.shortName}".`
      );
    }
  } else if (target.kind === 'aux-send') {
    targetId = `aux-send-${target.auxIndex}`;
    targetLocation = 'aux-bus';
    if (phys.auxSends <= 0) {
      return {
        compatible: false,
        machineId,
        effectType,
        targetKind: target.kind,
        targetId,
        targetChannelFormat: null,
        targetLocation,
        connectionKind: 'none',
        reasons: [
          `La máquina "${rom.identity.shortName}" carece de envíos AUX (${phys.sendsAndReturnsDescription}).`,
        ],
      };
    }
    if (target.auxIndex > phys.auxSends) {
      return {
        compatible: false,
        machineId,
        effectType,
        targetKind: target.kind,
        targetId,
        targetChannelFormat: null,
        targetLocation,
        connectionKind: 'none',
        reasons: [
          `La máquina "${rom.identity.shortName}" solo dispone de ${phys.auxSends} envío(s) AUX; AUX ${target.auxIndex} no existe.`,
        ],
      };
    }
    const auxPoint = phys.insertionPoints.find(
      (p) => p.location === 'aux-bus' && (p.scopeIndex === undefined || p.scopeIndex === target.auxIndex)
    );
    targetChannelFormat = auxPoint?.channelFormat ?? phys.auxFormat;
    connectionKind = auxPoint?.physicalHardwareJack ? 'physical-hardware-jack' : 'virtual-external';
    if (auxPoint && !auxPoint.availableInSignalPath) {
      reasons.push(
        `El bus AUX ${target.auxIndex} no está disponible en la ruta activa de señal de "${rom.identity.shortName}".`
      );
    }
  } else if (target.kind === 'fx-return') {
    targetId = 'fx-return';
    targetLocation = 'fx-return';
    const returnPoint = phys.insertionPoints.find((p) => p.location === 'fx-return');
    if (phys.auxReturns <= 0 && !returnPoint?.availableInSignalPath) {
      return {
        compatible: false,
        machineId,
        effectType,
        targetKind: target.kind,
        targetId,
        targetChannelFormat: null,
        targetLocation,
        connectionKind: 'none',
        reasons: [
          `La máquina "${rom.identity.shortName}" no posee retornos AUX físicos/activos (${phys.sendsAndReturnsDescription}).`,
        ],
      };
    }
    targetChannelFormat = returnPoint?.channelFormat ?? 'stereo';
    connectionKind = returnPoint?.physicalHardwareJack ? 'physical-hardware-jack' : 'virtual-external';
  } else {
    targetId = 'master:master-bus';
    targetLocation = 'master-bus';
    const masterPoint = phys.insertionPoints.find((p) => p.location === 'master-bus');
    if (!masterPoint || !masterPoint.availableInSignalPath) {
      return {
        compatible: false,
        machineId,
        effectType,
        targetKind: target.kind,
        targetId,
        targetChannelFormat: null,
        targetLocation,
        connectionKind: 'none',
        reasons: [
          `La máquina "${rom.identity.shortName}" no dispone de bus master activo para inserción.`,
        ],
      };
    }
    targetChannelFormat = masterPoint.channelFormat;
    connectionKind = masterPoint.physicalHardwareJack ? 'physical-hardware-jack' : 'virtual-external';
  }

  // Validación mono/estéreo del formato de canal
  if (targetChannelFormat) {
    const formatSupported = pkg
      ? isFormatSupportedByPackage(pkg, targetChannelFormat) &&
        (!registry.has(effectType) || registry.isCompatibleWithFormat(effectType, targetChannelFormat))
      : registry.isCompatibleWithFormat(effectType, targetChannelFormat);

    if (!formatSupported) {
      reasons.push(
        `Incompatibilidad de formato: el efecto "${effectType}" no admite destino ${targetChannelFormat} (${targetId}).`
      );
    }
  }

  // Validación de requisitos específicos de paquete instalable de Nivel 3
  if (pkg) {
    const req = pkg.compatibilityRequirements;
    if (req.requiresAuxBus && phys.auxSends <= 0) {
      reasons.push(
        `El paquete "${pkg.packageId}" requiere bus AUX, pero "${rom.identity.shortName}" tiene auxSends = 0.`
      );
    }
    if (
      req.allowedLocations &&
      req.allowedLocations.length > 0 &&
      targetLocation &&
      !req.allowedLocations.includes(targetLocation)
    ) {
      reasons.push(
        `El paquete "${pkg.packageId}" restringe ubicaciones a [${req.allowedLocations.join(', ')}]; destino "${targetLocation}" no permitido.`
      );
    }
  }

  if (reasons.length === 0) {
    reasons.push(
      `Conexión compatible en "${rom.identity.shortName}" (${targetId}, ${targetChannelFormat ?? 'mono'}, ${connectionKind}).`
    );
  }

  return {
    compatible: reasons.length === 1 && reasons[0].startsWith('Conexión compatible'),
    machineId,
    effectType,
    targetKind: target.kind,
    targetId,
    targetChannelFormat,
    targetLocation,
    connectionKind,
    reasons,
  };
}
