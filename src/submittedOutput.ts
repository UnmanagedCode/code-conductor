// The result of a session started with an output schema: the `submit_output`
// tool it is offered, and the last value that tool accepted. Held on the
// Instance, served by src/mcp/server.ts, judged by src/sessionWatch.ts.
// Contract: docs/protocol/headless.md → Structured output.

import { validate } from './jsonSchemaSubset.ts';
import { capSchemaErrors, type JsonSchema } from './headless/structured.ts';
import { SUBMIT_OUTPUT_TOOL } from '../shared/toolName.ts';
import { isRecord } from '../shared/basics.ts';

export interface SubmitOutputTool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: { readOnlyHint: true };
  _meta: Record<string, unknown>;
}

export interface Submission {
  readonly tool: SubmitOutputTool;
  // The last accepted result. An object, because `null` can be the result.
  readonly accepted: { value: unknown } | null;
  // Why the last rejected call was rejected, capped; before any call, that none was made.
  readonly errors: string[];
  // The capped errors, or null when the call was accepted.
  submit(args: unknown): string[] | null;
}

// The CLI silently leaves out a tool whose input schema is not plainly
// `type: 'object'` with property names the API takes.
const PROPERTY_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;

function fitsAsInput(schema: JsonSchema): boolean {
  return schema.type === 'object'
    && (!isRecord(schema.properties) || Object.keys(schema.properties).every((k) => PROPERTY_NAME.test(k)));
}

const DESCRIPTION = 'Submit this session\'s result. The caller reads it from here, not from your messages. A call that does not match the schema is answered with the errors: correct them and call again. The last accepted call counts.';

export function createSubmission(schema: JsonSchema): Submission {
  const wrapped = !fitsAsInput(schema);
  const inputSchema: JsonSchema = wrapped
    ? { type: 'object', additionalProperties: false, properties: { value: schema }, required: ['value'] }
    : schema;
  let accepted: { value: unknown } | null = null;
  let errors: string[] = [`no \`${SUBMIT_OUTPUT_TOOL}\` call was made`];
  return {
    tool: {
      name: SUBMIT_OUTPUT_TOOL,
      description: wrapped ? `${DESCRIPTION} Pass the result itself as \`value\`.` : DESCRIPTION,
      inputSchema,
      annotations: { readOnlyHint: true },
      _meta: { 'anthropic/alwaysLoad': true },
    },
    get accepted() { return accepted; },
    get errors() { return errors; },
    submit(args) {
      const found = validate(inputSchema, args);
      if (found.length > 0) {
        errors = capSchemaErrors(found);
        return errors;
      }
      // Valid against the wrapper, so `args` is an object holding `value`.
      accepted = { value: wrapped ? (args as { value: unknown }).value : args };
      return null;
    },
  };
}
