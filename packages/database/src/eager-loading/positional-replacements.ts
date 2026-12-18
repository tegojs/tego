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

  constructor(private readonly dialect: Parameters<typeof injectReplacements>[1]) {}

  normalize<T extends object>(options: T): T {
    const clone = (value: unknown): unknown => {
      if (value instanceof Utils.Literal && typeof value.val === 'string') {
        const names: string[] = [];
        const markers = new Proxy([], {
          get: () => {
            const name = `${this.prefix}${this.names.length}`;
            this.names.push(name);
            names.push(name);
            return name;
          },
        });
        let sql = injectReplacements(value.val, this.dialect, markers);
        for (const name of names) {
          const marker = injectReplacements('?', this.dialect, [name]);
          sql = sql.replace(marker, `:${name} `);
        }
        return new Utils.Literal(sql);
      }
      if (Array.isArray(value)) return value.map(clone);
      if (
        value &&
        typeof value === 'object' &&
        (lodash.isPlainObject(value) || value instanceof Utils.SequelizeMethod)
      ) {
        const copy = Object.create(Object.getPrototypeOf(value));
        for (const key of Reflect.ownKeys(value)) copy[key] = clone(value[key]);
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

  resolve(sql: string, values: unknown): Record<string, unknown> {
    if (!Array.isArray(values)) {
      throw new TypeError('Positional replacements must remain an array during eager loading');
    }
    // New positional expressions introduced after planning cannot safely reuse
    // the original statement's positions. Do not execute them with guessed values.
    injectReplacements(sql, this.dialect, []);
    if (this.resolved) return this.resolved;
    const replacements: Record<string, unknown> = {};
    const ordered: Record<string, unknown> = {};
    let index = 0;
    for (const name of this.names) {
      Object.defineProperty(ordered, name, {
        get: () => {
          const value = values[index++];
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
    this.resolved = replacements;
    return replacements;
  }
}
