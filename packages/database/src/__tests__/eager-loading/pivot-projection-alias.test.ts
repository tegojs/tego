import Database, { MockDatabase } from '@tachybase/database';

import { Sequelize, type BelongsToMany } from 'sequelize';

describe('many-to-many pivot projection aliases', () => {
  let db: Database;

  beforeEach(() => {
    db = new MockDatabase({ tablePrefix: '' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
  });

  it.each([
    ['positionSecondaryApprover', 'ruleSetApproval_positions_secondaryApprover'],
    ['positionApproval', 'ruleSetApproval_positions_approval'],
    ['a', 'x'.repeat(42)],
    ['a', 'x'.repeat(43)],
  ])('hydrates %s with PostgreSQL-length projection aliases (%s)', async (name, through) => {
    const receipts = db.collection({
      name: 'ruleSetApprovalReceipt',
      fields: [
        {
          type: 'belongsToMany',
          name,
          target: 'positions',
          through,
          foreignKey: 'ruleSetApprovalId',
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

    // SQLite keeps long aliases. Truncate only SELECT column aliases at the SQL
    // boundary so Sequelize hydrates the same column names PostgreSQL returns.
    const query = db.sequelize.query.bind(db.sequelize);
    vi.spyOn(db.sequelize, 'query').mockImplementation((sql: string, options) =>
      query(
        sql.replace(/\bAS\s+([`"])([^`"]+)\1/gi, (match, quote, alias) => {
          if (!alias.includes('.')) return match;
          return `AS ${quote}${Buffer.from(alias).subarray(0, 63).toString()}${quote}`;
        }),
        options,
      ),
    );

    const rows = await receipts.repository.find({ appends: [name], sort: ['id'] });
    expect(rows.map((row) => row.id)).toEqual([1, 2]);
    expect(rows.map((row) => row.get(name).map((position) => position.id))).toEqual([[11, 12], [12]]);
    const association = receipts.model.associations[name] as BelongsToMany & { oneFromTarget: { as: string } };
    expect(rows[0].get(name)[0].get(association.oneFromTarget.as)).toMatchObject({
      ruleSetApprovalId: 1,
      positionId: 11,
    });

    const filtered = await receipts.repository.find({
      include: [
        {
          association: name,
          required: false,
          through: { where: Sequelize.literal(`"${name}->${through}"."positionId" = 12`) },
        },
      ],
      appends: [name],
      sort: ['id'],
    });
    expect(filtered.map((row) => row.id)).toEqual([1, 2]);
    expect(filtered.map((row) => row.get(name).map((position) => position.id))).toEqual([[12], [12]]);
  });
});
