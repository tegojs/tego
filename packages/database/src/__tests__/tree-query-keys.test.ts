import Database, { mockDatabase } from '@tachybase/database';

import { AdjacencyListRepository } from '../repositories/tree-repository/adjacency-list-repository';

describe('tree query primary keys', () => {
  let db: Database;

  beforeEach(async () => {
    db = mockDatabase();
    await db.clean({ drop: true });
  });

  afterEach(async () => {
    await db.close();
  });

  it.each(['safe-key', '1) OR 1=1 --', "x'); DROP TABLE categories; --"])(
    'escapes key %s in both ancestor and descendant queries',
    async (key) => {
      const categories = db.collection({
        name: 'categories',
        tree: 'adjacency-list',
        autoGenId: false,
        fields: [
          { name: 'id', type: 'string', primaryKey: true },
          { name: 'parent', type: 'belongsTo', target: 'categories', foreignKey: 'parentId', treeParent: true },
          { name: 'children', type: 'hasMany', target: 'categories', foreignKey: 'parentId', treeChildren: true },
        ],
      });
      await db.sync();
      await categories.model.bulkCreate([{ id: key }, { id: 'unrelated' }]);
      await categories.model.bulkCreate([
        { id: 'child', parentId: key },
        { id: 'other-child', parentId: 'unrelated' },
      ]);
      const sql = AdjacencyListRepository.queryParentSQL({
        db,
        collection: categories,
        foreignKey: 'parentId',
        targetKey: 'id',
        nodeIds: [key],
      });
      const parents = await db.sequelize.query(sql, { type: 'SELECT' });
      expect(parents.map((row: { id: string }) => row.id)).toEqual([key]);
      const rows = await categories.repository.find({ filterByTk: key, tree: true });
      expect(rows.map((row) => row.id)).toEqual([key]);
      expect(rows[0].get('children').map((row) => row.id)).toEqual(['child']);
      expect(await categories.repository.count()).toBe(4);
    },
  );

  it('supports inherited object property names as tree keys', async () => {
    const categories = db.collection({
      name: 'categories',
      tree: 'adjacency-list',
      autoGenId: false,
      fields: [
        { name: 'id', type: 'string', primaryKey: true },
        { name: 'parent', type: 'belongsTo', target: 'categories', foreignKey: 'parentId', treeParent: true },
        { name: 'children', type: 'hasMany', target: 'categories', foreignKey: 'parentId', treeChildren: true },
      ],
    });
    await db.sync();
    await categories.model.bulkCreate([{ id: 'constructor' }, { id: 'toString', parentId: 'constructor' }]);

    const rows = await categories.repository.find({ filterByTk: 'constructor', tree: true });

    expect(rows.map((row) => row.id)).toEqual(['constructor']);
    expect(rows[0].get('children').map((row) => row.id)).toEqual(['toString']);
  });
});
