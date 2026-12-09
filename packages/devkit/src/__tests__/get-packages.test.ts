import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getPackages } from '../builder/get-packages';

const workspaceRoot = process.cwd();
const devkitRoot = path.join(workspaceRoot, 'packages/devkit');
const { findWorkspacePackages } = vi.hoisted(() => ({
  findWorkspacePackages: vi.fn(),
}));

vi.mock('@pnpm/workspace.find-packages', () => ({
  findWorkspacePackages,
}));

describe('getPackages', () => {
  beforeEach(() => {
    findWorkspacePackages.mockReset();
    findWorkspacePackages.mockResolvedValue([
      {
        rootDir: devkitRoot,
        manifest: { name: '@tego/devkit' },
      },
    ]);
  });

  it('uses pnpm project rootDir when locating workspace packages', async () => {
    const packages = await getPackages([]);

    expect(packages).toHaveLength(1);
    expect(packages[0].dir).toBe(devkitRoot.replace(/\\/g, '/'));
  });
});
