// Workspace conventions — the "applies to every project" sections, composed
// alongside the always-on core into one text with no destination of its own.
//
// The core is always present; the other conventions, built-in and custom, are
// toggled by a single GLOBAL selection — installation-wide by design, so it can
// never drift per project.
//
// Every destination of the text is app-owned and fully overwritten
// (src/projectClaudeMd.ts, src/conduct.ts).

import path from 'node:path';
import { orchStoreRoot } from './projects.ts';
import { createFragmentCatalog, readCoreFragment, type ConventionSkill } from './fragmentCatalog.ts';
import { createSelectionStore } from './conventionSelection.ts';
import { conventionsDir } from './conventionsDir.ts';

// Always-on core (conventions/workspace/core.md) — surfaced to the settings UI
// as a non-toggleable row so users see what can't be turned off.
export const CORE_META = {
  name: 'Core',
  description: 'Tells Claude that these instructions apply to every project and are edited here',
};

// Built-in convention metadata (order = order they appear in the composed doc).
// Bodies live in conventions/workspace/<slug>.md.
export const SEED_CONVENTIONS: Array<{ slug: string; name: string; description: string }> = [
  { slug: 'git-hygiene', name: 'Git hygiene',
    description: 'Commit after every prompt that changes files; never push or skip hooks unless you ask' },
  { slug: 'readme-maintenance', name: 'README maintenance',
    description: 'Read the README first, and keep it and related docs up to date' },
  { slug: 'durable-content', name: 'Durable content',
    description: 'Keep history, private references and machine details out of committed files' },
  { slug: 'system-prompt-docs', name: 'System-prompt docs',
    description: 'Follow the writing guidelines when changing a CLAUDE.md, convention, skill or tool description' },
  { slug: 'opening-urls', name: 'Opening URLs',
    description: 'Give you links to open instead of opening them' },
  { slug: 'answering-questions', name: 'Answering questions',
    description: 'Answer a question first, and wait for your go-ahead before doing the work' },
  { slug: 'guards', name: 'Guards',
    description: 'Add security checks only where they protect something, and keep them simple' },
];

const catalog = createFragmentCatalog({
  seeds: SEED_CONVENTIONS,
  seedDir: () => conventionsDir('workspace'),
  skillParts: true,
  storeFile: () => path.join(orchStoreRoot(), 'conventions', 'workspace.json'),
  noun: 'convention',
});

// ── Fragment read (core is always-on, read per call) ─────────────────────────
//
// Not memoised, for the reason seedEntry isn't (src/fragmentCatalog.ts): every
// destination this text reaches is overwritten from it, so a body frozen at
// first read reverts an edit instead of merely aging.

function getCore(): Promise<{ inline: string; skill?: ConventionSkill }> {
  return readCoreFragment(path.join(conventionsDir('workspace'), 'core.md'), SEED_CONVENTIONS.map(s => s.slug));
}

// ── Catalog + CRUD (delegated to the shared helper) ──────────────────────────

export const getCatalog = catalog.getCatalog;
export const addCustomConvention = catalog.addCustom;
export const updateCustomConvention = catalog.updateCustom;
export const validateSlug = catalog.validateSlug;

// ── Global selection (the shared collaborator, no overrides) ────────────────
//
// Plain selection: the persisted `disabled` deny-list is the whole story, and
// every built-in and custom convention it does not name is composed — so a
// fresh install (no store at all) composes the equivalent of the pre-carve
// bundled canonical, and so does an install that has saved its settings.
// Deleting a custom convention also prunes it from that array.

const selection = createSelectionStore({ catalog, seeds: SEED_CONVENTIONS, noun: 'convention' });

export const getSelection = selection.getSelection;
export const setSelection = selection.setSelection;
export const deleteCustomConvention = selection.deleteCustom;

// ── Compose ───────────────────────────────────────────────────────────────────

// core + enabled convention bodies (catalog order), with the skills the same
// selection delivers (the core's first) — both off one compose, so the text and
// the skills can never come from two different selections.
export async function composeWorkspaceParts(enabledSlugs: string[]): Promise<{ text: string; skills: ConventionSkill[] }> {
  const core = await getCore();
  const { text, skills } = await catalog.composeWithMeta(enabledSlugs);
  const mods = text.trim();
  return {
    text: [core.inline, ...(mods ? [mods] : [])].join('\n\n') + '\n',
    skills: [...(core.skill ? [core.skill] : []), ...skills],
  };
}

export async function composeCurrentWorkspaceParts(): Promise<{ text: string; skills: ConventionSkill[] }> {
  return composeWorkspaceParts(await getSelection());
}

export async function composeWorkspace(enabledSlugs: string[]): Promise<string> {
  return (await composeWorkspaceParts(enabledSlugs)).text;
}

export async function composeCurrentWorkspace(): Promise<string> {
  return (await composeCurrentWorkspaceParts()).text;
}

