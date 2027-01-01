// What `cc.describe_tools()` says about the functions on `cc` that are not
// tools. The functions: src/codeMode/runtimeApi.ts.

import { AGENT_DEFAULT_TIMEOUT_MS, RUN_AGENTS_MAX, RUN_CODE_BACKGROUND_MAX_TIMEOUT_MS, describeDuration } from './limits.ts';
import { DEFAULT_JSON_SCHEMA_RETRIES } from '../headless/args.ts';

export interface RuntimeFunction {
  name: string;
  description: string;
  signature: string;
  // The tool a session must be offered to use this.
  needs?: string;
}

const SLOTS = 'Array<{ ok: true; value: T } | { ok: false; error: { name: string; message: string; [field: string]: unknown } }>';

export const RUNTIME_FUNCTIONS: readonly RuntimeFunction[] = [
  {
    name: 'agent',
    needs: 'spawn_instance',
    description: 'Run a worker to its final message and retire it. Background programs only. '
      + 'Resolves once the worker and everything it started have finished: the message, or with `schema` the value. '
      + 'Throws an AgentError otherwise. The worker cannot ask you anything, so the prompt must be complete. '
      + `At most ${RUN_AGENTS_MAX} agents run at once; the rest wait their turn. `
      + 'A worktree it was given stays.',
    signature: `declare function agent<T = string>(prompt: string, opts: AgentOptions): Promise<T>;

/** spawn_instance's arguments (\`cc.describe_tools({names: ['spawn_instance'], detail: 'full'})\`) plus these. \`mode: 'plan'\` and \`resume\` are refused. */
interface AgentOptions extends Partial<Omit<SpawnInstanceArgs, 'resume'>> {
  project: string;
  /** JSON Schema of the value to return; every object needs \`additionalProperties\`. Without a valid submission the agent is re-prompted up to ${DEFAULT_JSON_SCHEMA_RETRIES} times. */
  schema?: object;
  /** Names the agent in errors, and in the session list when there is no \`title\`. */
  label?: string;
  /** From its start, without the wait for a free place. Default ${describeDuration(AGENT_DEFAULT_TIMEOUT_MS)}, at most ${describeDuration(RUN_CODE_BACKGROUND_MAX_TIMEOUT_MS)}. */
  timeoutMs?: number;
}

interface AgentError extends Error {
  /** A spawn refusal's own code, or AGENT_SCHEMA_MISMATCH, AGENT_TIMEOUT, AGENT_TURN_ERROR, AGENT_EXITED, AGENT_INTERRUPTED, AGENT_USAGE_LIMIT, AGENT_PROMPT_FAILED. */
  code: string;
  /** The last text it wrote. */
  output: string | null;
  sessionId: string | null;
  label: string | null;
  schemaErrors?: string[];
  /** The provider's HTTP status, with AGENT_TURN_ERROR. */
  apiStatus?: number;
}`,
  },
  {
    name: 'parallel',
    description: 'Run functions at once and get one slot per function, in input order. '
      + 'A throw fills its slot and stops nothing else. A failed slot is an object, not null: filter on `ok`. '
      + 'Pass functions, `() => cc.agent(...)`, not promises.',
    signature: `declare function parallel<T>(fns: Array<() => T | Promise<T>>): Promise<${SLOTS}>;`,
  },
  {
    name: 'pipeline',
    description: 'Run each item through all the stages on its own, so no item waits for the slowest one, and get one slot per item, in input order. '
      + 'The first stage gets the item as `previousResult`. '
      + 'A throw fills the item\'s slot and skips its remaining stages. A failed slot is an object, not null: filter on `ok`.',
    signature: `declare function pipeline<I, T = any>(items: I[], ...stages: Array<(previousResult: any, item: I, index: number) => unknown>): Promise<${SLOTS}>;`,
  },
];
