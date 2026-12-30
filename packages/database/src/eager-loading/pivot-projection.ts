import { literal, Utils } from 'sequelize';

export const PIVOT_PROJECTION_ALIAS = Symbol('eagerLoadingPivotProjectionAlias');

// Preserve the validated include metadata; only shorten SQL result names.
// 保留校验后的关联元数据，仅缩短 SQL 结果列名。
export function preparePivotProjection(model, options, queryGenerator) {
  const pivotAlias = options?.[PIVOT_PROJECTION_ALIAS];
  if (pivotAlias !== '_pivot_') return;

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
