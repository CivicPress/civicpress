import { describe, it, expect, beforeEach } from 'vitest';
import { RecordSchemaValidator } from '../../core/src/records/record-schema-validator.js';

// Every validation compiled its schema again, and Ajv keeps each compiled
// schema for ever: a server that re-reads records on a timer grew until it
// ran out of memory (the 2026-12-12 test instance died after three hours).
describe('RecordSchemaValidator — compiles a schema once', () => {
  const policy = (title: string) => ({
    id: 'record-1',
    title,
    type: 'policy',
    status: 'draft',
    author: 'clerk',
    created: '2026-01-01T00:00:00Z',
    updated: '2026-01-01T00:00:00Z',
  });

  beforeEach(() => {
    RecordSchemaValidator.resetCompiledValidators();
  });

  it('does not compile again for the same record type', () => {
    for (let i = 0; i < 50; i++) {
      RecordSchemaValidator.validate(policy(`Policy ${i}`), 'policy');
    }
    expect(RecordSchemaValidator.compiledValidatorCount()).toBe(1);
  });

  it('gives each validation its own result', () => {
    const good = RecordSchemaValidator.validate(policy('Fine'), 'policy');
    const bad = RecordSchemaValidator.validate(
      { ...policy('Broken'), title: 42 as unknown as string },
      'policy'
    );
    const goodAgain = RecordSchemaValidator.validate(policy('Fine'), 'policy');

    expect(bad.isValid).toBe(false);
    expect(bad.errors.some((e) => e.field.includes('title'))).toBe(true);
    // A reused validator must not carry the previous call's errors over.
    expect(goodAgain.isValid).toBe(good.isValid);
    expect(goodAgain.errors).toEqual(good.errors);
  });

  it('compiles separately for a different record type, and stays bounded', () => {
    RecordSchemaValidator.validate(policy('A'), 'policy');
    RecordSchemaValidator.validate({ ...policy('B'), type: 'bylaw' }, 'bylaw');
    const afterTwoTypes = RecordSchemaValidator.compiledValidatorCount();
    expect(afterTwoTypes).toBeGreaterThanOrEqual(1);
    expect(afterTwoTypes).toBeLessThanOrEqual(2);

    for (let i = 0; i < 20; i++) {
      RecordSchemaValidator.validate(policy(`A${i}`), 'policy');
      RecordSchemaValidator.validate(
        { ...policy(`B${i}`), type: 'bylaw' },
        'bylaw'
      );
    }
    expect(RecordSchemaValidator.compiledValidatorCount()).toBe(afterTwoTypes);
  });
});
