import { describe, expect, it } from 'vitest';
import { getMobileBootstrapStatus } from '../src/index.js';

describe('mobile workspace smoke', () => {
  it('resolves @repo/shared cleanly', () => {
    expect(getMobileBootstrapStatus()).toEqual({ workspace: 'mobile', sharedReady: true });
  });
});
