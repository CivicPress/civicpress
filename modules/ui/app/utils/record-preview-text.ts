import { Lexer, marked, type MarkedToken, type Token } from 'marked';

/**
 * The preview of a record in the record list: plain text, what a reader sees
 * of the record on its page, without the formatting.
 *
 * The Markdown body is read by marked, the parser the record page renders it
 * with (useMarkdown), so that both read it the same way. Nothing here makes
 * HTML: the result is text, and the list shows it as text.
 */

/** Characters of a preview before its "…" (the list shows one line of it). */
const PREVIEW_MAX_LENGTH = 180;

/** What a browser shows for these; any other name stays as written. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

const isCodePoint = (code: number) =>
  code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);

/** `&amp;` → `&`, `&#233;` → `é`. Markdown text shows its entities decoded. */
const decodeEntities = (text: string): string =>
  text.replace(
    /&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([A-Za-z]+));/g,
    (entity: string, decimal?: string, hex?: string, name?: string) => {
      if (name !== undefined) return NAMED_ENTITIES[name] ?? entity;
      const code =
        decimal !== undefined ? Number(decimal) : parseInt(hex ?? '', 16);
      return isCodePoint(code) ? String.fromCodePoint(code) : entity;
    }
  );

/** The text of an HTML block: no comments, scripts, styles or tags. */
const htmlText = (html: string): string =>
  decodeEntities(
    html
      .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
      .replace(/<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
      .replace(/<\/?[A-Za-z][^>]*>?/g, ' ')
  );

/** The text of inline tokens: links keep their text, images are dropped. */
const inlineText = (tokens: Token[]): string =>
  tokens
    .map((token): string => {
      const known = token as MarkedToken;
      switch (known.type) {
        case 'image':
          return '';
        case 'br':
          return ' ';
        // A tag or a comment inside a paragraph: a line break shows as a
        // space, anything else shows nothing.
        case 'html':
          return /^<br\b/i.test(known.text) ? ' ' : '';
        // Code shows as written (an entity in code is not decoded); an
        // escaped character shows without its backslash.
        case 'codespan':
        case 'escape':
          return known.text;
        case 'text':
          return known.tokens
            ? inlineText(known.tokens)
            : decodeEntities(known.text);
        default:
          // links, emphasis, strikethrough
          return 'tokens' in token && token.tokens
            ? inlineText(token.tokens)
            : '';
      }
    })
    .join('');

const normalizeSpaces = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Ends in punctuation, closing quotes or brackets after it allowed. */
const ENDS_IN_PUNCTUATION = /[.!?…:;,。！？]['"’”»)\]]*$/u;

/**
 * One line of several phrases. A phrase that does not end in punctuation is
 * followed by `mark` (a full stop between blocks, a comma between the cells
 * of a row), so that a heading does not run into the paragraph under it:
 * "Purpose. This bylaw…", not "Purpose This bylaw…".
 */
const joinPhrases = (phrases: string[], mark: '.' | ','): string =>
  phrases.reduce(
    (line, phrase) =>
      line === ''
        ? phrase
        : `${line}${ENDS_IN_PUNCTUATION.test(line) ? '' : mark} ${phrase}`,
    ''
  );

/**
 * The text of each block, in reading order, empty ones left out: a heading, a
 * paragraph, a list item, a table row, an HTML block…
 */
const blockTexts = (tokens: Token[], out: string[] = []): string[] => {
  const add = (text: string) => {
    const line = normalizeSpaces(text);
    if (line !== '') out.push(line);
  };
  for (const token of tokens) {
    const known = token as MarkedToken;
    switch (known.type) {
      case 'space':
      case 'hr':
      case 'def':
        break;
      case 'heading':
      case 'paragraph':
        add(inlineText(known.tokens));
        break;
      // the text of a list item
      case 'text':
        add(
          known.tokens ? inlineText(known.tokens) : decodeEntities(known.text)
        );
        break;
      // a code block: its text, without fences or indentation, as written
      case 'code':
        add(known.text);
        break;
      case 'html':
        add(htmlText(known.text));
        break;
      case 'blockquote':
        blockTexts(known.tokens, out);
        break;
      case 'list':
        known.items.forEach((item, index) => {
          const lines = blockTexts(item.tokens);
          // The page numbers the items of a numbered list: so does the preview.
          if (known.ordered && lines.length > 0) {
            const start = known.start === '' ? 1 : known.start;
            lines[0] = `${start + index}. ${lines[0]}`;
          }
          out.push(...lines);
        });
        break;
      case 'table':
        for (const cells of [known.header, ...known.rows]) {
          add(
            joinPhrases(
              cells
                .map((cell) => normalizeSpaces(inlineText(cell.tokens)))
                .filter((text) => text !== ''),
              ','
            )
          );
        }
        break;
      default:
        if ('tokens' in token && token.tokens) blockTexts(token.tokens, out);
    }
  }
  return out;
};

/** The same words to a reader, whatever the capitals, spacing or apostrophes. */
const comparable = (text: string) =>
  normalizeSpaces(text).normalize('NFC').replace(/[‘’ʼ]/g, "'").toLowerCase();

/**
 * Whether a block is the title again, as written or as its Markdown reads
 * (`# Noise **Ordinance**`; `# Bylaw \*draft\* 12` for "Bylaw *draft* 12").
 */
const isTitle = (block: string, title: string) => {
  const text = comparable(block);
  return (
    text === comparable(title) ||
    text === comparable(inlineText(Lexer.lexInline(title)))
  );
};

/** At most `max` characters, cut between two words, then "…". */
const cutBetweenWords = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const space = text.lastIndexOf(' ', max);
  // A word longer than half the preview is cut where the preview ends.
  const end = space > max / 2 ? space : max;
  return `${text.slice(0, end).replace(/[\s.,;:!?…–—-]+$/u, '')}…`;
};

/**
 * The preview of a record: its summary or its description, plain text fields
 * shown as written (as on its page), else the text of its Markdown body — the
 * leading heading that repeats its title left out — cut between two words.
 */
export const recordPreviewText = (record: {
  // A title that YAML read as a number or a date (title: 2024) is not text.
  title?: unknown;
  content?: string;
  metadata?: Record<string, unknown>;
}): string => {
  const written = [record.metadata?.summary, record.metadata?.description].find(
    (value): value is string => typeof value === 'string' && value.trim() !== ''
  );
  if (written !== undefined) {
    return cutBetweenWords(normalizeSpaces(written), PREVIEW_MAX_LENGTH);
  }

  const markdown = typeof record.content === 'string' ? record.content : '';
  const blocks = blockTexts(marked.lexer(markdown));
  const [first] = blocks;
  const title =
    record.title === undefined || record.title === null
      ? ''
      : String(record.title);
  if (title && first !== undefined && isTitle(first, title)) {
    blocks.shift();
  }
  return cutBetweenWords(joinPhrases(blocks, '.'), PREVIEW_MAX_LENGTH);
};
