import { literal, Utils } from 'sequelize';

export const PIVOT_PROJECTION_ALIAS = Symbol('eagerLoadingPivotProjectionAlias');

// Run after finder hooks and field mapping, when include metadata already records
// the attributes needed to build the pivot model. Only SQL result names change.
export function preparePivotProjection(model, options, queryGenerator) {
  const pivotAlias = options?.[PIVOT_PROJECTION_ALIAS];
  if (!pivotAlias) return;

  const include = options.include?.find((item) => item.as === pivotAlias);
  if (!include?.attributes?.length) return;

  const reserved = new Set<string>([
    ...Object.keys(model.rawAttributes),
    ...Object.keys(options.fieldMap || {}),
    ...Object.values(options.fieldMap || {}),
  ] as string[]);
  for (const attribute of options.attributes || []) {
    reserved.add(Array.isArray(attribute) ? attribute[1] : attribute);
  }

  let nextAlias = 0;
  include.attributes = include.attributes.map((attribute) => {
    // Literal projections already supply their own result names.
    if (attribute instanceof Utils.Literal) return attribute;
    const [column, name] = Array.isArray(attribute) ? attribute : [attribute, attribute];
    const resultName = `${pivotAlias}.${name}`;
    if (Buffer.byteLength(resultName, 'utf8') <= 63) return attribute;

    let alias: string;
    do {
      alias = `_tego_pivot_${nextAlias++}`;
    } while (reserved.has(alias));
    reserved.add(alias);

    const expression =
      column instanceof Utils.SequelizeMethod
        ? queryGenerator.handleSequelizeMethod(column)
        : `${queryGenerator.quoteIdentifier(pivotAlias)}.${queryGenerator.quoteIdentifier(column)}`;
    options.fieldMap = { ...options.fieldMap, [alias]: resultName };
    return literal(`${expression} AS ${queryGenerator.quoteIdentifier(alias)}`);
  });
}
