import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';

// The record list showed, under each title, the first 180 characters of the
// record's Markdown as written: "# Noise Ordinance ## Section 1: Purpose This
// **ordinance**…" — pound signs, asterisks, link syntax, list markers, and the
// title of the record a second time (a record starts with a "# Title" line:
// the editor writes one, every imported file of the demo data has one). The
// preview is now the text a reader sees on the record's page, without its
// formatting, cut between two words.

const recordsStoreState: any = {
  records: [],
  isLoading: false,
  recordsError: null,
  totalPages: 1,
  totalCount: 0,
  currentPage: 1,
};
const authStoreState: any = {
  currentUser: { id: 1, username: 'clerk', role: 'clerk' },
  hasPermission: vi.fn(() => true),
};
vi.mock('~/stores/records', () => ({
  useRecordsStore: () => recordsStoreState,
}));
vi.mock('~/stores/auth', () => ({ useAuthStore: () => authStoreState }));

import RecordList from '~/components/RecordList.vue';

/** A row as GET /api/v1/records returns it (`content`: the Markdown body). */
const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'noise-ordinance',
  title: 'Noise Ordinance',
  type: 'bylaw',
  status: 'published',
  content: '',
  path: 'records/bylaw-noise-ordinance.md',
  author: 'pmartinez',
  created_at: '2024-08-10T10:00:00Z',
  updated_at: '2024-09-15T14:30:00Z',
  metadata: {},
  ...overrides,
});

const mountList = (records: any[]) => {
  recordsStoreState.records = records;
  recordsStoreState.totalCount = records.length;
  return mount(RecordList, {
    props: {},
    global: {
      stubs: {
        UCard: {
          inheritAttrs: false,
          template: '<div v-bind="$attrs"><slot /></div>',
        },
        UBadge: { template: '<span><slot /></span>' },
        UButton: true,
        UIcon: true,
        UAlert: true,
        USelectMenu: true,
        UPagination: true,
        RecordCardSkeleton: true,
      },
    },
  });
};

/** The preview line of a row, '' when the row shows none. */
const preview = (overrides: Record<string, unknown>) => {
  const line = mountList([row(overrides)]).find('[data-test="record-row"] p');
  return line.exists() ? line.text() : '';
};

/** A body that starts the way every record does: with its title. */
const body = (...blocks: string[]) =>
  ['# Noise Ordinance', ...blocks].join('\n\n');

