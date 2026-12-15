import { Context } from '..';
import { getRepositoryFromParams } from '../utils';

export async function count(ctx: Context, next) {
  const repository = getRepositoryFromParams(ctx);
  const { filter } = ctx.action.params;

  const count = await repository.count({
    ...(ctx.state?.repositoryQueryOptions?.include ? { include: ctx.state.repositoryQueryOptions.include } : {}),
    filter,
    context: ctx,
  });

  ctx.body = count;
  await next();
}
