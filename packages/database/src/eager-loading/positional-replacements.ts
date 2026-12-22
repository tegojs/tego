import { randomUUID } from 'node:crypto';

import lodash from 'lodash';
import { Utils } from 'sequelize';
import { injectReplacements } from 'sequelize/lib/utils/sql';

export const POSITIONAL_REPLACEMENTS = Symbol('eagerLoadingPositionalReplacements');

// Positional parameters belong to a statement, not to an individual predicate.
// Give each placeholder a stable name before splitting that statement into reloads.
export class PositionalReplacements {
  private readonly names: string[] = [];
  private readonly replacementSlots = new Map<string, number>();
  private readonly predicateNames = new Map<string, { sql: string; names: string }>();
  private readonly prefix = `tego_${randomUUID().replace(/-/g, '')}_`;
  private resolved?: Record<string, unknown>;

  constructor(private readonly dialect: Parameters<typeof injectReplacements>[1]) {}

  private normalizeSql(sql: string, names: string[]): string {
    const markersByIndex = new Map<string, string>();
    const markers = new Proxy([], {
      get: (target, property, receiver) => {
        if (typeof property !== 'string' || !/^\d+$/.test(property)) {
          return Reflect.get(target, property, receiver);
        }
        const existing = markersByIndex.get(property);
        if (existing) return existing;
        const name = `${this.prefix}${this.names.length + names.length}`;
        names.push(name);
        markersByIndex.set(property, name);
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

  normalize<T extends object>(options: T, replay = false): T {
    const active = new WeakMap<object, unknown>();
    const replayedNames = new Set<string>();
    const replayIndices = new Map<string, number>();
    const clone = (value: unknown, path: string[]): unknown => {
      if (value && typeof value === 'object') {
        if (active.has(value)) return active.get(value);

        if (Array.isArray(value)) {
          const copy: unknown[] = [];
          active.set(value, copy);
          value.forEach((item, index) => (copy[index] = clone(item, [...path, String(index)])));
          active.delete(value);
          return copy;
        }
      }

      if (value instanceof Utils.Literal && typeof value.val === 'string') {
        const names: string[] = [];
        const sql = this.normalizeSql(value.val, names);
        const key = JSON.stringify(path);
        let original = this.predicateNames.get(key);
        if (
          replay &&
          (original?.sql !== value.val || original.names.split(',').some((name) => replayedNames.has(name)))
        ) {
          original = undefined;
        }
        if (replay && !original) {
          const candidates = [...this.predicateNames.values()].filter(
            (predicate) =>
              predicate.sql === value.val && !predicate.names.split(',').some((name) => replayedNames.has(name)),
          );
          const index = replayIndices.get(value.val) || 0;
          original = candidates[index];
          if (original) replayIndices.set(value.val, index + 1);
        }
        if (replay && original?.sql === value.val) {
          // A re-run finder hook can create a fresh Literal at the same query
          // position. Keep its original slots, but resolve its effective values
          // independently from the captured eligibility statement.
          names.forEach((name, index) => {
            const originalName = original.names.split(',')[index];
            const slot = this.replacementSlots.get(originalName);
            if (slot !== undefined) this.replacementSlots.set(name, slot);
            if (originalName) replayedNames.add(originalName);
          });
        } else if (!replay && names.length) {
          this.predicateNames.set(key, { sql: value.val, names: names.join(',') });
        }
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
        for (const key of Reflect.ownKeys(value)) copy[key] = clone(value[key], [...path, String(key)]);
        active.delete(value);
        return copy;
      }
      // Keep models, associations, transactions and caller context opaque.
      return value;
    };

    const result = { ...options };
    for (const key of ['where', 'include', 'attributes', 'order', 'group', 'having']) {
      if (key in result) result[key] = clone(result[key], [key]);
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
    const initialStatement = this.resolved === undefined;
    let statementIndex = 0;
    let localReplacementIndex = 0;
    for (const name of [...this.names, ...statementNames]) {
      Object.defineProperty(ordered, name, {
        get: () => {
          const positionalIndex = statementIndex++;
          if (this.resolved && Object.prototype.hasOwnProperty.call(this.resolved, name)) {
            return this.resolved[name];
          }
          let value: unknown;
          if (plannedNames.has(name)) {
            const replacementIndex = this.replacementSlots.get(name);
            if (initialStatement) {
              this.replacementSlots.set(name, positionalIndex);
              value = values[positionalIndex];
            } else if (replacementIndex !== undefined) {
              value = values[replacementIndex];
            } else {
              value = values[localReplacementIndex++];
            }
          } else {
            value = values[initialStatement ? positionalIndex : localReplacementIndex++];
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
    if (initialStatement) {
      // Optional expansion predicates may not appear in the first SQL statement.
      // Reserve their original slots after every placeholder that did appear,
      // including predicates introduced by finder hooks.
      let nextSlot = statementIndex;
      for (const name of this.names) {
        if (!this.replacementSlots.has(name)) this.replacementSlots.set(name, nextSlot++);
      }
    }
    this.resolved = lodash.pick(replacements, this.names);
    return { sql, replacements };
  }
}
