import Database, { mockDatabase } from '@tachybase/database';

import { HasOne, Op, Sequelize, type BelongsTo, type BelongsToMany, type IncludeOptions } from 'sequelize';

import { PositionalReplacements } from '../../eager-loading/positional-replacements';
import type { BelongsToManyRepository } from '../../relation-repository/belongs-to-many-repository';

describe('association visibility across query phases', () => {
  let db: Database;

  beforeEach(async () => {
    db = mockDatabase();
    await db.clean({ drop: true });
  });

  afterEach(async () => {
    await db.close();
  });

  async function setup(mappedKeys = false) {
    const primaryKey = (field: string) =>
      mappedKeys ? [{ name: 'id', type: 'bigInt', primaryKey: true, autoIncrement: true, field }] : [];
    const owners = db.collection({
      name: 'owners',
      autoGenId: !mappedKeys,
      fields: [...primaryKey('owner_pk'), { type: 'string', name: 'tenantId' }],
    });
    const targets = db.collection({
      name: 'targets',
      autoGenId: !mappedKeys,
      fields: [
        ...primaryKey('target_pk'),
        { type: 'string', name: 'tenantId' },
        { type: 'belongsTo', name: 'owner', target: 'owners' },
      ],
    });
    const sources = db.collection({
      name: 'sources',
      autoGenId: !mappedKeys,
      fields: [
        ...primaryKey('source_pk'),
        { type: 'string', name: 'name' },
        { type: 'belongsTo', name: 'target', target: 'targets' },
        { type: 'belongsToMany', name: 'targets', target: 'targets', through: 'links' },
        { type: 'hasMany', name: 'notes', target: 'visibilityNotes' },
        { type: 'hasMany', name: 'labels', target: 'visibilityLabels' },
      ],
    });
    const visibilityNotes = db.collection({
      name: 'visibilityNotes',
      fields: [
        { type: 'string', name: 'tenantId' },
        { type: 'belongsTo', name: 'source', target: 'sources' },
      ],
    });
    const visibilityLabels = db.collection({
      name: 'visibilityLabels',
      fields: [
        { type: 'string', name: 'tenantId' },
        { type: 'belongsTo', name: 'source', target: 'sources' },
      ],
    });
    await db.sync();
    await owners.model.bulkCreate([
      { id: 1, tenantId: 'A' },
      { id: 2, tenantId: 'B' },
    ]);
    await targets.model.bulkCreate([
      { id: 1, tenantId: 'A', ownerId: 2 },
      { id: 2, tenantId: 'B', ownerId: 1 },
      { id: 3, tenantId: 'A', ownerId: 1 },
    ]);
    await sources.repository.create({
      values: [
        { id: 1, name: 'one', targetId: 1, targets: [1, 2, 3] },
        { id: 2, name: 'two', targetId: 2, targets: [2] },
        { id: 3, name: 'three', targetId: 3, targets: [1, 3] },
      ],
    });
    return { sources, targets, visibilityNotes, visibilityLabels };
  }

  it.each(['target', 'targets'])('supports raw reads with trusted %s visibility', async (association) => {
    const { sources } = await setup();
    const rows = await sources.repository.find({
      raw: true,
      appends: [association],
      include: [{ association, where: { tenantId: 'A' }, required: true }],
      sort: ['id'],
    });
    const data = rows.map((row) => row.toJSON?.() || row);

    expect(data.map((row) => row.id)).toEqual([1, 3]);
    expect(
      data.map((row) => (association === 'target' ? row.target.id : row.targets.map((target) => target.id))),
    ).toEqual(
      association === 'target'
        ? [1, 3]
        : [
            [1, 3],
            [1, 3],
          ],
    );
  });

  it('serializes target collection metadata on raw eager-loading reads', async () => {
    const { sources } = await setup();
    const rows = await sources.repository.find({
      raw: true,
      targetCollection: sources.name,
      appends: ['target'],
      sort: ['id'],
      limit: 1,
    });

    expect(rows[0].__collection).toBe(sources.name);
    expect(rows[0].__schemaName).toBe(sources.collectionSchema());
    expect(rows[0].__tableName).toBe(sources.model.tableName);
    expect(rows[0].toJSON()).toMatchObject({ __collection: sources.name });
  });

  it('preserves source membership in raw many-to-many relation reads', async () => {
    await setup();
    const repository = db.getRepository('sources.targets', 2);
    const rows = await repository.find({ raw: true });

    expect(rows.map((row) => (row.toJSON?.() || row).id)).toEqual([2]);
  });

  it.each(['target', 'targets'])(
    'preserves optional %s filters and nested visibility during paging',
    async (association) => {
      const { sources } = await setup();
      const options = {
        filter: { name: { $ne: 'absent' } },
        include: [
          {
            association,
            required: false,
            where: { [Op.and]: [{ tenantId: 'A' }] },
            include: [{ association: 'owner', required: false, where: { tenantId: 'A' } }],
          },
        ],
        appends: [association, `${association}.owner`],
        sort: ['id'],
        limit: 1,
        offset: 1,
      };
      const [rows, count] = await sources.repository.findAndCount(options);
      expect(count).toBe(3);
      expect(rows.map((row) => row.id)).toEqual([2]);
      expect(rows[0].get(association)).toEqual(association === 'target' ? null : []);
      const first = await sources.repository.findOne({ ...options, offset: 0 });
      const expanded = association === 'target' ? [first.get(association)] : first.get(association);
      expect(expanded.map((row) => row.id)).toEqual(association === 'target' ? [1] : [1, 3]);
      expect(expanded[0].get('owner')).toBeNull();
    },
  );

  it.each(['target', 'targets'])(
    'keeps required %s visibility in list and count with a root filter',
    async (association) => {
      const { sources } = await setup();
      const options = {
        filter: { name: { $ne: 'absent' } },
        include: [{ association, where: { [Op.and]: [{ tenantId: 'A' }] }, required: true }],
        appends: [association],
        sort: ['id'],
        limit: 1,
      };
      const [rows, count] = await sources.repository.findAndCount(options);
      expect(count).toBe(2);
      expect(rows.map((row) => row.id)).toEqual([1]);
      expect((await sources.repository.find({ ...options, offset: 1 })).map((row) => row.id)).toEqual([3]);
    },
  );

  it('rechecks association eligibility when hydrating IDs selected by the first query', async () => {
    const { sources, targets } = await setup();
    const originalFindAll = sources.model.findAll.bind(sources.model);
    let afterSelection = true;
    const findAll = vi.spyOn(sources.model, 'findAll').mockImplementation(async (options) => {
      const rows = await originalFindAll(options);
      if (afterSelection) {
        afterSelection = false;
        await targets.model.update({ tenantId: 'B' }, { where: { tenantId: 'A' } });
      }
      return rows;
    });

    try {
      const rows = await sources.repository.find({
        include: [{ association: 'targets', required: true, where: { tenantId: 'A' } }],
        sort: ['id'],
      });

      expect(findAll).toHaveBeenCalledTimes(2);
      expect(rows).toEqual([]);
    } finally {
      findAll.mockRestore();
    }
  });

  it.each(['object', 'named replacement'])(
    'reuses finder-hook visibility changes during root hydration with %s predicates',
    async (predicateKind) => {
      const { sources } = await setup();
      sources.model.addHook('beforeFindAfterOptions', 'replace-required-visibility', (options) => {
        if (!Array.isArray(options.include)) return;
        const targetInclude = options.include.find((include) => {
          if (!include || typeof include !== 'object' || !('association' in include)) return false;
          const association = (include as IncludeOptions).association;
          return typeof association === 'string' ? association === 'targets' : association.as === 'targets';
        });
        if (!targetInclude) return;

        (targetInclude as IncludeOptions).where =
          predicateKind === 'object' ? { tenantId: 'B' } : Sequelize.literal('"targets"."tenantId" = :tenant');
      });

      const rows = await sources.repository.find({
        include: [{ association: 'targets', required: true, where: { tenantId: 'A' } }],
        ...(predicateKind === 'named replacement' ? { replacements: { tenant: 'B' } } : {}),
        appends: ['targets'],
        sort: ['id'],
      });

      expect(rows.map((row) => row.id)).toEqual([1]);
      expect(rows[0].get('targets')).toEqual([]);
    },
  );

  it('uses finder-hook replacements when reloading an expanded association', async () => {
    const { sources } = await setup();
    sources.model.addHook('beforeFindAfterOptions', 'replace-expanded-target-tenant', (options) => {
      if (!Array.isArray(options.include)) return;
      const targetsInclude = options.include.find((include) => {
        if (!include || typeof include !== 'object' || !('association' in include)) return false;
        const association = (include as IncludeOptions).association;
        return typeof association === 'string' ? association === 'targets' : association.as === 'targets';
      }) as IncludeOptions | undefined;
      if (!targetsInclude) return;

      targetsInclude.where = Sequelize.literal('"targets"."tenantId" = :tenant');
      options.replacements = { ...(options.replacements || {}), tenant: 'B' };
    });

    const rows = await sources.repository.find({
      include: [{ association: 'targets', required: true, where: { tenantId: 'A' } }],
      replacements: { tenant: 'A' },
      appends: ['targets'],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('targets')).toEqual([]);
  });

  it('keeps middleware HasMany visibility when a root hook changes the join predicate', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'B', sourceId: 2 },
    ]);
    sources.model.addHook('beforeFindAfterOptions', 'replace-hasmany-visibility', (options) => {
      const notes = (Array.isArray(options.include) ? options.include : []).find((include) => {
        if (!include || typeof include !== 'object' || !('association' in include)) return false;
        const association = (include as IncludeOptions).association;
        return typeof association === 'string' ? association === 'notes' : association.as === 'notes';
      }) as IncludeOptions | undefined;
      if (notes) notes.where = { tenantId: 'B' };
    });

    const rows = await sources.repository.find({
      include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
      appends: ['notes'],
      sort: ['id'],
    });

    expect(rows).toEqual([]);
  });

  it('forwards array binds for retained hydration joins', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.create({ tenantId: 'A', sourceId: 1 });
    sources.model.addHook('beforeFind', 'array-bound-hydration-join', (options) => {
      if (options.limit !== undefined || (Array.isArray(options.include) && options.include.length)) return;
      options.include = [
        {
          association: 'target',
          required: true,
          attributes: [],
          where: Sequelize.literal('"target"."tenantId" = $1'),
        },
      ];
      options.bind = ['A'];
      options.attributes = [[Sequelize.col('target.tenantId'), 'hookTenant']];
    });

    const rows = await sources.repository.find({
      appends: ['target'],
      include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
      limit: 1,
      sort: ['id'],
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].dataValues).not.toHaveProperty('id');
    expect(rows[0].get('hookTenant')).toBe('A');
    expect(rows[0].get('target').id).toBe(1);
  });

  it('rechecks root eligibility when hydrating IDs selected by the first query', async () => {
    const { sources } = await setup();
    const originalFindAll = sources.model.findAll.bind(sources.model);
    let afterSelection = true;
    const findAll = vi.spyOn(sources.model, 'findAll').mockImplementation(async (options) => {
      const rows = await originalFindAll(options);
      if (afterSelection) {
        afterSelection = false;
        await sources.model.update({ name: 'now-hidden' }, { where: { id: 1 } });
      }
      return rows;
    });

    try {
      const rows = await sources.repository.find({
        filter: { name: 'one' },
        include: [{ association: 'targets', required: true, where: { tenantId: 'A' } }],
        sort: ['id'],
      });

      expect(findAll).toHaveBeenCalledTimes(2);
      expect(rows).toEqual([]);
    } finally {
      findAll.mockRestore();
    }
  });

  it('rechecks multiple to-many predicates without joining them into the hydration query', async () => {
    const { sources, visibilityNotes, visibilityLabels } = await setup();
    await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'A', sourceId: 1 },
    ]);
    await visibilityLabels.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'A', sourceId: 1 },
    ]);

    const originalFindAll = sources.model.findAll.bind(sources.model);
    let afterSelection = true;
    const findAll = vi.spyOn(sources.model, 'findAll').mockImplementation(async (options) => {
      const rows = await originalFindAll(options);
      if (afterSelection) {
        afterSelection = false;
        await visibilityNotes.model.update({ tenantId: 'B' }, { where: { sourceId: 1 } });
      }
      return rows;
    });

    try {
      const rows = await sources.repository.find({
        include: [
          { association: 'notes', required: true, where: { tenantId: 'A' } },
          { association: 'labels', required: true, where: { tenantId: 'A' } },
        ],
        sort: ['id'],
      });

      expect(rows).toEqual([]);
      expect(findAll).toHaveBeenCalledTimes(2);
      expect(findAll.mock.calls[1][0].include).toEqual([]);
    } finally {
      findAll.mockRestore();
    }
  });

  it('projects only the root key from the captured eligibility query', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.bulkCreate([{ tenantId: 'A', sourceId: 1 }]);
    sources.model.addHook('beforeFindAfterOptions', 'add-eligibility-projection', (options) => {
      options.attributes = [
        ...(Array.isArray(options.attributes) ? options.attributes : []),
        [Sequelize.literal('1'), 'hookProjection'],
      ];
    });

    const rows = await sources.repository.find({
      include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
      appends: ['target'],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('target').id).toBe(1);
  });

  it('keeps hook projection aliases inside eligibility SQL while returning only root keys', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.create({ tenantId: 'A', sourceId: 1 });
    sources.model.addHook('beforeFindAfterOptions', 'add-eligibility-having-projection', (options) => {
      options.attributes = [
        ...(Array.isArray(options.attributes) ? options.attributes : []),
        [Sequelize.literal('1'), 'hookProjection'],
      ];
      options.having = Sequelize.where(Sequelize.col('hookProjection'), Op.eq, 1);
    });

    const rows = await sources.repository.find({
      appends: ['target'],
      include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('target').id).toBe(1);
  });

  it('normalizes each occurrence of a reused positional Literal independently', async () => {
    const { sources } = await setup();
    const sharedPredicate = Sequelize.literal('"sources"."id" > ?');

    const rows = await sources.repository.find({
      where: { [Op.and]: [sharedPredicate, sharedPredicate] },
      replacements: [1, 2],
      appends: ['target'],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([3]);
    expect(rows[0].get('target').id).toBe(3);
  });

  it('keeps hook-narrowed root projection on the final hydration read', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.create({ tenantId: 'A', sourceId: 1 });
    sources.model.addHook('beforeFindAfterOptions', 'narrow-hydrated-projection', (options) => {
      if (!options.include || (Array.isArray(options.include) && options.include.length === 0)) {
        options.attributes = ['id'];
      }
    });

    const rows = await sources.repository.find({
      appends: ['target'],
      include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('name')).toBeUndefined();
    expect(rows[0].get('target').id).toBe(1);
    expect(rows[0].dataValues).not.toHaveProperty('targetId');
  });

  it.each([false, true])(
    'does not publish mapped linkage keys with an unchanged projection (hook=%s)',
    async (hook) => {
      const { sources, visibilityNotes } = await setup(true);
      await visibilityNotes.model.create({ tenantId: 'A', sourceId: 1 });
      if (hook) {
        sources.model.addHook('beforeFindAfterOptions', 'copy-hydration-projection', (options) => {
          if (Array.isArray(options.attributes)) options.attributes = [...options.attributes];
        });
      }

      const rows = await sources.repository.find({
        fields: ['name'],
        appends: ['target'],
        include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
        sort: ['id'],
      });

      expect(rows).toHaveLength(1);
      expect(rows[0].get('name')).toBe('one');
      expect(rows[0].get('target').id).toBe(1);
      expect(rows[0].dataValues).not.toHaveProperty('id');
      expect(rows[0].dataValues).not.toHaveProperty('targetId');
    },
  );

  it('runs afterFind redaction with the unpaged hydration sort joins', async () => {
    const { sources } = await setup();
    let redacted = 0;
    const observedTargetTenants: string[] = [];
    sources.model.addHook('beforeFindAfterOptions', 'load-target-data-for-redaction', (options) => {
      const targets = (Array.isArray(options.include) ? options.include : []).find((include) => {
        if (!include || typeof include !== 'object' || !('association' in include)) return false;
        const association = (include as IncludeOptions).association;
        return typeof association === 'string' ? association === 'targets' : association.as === 'targets';
      }) as IncludeOptions | undefined;
      if (targets) targets.attributes = ['tenantId'];
    });
    sources.model.addHook('afterFind', 'redact-sorted-hydration', (rows, options) => {
      const includes = (Array.isArray(options.include) ? options.include : []) as IncludeOptions[];
      const hasSortJoin = includes.some((include) =>
        typeof include.association === 'string'
          ? include.association === 'targets'
          : include.association?.as === 'targets',
      );
      if (hasSortJoin && options.limit === undefined) {
        for (const row of rows as any[]) {
          const targets = row.get('targets') || [];
          observedTargetTenants.push(...targets.map((target) => target.get('tenantId')));
          if (targets.some((target) => target.get('tenantId') === 'A')) {
            delete row.dataValues.name;
            redacted++;
          }
        }
      }
    });

    const rows = await sources.repository.find({
      appends: ['target'],
      sort: ['targets.tenantId', 'id'],
      limit: 2,
    });

    expect(rows.map((row) => row.id)).toEqual([1, 3]);
    expect(redacted).toBe(2);
    expect(observedTargetTenants).toEqual(expect.arrayContaining(['A', 'B']));
    expect(rows.map((row) => row.get('name'))).toEqual([undefined, undefined]);
    expect(rows.map((row) => row.get('target').id)).toEqual([1, 3]);
  });

  it('retains hook grouping when hydrating aggregate projections', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'B', sourceId: 1 },
      { tenantId: 'A', sourceId: 2 },
    ]);
    sources.model.addHook('beforeFind', 'group-hydration-projection', (options) => {
      if (options.limit !== undefined) return;
      options.include = [{ association: 'notes', attributes: [], required: true }];
      options.attributes = ['id', [Sequelize.fn('COUNT', Sequelize.col('notes.id')), 'noteCount']];
      options.group = ['sources.id'];
    });

    const rows = await sources.repository.find({
      appends: ['target'],
      include: [{ association: 'notes', required: true }],
      sort: ['id'],
      limit: 2,
    });

    expect(rows.map((row) => row.id)).toEqual([1, 2]);
    expect(rows.map((row) => Number(row.get('noteCount')))).toEqual([2, 1]);
    expect(rows.map((row) => row.get('target').id)).toEqual([1, 2]);
  });

  it.each([false, true])(
    'keeps an omitted primary key private while hydrating associations (mapped=%s)',
    async (mappedKeys) => {
      const { sources, visibilityNotes } = await setup(mappedKeys);
      await visibilityNotes.model.create({ tenantId: 'A', sourceId: 1 });
      sources.model.addHook('beforeFindAfterOptions', 'narrow-public-hydration-fields', (options) => {
        if (!options.include || (Array.isArray(options.include) && options.include.length === 0)) {
          options.attributes = ['name'];
        }
      });

      const rows = await sources.repository.find({
        fields: ['name'],
        appends: ['target', 'targets', 'notes'],
        include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
        sort: ['id'],
      });

      expect(rows).toHaveLength(1);
      expect(rows[0].get('name')).toBe('one');
      expect(rows[0].get('target').id).toBe(1);
      expect(rows[0].get('targets').map((target) => target.id)).toEqual([1, 2, 3]);
      expect(rows[0].get('notes').map((note) => note.sourceId)).toEqual([1]);
      expect(Object.keys(rows[0].dataValues).sort()).toEqual(['name', 'notes', 'target', 'targets']);
    },
  );

  it.each([
    ['ordered limit', 'DESC', 1, undefined, 'plain'],
    ['ordered offset', 'ASC', undefined, 1, 'plain'],
    ['ordered limit and offset', 'ASC', 1, 1, 'plain'],
    ['ordering only', 'DESC', undefined, undefined, 'plain'],
    ['order bind', 'ASC', 1, undefined, 'bind'],
    ['order array bind', 'ASC', 1, undefined, 'arrayBind'],
    ['order named replacement', 'ASC', 1, undefined, 'replacement'],
    ['order positional replacement', 'ASC', 1, undefined, 'positional'],
  ] as const)('applies the hydration hook group window: %s', async (_name, direction, limit, offset, parameterKind) => {
    const { sources, visibilityNotes, visibilityLabels } = await setup();
    await visibilityLabels.model.create({ tenantId: 'A', sourceId: 1 });
    const notes = await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'B', sourceId: 1 },
    ]);
    const permittedNoteId = Number(notes[1].get('id'));
    const observedNotes: number[] = [];
    sources.model.addHook('beforeFind', 'window-hydration-groups', (options) => {
      if (options.limit !== undefined) return;
      options.include = [{ association: 'notes', required: true, attributes: [] }];
      options.attributes = ['id', [Sequelize.fn('MIN', Sequelize.col('notes.id')), 'hookNote']];
      options.group = ['sources.id', 'notes.tenantId'];
      if (parameterKind === 'plain') {
        options.order = [[Sequelize.fn('MIN', Sequelize.col('notes.id')), direction]];
      } else {
        const placeholder =
          parameterKind === 'bind'
            ? '$preferred'
            : parameterKind === 'arrayBind'
              ? '$1'
              : parameterKind === 'replacement'
                ? ':preferred'
                : '?';
        options.order = [
          [Sequelize.literal(`CASE WHEN MIN("notes"."id") = ${placeholder} THEN 0 ELSE 1 END`), direction],
        ];
        if (parameterKind === 'bind') options.bind = { preferred: permittedNoteId };
        else if (parameterKind === 'arrayBind') options.bind = [permittedNoteId];
        else if (parameterKind === 'replacement') options.replacements = { preferred: permittedNoteId };
        else options.replacements = [permittedNoteId];
      }
      options.subQuery = false;
      options.limit = limit;
      options.offset = offset;
    });
    sources.model.addHook('afterFind', 'observe-windowed-hydration-groups', (rows, options) => {
      if (
        options.group &&
        Array.isArray(options.attributes) &&
        options.attributes.some((attribute) => Array.isArray(attribute) && attribute[1] === 'hookNote') &&
        Array.isArray(rows)
      ) {
        observedNotes.push(...rows.map((row) => Number(row.get('hookNote'))));
      }
    });

    const rows = await sources.repository.find({
      fields: ['id'],
      include: [{ association: 'labels', required: true, where: { tenantId: 'A' } }],
      sort: ['id'],
      limit: 1,
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(Number(rows[0].get('hookNote'))).toBe(permittedNoteId);
    expect(observedNotes).toEqual([permittedNoteId]);
  });

  it('keeps positional projection and grouped order slots in statement order', async () => {
    const { sources, visibilityNotes, visibilityLabels } = await setup();
    await visibilityLabels.model.create({ tenantId: 'A', sourceId: 1 });
    const notes = await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'B', sourceId: 1 },
    ]);
    const preferredNoteId = Number(notes[1].get('id'));
    sources.model.addHook('beforeFind', 'group-positional-projection-order', (options) => {
      if (options.limit !== undefined) return;
      options.include = [{ association: 'notes', required: true, attributes: [] }];
      options.attributes = ['id', [Sequelize.literal('?'), 'label'], [Sequelize.col('notes.id'), 'hookNote']];
      options.group = ['sources.id', 'notes.id'];
      options.order = [[Sequelize.literal('CASE WHEN "notes"."id" = ? THEN 0 ELSE 1 END'), 'ASC']];
      options.limit = 1;
      options.subQuery = false;
      options.replacements = ['label', preferredNoteId];
    });

    const rows = await sources.repository.find({
      fields: ['id'],
      include: [{ association: 'labels', required: true, where: { tenantId: 'A' } }],
      sort: ['id'],
      limit: 1,
      replacements: [],
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('label')).toBe('label');
    expect(Number(rows[0].get('hookNote'))).toBe(preferredNoteId);
  });
  it('replays an ungrouped joined-row hydration window', async () => {
    const { sources, visibilityNotes, visibilityLabels } = await setup();
    await visibilityLabels.model.create({ tenantId: 'A', sourceId: 1 });
    const notes = await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'B', sourceId: 1 },
    ]);
    const expectedNoteId = Number(notes[1].get('id'));
    sources.model.addHook('beforeFind', 'ungrouped-window-hydration', (options) => {
      if (options.limit !== undefined) return;
      options.include = [{ association: 'notes', required: true, attributes: [] }];
      options.attributes = ['id', [Sequelize.col('notes.id'), 'hookNote']];
      options.order = [[Sequelize.col('notes.id'), 'ASC']];
      options.offset = 1;
      options.limit = 1;
      options.subQuery = false;
    });

    const rows = await sources.repository.find({
      fields: ['id'],
      include: [{ association: 'labels', required: true, where: { tenantId: 'A' } }],
      sort: ['id'],
      limit: 1,
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(Number(rows[0].get('hookNote'))).toBe(expectedNoteId);
  });
  it('applies an ungrouped joined-row window across selected roots', async () => {
    const { sources, visibilityNotes, visibilityLabels } = await setup();
    await visibilityLabels.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'A', sourceId: 3 },
    ]);
    const notes = await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'B', sourceId: 3 },
    ]);
    const expectedNoteId = Number(notes[1].get('id'));
    sources.model.addHook('beforeFind', 'ungrouped-window-across-roots', (options) => {
      if (options.limit !== undefined) return;
      options.include = [{ association: 'notes', required: true, attributes: [] }];
      options.attributes = ['id', [Sequelize.col('notes.id'), 'hookNote']];
      options.order = [[Sequelize.col('notes.id'), 'ASC']];
      options.offset = 1;
      options.limit = 1;
      options.subQuery = false;
    });

    const rows = await sources.repository.find({
      fields: ['id'],
      include: [{ association: 'labels', required: true, where: { tenantId: 'A' } }],
      sort: ['id'],
      limit: 2,
    });

    expect(rows.map((row) => row.id)).toEqual([3]);
    expect(Number(rows[0].get('hookNote'))).toBe(expectedNoteId);
  });
  it('applies grouped hydration offsets once across selected roots', async () => {
    const { sources, visibilityNotes, visibilityLabels } = await setup();
    await visibilityLabels.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'A', sourceId: 3 },
    ]);
    const notes = await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'B', sourceId: 3 },
    ]);
    const observedNotes: number[] = [];
    sources.model.addHook('beforeFind', 'window-groups-across-roots', (options) => {
      if (options.limit !== undefined) return;
      options.include = [{ association: 'notes', required: true, attributes: [] }];
      options.attributes = ['id', [Sequelize.fn('MIN', Sequelize.col('notes.id')), 'hookNote']];
      options.group = ['sources.id', 'notes.tenantId'];
      options.order = [[Sequelize.col('sources.id'), 'ASC']];
      options.subQuery = false;
      options.limit = 1;
      options.offset = 1;
    });
    sources.model.addHook('afterFind', 'observe-groups-across-roots', (rows, options) => {
      if (
        options.group &&
        Array.isArray(options.attributes) &&
        options.attributes.some((attribute) => Array.isArray(attribute) && attribute[1] === 'hookNote') &&
        Array.isArray(rows)
      ) {
        observedNotes.push(...rows.map((row) => Number(row.get('hookNote'))));
      }
    });

    const rows = await sources.repository.find({
      fields: ['id'],
      include: [{ association: 'labels', required: true, where: { tenantId: 'A' } }],
      sort: ['id'],
      limit: 2,
    });

    expect(rows.map((row) => row.id)).toEqual([3]);
    expect(Number(rows[0].get('hookNote'))).toBe(Number(notes[1].get('id')));
    expect(observedNotes).toEqual([Number(notes[1].get('id'))]);
  });

  it('retains internal association keys after a hydration hook narrows public fields', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.create({ tenantId: 'A', sourceId: 1 });
    sources.model.addHook('beforeFindAfterOptions', 'narrow-associated-root', (options) => {
      if (!options.include || (Array.isArray(options.include) && options.include.length === 0)) {
        options.attributes = ['name'];
      }
    });

    const rows = await sources.repository.find({
      appends: ['target', 'targets', 'notes'],
      include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
      sort: ['id'],
    });

    expect(rows.map((row) => row.get('name'))).toEqual(['one']);
    expect(rows[0].dataValues).not.toHaveProperty('id');
    expect(rows[0].get('target').id).toBe(1);
    expect(rows[0].get('targets').map((target) => target.id)).toEqual([1, 2, 3]);
    expect(rows[0].get('notes').map((note) => note.sourceId)).toEqual([1]);
    expect(rows[0].dataValues).not.toHaveProperty('targetId');
  });

  it('preserves hydration-only sort join visibility checks on paginated reads', async () => {
    const { sources } = await setup();
    let hydratedAssociations: string[] = [];
    sources.model.addHook('beforeFindAfterOptions', 'exclude-first-sorted-root-during-hydration', (options) => {
      const includes = Array.isArray(options.include) ? options.include : [];
      const sortsByTargets = includes.some((include) => {
        if (!include || typeof include !== 'object' || !('association' in include)) return false;
        const association = (include as IncludeOptions).association;
        return typeof association === 'string' ? association === 'targets' : association.as === 'targets';
      });
      if (sortsByTargets && options.limit === undefined) {
        options.where = { [Op.and]: [options.where || {}, { name: 'three' }] };
      }
    });
    sources.model.addHook('afterFind', 'capture-hydration-includes', (_rows, options) => {
      const hydrationOptions = options as any;
      if (hydrationOptions.hooks !== false) {
        hydratedAssociations = (Array.isArray(hydrationOptions.include) ? hydrationOptions.include : []).map(
          (include) => (typeof include.association === 'string' ? include.association : include.association?.as),
        );
      }
    });

    const rows = await sources.repository.find({
      appends: ['target'],
      sort: ['targets.tenantId', 'id'],
      limit: 3,
    });

    expect(rows.map((row) => row.id)).toEqual([3]);
    expect(rows[0].get('target').id).toBe(3);
    expect(hydratedAssociations).toEqual(['targets']);
  });

  it('retains a custom has-many source key after a hydration hook narrows fields', async () => {
    const records = db.collection({
      name: 'customKeyRecords',
      autoGenId: true,
      fields: [
        { type: 'string', name: 'code', unique: true },
        { type: 'string', name: 'name' },
        { type: 'hasOne', name: 'profile', target: 'customKeyProfiles', sourceKey: 'code', foreignKey: 'recordCode' },
        { type: 'hasMany', name: 'entries', target: 'customKeyEntries', sourceKey: 'code', foreignKey: 'recordCode' },
        {
          type: 'belongsToMany',
          name: 'tags',
          target: 'customKeyTags',
          through: 'customKeyRecordTags',
          sourceKey: 'code',
          foreignKey: 'recordCode',
          otherKey: 'tagId',
        },
      ],
    });
    const profiles = db.collection({ name: 'customKeyProfiles', fields: [{ type: 'string', name: 'label' }] });
    const entries = db.collection({ name: 'customKeyEntries', fields: [{ type: 'string', name: 'label' }] });
    const tags = db.collection({ name: 'customKeyTags', fields: [{ type: 'string', name: 'label' }] });
    await db.sync();
    const record = await records.model.create({ id: 1, code: 'record-one', name: 'one' });
    await profiles.model.create({ label: 'profile', recordCode: 'record-one' });
    await entries.model.create({ label: 'linked', recordCode: 'record-one' });
    const tag = await tags.model.create({ label: 'tag' });
    await record.addTag(tag);
    records.model.addHook('beforeFindAfterOptions', 'narrow-custom-key-record', (options) => {
      if (options.limit === undefined) {
        options.attributes = ['name'];
      }
    });

    const rows = await records.repository.find({
      appends: ['profile', 'entries', 'tags'],
      sort: ['entries.label', 'id'],
      limit: 3,
    });

    expect(rows.map((row) => row.get('name'))).toEqual(['one']);
    expect(rows[0].dataValues).not.toHaveProperty('id');
    expect(rows[0].get('profile').get('label')).toBe('profile');
    expect(rows[0].get('entries').map((entry) => entry.get('label'))).toEqual(['linked']);
    expect(rows[0].get('tags').map((item) => item.get('label'))).toEqual(['tag']);
    expect(rows[0].dataValues).not.toHaveProperty('code');
  });

  it.each(['column', 'literal', 'function'])(
    'keeps hook-added join columns available to final hydration %s projection',
    async (projectionKind) => {
      const { sources, visibilityNotes } = await setup();
      await visibilityNotes.model.create({ tenantId: 'A', sourceId: 1 });
      sources.model.addHook('beforeFind', 'project-hook-join-column', (options) => {
        if (
          options.limit === undefined &&
          (!options.include || (Array.isArray(options.include) && options.include.length === 0))
        ) {
          options.include = [
            {
              association: 'target',
              required: true,
              attributes: [],
              where: Sequelize.literal('"target"."tenantId" = $projectionTenant'),
            },
          ];
          options.bind = { ...(options.bind || {}), projectionTenant: 'A' };
          options.attributes = [
            ...(Array.isArray(options.attributes) ? options.attributes : []),
            [
              projectionKind === 'column'
                ? Sequelize.col('target.tenantId')
                : Sequelize.literal(
                    projectionKind === 'literal' ? '"target"."tenantId"' : 'COALESCE("target"."tenantId", \'\')',
                  ),
              'hookTenant',
            ],
          ];
        }
      });

      const rows = await sources.repository.find({
        appends: ['target'],
        include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
        sort: ['id'],
        limit: 1,
      });

      expect(rows).toHaveLength(1);
      expect(rows[0].dataValues).not.toHaveProperty('id');
      expect(rows[0].get('target').id).toBe(1);
      expect(rows[0].get('hookTenant')).toBe('A');
    },
  );

  it.each(['where', 'replacement', 'bind', 'positional'])(
    'applies hydration hook %s conditions to the joined rows supplying projected values',
    async (parameterKind) => {
      const { sources, visibilityNotes, visibilityLabels } = await setup();
      await visibilityLabels.model.create({ tenantId: 'A', sourceId: 1 });
      await visibilityNotes.model.bulkCreate([
        { tenantId: 'A', sourceId: 1 },
        { tenantId: 'B', sourceId: 1 },
      ]);
      sources.model.addHook('beforeFind', 'restrict-projected-notes', (options) => {
        if (options.limit !== undefined) return;
        options.include = [
          { association: 'notes', required: false, attributes: [] },
          { association: 'target', required: false, attributes: [] },
        ];
        let predicate;
        if (parameterKind === 'where') {
          predicate = { '$notes.tenantId$': 'B' };
        } else if (parameterKind === 'replacement') {
          predicate = Sequelize.literal('"notes"."tenantId" = :visibleTenant');
          options.replacements = { visibleTenant: 'B' };
        } else if (parameterKind === 'bind') {
          predicate = Sequelize.literal('"notes"."tenantId" = $visibleTenant');
          options.bind = { ...(options.bind || {}), visibleTenant: 'B' };
        } else {
          predicate = Sequelize.literal('"notes"."tenantId" = ?');
          options.replacements = ['B'];
        }
        options.where = { [Op.and]: [options.where, { '$target.tenantId$': 'A' }, predicate] };
        options.attributes = [
          ...(Array.isArray(options.attributes) ? options.attributes : []),
          [Sequelize.col('notes.tenantId'), 'hookTenant'],
        ];
      });

      const rows = await sources.repository.find({
        fields: ['id', 'name'],
        include: [{ association: 'labels', required: true, where: { tenantId: 'A' } }],
        sort: ['id'],
        limit: 1,
      });

      expect(rows.map((row) => row.id)).toEqual([1]);
      expect(rows[0].get('hookTenant')).toBe('B');
    },
  );

  it.each([true, undefined, false])(
    'preserves nested projection visibility joins with required=%s',
    async (required) => {
      const { sources, visibilityLabels } = await setup();
      await visibilityLabels.model.create({ tenantId: 'A', sourceId: 1 });
      const observedTargets: number[] = [];
      sources.model.addHook('beforeFind', 'constrain-projected-target-owner', (options) => {
        if (options.limit !== undefined) return;
        options.include = [
          {
            association: 'targets',
            required: true,
            attributes: [],
            where: { tenantId: 'A' },
            include: [{ association: 'owner', required, attributes: [], where: { tenantId: 'A' } }],
          },
        ];
        options.attributes = ['id', [Sequelize.col('targets.id'), 'hookTarget']];
      });
      sources.model.addHook('afterFind', 'observe-projected-target-owner', (rows, options) => {
        if (options.limit === undefined && Array.isArray(rows)) {
          observedTargets.push(...rows.map((row) => Number(row.get('hookTarget'))));
        }
      });

      const rows = await sources.repository.find({
        fields: ['id'],
        include: [{ association: 'labels', required: true, where: { tenantId: 'A' } }],
        sort: ['id'],
        limit: 1,
      });

      const targetId = required === false ? 1 : 3;
      expect(rows.map((row) => row.id)).toEqual([1]);
      expect(Number(rows[0].get('hookTarget'))).toBe(targetId);
      expect(observedTargets).toEqual([targetId]);
    },
  );

  it.each(['where', 'replacement', 'bind', 'positional'])(
    'applies hydration hook HAVING %s conditions to returned groups and afterFind values',
    async (parameterKind) => {
      const { sources, visibilityNotes, visibilityLabels } = await setup();
      await visibilityLabels.model.create({ tenantId: 'A', sourceId: 1 });
      const notes = await visibilityNotes.model.bulkCreate([
        { tenantId: 'A', sourceId: 1 },
        { tenantId: 'B', sourceId: 1 },
      ]);
      const permittedNoteId = Number(notes[1].get('id'));
      const observedNotes: number[] = [];
      sources.model.addHook('beforeFind', 'constrain-hydration-groups', (options) => {
        if (options.limit !== undefined) return;
        options.include = [{ association: 'notes', required: true, attributes: [] }];
        options.attributes = ['id', [Sequelize.fn('MIN', Sequelize.col('notes.id')), 'hookNote']];
        options.group = ['sources.id', 'notes.tenantId'];
        if (parameterKind === 'where') {
          options.having = Sequelize.where(Sequelize.fn('MIN', Sequelize.col('notes.id')), permittedNoteId);
        } else if (parameterKind === 'replacement') {
          options.having = Sequelize.literal('MIN("notes"."id") = :visibleNote');
          options.replacements = { visibleNote: permittedNoteId };
        } else if (parameterKind === 'bind') {
          options.having = Sequelize.literal('MIN("notes"."id") = $visibleNote');
          options.bind = { ...options.bind, visibleNote: permittedNoteId };
        } else {
          options.having = Sequelize.literal('MIN("notes"."id") = ?');
          options.replacements = [permittedNoteId];
        }
      });
      sources.model.addHook('afterFind', 'observe-hydration-groups', (rows, options) => {
        if (options.limit === undefined && Array.isArray(rows)) {
          observedNotes.push(...rows.map((row) => Number(row.get('hookNote'))));
        }
      });

      const rows = await sources.repository.find({
        fields: ['id'],
        include: [{ association: 'labels', required: true, where: { tenantId: 'A' } }],
        sort: ['id'],
        limit: 1,
      });

      expect(rows.map((row) => row.id)).toEqual([1]);
      expect(Number(rows[0].get('hookNote'))).toBe(permittedNoteId);
      expect(observedNotes).toEqual([permittedNoteId]);
    },
  );

  it('projects a mapped primary key for narrowed hydration eligibility hooks', async () => {
    const { sources, visibilityNotes } = await setup(true);
    await visibilityNotes.model.create({ tenantId: 'A', sourceId: 1 });
    sources.model.addHook('beforeFindAfterOptions', 'narrow-mapped-hydration-projection', (options) => {
      if (!options.include || (Array.isArray(options.include) && options.include.length === 0)) {
        options.attributes = ['name'];
      }
    });

    const rows = await sources.repository.find({
      appends: ['target'],
      include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
      sort: ['id'],
    });

    expect(rows.map((row) => row.get('name'))).toEqual(['one']);
    expect(rows[0].dataValues).not.toHaveProperty('id');
    expect(rows[0].get('target').id).toBe(1);
  });

  it.each([
    ['replacements', true],
    ['bind', true],
    ['positional', true],
    ['arrayBind', true],
    ['replacements', false],
    ['bind', false],
    ['positional', false],
    ['arrayBind', false],
  ] as const)('forwards %s used only by a root hydration attribute with hooks=%s', async (parameterKind, hooks) => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.create({ tenantId: 'A', sourceId: 1 });
    const placeholder =
      parameterKind === 'bind'
        ? '$projection'
        : parameterKind === 'arrayBind'
          ? '$1'
          : parameterKind === 'positional'
            ? '?'
            : ':projection';
    const parameters =
      parameterKind === 'positional'
        ? { replacements: ['projection-value'] }
        : parameterKind === 'arrayBind'
          ? { bind: ['projection-value', 0], where: Sequelize.literal('"sources"."id" > $2') }
          : { [parameterKind]: { projection: 'projection-value' } };
    const queryOptions: any = { ...parameters, hooks };
    const originalQuery = db.sequelize.query.bind(db.sequelize);
    const projectedValues: unknown[][] = [];
    const query = vi.spyOn(db.sequelize, 'query').mockImplementation(async (sql: any, options: any) => {
      const result = await originalQuery(sql, options);
      if (typeof sql === 'string' && options?.model === sources.model && / AS ["`]name["`]/.test(sql)) {
        projectedValues.push((result as any[]).map((row) => row.get('name')));
      }
      return result;
    });

    try {
      const rows = await sources.repository.find({
        attributes: ['id', [Sequelize.literal(placeholder), 'name']],
        appends: ['target'],
        include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
        ...queryOptions,
        sort: ['id'],
      });

      expect(rows.map((row) => row.id)).toEqual([1]);
      expect(projectedValues).toEqual([['projection-value']]);
    } finally {
      query.mockRestore();
    }
  });

  it('replays repeated positional literals with each original slot exactly once', () => {
    const plan = new PositionalReplacements(db.sequelize.dialect);
    const rootOptions = plan.normalize({
      where: { [Op.and]: [Sequelize.literal('"sources"."id" > ?'), Sequelize.literal('"sources"."id" > ?')] },
    });
    const rootPredicates = rootOptions.where[Op.and] as ReturnType<typeof Sequelize.literal>[];
    const rootQuery = plan.resolve(
      `SELECT 1 WHERE ${rootPredicates.map((predicate) => predicate.val).join(' AND ')}`,
      [0, 0],
    );
    expect(Object.values(rootQuery.replacements)).toEqual([0, 0]);

    const hydrationOptions = plan.normalize(
      { where: { [Op.or]: [Sequelize.literal('"sources"."id" > ?'), Sequelize.literal('"sources"."id" > ?')] } },
      true,
    );
    const hydrationPredicates = hydrationOptions.where[Op.or] as ReturnType<typeof Sequelize.literal>[];
    const hydrationQuery = plan.resolve(
      `SELECT 1 WHERE ${hydrationPredicates.map((predicate) => predicate.val).join(' AND ')}`,
      [0, 1],
    );
    const hydrationValues = hydrationPredicates.map((predicate) => {
      const [, name] = String(predicate.val).match(/:(tego_[a-z\d_]+)\s/i) || [];
      return hydrationQuery.replacements[name];
    });

    expect(hydrationValues).toEqual([0, 1]);
  });

  it('preserves the selected root order without hydrating association sort joins', async () => {
    const { sources } = await setup();
    const rows = await sources.repository.find({
      appends: ['target'],
      sort: ['targets.tenantId', 'id'],
      limit: 2,
    });

    expect(rows.map((row) => row.id)).toEqual([1, 3]);
    expect(rows.every((row) => row.get('targets') === undefined)).toBe(true);
  });

  it('retains sort joins referenced by the root predicate during eligibility revalidation', async () => {
    const { sources } = await setup();
    const rows = await sources.repository.find({
      appends: ['target'],
      where: Sequelize.where(Sequelize.col('targets.tenantId'), Op.eq, 'A'),
      sort: ['targets.tenantId', 'id'],
      limit: 2,
    });

    expect(rows.map((row) => row.id)).toEqual([1, 3]);
    expect(rows.every((row) => row.get('targets') === undefined)).toBe(true);
  });

  it('retains sort joins referenced by the root predicate during association policy revalidation', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.create({ tenantId: 'A', sourceId: 1 });
    sources.model.addHook('beforeFindAfterOptions', 'replace-target-policy-for-sort-recheck', (options) => {
      const targets = (Array.isArray(options.include) ? options.include : []).find((include) => {
        if (!include || typeof include !== 'object' || !('association' in include)) return false;
        const association = (include as IncludeOptions).association;
        return typeof association === 'string' ? association === 'targets' : association.as === 'targets';
      }) as IncludeOptions | undefined;
      if (targets) targets.where = { tenantId: 'B' };
    });

    const rows = await sources.repository.find({
      where: Sequelize.where(Sequelize.col('notes.tenantId'), Op.eq, 'A'),
      include: [{ association: 'targets', required: true, where: { tenantId: 'A' } }],
      appends: ['targets'],
      sort: ['notes.tenantId', 'id'],
      limit: 2,
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('targets')).toEqual([]);
  });

  it('collects nested include binds during association policy revalidation', async () => {
    const { sources } = await setup();
    sources.model.addHook('beforeFindAfterOptions', 'replace-target-policy-with-nested-bind', (options) => {
      const targets = (Array.isArray(options.include) ? options.include : []).find((include) => {
        if (!include || typeof include !== 'object' || !('association' in include)) return false;
        const association = (include as IncludeOptions).association;
        return typeof association === 'string' ? association === 'targets' : association.as === 'targets';
      }) as IncludeOptions | undefined;
      if (targets) targets.where = { tenantId: 'B' };
    });

    const rows = await sources.repository.find({
      include: [
        {
          association: 'targets',
          required: true,
          include: [
            {
              association: 'owner',
              required: true,
              where: Sequelize.literal('"targets->owner"."tenantId" = $cutoff'),
            },
          ],
        },
      ],
      bind: { cutoff: 'A' },
      appends: ['targets', 'targets.owner'],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1, 2]);
    expect(rows.map((row) => row.get('targets').map((target) => target.id))).toEqual([[2], [2]]);
    expect(rows.map((row) => row.get('targets')[0].get('owner').id)).toEqual([1, 1]);
  });

  it.each([
    ['column', 'links'],
    ['literal', 'links'],
    ['column', 'policyLinks'],
    ['literal', 'policyLinks'],
  ])('evaluates a %s pivot predicate under the %s join alias during expansion', async (kind, throughAlias) => {
    const { sources } = await setup();
    const association = sources.model.associations.targets as BelongsToMany;
    const where =
      kind === 'column'
        ? Sequelize.where(Sequelize.col(`targets.${throughAlias}.${association.otherKey}`), Op.eq, 3)
        : Sequelize.literal(`"targets->${throughAlias}"."${association.otherKey}" = 3`);
    const row = await sources.repository.findOne({
      filterByTk: 1,
      appends: ['targets'],
      include: [{ association: 'targets', required: true, through: { as: throughAlias, where } }],
    });

    expect(row.id).toBe(1);
    expect(row.get('targets').map((target) => target.id)).toEqual([3]);
    expect(row.get('targets')[0].get(`targets->${throughAlias}`)).toBeUndefined();
  });

  it('retains the full pivot alias path for a nested many-to-many expansion', async () => {
    await setup();
    const folders = db.collection({
      name: 'visibilityFolders',
      fields: [{ type: 'belongsTo', name: 'source', target: 'sources' }],
    });
    await db.sync();
    await folders.model.create({ id: 1, sourceId: 1 });

    const row = await folders.repository.findOne({
      filterByTk: 1,
      appends: ['source.targets'],
      include: [
        {
          association: 'source',
          required: true,
          include: [
            {
              association: 'targets',
              required: true,
              through: {
                where: Sequelize.where(Sequelize.col('source->targets->links.targetId'), Op.eq, 3),
              },
            },
          ],
        },
      ],
    });

    expect(
      row
        .get('source')
        .get('targets')
        .map((target) => target.id),
    ).toEqual([3]);
  });

  it.each([
    ['replacements', { replacements: { tenant: 'A' } }, ':tenant', false],
    ['bind', { bind: { tenant: 'A' } }, '$tenant', false],
    ['replacements with expansion', { replacements: { tenant: 'A' } }, ':tenant', true],
    ['bind with expansion', { bind: { tenant: 'A' } }, '$tenant', true],
  ])('forwards %s when hydrating bound predicates', async (_name, queryOptions, placeholder, expand) => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.create({ tenantId: 'A', sourceId: 1 });
    const policyInclude = {
      association: 'notes',
      required: true,
      where: Sequelize.literal(`"notes"."tenantId" = ${placeholder}`),
      selectionOnly: !expand,
    };

    const rows = await sources.repository.find({
      ...queryOptions,
      where: Sequelize.literal(`"sources"."name" <> ${placeholder}`),
      include: [policyInclude],
      ...(expand ? { appends: ['notes'] } : {}),
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    if (expand) expect(rows[0].get('notes').map((note) => note.tenantId)).toEqual(['A']);
  });

  it.each([
    ['column', Sequelize.where(Sequelize.col('target.tenantId'), Op.eq, 'A')],
    ['literal', Sequelize.literal(`"target"."tenantId" = 'A'`)],
  ])('rebinds %s target-alias predicates for standalone association reloads', async (_kind, where) => {
    const { sources } = await setup();
    const rows = await sources.repository.find({
      appends: ['target'],
      include: [
        {
          association: 'target',
          required: true,
          where,
        },
      ],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1, 3]);
    expect(rows.every((row) => row.get('target').tenantId === 'A')).toBe(true);
  });

  it.each(['target', 'targets', 'notes'])(
    'preserves positional replacement values when reloading a later %s predicate',
    async (association) => {
      const { sources, visibilityNotes } = await setup();
      await visibilityNotes.model.bulkCreate([
        { id: 1, sourceId: 1, tenantId: 'A' },
        { id: 2, sourceId: 1, tenantId: 'B' },
        { id: 3, sourceId: 3, tenantId: 'A' },
      ]);
      const earlier = association === 'target' ? 'targets' : 'target';
      const rows = await sources.repository.find({
        include: [
          { association: earlier, required: true, where: Sequelize.literal(`"${earlier}"."id" > ?`) },
          { association, required: true, where: Sequelize.literal(`"${association}"."tenantId" = ?`) },
        ],
        where: Sequelize.literal('"sources"."name" <> ?'),
        replacements: [0, 'A', 'absent'],
        appends: [association],
        sort: ['id'],
      });

      expect(rows.map((row) => row.id)).toEqual([1, 3]);
      const targets = association === 'target' ? [rows[0].get(association)] : rows[0].get(association);
      expect(targets.map((target) => target.id)).toEqual(association === 'targets' ? [1, 3] : [1]);
    },
  );

  it('preserves positional replacement values when replaying a pivot predicate', async () => {
    const { sources } = await setup();
    const rows = await sources.repository.find({
      include: [
        { association: 'target', required: true, where: Sequelize.literal('"target"."id" > ?') },
        {
          association: 'targets',
          required: true,
          through: { where: Sequelize.literal('"targets->links"."targetId" = ?') },
        },
      ],
      replacements: [0, 3],
      appends: ['targets'],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1, 3]);
    expect(rows[0].get('targets').map((target) => target.id)).toEqual([3]);
  });

  it('resolves pivot and target replacements in SQL order without changing reusable input', async () => {
    const { sources } = await setup();
    const targetWhere = '"targets"."tenantId" = ? /* ? */ AND \'?\' = \'?\'';
    const pivotWhere = '"targets->links"."targetId" = ?+0';
    const options = {
      include: [
        { association: 'target', required: true, where: Sequelize.literal('"target"."id" > ?') },
        {
          association: 'targets',
          required: true,
          where: Sequelize.literal(targetWhere),
          through: { where: Sequelize.literal(pivotWhere) },
        },
      ],
      where: Sequelize.literal('"sources"."name" <> ? -- ?\n'),
      replacements: [0, 3, 'A', 'absent'],
      appends: ['targets'],
      sort: ['id'],
    };

    for (let read = 0; read < 2; read++) {
      const rows = await sources.repository.find(options);
      expect(rows.map((row) => row.id)).toEqual([1, 3]);
      expect(rows[0].get('targets').map((target) => target.id)).toEqual([3]);
    }
    expect(options.include[1].where.val).toBe(targetWhere);
    expect(options.include[1].through.where.val).toBe(pivotWhere);
    expect(options.replacements).toEqual([0, 3, 'A', 'absent']);
  });

  it('resolves positional replacements after finder hooks reorder policy joins', async () => {
    const { sources } = await setup();
    sources.model.addHook('beforeFindAfterOptions', 'reorder-policy-joins', (options) => {
      expect(options.replacements).toEqual(['A', 0]);
      if (Array.isArray(options.include)) options.include.reverse();
    });
    const rows = await sources.repository.find({
      include: [
        { association: 'target', required: true, where: Sequelize.literal('"target"."id" > ?') },
        { association: 'targets', required: true, where: Sequelize.literal('"targets"."tenantId" = ?') },
      ],
      replacements: ['A', 0],
      appends: ['targets'],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1, 3]);
    expect(rows[0].get('targets').map((target) => target.id)).toEqual([1, 3]);
  });

  it.each([false, true])('preserves hook-added positional values with a hook-supplied array: %s', async (hookArray) => {
    const { sources, visibilityNotes, visibilityLabels } = await setup();
    await visibilityNotes.model.bulkCreate([
      { id: 1, tenantId: 'A', sourceId: 1 },
      { id: 2, tenantId: 'B', sourceId: 1 },
    ]);
    await visibilityLabels.model.bulkCreate([
      { id: 1, tenantId: 'A', sourceId: 1 },
      { id: 2, tenantId: 'B', sourceId: 1 },
    ]);
    sources.model.addHook('beforeFindAfterOptions', 'add-positional-association-policies', (options) => {
      if (hookArray) options.replacements = ['A', 'B'];
      const includes = Array.isArray(options.include) ? options.include : [];
      for (const associationName of ['notes', 'labels'] as const) {
        const include = includes.find((candidate) => {
          if (!candidate || typeof candidate !== 'object' || !('association' in candidate)) return false;
          const association = (candidate as IncludeOptions).association;
          return typeof association === 'string' ? association === associationName : association.as === associationName;
        }) as IncludeOptions | undefined;
        if (include) include.where = Sequelize.literal(`"${associationName}"."tenantId" = ?`);
      }
    });

    const rows = await sources.repository.find({
      include: [
        { association: 'notes', required: true, where: { tenantId: 'A' } },
        { association: 'labels', required: true, where: { tenantId: 'B' } },
      ],
      ...(hookArray ? {} : { replacements: ['A', 'B'] }),
      appends: ['notes', 'labels'],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('notes').map((note) => note.tenantId)).toEqual(['A']);
    expect(rows[0].get('labels').map((label) => label.tenantId)).toEqual(['B']);
  });

  it('resolves a positional pivot predicate first encountered in an optional expansion', async () => {
    const { sources } = await setup();
    const rows = await sources.repository.find({
      where: Sequelize.literal('"sources"."id" > ?'),
      include: [
        {
          association: 'targets',
          required: false,
          through: { where: Sequelize.literal('"targets->links"."targetId" = ?') },
        },
      ],
      replacements: [0, 3],
      appends: ['targets'],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1, 2, 3]);
    expect(rows.map((row) => row.get('targets').map((target) => target.id))).toEqual([[3], [], [3]]);
  });

  it('keeps optional reload slots after a finder hook adds a root placeholder', async () => {
    const { sources } = await setup();
    sources.model.addHook('beforeFindAfterOptions', 'add-root-positional-policy', (options) => {
      options.where = { [Op.and]: [options.where || {}, Sequelize.literal('"sources"."id" > ?')] };
    });

    const rows = await sources.repository.find({
      where: Sequelize.literal('"sources"."id" > ?'),
      include: [
        {
          association: 'targets',
          required: false,
          through: { where: Sequelize.literal('"targets->links"."targetId" = ?') },
        },
      ],
      replacements: [0, 0, 3],
      appends: ['targets'],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1, 2, 3]);
    expect(rows.map((row) => row.get('targets').map((target) => target.id))).toEqual([[3], [], [3]]);
  });

  it.each([false, true])(
    'binds raw positional predicates added by finder hooks with planned parameters: %s',
    async (mixed) => {
      const { sources } = await setup();
      sources.model.addHook('beforeFindAfterOptions', 'positional-root-policy', (options) => {
        options.where = { [Op.and]: [options.where || {}, Sequelize.literal('"sources"."id" > ?')] };
      });
      const rows = await sources.repository.find({
        include: [
          {
            association: 'targets',
            required: true,
            where: mixed ? Sequelize.literal('"targets"."tenantId" = ?') : { tenantId: 'A' },
          },
        ],
        replacements: mixed ? ['A', 1] : [1],
        appends: ['targets'],
        sort: ['id'],
      });

      expect(rows.map((row) => row.id)).toEqual([3]);
      expect(rows[0].get('targets').map((target) => target.id)).toEqual([1, 3]);
    },
  );

  it('binds a hook placeholder before the planned root predicate in generated SQL', async () => {
    const { sources } = await setup();
    sources.model.addHook('beforeFindAfterOptions', 'positional-association-policy', (options) => {
      const targetInclude = Array.isArray(options.include)
        ? options.include.find((include) => {
            if (!include || typeof include !== 'object' || !('association' in include)) return false;
            const association = (include as IncludeOptions).association;
            return typeof association === 'string' ? association === 'target' : association.as === 'target';
          })
        : undefined;
      if (targetInclude) (targetInclude as IncludeOptions).where = Sequelize.literal('"target"."id" > ?');
    });
    const rows = await sources.repository.find({
      where: Sequelize.literal('"sources"."id" > ?'),
      include: [{ association: 'target', required: true }],
      replacements: [0, 2],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([3]);
  });

  it('replays hook slots when the existing hydration where changes the predicate path', async () => {
    const { sources } = await setup();
    sources.model.addHook('beforeFindAfterOptions', 'wrap-existing-root-where', (options) => {
      const predicate = Sequelize.literal('"sources"."id" > ?');
      options.where =
        options.where && Reflect.ownKeys(options.where).length ? { [Op.and]: [options.where, predicate] } : predicate;
    });

    const rows = await sources.repository.find({
      include: [{ association: 'targets', required: true, where: Sequelize.literal('"targets"."tenantId" = ?') }],
      replacements: ['A', 1],
      appends: ['targets'],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([3]);
    expect(rows[0].get('targets').map((target) => target.id)).toEqual([1, 3]);
  });

  it('keeps relation membership mandatory when a policy uses the pivot alias', async () => {
    const { sources, targets } = await setup();
    const optionalPolicy = new HasOne(targets.model, db.getModel('owners'), {
      as: '_pivot_',
      foreignKey: 'id',
      sourceKey: 'ownerId',
    });
    const repository = sources.repository.relation<BelongsToManyRepository>('targets').of(2);
    const options = {
      include: [{ association: optionalPolicy, required: false, attributes: [] }],
      sort: ['id'],
    };
    const [rows, count] = await repository.findAndCount(options);

    expect(count).toBe(1);
    expect(rows.map((row) => row.id)).toEqual([2]);
    expect(rows[0].get('links')).toMatchObject({ sourceId: 2, targetId: 2 });
  });

  it('preserves association grouping used by HAVING during eligibility revalidation', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.bulkCreate([
      { id: 1, tenantId: 'A', sourceId: 1 },
      { id: 2, tenantId: 'B', sourceId: 1 },
      { id: 3, tenantId: 'A', sourceId: 3 },
    ]);
    const rows = await sources.repository.find({
      appends: ['target'],
      sort: ['notes.id', 'id'],
      having: Sequelize.where(Sequelize.col('notes.id'), Op.eq, 2),
      limit: 2,
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('target').id).toBe(1);
    expect(rows[0].get('notes')).toBeUndefined();
  });

  it('does not forward root-only bind parameters to unrelated association queries', async () => {
    const { sources } = await setup();
    const rows = await sources.repository.find({
      where: Sequelize.literal('"sources"."name" = $name'),
      bind: { name: 'one' },
      appends: ['target'],
      include: [{ association: 'targets', required: true, where: { tenantId: 'A' } }],
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('target').id).toBe(1);
  });

  it('scopes named bind parameters to the expanded association predicate', async () => {
    const { sources } = await setup();
    const rows = await sources.repository.find({
      where: Sequelize.literal('"sources"."name" = $name'),
      bind: { name: 'one', tenant: 'A' },
      appends: ['target'],
      include: [{ association: 'target', required: true, where: Sequelize.literal('"target"."tenantId" = $tenant') }],
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('target').tenantId).toBe('A');
  });

  it('preserves SQL string values when a target predicate names the association alias', async () => {
    const { sources, targets } = await setup();
    await targets.model.update({ tenantId: 'target.A' }, { where: { id: 1 } });

    const row = await sources.repository.findOne({
      filterByTk: 1,
      appends: ['target'],
      include: [
        { association: 'target', required: true, where: Sequelize.literal(`"target"."tenantId" = 'target.A'`) },
      ],
    });

    expect(row.get('target').tenantId).toBe('target.A');
  });

  it('keeps nested eligibility joins with an alias-qualified target predicate', async () => {
    const { sources } = await setup();
    const rows = await sources.repository.find({
      appends: ['target'],
      include: [
        {
          association: 'target',
          required: true,
          where: Sequelize.where(Sequelize.col('target.tenantId'), Op.eq, 'A'),
          include: [{ association: 'owner', required: true, where: { tenantId: 'A' } }],
        },
      ],
    });

    expect(rows.map((row) => row.id)).toEqual([3]);
    expect(rows[0].get('target').id).toBe(3);
  });

  it('rebinds a nested target-only predicate under its full association alias', async () => {
    const { sources } = await setup();
    const rows = await sources.repository.find({
      appends: ['target.owner'],
      include: [
        {
          association: 'target',
          required: true,
          include: [
            {
              association: 'owner',
              required: true,
              where: Sequelize.literal(`"target->owner"."tenantId" = 'A'`),
            },
          ],
        },
      ],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([2, 3]);
    expect(rows.map((row) => row.get('target').get('owner').tenantId)).toEqual(['A', 'A']);
  });

  it('transfers nested hook policies after selection joins receive qualified aliases', async () => {
    const { sources } = await setup();
    sources.model.addHook('beforeFindAfterOptions', 'replace-nested-owner-tenant', (options) => {
      const targetInclude = Array.isArray(options.include)
        ? options.include.find((include) => {
            if (!include || typeof include !== 'object' || !('association' in include)) return false;
            const association = (include as IncludeOptions).association;
            return typeof association === 'string' ? association === 'target' : association.as === 'target';
          })
        : undefined;
      const ownerInclude = (targetInclude as IncludeOptions | undefined)?.include?.find((include) => {
        if (!include || typeof include !== 'object' || !('association' in include)) return false;
        const association = (include as IncludeOptions).association;
        return typeof association === 'string' ? association === 'owner' : association.as === 'owner';
      }) as IncludeOptions | undefined;
      if (ownerInclude) ownerInclude.where = { tenantId: 'B' };
    });

    const rows = await sources.repository.find({
      appends: ['target.owner'],
      include: [
        {
          association: 'target',
          required: true,
          include: [{ association: 'owner', required: true, where: { tenantId: 'A' } }],
        },
      ],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('target').get('owner')).toBeNull();
  });

  it('qualifies a hook-promoted nested required join during association reload', async () => {
    const { sources, targets } = await setup();
    sources.model.addHook('beforeFindAfterOptions', 'promote-owner-visibility', (options) => {
      const targetInclude = Array.isArray(options.include)
        ? options.include.find((include) => {
            if (!include || typeof include !== 'object' || !('association' in include)) return false;
            const association = (include as IncludeOptions).association;
            return typeof association === 'string' ? association === 'target' : association.as === 'target';
          })
        : undefined;
      const ownerInclude = (targetInclude as IncludeOptions | undefined)?.include?.find((include) => {
        if (!include || typeof include !== 'object' || !('association' in include)) return false;
        const association = (include as IncludeOptions).association;
        return typeof association === 'string' ? association === 'owner' : association.as === 'owner';
      }) as IncludeOptions | undefined;
      if (ownerInclude) {
        ownerInclude.required = true;
        ownerInclude.where = Sequelize.literal(`"target->owner"."tenantId" = 'B'`);
      }
    });
    const originalFindAll = sources.model.findAll.bind(sources.model);
    let afterRootQuery = true;
    const findAll = vi.spyOn(sources.model, 'findAll').mockImplementation(async (options) => {
      const rows = await originalFindAll(options);
      if (afterRootQuery) {
        afterRootQuery = false;
        await targets.model.update({ ownerId: 1 }, { where: { id: 1 } });
      }
      return rows;
    });

    try {
      const rows = await sources.repository.find({
        appends: ['target.owner'],
        include: [
          {
            association: 'target',
            required: true,
            include: [{ association: 'owner', required: false, where: { tenantId: 'A' } }],
          },
        ],
      });

      expect(rows).toEqual([]);
    } finally {
      findAll.mockRestore();
    }
  });

  it('runs hydration-only before-find restrictions while preserving root eligibility', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'A', sourceId: 2 },
    ]);
    sources.model.addHook('beforeFindAfterOptions', 'restrict-hydrated-roots', (options) => {
      if (!options.include || (Array.isArray(options.include) && options.include.length === 0)) {
        options.where = { [Op.and]: [options.where || {}, { name: 'two' }] };
      }
    });

    const rows = await sources.repository.find({
      appends: ['target'],
      include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([2]);
    expect(rows[0].get('target').id).toBe(2);
  });

  it('runs hydration-only restrictions when root replacements are positional', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'A', sourceId: 2 },
    ]);
    sources.model.addHook('beforeFindAfterOptions', 'restrict-positional-hydration', (options) => {
      if (!options.include || (Array.isArray(options.include) && options.include.length === 0)) {
        options.where = { [Op.and]: [options.where || {}, { name: 'two' }] };
      }
    });

    const rows = await sources.repository.find({
      where: Sequelize.literal('"sources"."id" > ?'),
      replacements: [0],
      appends: ['target'],
      include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([2]);
    expect(rows[0].get('target').id).toBe(2);
  });

  it('preserves required joins introduced only by hydration finder hooks', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'A', sourceId: 2 },
    ]);
    sources.model.addHook('beforeFind', 'restrict-hydration-by-target', (options) => {
      if (!options.include || (Array.isArray(options.include) && options.include.length === 0)) {
        options.include = [{ association: 'target', required: true, where: { tenantId: 'B' } }];
      }
    });

    const rows = await sources.repository.find({
      appends: ['target'],
      include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([2]);
    expect(rows[0].get('target').id).toBe(2);
  });

  it.each(['replacements', 'bind'] as const)(
    'isolates captured eligibility parameters from hydration-only %s updates',
    async (parameterKind) => {
      const { sources, visibilityNotes } = await setup();
      await visibilityNotes.model.bulkCreate([
        { tenantId: 'A', sourceId: 1 },
        { tenantId: 'A', sourceId: 2 },
      ]);
      sources.model.addHook('beforeFindAfterOptions', 'replace-hydration-value', (options) => {
        if (!options.include || (Array.isArray(options.include) && options.include.length === 0)) {
          const placeholder = parameterKind === 'bind' ? '$tenant' : ':tenant';
          options.where = Sequelize.literal(`"sources"."name" = ${placeholder}`);
          options[parameterKind] = { tenant: 'two' };
        }
      });

      const rows = await sources.repository.find({
        appends: ['target'],
        include: [
          {
            association: 'notes',
            required: true,
            where: Sequelize.literal(`"notes"."tenantId" = ${parameterKind === 'bind' ? '$tenant' : ':tenant'}`),
          },
        ],
        [parameterKind]: { tenant: 'A' },
        sort: ['id'],
      });

      expect(rows.map((row) => row.id)).toEqual([2]);
    },
  );

  it('removes a required nested join removed by a root finder hook', async () => {
    const { sources, targets } = await setup();
    sources.model.addHook('beforeFindAfterOptions', 'remove-required-owner-tenant', (options) => {
      const targetInclude = Array.isArray(options.include)
        ? options.include.find((include) => {
            if (!include || typeof include !== 'object' || !('association' in include)) return false;
            const association = (include as IncludeOptions).association;
            return typeof association === 'string' ? association === 'target' : association.as === 'target';
          })
        : undefined;
      if (targetInclude) (targetInclude as IncludeOptions).include = [];
    });
    const originalFindAll = sources.model.findAll.bind(sources.model);
    let afterRootSelection = true;
    const findAll = vi.spyOn(sources.model, 'findAll').mockImplementation(async (options) => {
      const rows = await originalFindAll(options);
      if (afterRootSelection) {
        afterRootSelection = false;
        await targets.model.update({ ownerId: 2 }, { where: { id: 2 } });
      }
      return rows;
    });

    try {
      const rows = await sources.repository.find({
        filterByTk: 2,
        appends: ['target.owner'],
        include: [
          {
            association: 'target',
            required: true,
            include: [{ association: 'owner', required: true, where: { tenantId: 'A' } }],
          },
        ],
      });

      expect(rows.map((row) => row.id)).toEqual([2]);
      expect(rows[0].get('target').get('owner')).toBeNull();
    } finally {
      findAll.mockRestore();
    }
  });

  it('passes effective hydration options to afterFind hooks', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'A', sourceId: 2 },
      { tenantId: 'A', sourceId: 3 },
    ]);
    const receivedOptions: any[] = [];
    sources.model.addHook('afterFind', 'capture-hydration-options', (_rows, options) => {
      receivedOptions.push(options);
    });

    await sources.repository.find({
      include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
      limit: 2,
      offset: 1,
      sort: ['id'],
    });

    const hydrationOptions = receivedOptions.find((options) => options.include?.length === 0);
    expect(hydrationOptions).toBeDefined();
    expect(hydrationOptions.hooks).toBe(true);
    expect(hydrationOptions.where).toBeDefined();
  });

  it('removes page limits from the root eligibility query used during hydration', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.bulkCreate([
      { tenantId: 'A', sourceId: 1 },
      { tenantId: 'A', sourceId: 2 },
    ]);
    const originalQuery = db.sequelize.query.bind(db.sequelize);
    const statements: string[] = [];
    const query = vi.spyOn(db.sequelize, 'query').mockImplementation((sql: any, options: any) => {
      if (typeof sql === 'string') statements.push(sql);
      return originalQuery(sql, options);
    });

    try {
      const rows = await sources.repository.find({
        include: [{ association: 'notes', required: true, where: { tenantId: 'A' } }],
        limit: 1,
        offset: 1,
        sort: ['id'],
      });

      expect(rows.map((row) => row.id)).toEqual([2]);
      const hydrationStatement = statements.find((sql) => /\bIN\s*\(\s*\(?SELECT/i.test(sql));
      expect(hydrationStatement).toBeDefined();
      expect(hydrationStatement).not.toMatch(/\bLIMIT\b|\bOFFSET\b/i);
    } finally {
      query.mockRestore();
    }
  });

  it('keeps to-many ordering with an alias-qualified target predicate', async () => {
    const { sources, visibilityNotes } = await setup();
    await visibilityNotes.model.bulkCreate([
      { id: 1, tenantId: 'A', sourceId: 1 },
      { id: 2, tenantId: 'B', sourceId: 1 },
      { id: 3, tenantId: 'A', sourceId: 1 },
    ]);
    const rows = await sources.repository.find({
      appends: ['notes'],
      include: [
        {
          association: 'notes',
          required: true,
          where: Sequelize.where(Sequelize.col('notes.tenantId'), Op.eq, 'A'),
        },
      ],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('notes').map((note) => note.id)).toEqual([1, 3]);
  });

  it.each(['target', 'targets'])(
    'intersects a user %s filter with trusted visibility in list and count',
    async (association) => {
      const { sources } = await setup();
      const options = {
        filter: { [association]: { tenantId: 'B' } },
        include: [{ association, required: true, where: { tenantId: 'A' } }],
        appends: [association],
      };
      expect(await sources.repository.count(options)).toBe(0);
      expect(await sources.repository.find(options)).toEqual([]);
    },
  );

  it('keeps per-query many-to-many link visibility in the second query', async () => {
    const { sources } = await setup();
    const association = sources.model.associations.targets as BelongsToMany;
    const row = await sources.repository.findOne({
      filterByTk: 1,
      appends: ['targets'],
      include: [{ association: 'targets', required: false, through: { where: { [association.otherKey]: 3 } } }],
    });
    expect(row.get('targets').map((target) => target.id)).toEqual([3]);
  });

  it.each([false, true])('keeps sort-only nested joins alongside policy includes: %s', async (nested) => {
    const { sources } = await setup();
    const rows = await sources.repository.find({
      appends: ['targets'],
      sort: ['targets.owner.tenantId'],
      include: [
        {
          association: sources.model.associations.targets,
          required: false,
          where: { tenantId: 'A' },
          ...(nested ? { include: [{ association: 'owner', required: false, where: { tenantId: 'A' } }] } : {}),
        },
      ],
    });

    expect(rows.map((row) => row.id).sort()).toEqual([1, 2, 3]);
    expect(
      rows
        .find((row) => row.id === 1)
        .get('targets')
        .map((target) => target.id),
    ).toEqual([1, 3]);
    expect(rows.find((row) => row.id === 2).get('targets')).toEqual([]);
  });

  it('uses filter-derived predicates for root eligibility without narrowing the explicit expansion', async () => {
    const posts = db.collection({
      name: 'filterPosts',
      fields: [
        { type: 'string', name: 'title' },
        { type: 'hasMany', name: 'comments', target: 'filterComments', foreignKey: 'postId' },
      ],
    });
    const comments = db.collection({
      name: 'filterComments',
      fields: [
        { type: 'string', name: 'content' },
        { type: 'string', name: 'tenantId' },
        { type: 'belongsTo', name: 'post', target: 'filterPosts', foreignKey: 'postId' },
      ],
    });
    await db.sync();
    await posts.repository.create({
      values: [
        {
          title: 'visible',
          comments: [
            { content: 'matched', tenantId: 'A' },
            { content: 'other', tenantId: 'A' },
            { content: 'matched', tenantId: 'B' },
          ],
        },
        { title: 'hidden', comments: [{ content: 'matched', tenantId: 'B' }] },
      ],
    });
    const commentsAssociation = posts.model.associations.comments;
    posts.model.addHook('beforeFindAfterOptions', 'add-root-only-filter-condition', (options) => {
      const include = (Array.isArray(options.include) ? options.include : []).find((candidate) => {
        if (!candidate || typeof candidate !== 'object' || !('association' in candidate)) return false;
        const association = (candidate as IncludeOptions).association;
        return typeof association === 'string' ? association === 'comments' : association.as === 'comments';
      }) as IncludeOptions | undefined;
      if (include) {
        include.where = { [Op.and]: [include.where, { postId: { [Op.gt]: 0 } }] };
      }
    });

    const rows = await posts.repository.find({
      appends: ['comments'],
      sort: ['id'],
      include: [
        { association: 'comments', fromFilter: true, where: { content: 'matched' } },
        { association: commentsAssociation, required: true, where: { tenantId: 'A' } },
      ] as any,
    });

    expect(rows.map((row) => row.get('title'))).toEqual(['visible']);
    expect(rows[0].get('comments').map((comment) => comment.get('content'))).toEqual(['matched', 'other']);
    expect(rows[0].get('comments').every((comment) => comment.get('tenantId') === 'A')).toBe(true);
  });

  it.each(['string', 'symbol'])('preserves sibling %s predicates when removing a filter include', async (kind) => {
    const posts = db.collection({
      name: 'filterPosts',
      fields: [
        { type: 'string', name: 'title' },
        { type: 'hasMany', name: 'comments', target: 'filterComments', foreignKey: 'postId' },
      ],
    });
    const comments = db.collection({
      name: 'filterComments',
      fields: [
        { type: 'string', name: 'content' },
        { type: 'string', name: 'tenantId' },
        { type: 'belongsTo', name: 'post', target: 'filterPosts', foreignKey: 'postId' },
      ],
    });
    await db.sync();
    await posts.repository.create({
      values: [
        {
          title: 'visible',
          comments: [
            { content: 'matched', tenantId: 'A' },
            { content: 'other', tenantId: 'A' },
            { content: 'matched', tenantId: 'B' },
          ],
        },
        { title: 'hidden', comments: [{ content: 'matched', tenantId: 'B' }] },
      ],
    });
    posts.model.addHook('beforeFindAfterOptions', `add-${kind}-sibling-predicate`, (options) => {
      const include = (Array.isArray(options.include) ? options.include : []).find((candidate) => {
        if (!candidate || typeof candidate !== 'object' || !('association' in candidate)) return false;
        const association = (candidate as IncludeOptions).association;
        return typeof association === 'string' ? association === 'comments' : association.as === 'comments';
      }) as IncludeOptions | undefined;
      if (!include) return;

      const sibling = kind === 'string' ? { content: { [Op.ne]: 'other' } } : { [Op.or]: [{ tenantId: 'A' }] };
      include.where = { ...sibling, [Op.and]: [include.where] };
    });

    const rows = await posts.repository.find({
      appends: ['comments'],
      sort: ['id'],
      include: [{ association: 'comments', fromFilter: true, where: { content: 'matched' } }] as any,
    });

    expect(rows.map((row) => row.get('title'))).toEqual(kind === 'string' ? ['visible', 'hidden'] : ['visible']);
    const visibleComments = rows[0].get('comments').map((comment) => [comment.get('content'), comment.get('tenantId')]);
    expect(visibleComments).toEqual(
      kind === 'string'
        ? [
            ['matched', 'A'],
            ['matched', 'B'],
          ]
        : [
            ['matched', 'A'],
            ['other', 'A'],
          ],
    );
    if (kind === 'string') {
      expect(rows[1].get('comments').map((comment) => comment.get('content'))).toEqual(['matched']);
    }
  });

  it.each(['target', 'targets'])(
    'keeps mapped primary keys and nested %s filters across query phases',
    async (association) => {
      const { sources } = await setup(true);
      const [rows, count] = await sources.repository.findAndCount({
        include: [
          {
            association,
            required: false,
            where: { tenantId: 'A' },
            include: [{ association: 'owner', required: false, where: { tenantId: 'A' } }],
          },
        ],
        appends: [association, `${association}.owner`],
        sort: ['id'],
        limit: 1,
      } as any);
      expect(count).toBe(3);
      expect(rows.map((row) => row.id)).toEqual([1]);
      const targets = association === 'target' ? [rows[0].get(association)] : rows[0].get(association);
      expect(targets.map((row) => row.id)).toEqual(association === 'target' ? [1] : [1, 3]);
      expect(targets[0].get('owner')).toBeNull();
    },
  );

  it.each(['target', 'targets'] as const)('keeps the registered %s target scope in the second query', async (name) => {
    const { sources } = await setup();
    const association =
      name === 'target'
        ? (sources.model.associations.target as BelongsTo)
        : (sources.model.associations.targets as BelongsToMany);
    Object.assign(association, { scope: { tenantId: 'A' } });
    const row = await sources.repository.findOne({ filterByTk: 2, appends: [name] });
    expect(row.get(name)).toEqual(name === 'target' ? null : []);
  });

  it.each(['target', 'targets'] as const)(
    'rejects parent-correlated predicates when reloading %s',
    async (association) => {
      const { sources } = await setup();

      await expect(
        sources.repository.findOne({
          filterByTk: 1,
          appends: [association],
          include: [
            {
              association,
              required: false,
              where: { tenantId: Sequelize.col('sources.name') },
            },
          ],
        }),
      ).rejects.toThrow(/correlated.*parent alias/i);
    },
  );

  it('does not classify a case-only Col alias difference as a parent reference', async () => {
    const { sources, targets } = await setup();
    const target = await targets.model.findByPk(1);
    const reload = vi.spyOn(targets.model, 'findAll').mockResolvedValue([target]);

    const row = await sources.repository.findOne({
      filterByTk: 1,
      appends: ['target'],
      include: [
        {
          association: 'target',
          required: false,
          where: { tenantId: Sequelize.col('SOURCES.name') },
        },
      ],
    });

    expect(row.get('target').id).toBe(1);
    expect(reload).toHaveBeenCalled();
  });

  it('resolves model-and-alias includes to the same association used for hydration', async () => {
    const { sources, targets } = await setup();
    const row = await sources.repository.findOne({
      filterByTk: 1,
      appends: ['target'],
      include: [
        {
          model: targets.model,
          as: 'target',
          required: false,
          where: { tenantId: 'A' },
        },
      ],
    });

    expect(row.get('target').id).toBe(1);
    expect(await sources.repository.count()).toBe(3);
  });

  it('retains case-insensitive parent alias detection for unquoted literal predicates', async () => {
    const { sources } = await setup();

    await expect(
      sources.repository.findOne({
        filterByTk: 1,
        appends: ['target'],
        include: [
          {
            association: 'target',
            required: false,
            where: Sequelize.literal('SOURCES.name = target.tenantId'),
          },
        ],
      }),
    ).rejects.toThrow(/correlated.*parent alias/i);
  });

  it('does not mistake the root physical table name for the BelongsTo target alias', async () => {
    await setup();
    const renamedSources = db.collection({
      name: 'renamedSources',
      tableName: 'root_rows',
      fields: [{ type: 'belongsTo', name: 'root_rows', target: 'targets' }],
    });
    await db.sync();
    const foreignKey = renamedSources.model.associations.root_rows.foreignKey;
    await renamedSources.repository.create({
      values: [
        { id: 1, [foreignKey]: 1 },
        { id: 2, [foreignKey]: 2 },
      ],
    });

    const rows = await renamedSources.repository.find({
      appends: ['root_rows'],
      include: [
        {
          association: 'root_rows',
          required: true,
          where: Sequelize.literal('"root_rows"."tenantId" = \'A\''),
        },
      ],
      sort: ['id'],
    });

    expect(rows.map((row) => row.id)).toEqual([1]);
    expect(rows[0].get('root_rows').tenantId).toBe('A');
  });

  it.each(['target', 'targets'] as const)('keeps required nested predicates when reloading %s', async (association) => {
    const { sources } = await setup();
    const row = await sources.repository.findOne({
      filterByTk: 1,
      appends: [association, `${association}.owner`],
      include: [
        {
          association,
          required: false,
          include: [{ association: 'owner', required: true, where: { tenantId: 'A' } }],
        },
      ],
    });
    if (association === 'target') expect(row.get(association)).toBeNull();
    else expect(row.get(association).map((target) => target.id)).toEqual([2, 3]);
  });

  it.each([1, 'safe-key', '1) OR 1=1 --'])(
    'filters recursive ancestors and treats key %s as data',
    async (middleKey) => {
      const stringKey = typeof middleKey === 'string';
      const categories = db.collection({
        name: 'categories',
        autoGenId: !stringKey,
        fields: [
          ...(stringKey ? [{ name: 'id', type: 'string', primaryKey: true }] : []),
          { type: 'string', name: 'tenantId' },
          { type: 'belongsTo', name: 'parent', target: 'categories', foreignKey: 'parentId' },
        ],
      });
      await db.sync();
      const hidden = stringKey ? 'hidden' : 2;
      const leaf = stringKey ? 'leaf' : 3;
      await categories.model.create({ id: hidden, tenantId: 'B' });
      await categories.model.create({ id: middleKey, tenantId: 'A', parentId: hidden });
      await categories.model.create({ id: leaf, tenantId: 'A', parentId: middleKey });
      const row = await categories.repository.findOne({
        filterByTk: leaf,
        appends: ['parent(recursively=true)'],
        include: [
          { association: 'parent', required: false, where: { tenantId: 'A' }, options: { recursively: true } },
        ] as any,
      });
      expect(row.parent.id).toBe(middleKey);
      expect(row.parent.parent ?? null).toBeNull();
      expect(await categories.repository.count()).toBe(3);
    },
  );

  it('terminates cyclic recursive associations without publishing a cyclic result', async () => {
    const categories = db.collection({
      name: 'categories',
      fields: [{ type: 'belongsTo', name: 'parent', target: 'categories', foreignKey: 'parentId' }],
    });
    await db.sync();
    await categories.model.create({ id: 1 });
    await categories.model.create({ id: 2, parentId: 1 });
    await categories.model.update({ parentId: 2 }, { where: { id: 1 } });
    const rows = await categories.repository.find({ appends: ['parent(recursively=true)'], sort: ['id'] });
    expect(rows.map((row) => row.id)).toEqual([1, 2]);
    expect(() => JSON.stringify(rows)).not.toThrow();
  });

  it.each([
    { length: 103, mappedKeys: false },
    { length: 256, mappedKeys: true },
    { length: 603, mappedKeys: false },
  ])(
    'loads all ancestors in an acyclic chain of $length records (mapped=$mappedKeys)',
    async ({ length, mappedKeys }) => {
      const categories = db.collection({
        name: 'deepCategories',
        autoGenId: !mappedKeys,
        fields: [
          ...(mappedKeys
            ? [
                { type: 'bigInt', name: 'id', primaryKey: true, field: 'category_pk' },
                { type: 'bigInt', name: 'parentId', field: 'parent_fk' },
              ]
            : []),
          { type: 'belongsTo', name: 'parent', target: 'deepCategories', foreignKey: 'parentId' },
        ],
      });
      await db.sync();
      const rows = Array.from({ length }, (_, index) => ({
        id: index + 1,
        parentId: index === 0 ? null : index,
      }));
      await categories.model.bulkCreate(rows);
      const queries: string[] = [];
      db.sequelize.options.logging = (sql) => queries.push(sql);

      const leaf = await categories.repository.findOne({
        filterByTk: length,
        appends: ['parent(recursively=true)'],
      });

      const ancestors: number[] = [];
      for (let parent = leaf.get('parent'); parent; parent = parent.get('parent')) ancestors.push(parent.id);
      expect(ancestors).toEqual(Array.from({ length: length - 1 }, (_, index) => length - 1 - index));
      expect(queries.length).toBeLessThan(10);
    },
  );

  it('stops at a hidden ancestor beyond the old depth limit', async () => {
    const categories = db.collection({
      name: 'deepFilteredCategories',
      fields: [
        { type: 'string', name: 'tenantId' },
        { type: 'belongsTo', name: 'parent', target: 'deepFilteredCategories', foreignKey: 'parentId' },
      ],
    });
    await db.sync();
    await categories.model.bulkCreate(
      Array.from({ length: 106 }, (_, index) => ({
        id: index + 1,
        parentId: index === 0 ? null : index,
        tenantId: index === 1 ? 'B' : 'A',
      })),
    );
    const loadedIds: number[] = [];
    categories.model.addHook('afterFind', (rows) => {
      if (Array.isArray(rows)) loadedIds.push(...rows.map((row) => row.id));
    });

    const leaf = await categories.repository.findOne({
      filterByTk: 106,
      appends: ['parent(recursively=true)'],
      include: [
        { association: 'parent', required: false, where: { tenantId: 'A' }, options: { recursively: true } },
      ] as any,
    });

    const ancestors: number[] = [];
    for (let parent = leaf.get('parent'); parent; parent = parent.get('parent')) ancestors.push(parent.id);
    expect(ancestors).toEqual(Array.from({ length: 103 }, (_, index) => 105 - index));
    expect(loadedIds).not.toContain(1);
    expect(loadedIds).not.toContain(2);
  });

  it('stops at finder-hook-hidden ancestors before notifying afterFind', async () => {
    const categories = db.collection({
      name: 'hookFilteredCategories',
      fields: [{ type: 'belongsTo', name: 'parent', target: 'hookFilteredCategories', foreignKey: 'parentId' }],
    });
    await db.sync();
    await categories.model.bulkCreate(
      Array.from({ length: 5 }, (_, index) => ({ id: index + 1, parentId: index === 0 ? null : index })),
    );
    categories.model.addHook('beforeFind', (options) => {
      options.where = { [Op.and]: [options.where || {}, { id: { [Op.ne]: 3 } }] };
    });
    const loadedIds: number[] = [];
    categories.model.addHook('afterFind', (rows) => {
      if (Array.isArray(rows)) loadedIds.push(...rows.map((row) => row.id));
    });

    const leaf = await categories.repository.findOne({ filterByTk: 5, appends: ['parent(recursively=true)'] });

    expect(leaf.parent.id).toBe(4);
    expect(leaf.parent.parent ?? null).toBeNull();
    expect(loadedIds).not.toContain(1);
    expect(loadedIds).not.toContain(2);
    expect(loadedIds).not.toContain(3);
  });

  it('loads a shared ancestor once across recursive branches', async () => {
    const categories = db.collection({
      name: 'branchCategories',
      fields: [{ type: 'belongsTo', name: 'parent', target: 'branchCategories', foreignKey: 'parentId' }],
    });
    await db.sync();
    await categories.model.bulkCreate([
      { id: 1 },
      { id: 2, parentId: 1 },
      { id: 3, parentId: 2 },
      { id: 4, parentId: 2 },
      { id: 5, parentId: 3 },
      { id: 6, parentId: 4 },
    ]);
    const loadedIds: number[] = [];
    categories.model.addHook('afterFind', (rows) => {
      if (Array.isArray(rows)) loadedIds.push(...rows.map((row) => row.id));
    });

    const leaves = await categories.repository.find({
      filter: { id: [5, 6] },
      appends: ['parent(recursively=true)'],
      sort: ['id'],
    });

    expect(leaves.map((leaf) => [leaf.parent.id, leaf.parent.parent.id, leaf.parent.parent.parent.id])).toEqual([
      [3, 2, 1],
      [4, 2, 1],
    ]);
    expect(loadedIds.filter((id) => id === 1)).toHaveLength(1);
    expect(loadedIds.filter((id) => id === 2)).toHaveLength(1);
  });

  it('stops before higher afterFind notifications when a hook removes a parent edge', async () => {
    const categories = db.collection({
      name: 'redactedParentCategories',
      fields: [{ type: 'belongsTo', name: 'parent', target: 'redactedParentCategories', foreignKey: 'parentId' }],
    });
    await db.sync();
    await categories.model.bulkCreate(
      Array.from({ length: 5 }, (_, index) => ({ id: index + 1, parentId: index === 0 ? null : index })),
    );
    const loadedIds: number[] = [];
    categories.model.addHook('afterFind', (rows, options) => {
      expect(options.hooks).toBe(true);
      if (!Array.isArray(rows)) return;
      for (const row of rows) {
        loadedIds.push(row.id);
        if (row.id === 3) row.setDataValue('parentId', null);
      }
    });

    const leaf = await categories.repository.findOne({ filterByTk: 5, appends: ['parent(recursively=true)'] });

    expect(leaf.parent.parent.id).toBe(3);
    expect(leaf.parent.parent.parent ?? null).toBeNull();
    expect(loadedIds).not.toContain(1);
    expect(loadedIds).not.toContain(2);
  });

  it('keeps null parent keys distinct from literal null and undefined string keys', async () => {
    const categories = db.collection({
      name: 'stringRootCategories',
      autoGenId: false,
      fields: [
        { type: 'string', name: 'id', primaryKey: true },
        { type: 'belongsTo', name: 'parent', target: 'stringRootCategories', foreignKey: 'parentId' },
      ],
    });
    await db.sync();
    await categories.model.bulkCreate([{ id: 'null' }, { id: 'undefined' }, { id: 'root' }]);
    await categories.model.bulkCreate([
      { id: 'one', parentId: 'null' },
      { id: 'two', parentId: 'undefined' },
      { id: 'three', parentId: 'root' },
    ]);

    const rows = await categories.repository.find({
      filter: { id: ['one', 'two', 'three'] },
      appends: ['parent(recursively=true)'],
      sort: ['id'],
    });

    expect(rows.map((row) => [row.id, row.parent.id, row.parent.parent ?? null])).toEqual([
      ['one', 'null', null],
      ['three', 'root', null],
      ['two', 'undefined', null],
    ]);
  });

  it('loads recursive ancestors from the same transaction and keeps the default scope', async () => {
    const categories = db.collection({
      name: 'transactionCategories',
      fields: [
        { type: 'string', name: 'tenantId' },
        { type: 'belongsTo', name: 'parent', target: 'transactionCategories', foreignKey: 'parentId' },
      ],
    });
    await db.sync();
    const transaction = await db.sequelize.transaction();
    try {
      await categories.model.bulkCreate(
        [
          { id: 1, tenantId: 'A' },
          { id: 2, parentId: 1, tenantId: 'B' },
          { id: 3, parentId: 2, tenantId: 'A' },
          { id: 4, parentId: 3, tenantId: 'A' },
          { id: 5, parentId: 4, tenantId: 'A' },
        ],
        { transaction },
      );
      categories.model.addScope('defaultScope', { where: { tenantId: 'A' } }, { override: true });
      categories.model.addHook('beforeFindAfterOptions', (options) => {
        expect(options.transaction).toBe(transaction);
      });

      const leaf = await categories.repository.findOne({
        filterByTk: 5,
        appends: ['parent(recursively=true)'],
        transaction,
      });

      expect(leaf.parent.parent.id).toBe(3);
      expect(leaf.parent.parent.parent ?? null).toBeNull();
    } finally {
      await transaction.rollback();
    }
  });

  it.each(['named bind', 'array bind', 'named replacement', 'positional replacement'])(
    'keeps %s parameters in recursive ancestor visibility',
    async (kind) => {
      const categories = db.collection({
        name: 'parameterCategories',
        fields: [
          { type: 'string', name: 'tenantId' },
          { type: 'belongsTo', name: 'parent', target: 'parameterCategories', foreignKey: 'parentId' },
        ],
      });
      await db.sync();
      await categories.model.bulkCreate(
        Array.from({ length: 5 }, (_, index) => ({
          id: index + 1,
          parentId: index === 0 ? null : index,
          tenantId: index === 1 ? 'B' : 'A',
        })),
      );
      const parameters = {
        'named bind': { placeholder: '$visible', bind: { visible: 'A' } },
        'array bind': { placeholder: '$1', bind: ['A'] },
        'named replacement': { placeholder: ':visible', replacements: { visible: 'A' } },
        'positional replacement': { placeholder: '?', replacements: ['A'] },
      }[kind];
      const { placeholder, ...queryParameters } = parameters;

      const leaf = await categories.repository.findOne({
        ...queryParameters,
        filterByTk: 5,
        appends: ['parent(recursively=true)'],
        include: [
          {
            association: 'parent',
            required: false,
            where: Sequelize.literal(`"parent"."tenantId" = ${placeholder}`),
            options: { recursively: true },
          },
        ] as any,
      });

      expect(leaf.parent.parent.id).toBe(3);
      expect(leaf.parent.parent.parent ?? null).toBeNull();
    },
  );

  it('completes recursive loading when the final frontier has no more ancestor keys', async () => {
    const categories = db.collection({
      name: 'deepVisibleCategories',
      fields: [{ type: 'belongsTo', name: 'parent', target: 'deepVisibleCategories', foreignKey: 'parentId' }],
    });
    await db.sync();
    const rows = Array.from({ length: 102 }, (_, index) => ({
      id: index + 1,
      parentId: index === 0 ? null : index,
    }));
    await categories.model.bulkCreate(rows);

    const leaf = await categories.repository.findOne({
      filterByTk: 102,
      appends: ['parent(recursively=true)'],
    });

    expect(leaf.id).toBe(102);
    const ancestors: number[] = [];
    for (let parent = leaf.get('parent'); parent; parent = parent.get('parent')) ancestors.push(parent.id);
    expect(ancestors).toEqual(Array.from({ length: 101 }, (_, index) => 101 - index));
  });
});
