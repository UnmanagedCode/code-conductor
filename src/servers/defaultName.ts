// The name a cc goes by until its user gives it one. Read anew each time and
// never stored, so it follows the computer's name.

import os from 'node:os';
import { SERVER_NAME_MAX, tidyName } from '../../shared/servers.ts';

// For a computer whose name says nothing: Termux answers `localhost`.
const FALLBACK = 'Code Conductor';

export function defaultCcName(given = process.env.CC_DEFAULT_NAME ?? '', hostname = os.hostname()): string {
  const computer = hostname.split('.')[0]!.trim();
  const name = tidyName(given) || (/^(?:localhost)?$/i.test(computer) ? FALLBACK : tidyName(computer));
  return name.slice(0, SERVER_NAME_MAX).trimEnd();
}
