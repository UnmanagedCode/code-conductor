// ONE fixture for the session tier table, shared by every test that needs a
// `SessionRedirect`.
//
// It calls the PRODUCT's `buildTierTable`, never a transcribed array: the whole
// point of the artifact is that the hook's deny surface and the daemon's pins
// come out of one function, and a fixture that hand-wrote a table would let a
// derivation change pass unnoticed in exactly the tests that read it.
//
// Every field is overridable, so a test can vary the one input it is about.

import { buildTierTable } from '../src/systems/fuse/tierTable.ts';

// The session's own per-remote CLI config directory, and the farm holding
// every other remote's. Spelled out here because the cross-remote deny is the
// property a "simplification" of the roots would silently drop.
export const FIXTURE_OWN_CONFIG_DIR = '/home/wk/cc-projects/.cc-store/claude-config/boxa-0123456789ab/.claude';
export const FIXTURE_OTHER_CONFIG_DIR = '/home/wk/cc-projects/.cc-store/claude-config/boxb-ba9876543210/.claude';
export const FIXTURE_CONFIG_FARM = '/home/wk/cc-projects/.cc-store/claude-config';

// The session's own tmp root (the CLI's CLAUDE_CODE_TMPDIR) and one of its own
// `tool-results/` dirs, laid out as `toolResultsDirPath` lays them out. The
// slug is `encodeCwd('/srv/app')`.
export const FIXTURE_SESSION_TMP = '/store/session-tmp/inst-1';
export const FIXTURE_OWN_BACKING_ID = '0b7a9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
export const FIXTURE_OWN_TOOL_RESULTS = `${FIXTURE_OWN_CONFIG_DIR}/projects/-srv-app/${FIXTURE_OWN_BACKING_ID}/tool-results`;

export const FIXTURE_LOCAL_ROOTS = [
  { prefix: '/store/attachments/app', access: 'allow', why: "this project's upload channel" },
  { prefix: FIXTURE_SESSION_TMP, access: 'allow', why: "this session's own tmp dir" },
  { prefix: `${FIXTURE_OWN_CONFIG_DIR}/plans`, access: 'allow', why: "plan mode writes its plan file here — this remote's own config dir" },
  { prefix: FIXTURE_OWN_CONFIG_DIR, access: 'deny', why: "this remote's CLI config and every session on it" },
  { prefix: FIXTURE_CONFIG_FARM, access: 'deny', why: "every other remote's CLI config and transcripts" },
  { prefix: '/home/wk/.claude/plans', access: 'allow', why: 'a plan file forwarded from another session lives here' },
  { prefix: '/home/wk/.claude', access: 'deny', why: "the CLI's own settings and credentials" },
  { prefix: '/home/wk/.claude/projects', access: 'deny', why: "every session on this machine's transcripts" },
];

export function tierFixtureInput(over = {}) {
  return {
    localRoots: FIXTURE_LOCAL_ROOTS,
    claudeCommand: '/usr/local/share/npm-global/bin/claude',
    execPath: '/usr/local/bin/node',
    shellCommand: '/usr/bin/bash',
    selfProjectDir: '/home/wk/cc',
    projectsRoot: '/home/wk/cc-projects',
    homeDir: '/home/wk',
    runDir: '/home/wk/cc-projects/.cc-store/systems/fuse/run/inst-1',
    systemPath: '/srv/app',
    mirrorRoot: '/srv/app',
    exclude: [],
    ...over,
  };
}

export function sessionTiers(over = {}) {
  return buildTierTable(tierFixtureInput(over));
}

// The three options `SessionRedirect` needs to classify a file path, built from
// one geometry so a caller cannot hand it a table and a mirror root that
// disagree.
export function redirectTierOptions({ systemPath, mirrorRoot = systemPath, exclude = [], localRoots } = {}) {
  const over = { systemPath, mirrorRoot, exclude, ...(localRoots ? { localRoots } : {}) };
  return { tiers: sessionTiers(over), exclude, mirrorRoot };
}

// The two host-only output locations `SessionRedirect` guards Bash against and
// lets Read reach. Overridable per field, so a test can hand it the one getter
// it is about.
export function redirectOutputOptions({ sessionTmpDir = FIXTURE_SESSION_TMP, ownToolResultDirs = () => [FIXTURE_OWN_TOOL_RESULTS] } = {}) {
  return { sessionTmpDir, ownToolResultDirs };
}
