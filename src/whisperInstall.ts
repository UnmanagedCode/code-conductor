// The whisper config for installRunner.ts, which drives bin/install-whisper.sh
// from the web UI (Settings → Transcribe). The selected model name is gated
// against the whisperModels allow-list before it ever reaches the shell.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeInstallRunner } from './installRunner.ts';
import { isKnownModel } from './whisperModels.ts';
import { setTranscribeModel } from './appSettings.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCRIPT = path.resolve(__dirname, '..', 'bin', 'install-whisper.sh');

export const { start, status, isRunning, _reset } = makeInstallRunner({
  scriptDefault: DEFAULT_SCRIPT,
  scriptEnvVar: 'WHISPER_INSTALL_SCRIPT',
  childEnvVar: 'WHISPER_MODEL_NAME',
  validate: isKnownModel,
  persist: setTranscribeModel,
  itemKey: 'model',
  unknownNoun: 'whisper model',
  startLabel: 'whisper.cpp + model',
});
