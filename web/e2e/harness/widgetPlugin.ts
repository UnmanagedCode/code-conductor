// The chat widget probe (fixtures/widget-plugin), a plugin with no page of its own, installed on a cc; its
// calls as a session file records them; and its frames as the transcript shows them.
import fs from 'node:fs';
import path from 'node:path';
import { expect, type Frame, type Locator, type Page } from '@playwright/test';
import { formatWidgetBlock, formatWidgetReplyBlock, type Widget } from '../../../shared/widget.ts';
import { api } from './api.ts';
import { FIXTURES, type Cc } from './boot.ts';
import type { SeedRecord } from './lineage.ts';

export const WIDGET_PLUGIN = 'widget-plugin';
/** The probe's `ask` tool as the CLI names it. */
export const ASK_TOOL = `mcp__code-conductor__${WIDGET_PLUGIN}__ask`;

/** Copies the probe into the projects root, adopts it in place, rescans and enables it. */
export async function installWidgetPlugin(cc: Pick<Cc, 'url' | 'dirs'>): Promise<void> {
  const dir = path.join(cc.dirs.projects, WIDGET_PLUGIN);
  fs.cpSync(path.join(FIXTURES, WIDGET_PLUGIN), dir, { recursive: true });
  const adopt = await api(cc, 'POST', '/api/projects/external', { name: WIDGET_PLUGIN, path: dir });
  expect(adopt.body?.ok, `adopt: ${JSON.stringify(adopt.body)}`).toBeTruthy();
  await api(cc, 'POST', '/api/plugins/rescan');
  await setWidgetPlugin(cc, 'enable');
}

export async function setWidgetPlugin(cc: Pick<Cc, 'url'>, action: 'enable' | 'disable'): Promise<void> {
  const r = await api(cc, 'POST', `/api/plugins/${WIDGET_PLUGIN}/${action}`);
  expect(r.status, `${action}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
}

/** The session file's lines for one turn that asks `title` through a widget, and the user's reply from it when given.
 *  `path` is the page it shows, `args` what the call holds beside the question and the box. */
export function askTurn(id: string, title: string, box: Pick<Widget, 'fit' | 'height' | 'width'>, reply?: string,
  { path = '/widget/ask', args = {} }: { path?: string; args?: Record<string, unknown> } = {}): SeedRecord[] {
  const widget: Widget = { version: 1, path, title, ...box };
  const out: SeedRecord[] = [
    { type: 'user', uuid: `${id}-u`, message: { role: 'user', content: `${id} prompt` } },
    { type: 'assistant', uuid: `${id}-c`, message: { id: `${id}-m1`, role: 'assistant', content: [{ type: 'tool_use', id, name: ASK_TOOL, input: { question: title, ...box, ...args } }] } },
    { type: 'user', uuid: `${id}-r`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: `Asked the user: ${title}` }, { type: 'text', text: formatWidgetBlock(widget) }] }] } },
    { type: 'assistant', uuid: `${id}-a`, message: { id: `${id}-m2`, role: 'assistant', content: [{ type: 'text', text: `${id} asked` }] } },
  ];
  if (reply !== undefined) out.push({ type: 'user', uuid: `${id}-w`, message: { role: 'user', content: [{ type: 'text', text: reply }, { type: 'text', text: formatWidgetReplyBlock([{ toolUseId: id, text: reply }]) }] } });
  return out;
}

export const widget = (page: Page, toolUseId: string): Locator => page.locator(`[data-widget="${toolUseId}"]`);
/** The page inside a widget. */
export const widgetPage = (w: Locator) => w.frameLocator('iframe');

/** The widget page's per-load nonce, once it has loaded. */
export async function widgetNonce(w: Locator): Promise<string> {
  const read = async () => {
    const el = await w.locator('iframe').elementHandle({ timeout: 1_000 }).catch(() => null);
    const f: Frame | null | undefined = await el?.contentFrame();
    return f?.evaluate(() => (window as unknown as { __nonce?: string }).__nonce ?? null).catch(() => null) ?? null;
  };
  await expect.poll(read, { message: 'the widget page has loaded' }).not.toBeNull();
  return (await read())!;
}
