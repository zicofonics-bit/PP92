import type { EqualizerHardwareConfig } from '../../machines/MachineHardwareConfig';
import { BaxandallEq144 } from './BaxandallEq144';
import type { ChannelEqualizer } from './ChannelEqualizer';
import { EqClarion5500 } from './EqClarion5500';
import { EqFostex250 } from './EqFostex250';
import { EqFostexX15 } from './EqFostexX15';
import { EqNoneBypass } from './EqNoneBypass';
import { EqYamahaMm30 } from './EqYamahaMm30';
import { ParametricEq244 } from './ParametricEq244';
import { ParametricEq246 } from './ParametricEq246';

/**
 * Crea el ecualizador físico de canal correspondiente a la topología y circuito
 * declarados en `EqualizerHardwareConfig`, conservando intactas las curvas,
 * coeficientes y respuestas de cada modelo histórico.
 */
export function createChannelEqualizer(
  sampleRate: number,
  eqConfig?: EqualizerHardwareConfig,
  noneBypassInstance?: ChannelEqualizer
): ChannelEqualizer {
  if (eqConfig?.topology === 'none') {
    return noneBypassInstance ?? new EqNoneBypass();
  }
  if (eqConfig?.topology === 'two-band-shelving') {
    return new BaxandallEq144(sampleRate, eqConfig);
  }
  if (eqConfig?.topology === 'two-band-shelf-peak') {
    return new EqFostex250(sampleRate, eqConfig);
  }
  if (eqConfig?.topology === 'single-band-high-shelf') {
    return new EqYamahaMm30(sampleRate, eqConfig);
  }
  if (eqConfig?.topology === 'two-band-bass-treble') {
    if (eqConfig.circuitModel === 'fostex-x15') {
      return new EqFostexX15(sampleRate, eqConfig);
    }
    return new EqClarion5500(sampleRate, eqConfig);
  }
  if (eqConfig?.circuitModel === 'tascam-246') {
    return new ParametricEq246(sampleRate, eqConfig);
  }
  return new ParametricEq244(sampleRate, eqConfig);
}
