// The Piper config for installRunner.ts, which drives bin/install-piper.sh
// from the web UI (Settings → TTS). The selected voice name is gated against
// the ttsModels allow-list before it ever reaches the shell.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeInstallRunner } from './installRunner.ts';
import { isKnownVoice } from './ttsModels.ts';
import { setTtsVoice } from './appSettings.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCRIPT = path.resolve(__dirname, '..', 'bin', 'install-piper.sh');

export const { start, status, isRunning, _reset } = makeInstallRunner({
  scriptDefault: DEFAULT_SCRIPT,
  scriptEnvVar: 'PIPER_INSTALL_SCRIPT',
  childEnvVar: 'PIPER_VOICE_NAME',
  validate: isKnownVoice,
  persist: setTtsVoice,
  itemKey: 'voice',
  unknownNoun: 'piper voice',
  startLabel: 'Piper + voice',
});
