import Database, { mockDatabase } from '@tachybase/database';

import { type BelongsToMany } from 'sequelize';

describe('many-to-many pivot projection aliases', () => {
  let db: Database;

  beforeEach(async () => {
    db = mockDatabase({ tablePrefix: '', logging: false });
    await db.clean({ drop: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
  });

  function observeProjectionQueries() {
    const statements: string[] = [];
    const query = db.sequelize.query.bind(db.sequelize);
    vi.spyOn(db.sequelize, 'query').mockImplementation((sql: string, options) => {
      statements.push(sql);
      if (db.inDialect('sqlite')) {
        // Emulate PostgreSQL's result-name limit only on SQLite. PostgreSQL uses real SQL results.
        // 仅在 SQLite 模拟结果列名长度限制；PostgreSQL 直接使用真实结果。
        sql = sql.replace(/\bAS\s+([`"])([^`"]+)\1/gi, (match, quote, alias) => {
          if (!alias.includes('.')) return match;
          return `AS ${quote}${Buffer.from(alias).subarray(0, 63).toString()}${quote}`;
        });
      }
      return query(sql, options);
    });
    return statements;
  }

  it.each([
    ['positionSecondaryApprover', 'ruleSetApproval_positions_secondaryApprover'],
    ['positionApproval', 'ruleSetApproval_positions_approval'],
    ['a', 'x'.repeat(42)],
    ['a', 'x'.repeat(43)],
    ['a', 'pivotColumn55', 'receipt_' + 'x'.repeat(47)],
    ['a', 'pivotColumn56', 'receipt_' + 'x'.repeat(48)],
  ])('hydrates %s with bounded projection aliases (%s)', async (name, through, foreignKey = 'ruleSetApprovalId') => {
    const receipts = db.collection({
      name: 'ruleSetApprovalReceipt',
      fields: [
        {
          type: 'belongsToMany',
          name,
          target: 'positions',
          through,
          foreignKey,
          otherKey: 'positionId',
        },
      ],
    });
    const positions = db.collection({ name: 'positions' });
    await db.sync();
    await positions.model.bulkCreate([{ id: 11 }, { id: 12 }, { id: 13 }]);
    await receipts.repository.create({
      values: [
        { id: 1, [name]: [11, 12] },
        { id: 2, [name]: [12] },
      ],
    });

    observeProjectionQueries();

    const rows = await receipts.repository.find({ appends: [name], sort: ['id'] });
    expect(rows.map((row) => row.id)).toEqual([1, 2]);
    expect(rows.map((row) => row.get(name).map((position) => position.id))).toEqual([[11, 12], [12]]);
    const association = receipts.model.associations[name] as BelongsToMany & { oneFromTarget: { as: string } };
    expect(rows[0].get(name)[0].get(association.oneFromTarget.as)).toMatchObject({
      [foreignKey]: 1,
      positionId: 11,
    });
  });

  it('keeps same-prefix long pivot fields distinct from existing root aliases', async () => {
    const prefix = 'receipt_' + 'x'.repeat(48);
    const firstField = `${prefix}a`;
    const secondField = `${prefix}b`;
    const pivot = db.collection({
      name: 'pivotColumns',
      fields: [
        { type: 'integer', name: firstField },
        { type: 'integer', name: secondField },
        { type: 'integer', name: 'shortValue' },
      ],
    });
    const positions = db.collection({
      name: 'positions',
      fields: [{ type: 'string', name: '_tego_pivot_0' }],
    });
    const receipts = db.collection({
      name: 'receipts',
      fields: [
        {
          type: 'belongsToMany',
          name: 'positions',
          target: 'positions',
          through: 'pivotColumns',
          foreignKey: 'receiptId',
          otherKey: 'positionId',
        },
      ],
    });
    await db.sync();
    await positions.model.create({ id: 11, _tego_pivot_0: 'root value' });
    await receipts.repository.create({ values: { id: 1, positions: [11] } });
    await pivot.model.update({ [firstField]: 101, [secondField]: 202, shortValue: 303 }, { where: { receiptId: 1 } });
    const statements = observeProjectionQueries();

    const rows = await receipts.repository.find({ appends: ['positions'] });
    const position = rows[0].get('positions')[0];
    expect(position.get('_tego_pivot_0')).toBe('root value');
    const association = receipts.model.associations.positions as BelongsToMany & { oneFromTarget: { as: string } };
    expect(position.get(association.oneFromTarget.as)).toMatchObject({
      [firstField]: 101,
      [secondField]: 202,
      shortValue: 303,
      receiptId: 1,
      positionId: 11,
    });
    const queryInterface = db.sequelize.getQueryInterface();
    for (const alias of ['_tego_pivot_1', '_tego_pivot_2', '_pivot_.shortValue']) {
      expect(statements.some((sql) => sql.includes(`AS ${queryInterface.quoteIdentifier(alias)}`))).toBe(true);
    }
  });

  it('leaves ordinary unmarked query projections unchanged', async () => {
    const positions = db.collection({ name: 'positions' });
    await db.sync();
    await positions.model.create({ id: 11 });
    const alias = '_pivot_.' + 'x'.repeat(56);
    const statements: string[] = [];
    const rows = await positions.model.findAll({
      attributes: [['id', alias]],
      raw: true,
      logging: (sql) => statements.push(sql),
    });

    const queryInterface = db.sequelize.getQueryInterface();
    const quotedAlias = queryInterface.quoteIdentifier(alias);
    expect(statements.some((sql) => sql.includes(`AS ${quotedAlias}`))).toBe(true);
    expect(Object.values(rows[0])).toEqual([11]);
  });
});
