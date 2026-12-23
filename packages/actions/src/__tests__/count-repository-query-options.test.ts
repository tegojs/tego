import { registerActions } from '@tachybase/actions';

import { mockServer } from './';

describe('count action trusted repository options', () => {
  let app;

  beforeEach(async () => {
    app = mockServer();
    registerActions(app);
    const authors = app.collection({
      name: 'authors',
      fields: [{ type: 'string', name: 'tenantId' }],
    });
    const posts = app.collection({
      name: 'posts',
      fields: [
        { type: 'string', name: 'title' },
        { type: 'belongsTo', name: 'author', target: 'authors' },
      ],
    });
    await app.db.sync();
    await authors.model.bulkCreate([
      { id: 1, tenantId: 'A' },
      { id: 2, tenantId: 'B' },
    ]);
    await posts.model.bulkCreate([
      { id: 1, title: 'visible', authorId: 1 },
      { id: 2, title: 'hidden', authorId: 2 },
    ]);
    app.resourcer.use(async (ctx, next) => {
      ctx.state.repositoryQueryOptions = {
        include: [{ association: 'author', where: { tenantId: 'A' }, required: true }],
      };
      await next();
    });
  });

  afterEach(async () => {
    await app.destroy();
  });

  it('applies the trusted include when counting filtered roots', async () => {
    const response = await app
      .agent()
      .resource('posts')
      .count({ filter: { title: { $ne: 'absent' } } });
    expect(response.status).toBe(200);
    expect(response.body).toBe(1);
  });
});
