import lodash from 'lodash';
import {
  Association,
  FindOptions,
  HasOne,
  HasOneOptions,
  Includeable,
  IncludeOptions,
  IncludeThroughOptions,
  literal,
  Model,
  ModelStatic,
  Op,
  Transaction,
  Utils,
  WhereOptions,
} from 'sequelize';
import { AbstractQuery } from 'sequelize/lib/dialects/abstract/query';
import { injectReplacements } from 'sequelize/lib/utils/sql';

import Database from '../database';
import { appendChildCollectionNameAfterRepositoryFind } from '../listeners/append-child-collection-name-after-repository-find';
import { OptionsParser } from '../options-parser';
import SortParser from '../sort-parser';
import { POSITIONAL_REPLACEMENTS, PositionalReplacements } from './positional-replacements';
import {
  CapturedRootEligibilityQuery,
  ROOT_ELIGIBILITY_QUERY_CAPTURE,
  RootEligibilityQueryCapture,
} from './root-eligibility-query';

type IncludeType = {
  association: Association | string;
  include?: IncludeType[];
  filterWhere?: WhereOptions;
  /** Caller visibility predicate retained separately from root filter conditions. */
  expansionWhere?: WhereOptions;
  fromFilter?: boolean;
  selectionOnly?: boolean;
  [key: string]: any;
};

const ORIGINAL_ASSOCIATION_NAME = Symbol('originalAssociationName');

function includeAssociationName(include: IncludeType): string | undefined {
  return typeof include.association === 'string'
    ? include.association
    : (include.association as Association & { [ORIGINAL_ASSOCIATION_NAME]?: string })?.[ORIGINAL_ASSOCIATION_NAME] ||
        include.association?.as;
}

function eligibilityIncludes(includes: IncludeType[] = []): IncludeType[] {
  return includes.map((include) => ({
    ...include,
    attributes: [],
    ...(include.include ? { include: eligibilityIncludes(include.include) } : {}),
    ...(include.through ? { through: { ...include.through, attributes: [] } } : {}),
  }));
}

// 合并函数
function mergeInclude(left: IncludeType[], right: IncludeType[]): IncludeType[] {
  // 存储合并后的结果
  const merged: IncludeType[] = [];

  // 对左边的项进行遍历
  left.forEach((baseItem) => {
    // 查找右边中与 baseItem.association 相匹配的项
    const baseAssociation = includeAssociationName(baseItem);
    const updateItem = right.find((updateItem) => includeAssociationName(updateItem) === baseAssociation);

    // 如果找到匹配的项，进行合并
    if (updateItem) {
      // 合并 include，递归合并嵌套的 include
      const mergedInclude = mergeInclude(baseItem.include || [], updateItem.include || []);

      // 合并后的项
      merged.push({
        ...baseItem, // 合并 baseItem 的其他属性
        ...updateItem, // 覆盖 baseItem 的属性
        include: mergedInclude, // 合并后的 include
      });
    } else {
      // 如果没有找到匹配项，则保留原始项
      merged.push(baseItem);
    }
  });

  // 对右边的项进行遍历，检查是否有 left 中没有的项
  right.forEach((updateItem) => {
    // 如果左边没有找到对应的项，则将其直接加入结果
    const updateAssociation = includeAssociationName(updateItem);
    if (!left.find((baseItem) => includeAssociationName(baseItem) === updateAssociation)) {
      merged.push(updateItem);
    }
  });

  return merged;
}

interface EagerLoadingNode {
  model: ModelStatic<any>;
  association: Association;
  attributes: Array<string>;
  rawAttributes: Array<string>;
  children: Array<EagerLoadingNode>;
  parent?: EagerLoadingNode;
  instances?: Array<Model>;
  order?: any;
  where?: WhereOptions;
  through?: IncludeThroughOptions;
  filterIncludes?: IncludeOptions[];
  inspectInheritAttribute?: boolean;
  includeOptions?: any;
  isPivotFilter?: boolean;
}

function requiredIncludes(includes: Includeable[] = []): IncludeOptions[] {
  return lodash
    .castArray(includes)
    .filter((include): include is IncludeOptions => {
      if (!include || typeof include !== 'object') {
        return false;
      }

      const includeOptions = include as IncludeOptions;
      return includeOptions.required === true || (includeOptions.required !== false && Boolean(includeOptions.where));
    })
    .map((include) => ({ ...include, attributes: [], include: requiredIncludes(include.include) }));
}

function findParentAliasReference(
  value: unknown,
  aliases: string[],
  visited = new WeakSet<object>(),
): string | undefined {
  if (!value || typeof value !== 'object' || visited.has(value)) {
    return undefined;
  }

  visited.add(value);

  const expression = value as { col?: string | string[]; val?: string };
  if (value.constructor?.name === 'Col') {
    return findAliasInQualifiedIdentifier(
      Array.isArray(expression.col) ? expression.col.join('.') : expression.col,
      aliases,
      true,
    );
  }

  if (value.constructor?.name === 'Literal') {
    return findAliasInQualifiedIdentifier(expression.val, aliases, false, true);
  }

  const objectValue = value as Record<PropertyKey, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    const nestedValue = objectValue[key];
    if (key === Op.col && typeof nestedValue === 'string') {
      const alias = findAliasInQualifiedIdentifier(nestedValue, aliases, true);
      if (alias) {
        return alias;
      }
    }

    const alias = findParentAliasReference(nestedValue, aliases, visited);
    if (alias) {
      return alias;
    }
  }

  return undefined;
}

