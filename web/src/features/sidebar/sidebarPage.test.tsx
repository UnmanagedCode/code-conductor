// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// Pins A1 (the sidebar page is only cc's sidebar filling its frame: no session pane, composer, resume banner, drawer or
// hamburger, no resize handle, no session-width control) and A10 (the same URL unframed is the ordinary UI).
import '@/test/browserHash';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: vi.fn(), send: vi.fn() }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));
vi.mock('@/conversation/ConversationView', () => ({ ConversationView: () => <div data-conversation-stub /> }));

import { endPage, mountPage } from './test/sidebarPage';

afterEach(endPage);

const sidebars = () => [...document.querySelectorAll('[data-sidebar]')];

describe('the sidebar page', () => {
  it('shows only the sidebar: no session pane, composer, drawer, hamburger, resize handle or session-width control (A1)', async () => {
    await mountPage('?view=sidebar', { activeId: 'i-cond-a' });
    expect(sidebars(), 'the sidebar itself').toHaveLength(1);
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    expect(document.querySelector('[data-session-header]')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Resume sessions' })).toBeNull();
    expect(screen.queryAllByRole('button', { name: 'Open sidebar', hidden: true })).toHaveLength(0);
    expect(screen.queryByRole('dialog', { name: 'Navigation', hidden: true })).toBeNull();
    expect(screen.queryByRole('separator', { name: 'Resize sidebar' })).toBeNull();
    expect(document.querySelector('[data-resize-handle]')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Session width/ })).toBeNull();
  });

  it('fills its frame: no fixed column width or divider border (A1)', async () => {
    await mountPage('?view=sidebar');
    const aside = sidebars()[0] as HTMLElement;
    expect(aside.style.width).toBe('');
    expect(aside.classList.contains('w-full')).toBe(true);
    expect(aside.classList.contains('border-r')).toBe(false);
  });

  it('keeps the sidebar working in place: the conductors and projects lenses are there (A1)', async () => {
    await mountPage('?view=sidebar');
    expect(screen.getByRole('tab', { name: 'Conductors' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Projects' })).toBeTruthy();
    expect(document.querySelector('[data-conductor="cond-a"]')).not.toBeNull();
  });
});

describe('the same URL unframed', () => {
  it('is the ordinary UI: the sidebar with its resize handle, and the session pane with its composer (A10)', async () => {
    await mountPage('?view=sidebar', { framed: false, activeId: 'i-cond-a' });
    expect(document.querySelector('[data-resize-handle]')).not.toBeNull();
    expect(document.querySelector('[data-session-header]')).not.toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeTruthy();
  });
});
