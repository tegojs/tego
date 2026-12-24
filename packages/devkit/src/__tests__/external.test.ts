import { describe, expect, it } from 'vitest';

import { createExternal } from '../builder/build/external';

describe('createExternal', () => {
  it('keeps relative and local absolute module ids bundled', () => {
    const external = createExternal('C:\\workspace\\plugin');

    expect(external('./src/index.ts')).toBe(false);
    expect(external('C:/workspace/plugin/src/index.ts')).toBe(false);
    expect(external('C:\\workspace\\plugin\\src\\styles.css?inline')).toBe(false);
  });

  it('does not treat a similarly prefixed path as local', () => {
    const external = createExternal('C:\\workspace\\plugin');

    expect(external('C:/workspace/plugin-extra/src/index.ts')).toBe(true);
    expect(external('@scope/package')).toBe(true);
  });
});
