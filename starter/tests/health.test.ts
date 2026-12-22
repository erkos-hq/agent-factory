import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { health } from '../src/health.ts';

describe('health', () => {
  it('is ok when every check passes', () => {
    expect(health({ database: true, queue: true })).toEqual({ status: 'ok', failing: [] });
  });

  it('is degraded and names each failing check', () => {
    expect(health({ database: false, queue: true, cache: false })).toEqual({ status: 'degraded', failing: ['database', 'cache'] });
  });

  // A property: a rule that holds for every input, not only for the examples. fc.assert returns a promise, so await it.
  it('names exactly the checks that failed, whatever they are called', async () => {
    await fc.assert(fc.property(fc.dictionary(fc.string(), fc.boolean()), (checks) => {
      const failed = Object.entries(checks).flatMap(([name, passed]) => (passed ? [] : [name]));
      expect(health(checks)).toEqual({ status: failed.length === 0 ? 'ok' : 'degraded', failing: failed });
    }));
  });
});
