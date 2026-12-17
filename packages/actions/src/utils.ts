import { MultipleRelationRepository, Repository } from '@tachybase/database';

import { Context } from '.';

export function pageArgsToLimitArgs(
  page: number,
  pageSize: number,
): {
  offset: number;
  limit: number;
} {
  return {
    offset: (page - 1) * pageSize,
    limit: pageSize,
  };
}

export function getRepositoryFromParams(ctx: Context) {
  const { resourceName, sourceId, actionName } = ctx.action;

  if (sourceId === '_' && ['get', 'list'].includes(actionName)) {
    const collection = ctx.db.getCollection(resourceName);
    return ctx.db.getRepository<Repository>(collection.name);
  }

  if (sourceId) {
    return ctx.db.getRepository<MultipleRelationRepository>(resourceName, sourceId);
  }

  return ctx.db.getRepository<Repository>(resourceName);
}

function markSelectionOnlyInclude(include: any): any {
  if (typeof include === 'string') {
    return { association: include, selectionOnly: true };
  }

  if (!include || typeof include !== 'object') {
    return include;
  }

  if (Array.isArray(include)) {
    return include.map(markSelectionOnlyInclude);
  }

  if ('associationType' in include && 'as' in include) {
    return { association: include, selectionOnly: true };
  }

  const result = { ...include, selectionOnly: true };
  if (include.include) {
    const nestedIncludes = Array.isArray(include.include) ? include.include : [include.include];
    result.include = nestedIncludes.map(markSelectionOnlyInclude);
  }
  return result;
}

export function repositoryQueryOptions(ctx: Context) {
  const include = ctx.state?.repositoryQueryOptions?.include;
  if (!include) {
    return {};
  }

  const includes = Array.isArray(include) ? include : [include];
  return { include: includes.map(markSelectionOnlyInclude) };
}

export function RelationRepositoryActionBuilder(method: 'remove' | 'set') {
  return async function (ctx: Context, next) {
    const repository = getRepositoryFromParams(ctx);

    const filterByTk = ctx.action.params.filterByTk || ctx.action.params.filterByTks || ctx.action.params.values;

    await repository[method](filterByTk);

    ctx.status = 200;
    await next();
  };
}
