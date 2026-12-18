import { proxyToRepository } from '../default-actions/proxy-to-repository';

describe('data source repository query options', () => {
  it('preserves scalar parameters for function-based repository actions', async () => {
    const repository = { set: vi.fn().mockResolvedValue(undefined) };
    const ctx = {
      action: {
        actionName: 'set',
        params: { filterByTk: 7 },
        resourceName: 'posts',
        sourceId: undefined,
      },
      dataSource: {
        collectionManager: { getRepository: () => repository },
        name: 'external',
      },
      state: { repositoryQueryOptions: { include: [{ association: 'comments' }] } },
    };
    const handler = proxyToRepository((context) => context.action.params.filterByTk, 'set');

    await handler(ctx, async () => {});

    expect(repository.set).toHaveBeenCalledWith(7);
  });
});
