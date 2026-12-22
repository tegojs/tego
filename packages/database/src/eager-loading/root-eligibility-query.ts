import type { IncludeOptions } from 'sequelize';

import type { PositionalReplacements } from './positional-replacements';

export const ROOT_ELIGIBILITY_QUERY_CAPTURE = Symbol('rootEligibilityQueryCapture');

export interface CapturedRootEligibilityQuery {
  sql: string;
  replacements?: unknown;
  sourceReplacements?: unknown;
  positionalReplacements?: PositionalReplacements;
  bind?: unknown;
  include?: IncludeOptions[];
}

// Sequelize deep-clones plain option objects before invoking finder hooks.
// Keeping this request-local capture in a class instance preserves its identity.
export class RootEligibilityQueryCapture {
  query?: CapturedRootEligibilityQuery;
}