function findAliasInQualifiedIdentifier(
  value: string | undefined,
  aliases: string[],
  caseSensitive = false,
  quotedLiteral = false,
): string | undefined {
  if (!value) {
    return undefined;
  }

  const rawParts = value.split('.');
  const parts = rawParts.map((part) => part.replace(/["`[\]]/g, '').trim());
  for (let index = 1; index < parts.length; index++) {
    const prefix = parts.slice(0, index).join('.');
    const isQuotedLiteralAlias = quotedLiteral && rawParts.slice(0, index).some((part) => /^["`[]/.test(part.trim()));
    const alias = aliases.find((candidate) => {
      const matchCaseSensitively = caseSensitive || isQuotedLiteralAlias;
      return matchCaseSensitively ? candidate === prefix : candidate.toLowerCase() === prefix.toLowerCase();
    });
    if (alias) {
      return alias;
    }
  }

  return undefined;
}

function assertNoParentAliasPredicate(node: EagerLoadingNode, where: WhereOptions | undefined, rootAlias?: string) {
  if (!node.parent || !where) {
    return;
  }

  const parent = node.parent;
  const aliases = [rootAlias];
  const associationPath: string[] = [];
  let current = parent;
  while (current) {
    if (current.association?.as) {
      associationPath.unshift(current.association.as);
      aliases.push(current.association.as);
    }
    // Sequelize qualifies joined rows with model or association aliases. Physical
    // table names are not necessarily SQL aliases and can collide with a target alias.
    aliases.push(current.model.name);
    if (associationPath.length) {
      aliases.push(associationPath.join('.'), associationPath.join('->'));
    }
    current = current.parent;
  }
  const alias = findParentAliasReference(
    where,
    aliases.filter((candidate): candidate is string => Boolean(candidate)),
  );

  if (alias) {
    throw new Error(
      `Association "${node.association.as}" has a predicate correlated to parent alias "${alias}" that cannot be evaluated during a separate reload`,
    );
  }
}

function predicateNeedsQueryAlias(value: unknown, visited = new WeakSet<object>()): boolean {
  if (!value || typeof value !== 'object' || visited.has(value)) return false;
  visited.add(value);
  if (value.constructor?.name === 'Col' || value.constructor?.name === 'Literal') return true;

  return Reflect.ownKeys(value).some(
    (key) =>
      key === Op.col ||
      (typeof key === 'string' && key.startsWith('$') && key.endsWith('$') && key.includes('.')) ||
      predicateNeedsQueryAlias((value as Record<PropertyKey, unknown>)[key], visited),
  );
}

function associationBindReferences(node: EagerLoadingNode): Set<string> {
  const references = new Set<string>();
  const visited = new WeakSet<object>();
  const visitPredicate = (value: unknown) => {
    if (!value || typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    if (value.constructor?.name === 'Literal') {
      // Use the same bind token grammar as Sequelize's query formatter.
      const sql = (value as { val: string }).val;
      for (const match of sql.matchAll(/\B\$(\$|\w+)/g)) {
        if (match[1] !== '$') references.add(match[1]);
      }
      return;
    }
    for (const key of Reflect.ownKeys(value)) visitPredicate((value as Record<PropertyKey, unknown>)[key]);
  };
  const visitIncludes = (includes: IncludeOptions[] = []) => {
    for (const include of includes) {
      visitPredicate(include.where);
      visitPredicate(include.through?.where);
      visitIncludes(lodash.castArray(include.include || []) as IncludeOptions[]);
    }
  };
  visitPredicate(node.where);
  visitPredicate(node.through?.where);
  visitIncludes(node.filterIncludes);
  return references;
}

function predicateBindReferences(value: unknown, references = new Set<string>()): Set<string> {
  if (!value || typeof value !== 'object') return references;
  if (value.constructor?.name === 'Literal') {
    for (const match of (value as { val: string }).val.matchAll(/\B\$(\$|\w+)/g)) {
      if (match[1] !== '$') references.add(match[1]);
    }
    return references;
  }
  for (const key of Reflect.ownKeys(value)) {
    predicateBindReferences((value as Record<PropertyKey, unknown>)[key], references);
  }
  return references;
}

function includePredicateBindReferences(includes: IncludeType[], references = new Set<string>()): Set<string> {
  for (const include of includes) {
    predicateBindReferences(include.where, references);
    predicateBindReferences(include.through?.where, references);
    includePredicateBindReferences(lodash.castArray(include.include || []) as IncludeType[], references);
  }
  return references;
}

function associationReloadWhere(node: EagerLoadingNode, rootAlias?: string): WhereOptions | undefined {
  assertNoParentAliasPredicate(node, node.where, rootAlias);
  if (!node.where || associationAliasPath(node) === node.model.name || !predicateNeedsQueryAlias(node.where)) {
    return node.where;
  }

  // Keep trusted expressions intact and evaluate them under the policy join's alias.
  // The outer reload retains its model alias for generated joins and ordering.
  const model = node.model as any;
  const queryAlias = associationAliasPath(node);
  const primaryKey = model.primaryKeyAttribute;
  if (!primaryKey) {
    throw new Error(`Model ${model.name} does not have a primary key for association predicate evaluation`);
  }
  const options = {
    model,
    as: queryAlias,
    tableAs: queryAlias,
    attributes: [primaryKey],
    where: lodash.cloneDeep(node.where),
    include: eligibilityIncludes(node.filterIncludes as IncludeType[]),
    includeIgnoreAttributes: false,
    subQuery: false,
  };
  model._conformIncludes(options, model);
  if (options.include) {
    model._validateIncludedElements(options);
  }
  Utils.mapFinderOptions(options, model);
  const sql = model.sequelize.dialect.queryGenerator
    .selectQuery(model.getTableName(), model._paranoidClause(model, options), model)
    .replace(/;\s*$/, '');

  return { [primaryKey]: { [Op.in]: literal(`(${sql})`) } };
}

function associationAliasPath(node: EagerLoadingNode): string {
  const path: string[] = [];
  for (let current = node; current?.association; current = current.parent) {
    path.unshift(current.association.as);
  }
  return path.join('->');
}

function associationPivotAlias(node: EagerLoadingNode): string {
  const association = node.association as Association & { through: { model: ModelStatic<Model> } };
  return `${associationAliasPath(node)}->${node.through?.as || association.through.model.name}`;
}

function reloadFilterIncludes(node: EagerLoadingNode): IncludeOptions[] {
  return node.filterIncludes.map((include) => {
    const association =
      typeof include.association === 'string' ? node.model.associations[include.association] : include.association;
    if (!association) return include;
    if ((association as Association & { [ORIGINAL_ASSOCIATION_NAME]?: string })[ORIGINAL_ASSOCIATION_NAME])
      return include;

    // These joins only constrain selection. Preserve their original SQL aliases
    // without changing the model's registered associations or response fields.
    const queryAssociation = Object.create(association) as Association;
    Object.defineProperty(queryAssociation, ORIGINAL_ASSOCIATION_NAME, { value: association.as });
    queryAssociation.as = `${associationAliasPath(node)}->${association.as}`;
    return { ...include, association: queryAssociation };
  });
}

function applyIncludePolicies(
  current: IncludeOptions[],
  source: IncludeType[] = [],
  baseline: IncludeType[] = [],
  model?: ModelStatic<any>,
  reloadNode?: EagerLoadingNode,
): IncludeOptions[] {
  const result: IncludeOptions[] = current.flatMap((include) => {
    const associationName = includeAssociationName(include as IncludeType);
    const original = baseline.find((candidate) => includeAssociationName(candidate) === associationName);
    const updated = source.find((candidate) => includeAssociationName(candidate) === associationName);
    if (original && !updated) return [];
    if (!updated) return [include];
    const whereChanged = !lodash.isEqual(updated.where, original?.where);
    const throughWhereChanged = !lodash.isEqual(updated.through?.where, original?.through?.where);
    return [
      {
        ...include,
        ...(updated.required !== undefined && updated.required !== original?.required
          ? { required: updated.required }
          : {}),
        ...(whereChanged ? { where: updated.where } : {}),
        ...(throughWhereChanged
          ? {
              through: {
                ...include.through,
                where: updated.through.where,
                as: updated.through.as ?? include.through?.as,
              },
            }
          : {}),
        ...(include.include
          ? {
              include: applyIncludePolicies(
                lodash.castArray(include.include) as IncludeOptions[],
                updated.include || [],
                original?.include || [],
                include.model as ModelStatic<any>,
              ),
            }
          : {}),
      },
    ];
  });

  for (const updated of source) {
    const associationName = includeAssociationName(updated);
    if (current.some((include) => includeAssociationName(include as IncludeType) === associationName)) continue;
    const original = baseline.find((candidate) => includeAssociationName(candidate) === associationName);
    const becameRequired =
      Boolean(associationName) && (updated.required === true || (updated.required !== false && Boolean(updated.where)));
    const changed =
      !original || updated.required !== original.required || !lodash.isEqual(updated.where, original.where);
    if (becameRequired && changed) {
      const association =
        typeof updated.association === 'string' ? model?.associations[associationName] : updated.association;
      if (!association) {
        throw new Error(`Required policy association "${associationName}" is not registered on ${model?.name}`);
      }
      const required = requiredIncludes([{ ...updated, association }]);
      result.push(...(reloadNode ? reloadFilterIncludes({ ...reloadNode, filterIncludes: required }) : required));
    }
  }

  return result;
}

function containsWhereClause(where: unknown, clause: unknown, visited = new WeakSet<object>()): boolean {
  if (lodash.isEqual(where, clause)) return true;
  if (!where || typeof where !== 'object' || visited.has(where)) return false;
  visited.add(where);
  const and = (where as Record<PropertyKey, unknown>)[Op.and];
  return Array.isArray(and) && and.some((condition) => containsWhereClause(condition, clause, visited));
}

function removeWhereConjunct(
  where: WhereOptions | undefined,
  clause: WhereOptions | undefined,
): WhereOptions | undefined {
  if (where === undefined || clause === undefined) return where;
  if (lodash.isEqual(where, clause)) return undefined;
  if (!where || typeof where !== 'object') return where;

  const and = (where as Record<PropertyKey, unknown>)[Op.and];
  if (!Array.isArray(and)) return where;
  const remaining = and
    .map((condition) => removeWhereConjunct(condition as WhereOptions, clause))
    .filter((condition): condition is WhereOptions => condition !== undefined);
  if (!remaining.length) {
    const remainingPredicates = { ...where } as Record<PropertyKey, unknown>;
    delete remainingPredicates[Op.and];
    return Reflect.ownKeys(remainingPredicates).length ? (remainingPredicates as WhereOptions) : undefined;
  }
  return { ...(where as object), [Op.and]: remaining } as WhereOptions;
}

function isolateQueryParameters(model: ModelStatic<any>, query: CapturedRootEligibilityQuery, prefix: string) {
  const dialect = (model.sequelize as any).dialect;
  const bind: Record<string, unknown> = {};
  let sql = query.sql;
  if (query.bind !== undefined) {
    [sql] = AbstractQuery.formatBindParameters(
      sql,
      query.bind as FindOptions['bind'],
      dialect.name,
      (_match, key, values) => {
        if (values[key] === undefined) return undefined;
        const name = `${prefix}_${key}`;
        bind[name] = values[key];
        return `$${name}`;
      },
      { skipUnescape: true, skipValueReplace: false },
    );
  }
  if (query.replacements !== undefined) {
    sql = injectReplacements(sql, dialect, query.replacements as FindOptions['replacements']);
  }
  return { sql: sql.replace(/;\s*$/, ''), bind };
}

function isolateProjectionBinds(model: ModelStatic<any>, attributes: unknown, sourceBind: unknown) {
  const bind: Record<string, unknown> = {};
  const projection = lodash.cloneDeepWith(attributes, (value) => {
    if (sourceBind !== undefined && value instanceof Utils.Literal && typeof value.val === 'string') {
      const isolated = isolateQueryParameters(model, { sql: value.val, bind: sourceBind }, 'tego_projection');
      Object.assign(bind, isolated.bind);
      return literal(isolated.sql);
    }
    return undefined;
  });
  return { attributes: projection, bind };
}

function associationLinkageAttributes(node: EagerLoadingNode): string[] {
  return node.children.flatMap((child) => {
    const association = child.association;
    if (association.associationType === 'BelongsTo') return [association.foreignKey];
    if (
      association.associationType === 'HasOne' ||
      association.associationType === 'HasMany' ||
      association.associationType === 'BelongsToMany'
    ) {
      return [(association as Association & { sourceKey: string }).sourceKey];
    }
    return [];
  });
}

function includeProjectionAliases(include: IncludeType, parentPath = ''): string[] {
  const association = typeof include.association === 'string' ? undefined : include.association;
  const name = include.as || association?.as || include.association;
  if (typeof name !== 'string') return [];

  const path = parentPath ? `${parentPath}->${name}` : name;
  const aliases = [path, path.replace(/->/g, '.')];
  const throughName = include.through?.as || (association as any)?.through?.model?.name;
  if (throughName) aliases.push(`${path}->${throughName}`, `${path}.${throughName}`);
  for (const child of lodash.castArray(include.include || []) as IncludeType[]) {
    aliases.push(...includeProjectionAliases(child, path));
  }
  return aliases;
}

function projectionLiteralReferencesAlias(value: unknown, aliases: string[], visited = new WeakSet<object>()): boolean {
  if (!value || typeof value !== 'object' || visited.has(value)) return false;
  visited.add(value);
  if (value instanceof Utils.Literal && typeof value.val === 'string') {
    const identifier = String.raw`(?:"(?:[^"]|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60|\[(?:[^\]]|\]\])*\]|[a-zA-Z_$][\w$]*)`;
    // Skip SQL strings and comments; retain qualified identifiers inside functions.
    const references = new RegExp(
      String.raw`'(?:''|\\.|[^'\\])*'|--[^\r\n]*|/\*[\s\S]*?\*/|(${identifier}(?:\s*\.\s*${identifier})+)`,
      'g',
    );
    for (const match of value.val.matchAll(references)) {
      if (match[1] && findAliasInQualifiedIdentifier(match[1], aliases, false, true)) return true;
    }
    return false;
  }
  return Reflect.ownKeys(value).some((key) =>
    projectionLiteralReferencesAlias((value as Record<PropertyKey, unknown>)[key], aliases, visited),
  );
}

function projectionIncludes(attributes: unknown[], includes: IncludeType[], parentPath = ''): IncludeOptions[] {
  return includes.flatMap((include) => {
    const association = typeof include.association === 'string' ? undefined : include.association;
    const name = include.as || association?.as || include.association;
    if (typeof name !== 'string') return [];

    const path = parentPath ? `${parentPath}->${name}` : name;
    const aliases = includeProjectionAliases(include, parentPath);
    const projectedAttributes = include.attributes;
    const hasJoinedValues = !Array.isArray(projectedAttributes) || projectedAttributes.length > 0;
    const nestedIncludes = projectionIncludes(
      attributes,
      lodash.castArray(include.include || []) as IncludeType[],
      path,
    );
    if (
      !hasJoinedValues &&
      !nestedIncludes.length &&
      !attributes.some(
        (attribute) =>
          findParentAliasReference(attribute, aliases) || projectionLiteralReferencesAlias(attribute, aliases),
      )
    )
      return [];

    return [
      {
        ...include,
        ...(include.include
          ? {
              // Required descendants constrain the retained relation's rows even
              // when neither they nor their columns appear in the projection.
              include: mergeInclude(
                requiredIncludes(include.include) as IncludeType[],
                nestedIncludes as IncludeType[],
              ),
            }
          : {}),
      } as IncludeOptions,
    ];
  });
}

function applyRootQueryIncludes(
  node: EagerLoadingNode,
  includes: Includeable[],
  baselineIncludes: IncludeType[],
): void {
  const mergePredicates = (...predicates: unknown[]) => {
    const merged: unknown[] = [];
    for (const predicate of predicates) {
      if (!predicate || merged.some((current) => containsWhereClause(current, predicate))) continue;
      merged.push(predicate);
    }
    return merged.length > 1 ? { [Op.and]: merged } : merged[0];
  };
  const queryIncludes = lodash.castArray(includes) as IncludeType[];
  for (const child of node.children) {
    const include = queryIncludes.find((candidate) => includeAssociationName(candidate) === child.association.as);
    const matchingBaselines = baselineIncludes.filter(
      (candidate) => includeAssociationName(candidate) === child.association.as,
    );
    const baseline = matchingBaselines[0];
    const trustedBaseline =
      matchingBaselines.find((candidate) =>
        Object.hasOwn(candidate, 'expansionWhere')
          ? candidate.expansionWhere !== undefined
          : !candidate.fromFilter && !candidate.selectionOnly,
      ) || undefined;
    const trustedWhere = trustedBaseline
      ? Object.hasOwn(trustedBaseline, 'expansionWhere')
        ? trustedBaseline.expansionWhere
        : trustedBaseline.where
      : undefined;
    if (!include) {
      if (trustedBaseline || (baseline && Object.hasOwn(baseline, 'expansionWhere'))) {
        const nestedBaseline = trustedBaseline?.include || baseline?.include || [];
        child.where = mergePredicates(trustedWhere, (child.association as any).scope) as WhereOptions;
        if (child.through) child.through = { ...child.through, where: undefined };
        child.filterIncludes = applyIncludePolicies(child.filterIncludes, [], nestedBaseline, child.model);
        applyRootQueryIncludes(child, [], nestedBaseline);
      }
      continue;
    }

    const scope = (child.association as any).scope;
    const expansionWhere =
      baseline && Object.hasOwn(baseline, 'expansionWhere')
        ? lodash.isEqual(include.where, baseline.where)
          ? baseline.expansionWhere
          : mergePredicates(baseline.expansionWhere, removeWhereConjunct(include.where, baseline.filterWhere))
        : include.where;
    child.where = mergePredicates(trustedWhere, expansionWhere, scope) as WhereOptions;
    if (!lodash.isEqual(include.through?.where, baseline?.through?.where) && (include.through || child.through)) {
      child.through = {
        ...child.through,
        ...(include.through
          ? { as: include.through.as ?? child.through?.as, where: include.through.where }
          : { where: undefined }),
      };
    }
    child.filterIncludes = applyIncludePolicies(
      child.filterIncludes,
      include.include || [],
      trustedBaseline?.include || [],
      child.model,
      child,
    );
    applyRootQueryIncludes(child, lodash.castArray(include.include || []), trustedBaseline?.include || []);
  }
}

const pushAttribute = (node, attribute) => {
  if (lodash.isArray(node.attributes) && !node.attributes.includes(attribute)) {
    node.attributes.push(attribute);
  }
};

const EagerLoadingNodeProto = {
  afterBuild(db: Database) {
    const collection = db.modelCollection.get(this.model);

    if (collection && collection.isParent()) {
      if (!this.attributes) {
        this.attributes = {
          include: [],
        };
      }

      OptionsParser.appendInheritInspectAttribute(
        lodash.isArray(this.attributes) ? this.attributes : this.attributes.include,
        collection,
      );

      this.inspectInheritAttribute = true;
    }
  },
};

export class EagerLoadingTree {
  public root: EagerLoadingNode;
  db: Database;
  private rootQueryOptions: any = {};
  private rootEligibilityQuery?: CapturedRootEligibilityQuery;

  constructor(root: EagerLoadingNode) {
    this.root = root;
  }

  static buildFromSequelizeOptions(options: {
    model: ModelStatic<any>;
    rootAttributes: Array<string>;
    rootOrder?: any;
    rootQueryOptions?: any;
    includeOption: Includeable | Includeable[];
    db: Database;
  }): EagerLoadingTree {
    const { model, db } = options;
    // Internal eager-loading queries need model instances to assemble associations.
    const queryOptions = lodash.omit(options.rootQueryOptions, ['raw']);
    const positionalReplacements = Array.isArray(queryOptions.replacements)
      ? new PositionalReplacements(model.sequelize.dialect)
      : undefined;
    const rootQueryOptions = positionalReplacements
      ? positionalReplacements.normalize({
          ...queryOptions,
          attributes: options.rootAttributes,
          order: options.rootOrder,
          include: options.includeOption,
        })
      : queryOptions;
    const rootAttributes = positionalReplacements ? rootQueryOptions.attributes : options.rootAttributes;
    const includeOption = positionalReplacements ? rootQueryOptions.include : options.includeOption;
    if (positionalReplacements) rootQueryOptions[POSITIONAL_REPLACEMENTS] = positionalReplacements;

    const buildNode = (node) => {
      Object.setPrototypeOf(node, EagerLoadingNodeProto);
      node.afterBuild(db);
      return node;
    };

    const root = buildNode({
      model,
      association: null,
      rawAttributes: lodash.cloneDeep(rootAttributes),
      attributes: lodash.cloneDeep(rootAttributes),
      order: positionalReplacements ? rootQueryOptions.order : options.rootOrder,
      children: [],
    });

    const traverseIncludeOption = (includeOption, eagerLoadingTreeParent) => {
      const includeOptions = lodash.castArray(includeOption);

      if (includeOption.length > 0) {
        const modelPrimaryKey = eagerLoadingTreeParent.model.primaryKeyAttribute;
        pushAttribute(eagerLoadingTreeParent, modelPrimaryKey);
      }

      for (const include of includeOptions) {
        // skip fromFilter include option
        if (include.fromFilter || include.selectionOnly) {
          continue;
        }

        const association = lodash.isString(include.association)
          ? eagerLoadingTreeParent.model.associations[include.association]
          : include.association;

        if (!association) {
          throw new Error(
            `Association "${include.association}" not found in model "${eagerLoadingTreeParent.model.name}"`,
          );
        }

        const associationType = association.associationType;

        const child = buildNode({
          model: association.target,
          association,
          rawAttributes: lodash.cloneDeep(include.attributes),
          attributes: lodash.cloneDeep(include.attributes),
          parent: eagerLoadingTreeParent,
          where: association.scope ? { [Op.and]: [include.where || {}, association.scope] } : include.where,
          through: include.through,
          filterIncludes: requiredIncludes(include.include),
          children: [],
          includeOption: include.options || {},
          isPivotFilter: include.isPivotFilter === true,
        });
        child.filterIncludes = reloadFilterIncludes(child);

        if (associationType === 'HasOne' || associationType === 'HasMany') {
          const { sourceKey, foreignKey } = association;

          pushAttribute(eagerLoadingTreeParent, sourceKey);
          pushAttribute(child, foreignKey);
        }

        if (associationType === 'BelongsTo') {
          const { targetKey, foreignKey } = association;

          pushAttribute(eagerLoadingTreeParent, foreignKey);
          pushAttribute(child, targetKey);
        }

        if (associationType === 'BelongsToMany') {
          const { sourceKey } = association;
          pushAttribute(eagerLoadingTreeParent, sourceKey);
        }

        eagerLoadingTreeParent.children.push(child);

        if (include.include) {
          traverseIncludeOption(include.include, child);
        }
      }
    };

    traverseIncludeOption(includeOption, root);

    const tree = new EagerLoadingTree(root);
    tree.db = db;
    tree.rootQueryOptions = rootQueryOptions;
    return tree;
  }

  async load(transaction?: Transaction) {
    const result = {};

    const orderOption = (association) => {
      const targetModel = association.target;
      const order = [];

      if (targetModel.primaryKeyAttribute && targetModel.rawAttributes[targetModel.primaryKeyAttribute].autoIncrement) {
        order.push([targetModel.primaryKeyAttribute, 'ASC']);
      }

      return order;
    };

    const loadRecursive = async (node, ids = []) => {
      let instances = [];

      if (!node.parent) {
        // load root instances
        const rootInclude = OptionsParser.toRootQueryIncludes(
          lodash.castArray(this.rootQueryOptions?.include || node.includeOption || []),
        ) as IncludeType[];

        const includeForFilter = rootInclude.filter((include) => {
          const associationName = includeAssociationName(include);
          return (
            include.required === true ||
            Reflect.ownKeys(include.where || {}).length > 0 ||
            Boolean(associationName && JSON.stringify(this.rootQueryOptions?.filter)?.includes(associationName))
          );
        });

        let includeForSort = [];
        let groupForSort = [];
        if (this.rootQueryOptions?.sort) {
          const sortParser = new SortParser(this.rootQueryOptions?.sort, node.model);
          const res = sortParser.toSequelizeParams();
          includeForSort = res.include;
          groupForSort = res.group;
        }

        const isBelongsToAssociationOnly = (includes, model) => {
          for (const include of includes) {
            const association =
              typeof include.association === 'string' ? model.associations[include.association] : include.association;
            if (!association) {
              return false;
            }

            if (association.associationType !== 'BelongsTo') {
              return false;
            }

            if (!isBelongsToAssociationOnly(include.include || [], association.target)) {
              return false;
            }
          }

          return true;
        };

        // includeForFilter + includeForSort
        const includeForAll = mergeInclude(includeForFilter, includeForSort);

        const belongsToAssociationsOnly =
          isBelongsToAssociationOnly(includeForAll, node.model) &&
          !includeForFilter.some((include) => include.include?.length);

        if (belongsToAssociationsOnly) {
          const eligibilityQueryCapture = new RootEligibilityQueryCapture();
          instances = await node.model.findAll({
            ...this.rootQueryOptions,
            [ROOT_ELIGIBILITY_QUERY_CAPTURE]: eligibilityQueryCapture,
            attributes: node.attributes,
            distinct: true,
            include: includeForAll,
            transaction,
          });
          if (eligibilityQueryCapture.query) {
            this.rootEligibilityQuery = eligibilityQueryCapture.query;
            if (this.rootEligibilityQuery.positionalReplacements) {
              this.rootQueryOptions = {
                ...this.rootQueryOptions,
                [POSITIONAL_REPLACEMENTS]: this.rootEligibilityQuery.positionalReplacements,
              };
            }
            applyRootQueryIncludes(node, eligibilityQueryCapture.query.include || [], includeForAll);
          }
        } else {
          const primaryKey = node.model.primaryKeyAttribute;
          const primaryKeyField = node.model.primaryKeyField || node.model.primaryKeyAttribute;

          if (!primaryKeyField) {
            throw new Error(`Model ${node.model.name} does not have primary key`);
          }

          const group = [`${node.model.name}.${primaryKeyField}`].concat(groupForSort);
          const eligibilityQueryCapture = new RootEligibilityQueryCapture();
          // find all ids
          let ids = (
            await node.model.findAll({
              ...this.rootQueryOptions,
              [ROOT_ELIGIBILITY_QUERY_CAPTURE]: eligibilityQueryCapture,
              includeIgnoreAttributes: false,
              attributes: [primaryKey],
              group,
              transaction,
              include: includeForAll,
            } as any)
          ).map((row) => {
            return { row, pk: row.get(primaryKey) };
          });

          const eligibilityQuery = eligibilityQueryCapture.query;
          if (!eligibilityQuery) {
            throw new Error('Root eligibility query was not captured after finder hooks');
          }
          this.rootEligibilityQuery = eligibilityQuery;
          const capturedIncludes = eligibilityQuery.include || [];
          const policyChanged = includeForFilter.some((baselineInclude) => {
            const captured = capturedIncludes.find(
              (include) => includeAssociationName(include as IncludeType) === includeAssociationName(baselineInclude),
            );
            return Boolean(captured && !lodash.isEqual(captured.where, baselineInclude.where));
          });
          if (includeForFilter.length && policyChanged) {
            const policyReferences = includePredicateBindReferences(
              includeForAll,
              predicateBindReferences(this.rootQueryOptions.where),
            );
            const policyBind = Array.isArray(this.rootQueryOptions.bind)
              ? policyReferences.size
                ? this.rootQueryOptions.bind
                : undefined
              : this.rootQueryOptions.bind && lodash.pick(this.rootQueryOptions.bind, [...policyReferences]);
            const policyRows = await node.model.findAll({
              ...lodash.omit(this.rootQueryOptions, [
                'include',
                'limit',
                'offset',
                'order',
                'attributes',
                'group',
                'having',
              ]),
              attributes: [primaryKey],
              include: eligibilityIncludes(includeForAll),
              where: this.rootQueryOptions.where,
              ...(policyBind === undefined ? {} : { bind: policyBind }),
              distinct: true,
              hooks: false,
              transaction,
            } as any);
            const allowed = new Set(policyRows.map((row) => String(row.get(primaryKey))));
            ids = ids.filter((item) => allowed.has(String(item.pk)));
          }
          if (eligibilityQuery.positionalReplacements) {
            this.rootQueryOptions = {
              ...this.rootQueryOptions,
              [POSITIONAL_REPLACEMENTS]: eligibilityQuery.positionalReplacements,
            };
          }
          applyRootQueryIncludes(node, eligibilityQuery.include || [], includeForAll);

          const rootEligibility = isolateQueryParameters(node.model, eligibilityQuery, 'tego_root');
          const selectedKeys = { [primaryKey]: ids.map((i) => i.pk) };
          const projection = isolateProjectionBinds(node.model, node.attributes, eligibilityQuery.bind);
          const findOptions: any = {
            where: {
              [Op.and]: [selectedKeys, { [primaryKey]: { [Op.in]: literal(`(${rootEligibility.sql})`) } }],
            },
            attributes: projection.attributes,
            ...(eligibilityQuery.sourceReplacements === undefined
              ? {}
              : { replacements: lodash.cloneDeep(eligibilityQuery.sourceReplacements) }),
            ...(Object.keys({ ...rootEligibility.bind, ...projection.bind }).length
              ? { bind: { ...rootEligibility.bind, ...projection.bind } }
              : {}),
            ...(this.rootQueryOptions[POSITIONAL_REPLACEMENTS] instanceof PositionalReplacements
              ? { [POSITIONAL_REPLACEMENTS]: this.rootQueryOptions[POSITIONAL_REPLACEMENTS] }
              : {}),
            // Run finder hooks independently below, then intersect their effective
            // query with the selected keys and captured eligibility at SQL level.
            hooks: false,
          };

          let hydrationOptions: any = {
            ...findOptions,
            ...(this.rootQueryOptions?.paranoid === undefined ? {} : { paranoid: this.rootQueryOptions.paranoid }),
            transaction,
            include: [],
          };
          let afterFindOptions: any;
          if (this.rootQueryOptions?.hooks !== false) {
            const eligibilityWhere = lodash.cloneDeep(hydrationOptions.where);
            const hookOptions: any = lodash.cloneDeep(hydrationOptions);
            const model = node.model as any;
            hookOptions.where = lodash.cloneDeep(selectedKeys);
            hookOptions.attributes = lodash.cloneDeep(node.attributes);
            hookOptions.include = lodash.cloneDeep(includeForSort);
            hookOptions.model = model;
            hookOptions.hooks = true;
            // Compare the same mapped representation on both sides. Mapping a
            // field name to [column, attribute] is not a public projection change.
            const initialProjectionOptions = { attributes: lodash.cloneDeep(hookOptions.attributes) };
            model._expandAttributes(initialProjectionOptions);
            Utils.mapFinderOptions(initialProjectionOptions, model);
            if (this.rootEligibilityQuery?.sourceReplacements !== undefined) {
              hookOptions.replacements = lodash.cloneDeep(this.rootEligibilityQuery.sourceReplacements);
            }
            if (eligibilityQuery.bind !== undefined) hookOptions.bind = lodash.cloneDeep(eligibilityQuery.bind);
            else delete hookOptions.bind;
            model._injectScope(hookOptions);
            await model.runHooks('beforeFind', hookOptions);
            model._conformIncludes(hookOptions, model);
            model._expandAttributes(hookOptions);
            model._expandIncludeAll(hookOptions);
            await model.runHooks('beforeFindAfterExpandIncludeAll', hookOptions);
            hookOptions.originalAttributes = model._injectDependentVirtualAttributes(hookOptions.attributes);
            const tableNames = { [model.getTableName(hookOptions)]: true };
            if (hookOptions.include) {
              hookOptions.hasJoin = true;
              model._validateIncludedElements(hookOptions, tableNames);
            }
            if (!hookOptions.attributes) {
              hookOptions.attributes = Object.keys(model.rawAttributes);
              hookOptions.originalAttributes = model._injectDependentVirtualAttributes(hookOptions.attributes);
            }
            model.options.whereCollection = hookOptions.where || null;
            Utils.mapFinderOptions(hookOptions, model);
            const preparedHookOptions = model._paranoidClause(model, hookOptions);
            await model.runHooks('beforeFindAfterOptions', preparedHookOptions);
            model._conformIncludes(preparedHookOptions, model);
            model._expandAttributes(preparedHookOptions);
            model._expandIncludeAll(preparedHookOptions);
            if (preparedHookOptions.include) {
              preparedHookOptions.hasJoin = true;
              model._validateIncludedElements(preparedHookOptions, {
                [model.getTableName(preparedHookOptions)]: true,
              });
            }
            const effectiveProjectionOptions = { attributes: lodash.cloneDeep(preparedHookOptions.attributes) };
            Utils.mapFinderOptions(effectiveProjectionOptions, model);
            const projectionChanged = !lodash.isEqual(
              effectiveProjectionOptions.attributes,
              initialProjectionOptions.attributes,
            );
            const positionalReplacements = this.rootQueryOptions[POSITIONAL_REPLACEMENTS];
            if (positionalReplacements instanceof PositionalReplacements) {
              Object.assign(preparedHookOptions, positionalReplacements.normalize(preparedHookOptions, true));
            }
            const generator = model.sequelize.dialect.queryGenerator;
            if (preparedHookOptions.having && !preparedHookOptions.group) {
              preparedHookOptions.group = [`${model.name}.${primaryKeyField}`];
            }
            const hydrationProjection = lodash.castArray(preparedHookOptions.attributes).slice();
            if (projectionChanged) {
              node.rawAttributes = hydrationProjection.flatMap((attribute) => {
                if (typeof attribute === 'string') return [attribute];
                if (Array.isArray(attribute) && typeof attribute[1] === 'string') return [attribute[1]];
                return [];
              });
            }
            if (
              !hydrationProjection.some(
                (attribute) => attribute === primaryKey || (Array.isArray(attribute) && attribute[1] === primaryKey),
              )
            ) {
              hydrationProjection.push(primaryKey);
            }
            const internalAttributes = associationLinkageAttributes(node);
            const finalProjection = [...hydrationProjection];
            for (const attribute of internalAttributes) {
              if (!finalProjection.includes(attribute)) finalProjection.push(attribute);
            }
            // Apply a hook window only to the query returning its values;
            // reducing a window to root keys loses which joined rows were permitted.
            const hasHydrationWindow =
              preparedHookOptions.group ||
              preparedHookOptions.limit !== undefined ||
              preparedHookOptions.offset !== undefined;
            const hydrationWindow: Pick<FindOptions, 'order' | 'limit' | 'offset' | 'subQuery'> = hasHydrationWindow
              ? lodash.pick(preparedHookOptions, ['order', 'limit', 'offset', 'subQuery'])
              : {};
            if (hasHydrationWindow && positionalReplacements instanceof PositionalReplacements) {
              // Resolve every slot before stripping the window; order-only parameters
              // must keep their position after projection parameters are cached.
              const completeHookOptions = { ...preparedHookOptions, attributes: hydrationProjection };
              Utils.mapFinderOptions(completeHookOptions, model);
              positionalReplacements.resolve(
                generator.selectQuery(model.getTableName(), completeHookOptions, model),
                preparedHookOptions.replacements,
              );
            }
            const hookQueryOptions = {
              ...preparedHookOptions,
              attributes: hydrationProjection,
              ...(hasHydrationWindow ? { order: undefined, limit: undefined, offset: undefined } : {}),
            };
            Utils.mapFinderOptions(hookQueryOptions, model);
            const hookSql = generator.selectQuery(model.getTableName(), hookQueryOptions, model);
            const resolvedHookQuery =
              positionalReplacements instanceof PositionalReplacements
                ? positionalReplacements.resolve(hookSql, preparedHookOptions.replacements)
                : { sql: hookSql, replacements: preparedHookOptions.replacements };
            const hydrationEligibility = isolateQueryParameters(
              model,
              { ...resolvedHookQuery, bind: preparedHookOptions.bind },
              'tego_hydration',
            );
            const alias = generator.quoteIdentifier('_tego_hydration_eligibility');
            const key = generator.quoteIdentifier(primaryKey);
            const hydrationSql = `SELECT ${alias}.${key} FROM (${hydrationEligibility.sql}) AS ${alias}`;
            // Eligibility selects roots; replay the same WHERE on the joins that
            // supply returned values so a different related row cannot satisfy them.
            const hydrationWhereOptions = isolateQueryParameters(
              model,
              { ...resolvedHookQuery, sql: hookQueryOptions.where || '1=1', bind: preparedHookOptions.bind },
              'tego_projection',
            );
            const hydrationWhere = literal(hydrationWhereOptions.sql);
            const hydrationHavingOptions = hookQueryOptions.having
              ? isolateQueryParameters(
                  model,
                  { ...resolvedHookQuery, sql: hookQueryOptions.having, bind: preparedHookOptions.bind },
                  'tego_projection',
                )
              : undefined;
            const hydrationProjectionOptions = isolateProjectionBinds(model, finalProjection, preparedHookOptions.bind);
            // A grouped projection must retain the joins that define its input
            // rows, including joins not named directly by an aggregate expression.
            const requestedHydrationIncludes = preparedHookOptions.group
              ? preparedHookOptions.include || []
              : projectionIncludes(
                  [...hydrationProjection, hydrationWhere],
                  lodash.castArray(preparedHookOptions.include || []) as IncludeType[],
                );
            const hydrationIncludesOptions = isolateProjectionBinds(
              model,
              requestedHydrationIncludes,
              preparedHookOptions.bind,
            );
            const hydrationIncludes = hydrationIncludesOptions.attributes as IncludeOptions[];
            const hydrationOrderOptions = isolateProjectionBinds(
              model,
              hydrationWindow.order,
              preparedHookOptions.bind,
            );
            const hydrationGroupOptions = preparedHookOptions.group
              ? isolateProjectionBinds(model, preparedHookOptions.group, preparedHookOptions.bind)
              : undefined;
            const hydrationBind = {
              ...hydrationIncludesOptions.bind,
              ...hydrationWhereOptions.bind,
              ...hydrationHavingOptions?.bind,
              ...hydrationOrderOptions.bind,
              ...(hydrationGroupOptions?.bind || {}),
              ...rootEligibility.bind,
              ...hydrationEligibility.bind,
              ...hydrationProjectionOptions.bind,
            };
            hydrationOptions = {
              ...findOptions,
              ...(this.rootQueryOptions?.paranoid === undefined ? {} : { paranoid: this.rootQueryOptions.paranoid }),
              transaction,
              include: hydrationIncludes,
              ...hydrationWindow,
              order: hydrationOrderOptions.attributes,
              ...(hydrationGroupOptions ? { group: hydrationGroupOptions.attributes } : {}),
              ...(hydrationHavingOptions ? { having: literal(hydrationHavingOptions.sql) } : {}),
              attributes: hydrationProjectionOptions.attributes,
              where: {
                [Op.and]: [
                  eligibilityWhere,
                  { [primaryKey]: { [Op.in]: literal(`(${hydrationSql})`) } },
                  hydrationWhere,
                ],
              },
              bind: Object.keys(hydrationBind).length ? hydrationBind : undefined,
              ...(preparedHookOptions.replacements === undefined
                ? {}
                : { replacements: preparedHookOptions.replacements }),
              hooks: false,
            };
            // Hooks observe the effective hydration plan, even when SQL-only
            // pruning avoids materializing joins used solely for sorting.
            afterFindOptions = { ...hydrationOptions, hooks: true, include: preparedHookOptions.include || [] };
          }
          instances = await node.model.findAll(hydrationOptions);
          if (this.rootQueryOptions?.hooks !== false) {
            await node.model.runHooks('afterFind', instances, afterFindOptions);
          }
          // ID selection already applied root and association ordering before paging.
          // Reuse that order without adding sort joins to the hydration result.
          const positions = new Map<string, number>();
          for (const { pk } of ids) {
            if (!positions.has(String(pk))) positions.set(String(pk), positions.size);
          }
          instances.sort(
            (left, right) =>
              positions.get(String(left.get(primaryKey)))! - positions.get(String(right.get(primaryKey)))!,
          );
        }

        // clear filter association value
        const associations = node.model.associations;
        for (const association of Object.keys(associations)) {
          for (const instance of instances) {
            delete instance[association];
            delete instance.dataValues[association];
          }
        }
      } else if (ids.length > 0) {
        const association = node.association;
        const associationType = association.associationType;
        const hasCapturedQuery = Boolean(this.rootEligibilityQuery);
        const sourceReplacements = hasCapturedQuery
          ? this.rootEligibilityQuery.sourceReplacements
          : this.rootQueryOptions?.replacements;
        const sourceBind = hasCapturedQuery ? this.rootEligibilityQuery.bind : this.rootQueryOptions?.bind;
        const queryParameters: Pick<FindOptions, 'replacements' | 'bind'> & {
          [POSITIONAL_REPLACEMENTS]?: PositionalReplacements;
        } = { [POSITIONAL_REPLACEMENTS]: this.rootQueryOptions[POSITIONAL_REPLACEMENTS] };
        if (sourceReplacements !== undefined) queryParameters.replacements = sourceReplacements;
        if (sourceBind !== undefined) {
          const references = associationBindReferences(node);
          if (references.size) {
            queryParameters.bind = Array.isArray(sourceBind) ? sourceBind : lodash.pick(sourceBind, [...references]);
          }
        }

        let params: any = {};

        const otherFindOptions = lodash.pick(node.includeOption, ['sort']) || {};

        const collection = this.db.modelCollection.get(node.model);

        if (collection && !lodash.isEmpty(otherFindOptions)) {
          const parser = new OptionsParser(otherFindOptions, {
            collection,
          });

          params = parser.toSequelizeParams();
        }

        if (associationType === 'HasOne' || associationType === 'HasMany') {
          const foreignKey = association.foreignKey;
          const foreignKeyValues = node.parent.instances.map((instance) => instance.get(association.sourceKey));
          const associationWhere = associationReloadWhere(node, this.rootQueryOptions?.as);

          let where: any = { [foreignKey]: foreignKeyValues };
          if (associationWhere) {
            where = {
              [Op.and]: [where, associationWhere],
            };
          }

          const findOptions = {
            ...queryParameters,
            where,
            attributes: node.attributes,
            include: node.filterIncludes,
            order: params.order || orderOption(association),
            transaction,
          };

          instances = await node.model.findAll(findOptions);
        }

        if (associationType === 'BelongsTo') {
          const associationWhere = associationReloadWhere(node, this.rootQueryOptions?.as);

          const foreignKey = association.foreignKey;
          const parentInstancesForeignKeyValues = node.parent.instances.map((instance) => instance.get(foreignKey));

          let where: any = {
            [association.targetKey]: parentInstancesForeignKeyValues,
          };
          if (associationWhere) {
            where = {
              [Op.and]: [where, associationWhere],
            };
          }

          instances = await node.model.findAll({
            ...queryParameters,
            transaction,
            where,
            attributes: node.attributes,
            include: node.filterIncludes,
          });

          // load parent instances recursively
          if (node.includeOption.recursively && instances.length > 0) {
            const targetKey = association.targetKey;
            const parents = new Map(instances.map((instance) => [instance.get(targetKey), instance]));
            const visited = new Set(parents.keys());
            let pending = instances;
            // Authorize each ancestor and let the ORM escape keys, including string primary keys.
            const maxRecursiveDepth = 100;
            let recursiveDepth = 0;
            while (pending.length) {
              const keys = [...new Set(pending.map((instance) => instance.get(foreignKey)))].filter(
                (key) => key != null && !visited.has(key),
              );
              if (!keys.length) break;
              if (recursiveDepth >= maxRecursiveDepth) {
                throw new Error(`Recursive association loading exceeded ${maxRecursiveDepth} levels`);
              }
              recursiveDepth++;
              keys.forEach((key) => visited.add(key));
              pending = await node.model.findAll({
                ...queryParameters,
                transaction,
                where: { [Op.and]: [{ [targetKey]: keys }, associationWhere || {}] },
                attributes: node.attributes,
                include: node.filterIncludes,
              });
              pending.forEach((instance) => parents.set(instance.get(targetKey), instance));
            }
            for (const instance of instances) {
              const path = new Set([instance.get(targetKey)]);
              let child = instance;
              while (child) {
                const parent = parents.get(child.get(foreignKey));
                if (!parent || path.has(parent.get(targetKey))) break;
                path.add(parent.get(targetKey));
                const ancestor = node.model.build(lodash.omit(parent.dataValues, [association.as]), {
                  isNewRecord: false,
                  raw: true,
                });
                child[association.as] = child.dataValues[association.as] = ancestor;
                child = ancestor;
              }
            }
          }
        }

        if (associationType === 'BelongsToMany') {
          const associationWhere = associationReloadWhere(node, this.rootQueryOptions?.as);
          assertNoParentAliasPredicate(node, node.through?.where, this.rootQueryOptions?.as);

          const foreignKeyValues = node.parent.instances.map((instance) => instance.get(association.sourceKey));

          const hasOneOptions: HasOneOptions = {
            as: associationPivotAlias(node),
            foreignKey: association.otherKey,
            sourceKey: association.targetKey,
          };
          if (association.through.scope) {
            hasOneOptions.scope = association.through.scope;
          }
          const pivotAssoc = new HasOne(association.target, association.through.model, hasOneOptions);

          instances = await node.model.findAll({
            ...queryParameters,
            transaction,
            attributes: node.attributes,
            ...(associationWhere ? { where: associationWhere } : {}),
            include: [
              ...node.filterIncludes,
              {
                association: pivotAssoc,
                where: { [Op.and]: [{ [association.foreignKey]: foreignKeyValues }, node.through?.where || {}] },
              },
            ],
            order: params.order || orderOption(association),
          });
        }
      }

      node.instances = instances;

      for (const child of node.children) {
        const modelPrimaryKey = node.model.primaryKeyAttribute;
        const nodeIds = instances.map((instance) => instance.get(modelPrimaryKey));
        await loadRecursive(child, nodeIds);
      }

      // merge instances to parent
      if (!node.parent) {
        return;
      } else {
        const association = node.association;
        const associationType = association.associationType;

        const setParentAccessor = (parentInstance) => {
          const key = node.isPivotFilter ? association.options.realAs : association.as;

          const children = parentInstance.getDataValue(key);

          if (association.isSingleAssociation) {
            const isEmpty = !children;
            parentInstance[key] = parentInstance.dataValues[key] = isEmpty ? null : children;
          } else {
            const isEmpty = !children || children.length === 0;
            parentInstance[key] = parentInstance.dataValues[key] = isEmpty ? [] : children;
          }
        };

        if (associationType === 'HasMany' || associationType === 'HasOne') {
          const foreignKey = association.foreignKey;
          const sourceKey = association.sourceKey;

          for (const instance of node.instances) {
            const parentInstance = node.parent.instances.find(
              (parentInstance) => parentInstance.get(sourceKey) === instance.get(foreignKey),
            );

            if (parentInstance) {
              if (associationType === 'HasMany') {
                const children = parentInstance.getDataValue(association.as);
                if (!children) {
                  parentInstance.setDataValue(association.as, [instance]);
                } else {
                  children.push(instance);
                }
              }

              if (associationType === 'HasOne') {
                const key = association.options.realAs || association.as;
                parentInstance[key] = parentInstance.dataValues[key] = instance;
              }
            }
          }
        }

        if (associationType === 'BelongsTo') {
          const foreignKey = association.foreignKey;
          const targetKey = association.targetKey;

          for (const instance of node.instances) {
            const parentInstances = node.parent.instances.filter(
              (parentInstance) => parentInstance.get(foreignKey) === instance.get(targetKey),
            );

            for (const parentInstance of parentInstances) {
              parentInstance.setDataValue(association.as, instance);
            }
          }
        }

        if (associationType === 'BelongsToMany') {
          const sourceKey = association.sourceKey;
          const foreignKey = association.foreignKey;

          const as = association.oneFromTarget.as;
          const pivotAlias = associationPivotAlias(node);

          for (const instance of node.instances) {
            // set instance accessor
            instance[as] = instance.dataValues[as] = instance[pivotAlias];
            delete instance.dataValues[pivotAlias];
            delete instance[pivotAlias];

            const parentInstance = node.parent.instances.find(
              (parentInstance) => parentInstance.get(sourceKey) === instance.dataValues[as].get(foreignKey),
            );

            if (parentInstance) {
              const children = parentInstance.getDataValue(association.as);

              if (!children) {
                parentInstance.setDataValue(association.as, [instance]);
              } else {
                children.push(instance);
              }
            }
          }
        }

        for (const parent of node.parent.instances) {
          setParentAccessor(parent);
        }
      }
    };

    await loadRecursive(this.root);

    const appendChildCollectionName = appendChildCollectionNameAfterRepositoryFind(this.db);

    const setInstanceAttributes = (node) => {
      if (node.inspectInheritAttribute) {
        appendChildCollectionName({
          findOptions: {},
          data: node.instances,
          dataCollection: this.db.modelCollection.get(node.model),
        });
      }

      // skip pivot attributes
      if (node.isPivotFilter) {
        return;
      }

      // if no attributes are specified, return empty fields
      const nodeRawAttributes = node.rawAttributes || [];

      if (!lodash.isArray(nodeRawAttributes)) {
        return;
      }

      const nodeChildrenAs = node.children.map((child) =>
        child.isPivotFilter ? child.association.options.realAs : child.association.as,
      );

      const includeAttributes = [...nodeRawAttributes, ...nodeChildrenAs];

      if (node.inspectInheritAttribute) {
        includeAttributes.push('__schemaName', '__tableName', '__collection');
      }

      for (const instance of node.instances) {
        instance.dataValues = lodash.pick(instance.dataValues, includeAttributes);
      }
    };

    // traverse tree and set instance attributes
    const traverse = (node) => {
      setInstanceAttributes(node);

      for (const child of node.children) {
        traverse(child);
      }
    };

    traverse(this.root);
    return result;
  }
}
