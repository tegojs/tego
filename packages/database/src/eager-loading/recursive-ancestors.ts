import { EmptyResultError, Model, Op, QueryTypes, Utils } from 'sequelize';

import { AdjacencyListRepository } from '../repositories/tree-repository/adjacency-list-repository';

// Prepare the same finder phases as Sequelize.findAll, deferring afterFind until
// the filtered parent edges prove that these rows are reachable.
async function selectAncestorBatch(model: any, findOptions: any, targetKey: string, keys: unknown[]) {
  let options = Utils.cloneDeep(findOptions);
  options.hooks = true;
  options.model = model;
  options.rejectOnEmpty = Object.prototype.hasOwnProperty.call(options, 'rejectOnEmpty')
    ? options.rejectOnEmpty
    : model.options.rejectOnEmpty;
  model._injectScope(options);
  await model.runHooks('beforeFind', options);
  model._conformIncludes(options, model);
  model._expandAttributes(options);
  model._expandIncludeAll(options);
  await model.runHooks('beforeFindAfterExpandIncludeAll', options);
  options.originalAttributes = model._injectDependentVirtualAttributes(options.attributes);
  const tableNames = { [model.getTableName(options)]: true };
  if (options.include) {
    options.hasJoin = true;
    model._validateIncludedElements(options, tableNames);
    if (
      options.attributes &&
      !options.raw &&
      model.primaryKeyAttribute &&
      !options.attributes.includes(model.primaryKeyAttribute) &&
      (!options.group || !options.hasSingleAssociation || options.hasMultiAssociation)
    ) {
      options.attributes = [model.primaryKeyAttribute, ...options.attributes];
    }
  }
  if (!options.attributes) {
    options.attributes = Object.keys(model.rawAttributes);
    options.originalAttributes = model._injectDependentVirtualAttributes(options.attributes);
  }
  model.options.whereCollection = options.where || null;
  Utils.mapFinderOptions(options, model);
  options = model._paranoidClause(model, options);
  await model.runHooks('beforeFindAfterOptions', options);
  // Finder hooks may replace predicates, but cannot expand this finite batch.
  options.where = {
    [Op.and]: [options.where || {}, { [model.rawAttributes[targetKey].field]: keys }],
  };
  const rows: Model[] = await model.queryInterface.select(model, model.getTableName(options), {
    ...options,
    tableNames: Object.keys(tableNames),
  });
  return { rows, options };
}

export async function loadRecursiveAncestors({ db, collection, association, instances, findOptions }) {
  const { targetKey, foreignKey } = association;
  const model = association.target;
  const parents = new Map<string, Model>(instances.map((instance) => [String(instance.get(targetKey)), instance]));
  if (
    !instances.some((instance) => instance.get(foreignKey) != null && !parents.has(String(instance.get(foreignKey))))
  ) {
    return parents;
  }

  // UNION deduplicates complete key/parent pairs, terminating cycles without a
  // depth limit. The single statement also fixes the candidate set for this load.
  const sql = AdjacencyListRepository.queryParentSQL({
    db,
    collection,
    foreignKey,
    targetKey,
    nodeIds: [...parents.values()].map((instance) => instance.get(targetKey)),
    deduplicate: true,
  });
  const candidates: Array<Record<string, unknown>> = await db.sequelize.query(sql, {
    type: QueryTypes.SELECT,
    transaction: findOptions.transaction,
  });
  const keys = [
    ...new Map<string, unknown>(candidates.map((row) => [String(row[targetKey]), row[targetKey]])).entries(),
  ]
    .filter(([key]) => !parents.has(key))
    .map(([, key]) => key);
  const authorized = new Map<string, { row: Model; batch: Awaited<ReturnType<typeof selectAncestorBatch>> }>();
  const keyBatches = new Map<string, Awaited<ReturnType<typeof selectAncestorBatch>>>();
  for (let index = 0; index < keys.length; index += 500) {
    const batchKeys = keys.slice(index, index + 500);
    const batch = await selectAncestorBatch(
      model,
      { ...findOptions, where: { [Op.and]: [{ [targetKey]: batchKeys }, findOptions.where || {}] } },
      targetKey,
      batchKeys,
    );
    batchKeys.forEach((key) => keyBatches.set(String(key), batch));
    for (const row of batch.rows) authorized.set(String(row.get(targetKey)), { row, batch });
  }

  const visited = new Set(parents.keys());
  let pending: Model[] = instances;
  while (pending.length) {
    const frontier = [...new Set(pending.map((instance) => instance.get(foreignKey)))].filter(
      (key) => key != null && !visited.has(String(key)),
    );
    frontier.forEach((key) => visited.add(String(key)));
    const batches = new Map<Awaited<ReturnType<typeof selectAncestorBatch>>, Model[]>();
    for (const key of frontier) {
      const candidate = authorized.get(String(key));
      const batch = keyBatches.get(String(key));
      if (!batch) continue;
      const rows = batches.get(batch) || [];
      if (candidate) rows.push(candidate.row);
      batches.set(batch, rows);
    }
    pending = [];
    for (const [batch, rows] of batches) {
      // Walk in-memory frontiers so afterFind redaction can stop the chain before
      // any unreachable higher ancestor is passed to an application hook.
      await model.runHooks('afterFind', rows, batch.options);
      if (!rows.length && batch.options.rejectOnEmpty) {
        const rejectOnEmpty = batch.options.rejectOnEmpty;
        if (typeof rejectOnEmpty === 'function') throw new rejectOnEmpty();
        if (typeof rejectOnEmpty === 'object') throw rejectOnEmpty;
        throw new EmptyResultError('No recursive ancestor matched the query');
      }
      const loaded: Model[] = await model._findSeparate(rows, batch.options);
      const requested = new Set(frontier.map(String));
      for (const row of loaded) {
        const key = String(row.get(targetKey));
        if (!requested.has(key)) continue;
        parents.set(key, row);
        pending.push(row);
      }
    }
  }
  return parents;
}
