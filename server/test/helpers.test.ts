import { describe, expect, it } from 'vitest';
import { getRequest } from './helpers.js';

describe('getRequest', () => {
  it('refuses to boot the server inside a test body', async () => {
    await expect(getRequest()).rejects.toThrow(
      /first booted inside the test "refuses to boot.*beforeAll/,
    );
  });
});
