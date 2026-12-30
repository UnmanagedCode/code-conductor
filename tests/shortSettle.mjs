// Shortens the idle settle window for the importing file. src reads the variable
// when it loads, so this is the file's FIRST import.
//
// This module is NOT named `*.test.mjs`, so run.mjs's discover() ignores it.
process.env.ORCH_IDLE_DRAIN_SETTLE_MS = '40';
