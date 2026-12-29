import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mount } from '@vue/test-utils';
import { useMarkdown } from '~/composables/useMarkdown';
import RecordContentBody from '~/pages/records/[type]/[id]/_components/RecordContentBody.vue';
import RecordPreview from '~/components/RecordPreview.vue';

/**
 * A "-" list in a record body used to be numbered 1, 2: main.css put
 * `list-style: decimal` on a rule shared by `ul` and `ol`.
 *
 * No DOM available to these tests applies main.css the way a browser does
 * (happy-dom drops `@layer` blocks and does not expand the `list-style`
 * shorthand), so this does not ask for a computed style. It takes the real
 * stylesheet and the real markup - the renderer's output inside the two
 * components that display rendered markdown - and checks which marker the
 * rules matching each list declare. Every matching rule counts, whatever its
 * layer or specificity, so two rules that disagree fail here even while one of
 * them happens to lose in the cascade.
 */
const stylesheet = readFileSync(
  resolve(__dirname, '../../modules/ui/app/assets/css/main.css'),
  'utf8'
);

/** What a `list-style` value draws in front of an item. */
const markerKind = (value: string) => {
  if (/\b(disc|circle|square)\b/.test(value)) return 'bullet';
  if (/\b(decimal|roman|alpha|latin|greek)\b/.test(value)) return 'number';
  if (/\bnone\b/.test(value)) return 'none';
  return value;
};

/**
 * Every `list-style` / `list-style-type` declaration of a stylesheet with the
 * selector of its rule. At-rule wrappers (`@layer`, `@media`) are looked
 * through.
 */
function markerRules(css: string) {
  const rules: { selector: string; marker: string }[] = [];
  const open: string[] = []; // what precedes each "{" we are inside of
  let text = '';
  for (const char of css.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (char === '{') {
      open.push(text.trim());
      text = '';
    } else if (char === ';' || char === '}') {
      const declared = /^\s*list-style(?:-type)?\s*:\s*(.+?)\s*$/s.exec(text);
      if (declared) {
        const selectors = open.filter((prelude) => !prelude.startsWith('@'));
        if (selectors.length !== 1) {
          throw new Error(
            `list-style inside a nested rule (${open.join(' { ')}): teach this test about CSS nesting`
          );
        }
        rules.push({ selector: selectors[0], marker: markerKind(declared[1]) });
      }
      if (char === '}') open.pop();
      text = '';
    } else {
      text += char;
    }
  }
  return rules;
}

const rules = markerRules(stylesheet);

/**
 * The marker main.css declares for an element: 'bullet', 'number', 'none', or
 * 'unset' when no rule sets one (an `li` then shows the marker of its list).
 * Rules that disagree come back joined, for example 'bullet+number'.
 */
const markerOf = (element: Element) => {
  const declared = rules
    .filter(({ selector }) => element.matches(selector))
    .map(({ marker }) => marker);
  return [...new Set(declared)].sort().join('+') || 'unset';
};

const one = (root: Element, selector: string) => {
  const found = root.querySelector(selector);
  if (!found) throw new Error(`no "${selector}" in ${root.outerHTML}`);
  return found;
};

const { renderMarkdown } = useMarkdown();

// The places that display rendered markdown. The record page gets its HTML
// from useRecordDetail, which renders with the same option as RecordPreview.
const surfaces: [string, (markdown: string) => Element][] = [
  [
    'record page',
    (markdown) =>
      mount(RecordContentBody, {
        props: {
          content: markdown,
          renderedContent: renderMarkdown(markdown, {
            preserveLineBreaks: true,
          }),
        },
      }).element,
  ],
  [
    'editor preview',
    (markdown) =>
      mount(RecordPreview, { props: { content: markdown, wrap: true } })
        .element,
  ],
];

// RecordPreview takes `useMarkdown` from Nuxt's auto-imports.
beforeAll(() => {
  (globalThis as any).useMarkdown = useMarkdown;
});

afterAll(() => {
  delete (globalThis as any).useMarkdown;
});

describe.each(surfaces)('markdown list markers on the %s', (_surface, show) => {
  it('gives "-" items bullets, not numbers', () => {
    // Section 3.2 of the demo record bylaw/noise-ordinance.
    const shown = show(
      '- Daytime (7:00 AM - 10:00 PM): 65 dB\n- Nighttime (10:00 PM - 7:00 AM): 55 dB\n'
    );

    expect(markerOf(one(shown, 'ul'))).toBe('bullet');
  });

  it('keeps the numbers of "1." items', () => {
    const shown = show('1. First offense: Warning\n2. Second offense: Fine\n');

    expect(markerOf(one(shown, 'ol'))).toBe('number');
  });

  it('gives a nested list the marker of its own kind', () => {
    const bulletsInNumbers = show('1. Step one\n   - detail\n2. Step two\n');
    expect(markerOf(one(bulletsInNumbers, 'ol'))).toBe('number');
    expect(markerOf(one(bulletsInNumbers, 'ol ul'))).toBe('bullet');

    const numbersInBullets = show('- Group\n  1. first\n- Other group\n');
    expect(markerOf(one(numbersInBullets, 'ul'))).toBe('bullet');
    expect(markerOf(one(numbersInBullets, 'ul ol'))).toBe('number');
  });

  it('shows a task item as a checkbox without a bullet', () => {
    const shown = show('- [ ] open task\n- [x] done task\n- plain item\n');
    const [open, done, plain] = shown.querySelectorAll('li');
    expect(open.querySelector('input[type="checkbox"]')).not.toBeNull();

    expect(markerOf(open)).toBe('none');
    expect(markerOf(done)).toBe('none');
    // A plain item sets nothing itself: it shows the bullet of its list.
    expect(markerOf(plain)).toBe('unset');
    expect(markerOf(one(shown, 'ul'))).toBe('bullet');

    // In a numbered list the number says something, so a task item keeps it.
    const numbered = show('1. [ ] first step\n2. [x] second step\n');
    expect(one(numbered, 'li > input[type="checkbox"]')).not.toBeNull();
    expect(markerOf(one(numbered, 'li'))).toBe('unset');
    expect(markerOf(one(numbered, 'ol'))).toBe('number');
  });
});
