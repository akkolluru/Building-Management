import { describe, expect, it } from 'vitest';
import { SHARED_PACKAGE_READY } from '../src/index.js';

describe('shared workspace smoke', () => {
  it('exports package readiness flag', () => {
    expect(SHARED_PACKAGE_READY).toBe(true);
  });
});
