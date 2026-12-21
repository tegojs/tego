import { randomUUID } from 'node:crypto';

import lodash from 'lodash';
import { Utils } from 'sequelize';
import { injectReplacements } from 'sequelize/lib/utils/sql';

export const POSITIONAL_REPLACEMENTS = Symbol('eagerLoadingPositionalReplacements');

// Positional parameters belong to a statement, not to an individual predicate.
// Give each placeholder a stable name before splitting that statement into reloads.
export class PositionalReplacements {
  private readonly names: string[] = [];
  private readonly prefix = `tego_${randomUUID().replace(/-/g, '')}_`;
  private resolved?: Record<string, unknown>;
  private nextReplacementIndex = 0;

  constructor(private readonly dialect: Parameters<typeof injectReplacements>[1]) {}

  private normalizeSql(sql: string, names: string[]): string {
    const markers = new Proxy([], {
      get: () => {
        const name = `${this.prefix}${this.names.length + names.length}`;
        names.push(name);
        return name;
      },
    });
    let normalized = injectReplacements(sql, this.dialect, markers);
    for (const name of names) {
      const marker = injectReplacements('?', this.dialect, [name]);
      normalized = normalized.replace(marker, `:${name} `);
    }
    return normalized;
  }

  normalize<T extends object>(options: T): T {
    const active = new WeakMap<object, unknown>();
    const clone = (value: unknown): unknown => {
      if (value && typeof value === 'object') {
        if (active.has(value)) return active.get(value);

        if (Array.isArray(value)) {
          const copy: unknown[] = [];
          active.set(value, copy);
          value.forEach((item, index) => (copy[index] = clone(item)));
          active.delete(value);
          return copy;
        }
      }

      if (value instanceof Utils.Literal && typeof value.val === 'string') {
        const names: string[] = [];
        const sql = this.normalizeSql(value.val, names);
        this.names.push(...names);
        const copy = new Utils.Literal(sql);
        return copy;
      }
      if (
        value &&
        typeof value === 'object' &&
        (lodash.isPlainObject(value) || value instanceof Utils.SequelizeMethod)
      ) {
        const copy = Object.create(Object.getPrototypeOf(value));
        active.set(value, copy);
        for (const key of Reflect.ownKeys(value)) copy[key] = clone(value[key]);
        active.delete(value);
        return copy;
      }
      // Keep models, associations, transactions and caller context opaque.
      return value;
    };

    const result = { ...options };
    for (const key of ['where', 'include', 'attributes', 'order', 'group', 'having']) {
      if (key in result) result[key] = clone(result[key]);
    }
    return result;
  }

  resolve(sql: string, values: unknown): { sql: string; replacements: Record<string, unknown> } {
    if (!Array.isArray(values)) {
      throw new TypeError('Positional replacements must remain an array during eager loading');
    }
    // Hooks can add raw placeholders after planning. Include them in this
    // statement's SQL order without changing already resolved policy parameters.
    const statementNames: string[] = [];
    sql = this.normalizeSql(sql, statementNames);
    const replacements: Record<string, unknown> = { ...this.resolved };
    const ordered: Record<string, unknown> = {};
    const plannedNames = new Set(this.names);
    let statementIndex = 0;
    for (const name of [...this.names, ...statementNames]) {
      Object.defineProperty(ordered, name, {
        get: () => {
          const positionalIndex = statementIndex++;
          if (this.resolved && Object.prototype.hasOwnProperty.call(this.resolved, name)) {
            return this.resolved[name];
          }
          let value: unknown;
          if (plannedNames.has(name)) {
            const replacementIndex = Math.max(this.nextReplacementIndex, positionalIndex);
            this.nextReplacementIndex = replacementIndex + 1;
            value = values[replacementIndex];
          } else {
            value = values[positionalIndex];
          }
          if (Object.prototype.hasOwnProperty.call(replacements, name) && !lodash.isEqual(replacements[name], value)) {
            throw new Error('Repeated positional replacements must have equal values; use named replacements instead');
          }
          replacements[name] = value;
          return value;
        },
      });
    }
    // Resolve in SQL order, which can differ from the input object's traversal order.
    injectReplacements(sql, this.dialect, ordered);
    // A statement-local raw placeholder also occupies a caller replacement slot,
    // even when it was introduced after the include plan was normalized.
    this.nextReplacementIndex = Math.max(this.nextReplacementIndex, statementIndex);
    this.resolved = lodash.pick(replacements, this.names);
    return { sql, replacements };
  }
}
