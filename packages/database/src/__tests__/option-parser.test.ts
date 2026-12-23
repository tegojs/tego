import { Op } from 'sequelize';

import { Collection } from '../collection';
import { Database } from '../database';
import { OptionsParser } from '../options-parser';
import { mockDatabase } from './index';

describe('option parser', () => {
  let db: Database;
  let User: Collection;
  let Post: Collection;
  let Comment: Collection;
  let Tag: Collection;

  beforeEach(async () => {
    db = mockDatabase();
    await db.clean({ drop: true });
    User = db.collection<{ id: number; name: string }, { name: string }>({
      name: 'users',
      fields: [
        { type: 'string', name: 'name' },
        { type: 'integer', name: 'age' },
        { type: 'hasMany', name: 'posts' },
      ],
    });

    Post = db.collection({
      name: 'posts',
      fields: [
        { type: 'string', name: 'title' },
        {
          type: 'belongsTo',
          name: 'user',
        },
        {
          type: 'hasMany',
          name: 'comments',
        },
        {
          type: 'belongsToMany',
          name: 'tags',
        },
      ],
    });

    Comment = db.collection({
      name: 'comments',
      fields: [
        { type: 'string', name: 'content' },
        { type: 'belongsTo', name: 'posts' },
      ],
    });

    Tag = db.collection({
      name: 'tags',
      fields: [{ type: 'string', name: 'name' }],
    });
    await db.sync();
  });

  afterEach(async () => {
    await db.close();
  });

  test('fields with association', () => {
    const options: any = {
      fields: ['id', 'name', 'tags.id', 'tags.name'],
    };

    const parser = new OptionsParser(options, {
      collection: Post,
    });

    const params = parser.toSequelizeParams();

    expect(params).toEqual({
      attributes: ['id', 'name'],
      include: [
        {
          association: 'tags',
          attributes: ['id', 'name'],
          options: {},
        },
      ],
    });
  });

  test('with sort option', () => {
    if (db.inDialect('mysql', 'mariadb')) {
      expect(1).toBe(1);
      return;
    }
    let options: any = {
      sort: ['id'],
    };

    let parser = new OptionsParser(options, {
      collection: User,
    });
    let params = parser.toSequelizeParams();
    expect(params['order']).toEqual([['id', 'ASC NULLS LAST']]);

    options = {
      sort: ['id', '-posts.title', 'posts.comments.createdAt'],
    };

    parser = new OptionsParser(options, {
      collection: User,
    });
    params = parser.toSequelizeParams();
    // For hasMany associations, the sort uses string-based association names
    // Only BelongsTo and HasOne associations use model references
    expect(params['order']).toEqual([
      ['id', 'ASC NULLS LAST'],
      ['posts', 'title', 'DESC NULLS LAST'],
    ]);
  });

  describe('options parser with fields option', () => {
    it('should handle field and association', () => {
      const options: any = {
        fields: ['id', 'posts'],
      };

      // 转换为 attributes: ['id'], include: [{association: 'posts'}]
      const parser = new OptionsParser(options, {
        collection: User,
      });

      const params = parser.toSequelizeParams();

      console.log(params);
      expect(params['attributes']).toContain('id');
      expect(params['include'][0]['association']).toEqual('posts');
    });

    it('should support append with options', () => {
      const options = {
        appends: ['posts(recursively=true)'],
      };

      const parser = new OptionsParser(options, {
        collection: User,
      });

      const { include } = parser.toSequelizeParams();

      expect(include[0].association).toEqual('posts');
      expect(include[0].association);
      expect(include[0].options.recursively).toBeTruthy();
    });

    it('should handle field with association', () => {
      const options = {
        appends: ['posts'],
      };

      const parser = new OptionsParser(options, {
        collection: User,
      });
      const params = parser.toSequelizeParams();

      expect(params['attributes']['include']).toEqual([]);
      expect(params['include'][0]['association']).toEqual('posts');
    });

    it('should handle field with association field', () => {
      // fields with association field
      const options = {
        fields: ['id', 'posts.title'],
      };

      const parser = new OptionsParser(options, {
        collection: User,
      });

      const params = parser.toSequelizeParams();
      expect(params['attributes']).toContain('id');
      expect(params['include'][0]['association']).toEqual('posts');
      expect(params['include'][0]['attributes']).toContain('title');
    });

    it('should handle nested fields option', () => {
      const options = {
        fields: ['posts', 'posts.title'],
      };

      const parser = new OptionsParser(options, {
        collection: User,
      });

      const params = parser.toSequelizeParams();
      const postAssociationParams = params['include'][0];
      expect(postAssociationParams['attributes']).toEqual({ include: [] });
    });

    it('should handle fields with association & association field', () => {
      // fields with nested field
      const options = {
        fields: ['id', 'posts', 'posts.comments.content'],
      };

      const parser = new OptionsParser(options, {
        collection: User,
      });

      const params = parser.toSequelizeParams();
      const postAssociationParams = params['include'][0];

      expect(params['attributes']).toContain('id');
      expect(postAssociationParams['association']).toEqual('posts');
      expect(postAssociationParams['attributes']).toEqual({ include: [] });
      expect(postAssociationParams['include'][0]['association']).toEqual('comments');
    });

    it('should handle except option', () => {
      // fields with expect
      const options = {
        except: ['id'],
      };
      const parser = new OptionsParser(options, {
        collection: User,
      });

      const params = parser.toSequelizeParams();
      expect(params['attributes']['exclude']).toContain('id');
    });

    it('should handle fields with except option', () => {
      // expect with association
      const options = {
        fields: ['posts'],
        except: ['posts.id'],
      };

      const parser = new OptionsParser(options, {
        collection: User,
      });
      const params = parser.toSequelizeParams();

      expect(params['include'][0]['attributes']['exclude']).toContain('id');
    });
  });

  it('applies association exclusions to trusted includes without appends', () => {
    const parser = new OptionsParser(
      {
        include: [{ association: 'user', where: { name: 'Alice' }, required: true }],
        except: ['user.name'],
      },
      { collection: Post },
    );

    const { include } = parser.toSequelizeParams();

    expect(include).toHaveLength(1);
    expect(include[0]).toMatchObject({
      association: 'user',
      where: { name: 'Alice' },
      required: true,
      attributes: { include: [], exclude: ['name'] },
    });
  });

  it.each([false, true])('converts nested policy predicates with singleton includes: %s', (singleton) => {
    const nested = {
      association: 'posts',
      where: { title: 'visible' },
      filterWhere: { title: { [Op.ne]: 'blocked' } },
      fromFilter: true,
      include: [{ association: 'user', selectionOnly: true, where: { name: 'Alice' } }],
    };
    const converted = OptionsParser.toRootQueryIncludes([
      {
        association: 'comments',
        selectionOnly: true,
        required: false,
        where: { content: 'visible' },
        include: singleton ? nested : [nested],
      } as any,
    ]);

    expect(converted).toEqual([
      {
        association: 'comments',
        required: false,
        where: { content: 'visible' },
        include: [
          {
            association: 'posts',
            where: { [Op.and]: [{ title: 'visible' }, { title: { [Op.ne]: 'blocked' } }] },
            filterWhere: { [Op.and]: [{ title: 'visible' }, { title: { [Op.ne]: 'blocked' } }] },
            expansionWhere: undefined,
            include: [{ association: 'user', where: { name: 'Alice' } }],
          },
        ],
      },
    ]);
  });

  it('preserves append options and trusted options when promoting a policy include', () => {
    const options = {
      appends: ['comments(sort=-id&recursively=true)'],
      include: [
        {
          association: 'comments',
          selectionOnly: true,
          attributes: { include: [] },
          where: { content: 'visible' },
          required: false,
          options: { sort: 'id' },
        },
      ] as any,
    };
    const parser = new OptionsParser(options, { collection: Post });

    const { include } = parser.toSequelizeParams();
    expect(include).toHaveLength(1);
    expect(include[0]).toMatchObject({
      association: 'comments',
      where: { content: 'visible' },
      required: false,
      options: { sort: 'id', recursively: 'true' },
    });
    expect(include[0].selectionOnly).toBeUndefined();
    expect(options.include[0].options).toEqual({ sort: 'id' });
    expect(options.include[0]).toMatchObject({ selectionOnly: true, attributes: { include: [] } });

    const reused = new OptionsParser({ include: options.include } as any, { collection: Post }).toSequelizeParams();
    expect(reused.include[0].options).toEqual({ sort: 'id' });
    expect(reused.include[0].attributes).toEqual({ include: [] });
  });

  it('merges filter includes with trusted includes before expanding the association', () => {
    const parser = new OptionsParser(
      {
        filter: { 'comments.content': 'matched' },
        include: [
          {
            association: 'comments',
            where: { content: 'visible' },
            required: false,
            selectionOnly: true,
          },
        ] as any,
        appends: ['comments'],
      },
      { collection: Post },
    );

    const { include } = parser.toSequelizeParams();

    expect(include).toHaveLength(1);
    expect(include[0]).toMatchObject({
      association: 'comments',
      where: { content: 'visible' },
      required: false,
      attributes: { include: [] },
    });
    expect(include[0].fromFilter).toBeUndefined();
    expect(include[0].selectionOnly).toBeUndefined();
  });

  it('merges filter and explicit association-object includes by alias without sharing filter predicates', () => {
    const commentsAssociation = Post.model.associations.comments;
    const postsAssociation = Comment.model.associations.posts;
    const parser = new OptionsParser(
      {
        filter: { 'comments.content': 'B', 'comments.posts.title': 'matched' },
        include: [
          {
            association: 'comments',
            fromFilter: true,
            where: { tenantId: 'B' },
            include: [{ association: 'posts', fromFilter: true, where: { title: 'matched' } }],
          },
          {
            association: commentsAssociation,
            required: false,
            where: { tenantId: 'A' },
            include: [{ association: postsAssociation, where: { title: 'visible' } }],
          },
        ] as any,
        appends: ['comments.posts'],
      },
      { collection: Post },
    );

    const { include, where } = parser.toSequelizeParams();

    expect(include).toHaveLength(1);
    expect(include[0].association).toBe(commentsAssociation);
    expect(include[0].where).toEqual({ tenantId: 'A' });
    expect(include[0].fromFilter).toBeUndefined();
    expect(include[0].include).toHaveLength(1);
    expect(include[0].include[0].association).toBe(postsAssociation);
    expect(include[0].include[0].where).toEqual({ title: 'visible' });
    expect(include[0].include[0].filterWhere).toEqual({ title: 'matched' });
    expect(include[0].include[0].fromFilter).toBeUndefined();
    expect(where).toMatchObject({
      '$comments.content$': 'B',
      '$comments.posts.title$': 'matched',
    });

    const filterOnly = OptionsParser.mergeIncludes([
      { association: 'comments', fromFilter: true, where: { content: 'matched' } } as any,
    ]) as any[];
    expect(filterOnly).toHaveLength(1);
    expect(filterOnly[0].fromFilter).toBe(true);
    expect(filterOnly[0].where).toEqual({ content: 'matched' });
  });

  test('option parser with multiple association', () => {
    // fields with association field
    const options = {
      appends: ['user', 'comments.id', 'tags.id'],
    };

    const parser = new OptionsParser(options, {
      collection: Post,
    });

    const params = parser.toSequelizeParams();
    expect(params.include.length).toBe(3);
    expect(params.include[0].association).toBe('user');
    expect(params.include[1].association).toBe('comments');
    expect(params.include[1].attributes).toEqual(['id']);
    expect(params.include[2].association).toBe('tags');
    expect(params.include[2].attributes).toEqual(['id']);
  });
});
