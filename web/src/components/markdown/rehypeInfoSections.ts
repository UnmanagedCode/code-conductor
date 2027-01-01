// Lays a plugin's info page out by section, so a wide page can put a section's text beside its screenshot. It works on the
// parsed tree, so a `#` line in a code fence is no heading. Nothing is dropped and no section moves. The `data-info-*`
// attributes are styled in index.css.
import type { Element, ElementContent, Root, RootContent } from 'hast';
import { isWhitespace } from './rehypeBlockWhitespace';

const isElement = (n: RootContent | ElementContent): n is Element => n.type === 'element';
const startsSection = (n: RootContent) => isElement(n) && (n.tagName === 'h1' || n.tagName === 'h2');

const box = (tagName: 'section' | 'div', properties: Element['properties'], children: RootContent[]): Element =>
  ({ type: 'element', tagName, properties, children: children as ElementContent[] });

/** A paragraph that holds one image and nothing else. */
function isPicture(n: RootContent): boolean {
  if (!isElement(n) || n.tagName !== 'p') return false;
  const content = n.children.filter((c) => !isWhitespace(c));
  return content.length === 1 && isElement(content[0]) && content[0].tagName === 'img';
}

function countImages(nodes: RootContent[]): number {
  let count = 0;
  const stack: (RootContent | ElementContent)[] = [...nodes];
  while (stack.length) {
    const n = stack.pop()!;
    if (!isElement(n)) continue;
    if (n.tagName === 'img') count++;
    else stack.push(...n.children);
  }
  return count;
}

/** `split`: one image on its own beside text. `plain`: no image. `stacked`: anything else, in the author's order. */
function layOut(nodes: RootContent[]): Element {
  const images = countImages(nodes);
  if (images === 0) return box('section', { dataInfoSection: 'plain' }, nodes);
  const picture = images === 1 ? nodes.find(isPicture) : undefined;
  const rest = nodes.filter((n) => n !== picture);
  if (!picture || !rest.some(isElement)) return box('section', { dataInfoSection: 'stacked' }, nodes);
  return box('section', { dataInfoSection: 'split' }, [box('div', {}, rest), box('div', {}, [picture])]);
}

/** Wraps each top-level h1 or h2 with what follows it, and the content before the first one; neighbouring `plain` sections share a grid. */
export function rehypeInfoSections() {
  return (tree: Root) => {
    const parts: RootContent[][] = [];
    for (const node of tree.children) {
      if (!parts.length || startsSection(node)) parts.push([]);
      parts.at(-1)!.push(node);
    }
    const out: Element[] = [];
    let grid: Element | null = null;
    for (const section of parts.map(layOut)) {
      if (section.properties.dataInfoSection !== 'plain') { grid = null; out.push(section); continue; }
      if (!grid) out.push(grid = box('div', { dataInfoGrid: '' }, []));
      grid.children.push(section);
    }
    tree.children = out;
  };
}
