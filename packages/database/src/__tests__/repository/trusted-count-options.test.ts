import Database, { mockDatabase } from '@tachybase/database';

describe('trusted repository count options', () => {
  let db: Database;

  beforeEach(async () => {
    db = mockDatabase();
    await db.clean({ drop: true });
  });

  afterEach(async () => {
    await db.close();
  });

  it('intersects trusted includes with root association filters', async () => {
    const authors = db.collection({
      name: 'authors',
      fields: [{ type: 'string', name: 'tenantId' }],
    });
    const posts = db.collection({
      name: 'posts',
      fields: [
        { type: 'string', name: 'title' },
        { type: 'belongsTo', name: 'author', target: 'authors' },
      ],
    });
    await db.sync();
    await authors.model.bulkCreate([
      { id: 1, tenantId: 'A' },
      { id: 2, tenantId: 'B' },
    ]);
    await posts.model.bulkCreate([
      { id: 1, title: 'visible', authorId: 1 },
      { id: 2, title: 'hidden', authorId: 2 },
      { id: 3, title: 'unrelated', authorId: 1 },
    ]);

    const options = {
      filter: { title: { $ne: 'unrelated' }, author: { tenantId: 'B' } },
      include: [{ association: 'author', where: { tenantId: 'A' }, required: true }],
    };
    expect(await posts.repository.count(options)).toBe(0);
    expect(await posts.repository.count({ ...options, filter: { title: 'visible' } })).toBe(1);
  });

  it('merges singleton trusted nested includes with parsed association filters', async () => {
    const authors = db.collection({
      name: 'authors',
      fields: [{ type: 'string', name: 'tenantId' }],
    });
    const posts = db.collection({
      name: 'posts',
      fields: [{ type: 'hasMany', name: 'comments', target: 'comments', foreignKey: 'postId' }],
    });
    const comments = db.collection({
      name: 'comments',
      fields: [
        { type: 'string', name: 'content' },
        { type: 'belongsTo', name: 'author', target: 'authors', foreignKey: 'authorId' },
        { type: 'belongsTo', name: 'post', target: 'posts', foreignKey: 'postId' },
      ],
    });
    await db.sync();
    await authors.model.bulkCreate([
      { id: 1, tenantId: 'A' },
      { id: 2, tenantId: 'B' },
    ]);
    await posts.model.create({ id: 1 });
    await comments.model.bulkCreate([
      { id: 1, postId: 1, authorId: 1, content: 'match' },
      { id: 2, postId: 1, authorId: 2, content: 'match' },
    ]);

    await expect(
      posts.repository.count({
        filter: { 'comments.content': 'match' },
        include: [
          {
            association: 'comments',
            required: true,
            include: {
              association: 'author',
              required: true,
              where: { tenantId: 'A' },
            },
          },
        ] as any,
      }),
    ).resolves.toBe(1);
  });
});
