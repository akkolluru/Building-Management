import { describe, expect, it } from 'vitest';
import { getWebBootstrapStatus } from '../src/index.js';

describe('web workspace smoke', () => {
  it('resolves @repo/shared cleanly', () => {
    expect(getWebBootstrapStatus()).toEqual({ workspace: 'web', sharedReady: true });
  });
});
