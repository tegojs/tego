import { registerActions } from '@tachybase/actions';
import { MultipleRelationRepository } from '@tachybase/database';

import { list as dataSourceList } from '../../../data-source/src/default-actions/list';
import { proxyToRepository } from '../../../data-source/src/default-actions/proxy-to-repository';
import { mockServer } from './';

describe.each(['main', 'data-source'])('trusted association query options (%s)', (entry) => {
  let app: ReturnType<typeof mockServer>;
  let required: boolean;
  let policyIncludes: Array<{ association: string; attributes?: string[]; where?: object; required?: boolean }>;

  beforeEach(async () => {
    required = false;
    policyIncludes = [{ association: 'author', where: { tenantId: 'A' }, required }];
    app = mockServer();
    registerActions(app);
    if (entry === 'data-source') {
      app.actions({
        list: dataSourceList,
        get: proxyToRepository(['filterByTk', 'filter', 'fields', 'appends', 'except'], 'findOne'),
      });
    }
    app.collection({
      name: 'authors',
      fields: [{ name: 'tenantId', type: 'string' }],
    });
    const posts = app.collection({
      name: 'posts',
      fields: [
        { name: 'title', type: 'string' },
        { name: 'author', type: 'belongsTo', target: 'authors' },
        { name: 'comments', type: 'hasMany', target: 'comments', foreignKey: 'postId' },
      ],
    });
    const comments = app.collection({
      name: 'comments',
      fields: [
        { name: 'content', type: 'string' },
        { name: 'tenantId', type: 'string' },
        { name: 'post', type: 'belongsTo', target: 'posts', foreignKey: 'postId' },
      ],
    });
    app.collection({
      name: 'groups',
      fields: [{ type: 'belongsToMany', name: 'posts', target: 'posts', through: 'group_posts' }],
    });
    await app.db.sync();
    await app.db.getCollection('authors').model.bulkCreate([
      { id: 1, tenantId: 'A' },
      { id: 2, tenantId: 'B' },
    ]);
    await posts.model.bulkCreate([
      { id: 1, title: 'first', authorId: 1 },
      { id: 2, title: "x' OR 1=1 --", authorId: 2 },
      { id: 3, title: 'third', authorId: 1 },
    ]);
    await comments.model.bulkCreate([
      { id: 1, postId: 1, content: 'matched', tenantId: 'A' },
      { id: 2, postId: 1, content: 'not matched', tenantId: 'B' },
    ]);
    app.resourcer.use(async (ctx, next) => {
      ctx.dataSource = {
        name: 'external',
        collectionManager: {
          getCollection: (name) => app.db.getCollection(name),
          getRepository: (name, sourceId) => app.db.getRepository(name, sourceId),
        },
      };
      ctx.state.repositoryQueryOptions = {
        filter: { title: 'not a trusted root constraint' },
        include: policyIncludes,
      };
      await next();
    });
  });

  afterEach(async () => {
    await app.destroy();
  });

  it('keeps roots and hides targets in paginated, unpaginated and detail reads', async () => {
    const resource = app.agent().resource('posts');
    const params = { appends: ['author'], sort: ['id'], filter: { title: { $ne: 'absent' } } };
    const page = await resource.list({ ...params, page: 2, pageSize: 1 });
    expect(page.status).toBe(200);
    expect(page.body.count).toBe(3);
    expect(page.body.rows.map((row) => row.id)).toEqual([2]);
    expect(page.body.rows[0].author).toBeNull();
    const all = await resource.list({ ...params, paginate: false });
    expect(all.status).toBe(200);
    expect(all.body.map((row) => row.author?.tenantId ?? null)).toEqual(['A', null, 'A']);
    const detail = await resource.get({ filterByTk: 2, appends: ['author'] });
    expect(detail.status).toBe(200);
    expect(detail.body.author).toBeNull();
  });

  it('retains trusted required includes in pagination counts and count actions', async () => {
    required = true;
    policyIncludes[0].required = true;
    const params = { filter: { title: { $ne: 'absent' } }, appends: ['author'], sort: ['id'] };
    const page = await app
      .agent()
      .resource('posts')
      .list({ ...params, page: 2, pageSize: 1 });
    expect(page.status).toBe(200);
    expect(page.body.count).toBe(2);
    expect(page.body.rows.map((row) => row.id)).toEqual([3]);
    if (entry === 'main') {
      const count = await app.agent().resource('posts').count({ filter: params.filter });
      expect(count.status).toBe(200);
      expect(count.body).toBe(2);
    }
  });

  it('keeps recursive append options when expanding a policy join', async () => {
    const categories = app.collection({
      name: 'categories',
      fields: [
        { name: 'tenantId', type: 'string' },
        { name: 'parent', type: 'belongsTo', target: 'categories', foreignKey: 'parentId' },
      ],
    });
    await app.db.sync();
    await categories.model.create({ id: 1, tenantId: 'B' });
    await categories.model.create({ id: 2, tenantId: 'A', parentId: 1 });
    await categories.model.create({ id: 3, tenantId: 'A', parentId: 2 });
    await categories.model.create({ id: 4, tenantId: 'A', parentId: 3 });
    policyIncludes = [{ association: 'parent', where: { tenantId: 'A' }, required: false }];

    const response = await app
      .agent()
      .resource('categories')
      .get({
        filterByTk: 4,
        appends: ['parent(recursively=true)'],
      });

    expect(response.status).toBe(200);
    expect(response.body.parent.id).toBe(3);
    expect(response.body.parent.parent?.id).toBe(2);
    expect(response.body.parent.parent.parent ?? null).toBeNull();
  });

  it('keeps association ordering from append options when expanding a policy join', async () => {
    await app.db.getCollection('comments').model.create({ id: 3, postId: 1, content: 'another', tenantId: 'A' });
    policyIncludes.push({ association: 'comments', where: { tenantId: 'A' }, required: false });

    const response = await app
      .agent()
      .resource('posts')
      .list({
        filter: { id: 1 },
        appends: ['comments(sort=-id)'],
        paginate: false,
        sort: ['id'],
      });

    expect(response.status).toBe(200);
    expect(response.body[0].comments.map((comment) => comment.id)).toEqual([3, 1]);
  });

  it('merges association filters with trusted visibility before list and detail hydration', async () => {
    policyIncludes.push({ association: 'comments', where: { tenantId: 'A' }, required: false });
    const resource = app.agent().resource('posts');
    const params = { filter: { 'comments.content': 'matched' }, appends: ['comments'], sort: ['id'] };

    const page = await resource.list({ ...params, page: 1, pageSize: 10 });
    expect(page.status).toBe(200);
    expect(page.body.rows.map((row) => row.id)).toEqual([1]);
    expect(page.body.rows[0].comments.map((comment) => comment.tenantId)).toEqual(['A']);

    const all = await resource.list({ ...params, paginate: false });
    expect(all.status).toBe(200);
    expect(all.body[0].comments.map((comment) => comment.tenantId)).toEqual(['A']);

    const detail = await resource.get({ filterByTk: 1, ...params });
    expect(detail.status).toBe(200);
    expect(detail.body.comments.map((comment) => comment.tenantId)).toEqual(['A']);
  });

  it('uses unrequested trusted associations only to constrain eligibility', async () => {
    policyIncludes[0].attributes = ['tenantId'];
    const resource = app.agent().resource('posts');
    const page = await resource.list({ page: 1, pageSize: 10, sort: ['id'] });
    expect(page.status).toBe(200);
    expect(page.body.rows.every((row) => !Object.hasOwn(row, 'author'))).toBe(true);

    const list = await resource.list({ paginate: false, sort: ['id'] });
    expect(list.status).toBe(200);
    expect(list.body.every((row) => !Object.hasOwn(row, 'author'))).toBe(true);

    const detail = await resource.get({ filterByTk: 1, except: ['author.tenantId'] });
    expect(detail.status).toBe(200);
    expect(detail.body).not.toHaveProperty('author');

    const expanded = await resource.get({
      filterByTk: 1,
      appends: ['author'],
      except: ['author.tenantId'],
    });
    expect(expanded.status).toBe(200);
    expect(expanded.body.author).toBeDefined();
    expect(expanded.body.author).not.toHaveProperty('tenantId');
  });

  it('ignores query-owned include/options and treats SQL-looking filters as data', async () => {
    const params = {
      filter: { title: "x' OR 1=1 --" },
      appends: ['author'],
      include: [{ association: 'author', where: { tenantId: 'B' } }],
      repositoryQueryOptions: { include: [{ association: 'author', where: { tenantId: 'B' } }] },
    };
    const list = await app.agent().resource('posts').list(params);
    expect(list.status).toBe(200);
    expect(list.body.rows.map((row) => row.id)).toEqual([2]);
    expect(list.body.rows[0].author).toBeNull();
    const detail = await app
      .agent()
      .resource('posts')
      .get({ ...params, filterByTk: 2 });
    expect(detail.status).toBe(200);
    expect(detail.body.author).toBeNull();
    expect(await app.db.getRepository('posts').count()).toBe(3);
  });

  it('keeps the source membership when a many-to-many list receives trusted target includes', async () => {
    const groups = app.db.getCollection('groups');
    const source = await groups.repository.create({ values: { posts: [1] } });
    await groups.repository.create({ values: { posts: [3] } });
    const linked = await app.db.getRepository<MultipleRelationRepository>('groups.posts', source.id).find({});
    expect(linked.map((row) => row.id)).toEqual([1]);

    const response = await app
      .agent()
      .resource('groups.posts', source.id)
      .list({
        appends: ['author'],
        paginate: false,
        sort: ['id'],
      });

    expect(response.status).toBe(200);
    expect(response.body.map((row) => row.id)).toEqual([1]);
  });
});
