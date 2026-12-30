import Database, { mockDatabase } from '@tachybase/database';

import { AdjacencyListRepository } from '../repositories/tree-repository/adjacency-list-repository';

describe('tree query primary keys', () => {
  let db: Database;

  beforeEach(async () => {
    db = mockDatabase({ dialect: 'sqlite', storage: ':memory:' });
    await db.clean({ drop: true });
  });

  afterEach(async () => {
    await db.close();
  });

  it.each([
    { type: 'string', rootId: 'category', childId: 'child', otherId: 'other' },
    { type: 'string', rootId: "O'Reilly", childId: "Children's books", otherId: 'other' },
    { type: 'string', rootId: 'constructor', childId: 'toString', otherId: 'other' },
    { type: 'string', rootId: 'toString', childId: 'child', otherId: 'other' },
    { type: 'string', rootId: '__proto__', childId: 'child', otherId: 'other' },
    { type: 'integer', rootId: 1, childId: 2, otherId: 3 },
  ])('finds ancestors and children for $type key $rootId', async ({ type, rootId, childId, otherId }) => {
    const categories = db.collection({
      name: 'categories',
      tree: 'adjacency-list',
      autoGenId: false,
      fields: [
        { name: 'id', type, primaryKey: true },
        { name: 'parent', type: 'belongsTo', target: 'categories', foreignKey: 'parentId', treeParent: true },
        { name: 'children', type: 'hasMany', target: 'categories', foreignKey: 'parentId', treeChildren: true },
      ],
    });
    await db.sync();
    await categories.model.bulkCreate([{ id: rootId }, { id: otherId }]);
    await categories.model.bulkCreate([{ id: childId, parentId: rootId }]);

    const sql = AdjacencyListRepository.queryParentSQL({
      db,
      collection: categories,
      foreignKey: 'parentId',
      targetKey: 'id',
      nodeIds: [childId],
    });
    const parents = await db.sequelize.query(sql, { type: 'SELECT' });
    expect(parents.map((row: { id: string | number }) => row.id)).toHaveLength(2);
    expect(parents.map((row: { id: string | number }) => row.id)).toEqual(expect.arrayContaining([rootId, childId]));

    const rows = await categories.repository.find({ filterByTk: rootId, tree: true });

    expect(rows.map((row) => row.id)).toEqual([rootId]);
    expect(rows[0].get('children').map((row) => row.id)).toEqual([childId]);
    expect(rows[0].get('children')[0].get('children')).toBeUndefined();
    expect(await categories.repository.count()).toBe(3);
  });
});
