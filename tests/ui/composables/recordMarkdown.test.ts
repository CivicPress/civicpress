import { describe, it, expect } from 'vitest';
import { reactive } from 'vue';
import {
  extractTitleFromMarkdown,
  prependTitleToMarkdown,
} from '~/composables/recordMarkdown';
import { buildDraftBody } from '~/composables/useDraftSync';

// Browser retest 2026-12-29: a body that already starts with its own
// "# Title" ended up with the title twice in the saved draft and the preview.

describe('prependTitleToMarkdown', () => {
  it('adds the title as an H1 above a body without one (unchanged behaviour)', () => {
    expect(prependTitleToMarkdown('Policy', 'Line one.')).toBe(
      '# Policy\n\nLine one.'
    );
    expect(prependTitleToMarkdown('Policy', '')).toBe('# Policy');
    expect(prependTitleToMarkdown('Policy', '   \n ')).toBe('# Policy');
  });

  it('does not add the title when the body already starts with it', () => {
    expect(prependTitleToMarkdown('Policy', '# Policy\n\nLine one.')).toBe(
      '# Policy\n\nLine one.'
    );
  });

  it('skips only an exact match: the reloaded title must come back unchanged', () => {
    // On reload the title is taken from the first "# " line as written, so a
    // heading that differs in case, spacing or closing # marks must not stand
    // in for the title.
    expect(prependTitleToMarkdown('Policy', '# POLICY\n\ntext')).toBe(
      '# Policy\n\n# POLICY\n\ntext'
    );
    expect(prependTitleToMarkdown('Policy', '#  policy ##')).toBe(
      '# Policy\n\n#  policy ##'
    );
    expect(prependTitleToMarkdown('Policy', '# Policy ##')).toBe(
      '# Policy\n\n# Policy ##'
    );
    expect(prependTitleToMarkdown('A  B', '# A B')).toBe('# A  B\n\n# A B');
    // Surrounding spaces are trimmed on reload either way.
    expect(prependTitleToMarkdown(' Policy ', '  # Policy  \n\ntext')).toBe(
      '  # Policy  \n\ntext'
    );
  });

  it('a save followed by a reload gives the same title back', () => {
    const titles = ['Policy', 'Parking Policy', 'A  B', 'C#'];
    const bodies = [
      '',
      'Line one.',
      '# Policy\n\ntext',
      '# POLICY\n\ntext',
      '#  policy ##',
      '# A B',
      '# C\n\nBody',
      '\n\n# Parking Policy\n\ntext',
    ];
    for (const title of titles) {
      for (const body of bodies) {
        const stored = prependTitleToMarkdown(title, body);
        expect(extractTitleFromMarkdown(stored), `${title} / ${body}`).toBe(
          title.trim()
        );
      }
    }
  });

  it('skips blank lines before the body heading and drops them', () => {
    expect(prependTitleToMarkdown('Policy', '\n\n# Policy\n\nLine one.')).toBe(
      '# Policy\n\nLine one.'
    );
  });

  it('keeps the title when the first heading differs', () => {
    expect(prependTitleToMarkdown('Policy', '# Policy 2026\n\nLine one.')).toBe(
      '# Policy\n\n# Policy 2026\n\nLine one.'
    );
    expect(prependTitleToMarkdown('Policy', '## Policy\n\nLine one.')).toBe(
      '# Policy\n\n## Policy\n\nLine one.'
    );
    // "#Policy" is not a heading in CommonMark.
    expect(prependTitleToMarkdown('Policy', '#Policy')).toBe(
      '# Policy\n\n#Policy'
    );
    // A "#" that is part of the title is not a closing sequence.
    expect(prependTitleToMarkdown('C#', '# C\n\nBody')).toBe(
      '# C#\n\n# C\n\nBody'
    );
  });

  it('only looks at the first line: a matching heading further down is kept', () => {
    expect(prependTitleToMarkdown('Policy', 'Intro\n\n# Policy')).toBe(
      '# Policy\n\nIntro\n\n# Policy'
    );
  });
});

describe('buildDraftBody (the PUT /draft body)', () => {
  it('saves the title once when the body starts with it', () => {
    const form = reactive({
      title: 'Policy',
      markdownBody: '# Policy\n\nLine one.',
      metadata: {},
      tags: [],
      description: '',
    });
    expect(buildDraftBody(form).markdownBody).toBe('# Policy\n\nLine one.');
  });
});