describe('RecordList: the preview of a row is plain text', () => {
  beforeEach(() => {
    (global as any).navigateTo = vi.fn();
    (global as any).useRecordUtils = vi.fn(() => ({
      formatDate: (d: string) => d,
      getStatusColor: () => 'primary',
      getStatusLabel: (s: string) => s,
      getTypeIcon: () => 'i-lucide-file',
      getTypeLabel: (t: string) => t,
    }));
  });

  it('shows the text of headings and paragraphs, not their Markdown, nor the title again', () => {
    // The start of the demo "Noise Ordinance" bylaw (cli/src/demo-data).
    const content = [
      '# Noise Ordinance',
      '## Section 1: Purpose',
      'This ordinance establishes noise control standards to protect the public health,\n' +
        'safety, and welfare by regulating noise levels in the City of Springfield.',
      '## Section 2: Definitions',
      '### 2.1 Decibel (dB)',
      'A unit for measuring the intensity of sound.',
    ].join('\n\n');

    // A heading ends with a full stop so it does not run into the next block;
    // the cut falls between two words, here after "Springfield".
    expect(preview({ content })).toBe(
      'Section 1: Purpose. This ordinance establishes noise control standards ' +
        'to protect the public health, safety, and welfare by regulating noise ' +
        'levels in the City of Springfield…'
    );
  });

  it('cuts French minutes between two words', () => {
    // The start of a Richmond (Québec) demo record, session/2024/pv-2024-02-05.md.
    const title =
      "Procès-verbal de l'assemblée régulière du conseil de la Ville de Richmond du lundi 5 février 2024";
    const content = [
      `# ${title}`,
      "Procès-verbal de l'assemblée régulière du conseil de la Ville de Richmond tenue\n" +
        'dans la salle du conseil municipal, sise au 745, rue Gouin, le lundi 5 février\n' +
        '2024 à 19 h, sous la présidence du maire, Bertrand Ménard, à laquelle\n' +
        'participent également le maire suppléant, Gérard Tremblay.',
      "PROJET D'ORDRE DU JOUR ASSEMBLÉE RÉGULIÈRE Le 5 février 2024à 19h",
      '1. Ouverture de la réunion et constatation du quorum\n' +
        "2. Lecture et adoption de l'ordre du jour",
    ].join('\n\n');

    expect(preview({ title, content })).toBe(
      "Procès-verbal de l'assemblée régulière du conseil de la Ville de " +
        'Richmond tenue dans la salle du conseil municipal, sise au 745, rue ' +
        'Gouin, le lundi 5 février 2024 à 19 h, sous la…'
    );
  });

  it('keeps the text of links and drops their addresses', () => {
    const content = body(
      'See [the zoning bylaw](bylaw-zoning-code.md "Zoning") and ' +
        '<https://example.org/noise>, or [the map][map].',
      '[map]: https://example.org/map'
    );
    expect(preview({ content })).toBe(
      'See the zoning bylaw and https://example.org/noise, or the map.'
    );
  });

  it('drops images, their descriptions included', () => {
    const content = body(
      '![Map of the quiet zones](3f2a6b1c-0d4e-4f5a-8b9c-1d2e3f4a5b6c)',
      'Quiet hours run from 10 PM to 7 AM. ' +
        '[![Council logo](logo.png)](https://example.org)'
    );
    expect(preview({ content })).toBe('Quiet hours run from 10 PM to 7 AM.');
  });

  it('shows list items without their markers, the numbers of a numbered list kept', () => {
    const content = body(
      'Limits:',
      '- Daytime: 65 dB\n- Nighttime: 55 dB\n  - near hospitals: 45 dB',
      '1. Warning\n2. $100 fine',
      '- [x] Posted\n* [ ] Reviewed'
    );
    expect(preview({ content })).toBe(
      'Limits: Daytime: 65 dB. Nighttime: 55 dB. near hospitals: 45 dB. ' +
        '1. Warning. 2. $100 fine. Posted. Reviewed'
    );
  });

  it('shows the text of quotes and code without their markers', () => {
    const content = body(
      '> Quiet hours are **not** optional.',
      'Run `civic sync` after editing:',
      '```bash\ncivic sync --all\n```'
    );
    expect(preview({ content })).toBe(
      'Quiet hours are not optional. Run civic sync after editing: civic sync --all'
    );
  });

  it('shows the cells of a table, without its pipes and dashes', () => {
    const content = body(
      '| Area | Day | Night |\n' +
        '|:--|--:|--:|\n' +
        '| **Residential** | 65 dB | 55 dB |\n' +
        '| Commercial | 70 dB | 60 dB |'
    );
    expect(preview({ content })).toBe(
      'Area, Day, Night. Residential, 65 dB, 55 dB. Commercial, 70 dB, 60 dB'
    );
  });

  it('shows the text of HTML, not its tags, comments, scripts or styles', () => {
    const content = body(
      '<div class="notice">\n<p>Fines <b>double</b> after the 3rd offence &amp; more.</p>\n</div>',
      '<!-- internal note: check with legal -->',
      '<!--civic-ref type="record" id="budget-2025" label="2025 Budget"-->',
      'Noise is measured in dB<sub>A</sub>.<br>See below.',
      '<script>alert(1)</script>',
      '<style>p { color: red }</style>'
    );
    expect(preview({ content })).toBe(
      'Fines double after the 3rd offence & more. Noise is measured in dBA. See below.'
    );
  });

  it('shows emphasised text without its asterisks and underscores, escapes and entities resolved', () => {
    const content = body(
      'This is *really* _quite_ **important** and __final__, ~~not~~ optional: ' +
        '5 \\* 3 = 15, \\#1 rule, Fish &amp; Chips &lt;3, &#233;t&#xE9;.'
    );
    expect(preview({ content })).toBe(
      'This is really quite important and final, not optional: ' +
        '5 * 3 = 15, #1 rule, Fish & Chips <3, été.'
    );
  });

  describe('the title is not repeated', () => {
    it('drops a leading heading that is the title', () => {
      expect(preview({ content: body('Quiet hours.') })).toBe('Quiet hours.');
    });

    it('drops it written in other capitals or spacing, or with another apostrophe', () => {
      const title = "Procès-verbal de l'assemblée du 5 février 2024";
      const content =
        '#  Procès-verbal de l’assemblée du 5  FÉVRIER 2024\n\nLa séance est ouverte à 19 h.';
      expect(preview({ title, content })).toBe('La séance est ouverte à 19 h.');
    });

    it('drops it underlined instead of marked with a pound sign', () => {
      const content = 'Noise Ordinance\n===============\n\nQuiet hours.';
      expect(preview({ content })).toBe('Quiet hours.');
    });

    it('drops it with formatting, or with the escapes the editor writes', () => {
      expect(
        preview({ content: '# Noise **Ordinance**\n\nQuiet hours.' })
      ).toBe('Quiet hours.');
      expect(
        preview({
          title: 'Bylaw *draft* 12',
          content: '# Bylaw \\*draft\\* 12\n\nQuiet hours.',
        })
      ).toBe('Quiet hours.');
      // a title holding the same Markdown as its heading
      expect(
        preview({
          title: 'Bylaw *draft* 12',
          content: '# Bylaw *draft* 12\n\nQuiet hours.',
        })
      ).toBe('Quiet hours.');
    });

    it('drops it after an image that comes first', () => {
      const content = '![Logo](logo.png)\n\n# Noise Ordinance\n\nQuiet hours.';
      expect(preview({ content })).toBe('Quiet hours.');
    });

    it('keeps a leading heading that is not the title', () => {
      const content = '# Bylaw 2024-12\n\nQuiet hours.';
      expect(preview({ content })).toBe('Bylaw 2024-12. Quiet hours.');
    });

    it('keeps the title when it is not the first thing written', () => {
      const content = 'Adopted in 2024.\n\n# Noise Ordinance\n\nQuiet hours.';
      expect(preview({ content })).toBe(
        'Adopted in 2024. Noise Ordinance. Quiet hours.'
      );
    });
  });

  it('cuts a word longer than the whole preview', () => {
    const word = 'x'.repeat(300);
    expect(preview({ content: body(word) })).toBe(`${'x'.repeat(180)}…`);
  });

  it('lists a record whose title YAML read as a number', () => {
    const wrapper = mountList([
      row({ title: 2024 as unknown as string, content: '# 2024\n\nBudget.' }),
    ]);
    expect(wrapper.find('[data-test="record-row"] p').text()).toBe('Budget.');
  });

  it('shows no preview when the body is only the title', () => {
    const wrapper = mountList([row({ content: '# Noise Ordinance' })]);
    expect(wrapper.find('[data-test="record-row"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="record-row"] p').exists()).toBe(false);
  });

  it('shows the description, as written, when the record has one', () => {
    const description = 'Quiet hours and fines,\n  for the whole city.';
    expect(
      preview({ content: body('Quiet hours.'), metadata: { description } })
    ).toBe('Quiet hours and fines, for the whole city.');
  });

  it('shows the body when the description is blank or not text', () => {
    const content = body('Quiet hours.');
    expect(preview({ content, metadata: { description: '   ' } })).toBe(
      'Quiet hours.'
    );
    // `description: 2024` in a file's frontmatter arrives as a number
    expect(preview({ content, metadata: { description: 2024 } })).toBe(
      'Quiet hours.'
    );
  });
});
