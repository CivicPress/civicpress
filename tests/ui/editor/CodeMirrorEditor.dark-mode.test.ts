import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import CodeMirrorEditor from '~/components/editor/CodeMirrorEditor.vue';

/**
 * Dark mode: the editor's line-number column stayed white.
 *
 * CodeMirror mounts its style rules into the document at run time, so
 * happy-dom's getComputedStyle can resolve them for the gutter: CodeMirror's
 * base theme, what this component adds to it, and the app's `.dark` class on
 * <html>. These tests read the colours the gutter ends up with.
 *
 * The app's colour mode is a class on <html> (`dark`), and the @nuxt/ui theme
 * tokens are custom properties that switch under it. Only the tokens the
 * gutter uses are declared here, with the values @nuxt/ui gives them in each
 * mode (neutral = slate, this app's palette).
 *
 * NOTE: happy-dom caches selector matches per element and does not invalidate
 * them when a class changes further up than the parent chain it walked, so the
 * colour mode is always set BEFORE the editor is mounted, never toggled after.
 */
const LIGHT_TOKENS = {
  '--ui-bg-muted': '#f8fafc',
  '--ui-bg-accented': '#e2e8f0',
  '--ui-text-muted': '#62748e',
  '--ui-text-toned': '#45556c',
  '--ui-border': '#e2e8f0',
};
const DARK_TOKENS = {
  '--ui-bg-muted': '#1d293d',
  '--ui-bg-accented': '#314158',
  '--ui-text-muted': '#90a1b9',
  '--ui-text-toned': '#cad5e2',
  '--ui-border': '#1d293d',
};

// CodeMirror's stock gutter for an editor without a dark theme
// (@codemirror/view base theme, `&light`).
const CM_LIGHT_GUTTER = {
  backgroundColor: '#f5f5f5',
  color: '#6c6c6c',
  borderRightColor: '#ddd',
  activeLineBackground: '#e2f2ff',
  activeLineColor: '#6c6c6c',
};

// The One Dark theme's own gutter (`theme="dark"`, @codemirror/theme-one-dark).
const ONE_DARK_GUTTER = {
  backgroundColor: '#282c34',
  color: '#7d8799',
  activeLineBackground: '#2c313a',
  activeLineColor: '#7d8799',
};

const declarations = (tokens: Record<string, string>) =>
  Object.entries(tokens)
    .map(([name, value]) => `${name}: ${value};`)
    .join(' ');

let tokenSheet: HTMLStyleElement;
let wrapper: VueWrapper | null = null;

async function mountEditor(props: Record<string, unknown> = {}) {
  wrapper = mount(CodeMirrorEditor, {
    props: { modelValue: 'one\ntwo\nthree', ...props },
    attachTo: document.body,
  });
  // The editor is created in an async onMounted (after a nextTick).
  await nextTick();
  await flushPromises();
  await nextTick();

  const gutters = document.querySelector('.cm-gutters');
  const activeLine = document.querySelector('.cm-activeLineGutter');
  if (!gutters || !activeLine) {
    throw new Error('CodeMirror did not render its gutter');
  }
  const style = getComputedStyle(gutters);
  return {
    backgroundColor: style.backgroundColor,
    color: style.color,
    borderRightColor: style.borderRightColor,
    borderRightWidth: style.borderRightWidth,
    activeLineBackground: getComputedStyle(activeLine).backgroundColor,
    activeLineColor: getComputedStyle(activeLine).color,
  };
}

describe('CodeMirrorEditor — gutter follows the app colour mode', () => {
  beforeAll(() => {
    tokenSheet = document.createElement('style');
    tokenSheet.textContent = `:root { ${declarations(LIGHT_TOKENS)} } .dark { ${declarations(DARK_TOKENS)} }`;
    document.head.appendChild(tokenSheet);
  });

  afterAll(() => {
    tokenSheet.remove();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.documentElement.classList.remove('dark');
    document.body.innerHTML = '';
  });

  it('paints the line-number column with the dark theme tokens on a dark page', async () => {
    document.documentElement.classList.add('dark');

    const gutter = await mountEditor();

    // The defect: these stayed #f5f5f5 / #6c6c6c / #ddd — a white column.
    expect(gutter.backgroundColor).toBe(DARK_TOKENS['--ui-bg-muted']);
    expect(gutter.color).toBe(DARK_TOKENS['--ui-text-muted']);
    expect(gutter.borderRightColor).toBe(DARK_TOKENS['--ui-border']);
    // The current line's number cell is part of the column too; it was a
    // pale-blue (#e2f2ff) block.
    expect(gutter.activeLineBackground).toBe(DARK_TOKENS['--ui-bg-accented']);
    expect(gutter.activeLineColor).toBe(DARK_TOKENS['--ui-text-toned']);
  });

  it('leaves the gutter exactly as CodeMirror paints it on a light page', async () => {
    const gutter = await mountEditor();

    expect(gutter.backgroundColor).toBe(CM_LIGHT_GUTTER.backgroundColor);
    expect(gutter.color).toBe(CM_LIGHT_GUTTER.color);
    expect(gutter.borderRightColor).toBe(CM_LIGHT_GUTTER.borderRightColor);
    expect(gutter.borderRightWidth).toBe('1px');
    expect(gutter.activeLineBackground).toBe(
      CM_LIGHT_GUTTER.activeLineBackground
    );
    expect(gutter.activeLineColor).toBe(CM_LIGHT_GUTTER.activeLineColor);
  });

  it('lets an explicit dark editor theme keep its own gutter on a dark page', async () => {
    document.documentElement.classList.add('dark');

    const gutter = await mountEditor({ theme: 'dark' });

    expect(gutter).toMatchObject(ONE_DARK_GUTTER);
  });
});
