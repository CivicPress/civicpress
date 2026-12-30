/**
 * Broadcast Box SQL migration runner (extracted from broadcast-box-services
 * so its skip rules can be tested on a real database).
 *
 * Runs every statement of one migration file. A statement that reports
 * "already exists" / "duplicate" (e.g. ADD COLUMN on a re-run) or a UNIQUE
 * failure is skipped; any other failure is logged and the next statement
 * still runs (the file never throws).
 */
import * as fs from 'fs';
import type { DatabaseService, Logger } from '@civicpress/core';

export async function runMigrationFile(
  db: DatabaseService,
  migrationPath: string,
  migrationName: string,
  logger: Pick<Logger, 'warn' | 'debug' | 'error'>
): Promise<void> {
  if (!fs.existsSync(migrationPath)) {
    logger.warn(`Migration file not found: ${migrationName}`);
    return;
  }

  const migrationSQL = fs.readFileSync(migrationPath, 'utf-8');

  // Remove comments first
  let cleanedSQL = migrationSQL
    .split('\n')
    .map((line) => {
      // Remove inline comments (-- after code)
      const commentIndex = line.indexOf('--');
      if (commentIndex >= 0) {
        // Check if it's inside a string (simple check)
        const beforeComment = line.substring(0, commentIndex);
        const quoteCount = (beforeComment.match(/'/g) || []).length;
        if (quoteCount % 2 === 0) {
          // Even number of quotes = comment is outside string
          return line.substring(0, commentIndex).trim();
        }
      }
      return line;
    })
    .filter((line) => line.trim().length > 0 && !line.trim().startsWith('--'))
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, ''); // Remove multi-line comments

  // Split into statements - look for semicolon at end of line or followed by whitespace/newline
  // This handles multi-line CREATE TABLE statements properly
  const statements: string[] = [];
  let currentStatement = '';

  for (const line of cleanedSQL.split('\n')) {
    currentStatement += line + '\n';
    // If line ends with semicolon (possibly with trailing comment/whitespace), it's end of statement
    if (line.trim().endsWith(';')) {
      const stmt = currentStatement.trim();
      if (stmt.length > 0 && stmt !== ';') {
        statements.push(stmt);
      }
      currentStatement = '';
    }
  }

  // Add any remaining statement
  if (currentStatement.trim().length > 0) {
    statements.push(currentStatement.trim());
  }

  // Execute each statement
  for (let i = 0; i < statements.length; i++) {
    const statement = statements[i].trim();
    if (!statement || statement === ';') continue;

    try {
      await db.getAdapter().execute(statement);
      logger.debug(
        `Migration ${migrationName} statement ${i + 1}/${statements.length} executed successfully`
      );
    } catch (e: any) {
      const errorMsg = e?.message || '';
      // Ignore "already exists" errors
      if (
        errorMsg.includes('already exists') ||
        errorMsg.includes('duplicate') ||
        errorMsg.includes('UNIQUE constraint failed')
      ) {
        logger.debug(
          `Migration ${migrationName} statement ${i + 1} skipped (already exists)`
        );
      } else {
        logger.error(
          `Migration ${migrationName} statement ${i + 1} failed: ${errorMsg}`
        );
        logger.debug(`Failed statement: ${statement.substring(0, 200)}...`);
        // Don't throw - continue with other statements
      }
    }
  }
}
