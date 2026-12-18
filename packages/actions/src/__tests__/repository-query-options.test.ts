import { registerActions } from '@tachybase/actions';

import { mockServer } from './';

describe('repository query options', () => {
  let app;

  beforeEach(async () => {
    app = mockServer();
    registerActions(app);

    const Post = app.collection({
      name: 'posts',
      fields: [
        { type: 'string', name: 'title' },
        { type: 'hasMany', name: 'comments' },
      ],
    });

    app.collection({
      name: 'comments',
      fields: [
        { type: 'string', name: 'content' },
        { type: 'string', name: 'visibility' },
        { type: 'belongsTo', name: 'post' },
      ],
    });

    await app.db.sync();

    await Post.repository.create({
      values: {
        title: 'post',
        comments: [
          { content: 'visible', visibility: 'allowed' },
          { content: 'hidden', visibility: 'denied' },
        ],
      },
    });

    app.resourcer.use(async (ctx, next) => {
      ctx.state.repositoryQueryOptions = {
        filter: { title: 'blocked by untrusted root option' },
        include: [
          {
            association: 'comments',
            where: { visibility: 'allowed' },
            required: false,
          },
        ],
      };
      await next();
    });
  });

  afterEach(async () => {
    await app.destroy();
  });

  it('applies trusted association filters to list and detail reads', async () => {
    const list = await app
      .agent()
      .resource('posts')
      .list({ appends: ['comments'] });
    const detail = await app
      .agent()
      .resource('posts')
      .get({ filterByTk: 1, appends: ['comments'] });

    expect(list.body.rows[0].comments.map((comment) => comment.content)).toEqual(['visible']);
    expect(detail.body.comments.map((comment) => comment.content)).toEqual(['visible']);
  });
});
