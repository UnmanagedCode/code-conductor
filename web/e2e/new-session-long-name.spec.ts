// The New session dialog with a project name too long for its column: the name is ellipsized in the description, and
// nothing — the description, the tier and mode cards, the footer buttons — is wider than the dialog or clipped by its
// border, at every width from a narrow phone to a wide desktop. The same dialog opens in the embedded sidebar page
// (`embed-sidebar.spec.ts`).
import { api } from './harness/api.ts';
import { expect, test } from './flows/test.ts';

test.use({ ccOptions: { server: 'new-session-long-name' } });

const NAME = 'long-project-name-that-cannot-fit-in-the-dialogs-column-'.repeat(2) + '0123456789';

// The sidebar is a column from 768px up (the desktop project) and a drawer below it (the phone project).
const WIDTHS = { desktop: [768, 1024, 1440], phone: [360, 412, 560] } as const;

for (const project of ['desktop', 'phone'] as const) for (const width of WIDTHS[project]) {
  // Invariant: the dialog never scrolls sideways and every part of it sits inside its own box; the long name is cut
  // with an ellipsis rather than widening the layout.
  test(`a long project name is ellipsized, not clipped, in a ${width}px window`, async ({ page, cc, ui }) => {
    test.skip(test.info().project.name !== project, `the ${project} project's widths`);
    await api(cc, 'POST', '/api/projects', { name: NAME }); // already there for the later widths
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    const dialog = await ui.openSpawnDialog(page, NAME);
    await expect(dialog).toBeVisible();
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
    const m = await dialog.evaluate((d) => {
      const box = d.getBoundingClientRect();
      const name = d.querySelector('p span[title]') as HTMLElement;
      const outside = [...d.querySelectorAll('p, [role="radio"], button, input')]
        .filter((e) => e.getClientRects().length > 0)
        .filter((e) => e.getBoundingClientRect().right > box.right + 0.5 || e.getBoundingClientRect().left < box.left - 0.5)
        .map((e) => `${e.tagName.toLowerCase()}[${(e.getAttribute('aria-label') ?? e.textContent ?? '').trim().slice(0, 24)}]`);
      return { scroll: d.scrollWidth, client: d.clientWidth, outside, nameCut: name.scrollWidth > name.clientWidth, nameEllipsis: getComputedStyle(name).textOverflow };
    });
    expect(m.scroll, 'the dialog does not scroll sideways').toBeLessThanOrEqual(m.client);
    expect(m.outside, 'nothing sticks out of the dialog').toEqual([]);
    expect(m.nameEllipsis).toBe('ellipsis');
    expect(m.nameCut, 'the name is longer than the room it is given, so it is cut').toBe(true);
  });
}
