import crypto from 'node:crypto';

import lodash from 'lodash';
import { QueryTypes } from 'sequelize';
import { AbstractQuery } from 'sequelize/lib/dialects/abstract/query';

import Database from './database';
import { preparePivotProjection } from './eager-loading/pivot-projection';
import { POSITIONAL_REPLACEMENTS, PositionalReplacements } from './eager-loading/positional-replacements';
import { ROOT_ELIGIBILITY_QUERY_CAPTURE, RootEligibilityQueryCapture } from './eager-loading/root-eligibility-query';
import { IdentifierError } from './errors/identifier-error';

export function md5(value: string) {
  return crypto.createHash('md5').update(value).digest('hex');
}

const MAX_IDENTIFIER_LENGTH = 63;

export function checkIdentifier(value: string) {
  if (value.length > MAX_IDENTIFIER_LENGTH) {
    throw new IdentifierError(`Identifier ${value} is too long`);
  }
}

export function getTableName(collectionName: string, options) {
  return options.underscored ? snakeCase(collectionName) : collectionName;
}

export function snakeCase(name: string) {
  return require('sequelize').Utils.underscore(name);
}

function patchShowConstraintsQuery(queryGenerator, db) {
  queryGenerator.showConstraintsQuery = (tableName, constraintName) => {
    const lines = [
      'SELECT constraint_catalog AS "constraintCatalog",',
      'constraint_schema AS "constraintSchema",',
      'constraint_name AS "constraintName",',
      'table_catalog AS "tableCatalog",',
      'table_schema AS "tableSchema",',
      'table_name AS "tableName",',
      'constraint_type AS "constraintType",',
      'is_deferrable AS "isDeferrable",',
      'initially_deferred AS "initiallyDeferred"',
      'from INFORMATION_SCHEMA.table_constraints',
      `WHERE table_name='${lodash.isPlainObject(tableName) ? tableName.tableName : tableName}'`,
    ];

    if (constraintName) {
      lines.push(`AND constraint_name='${constraintName}'`);
    }

    if (lodash.isPlainObject(tableName) && tableName.schema) {
      lines.push(`AND table_schema='${tableName.schema}'`);
    }

    return lines.join(' ');
  };
}

function patchDescribeTableQuery(queryGenerator) {
  const describeTableQuery = function (tableName, schema) {
    schema = schema || this.options.schema || 'public';

    return (
      'SELECT ' +
      'pk.constraint_type as "Constraint",' +
      'c.column_name as "Field", ' +
      'c.column_default as "Default",' +
      'c.is_nullable as "Null", ' +
      "(CASE WHEN c.udt_name = 'hstore' THEN c.udt_name ELSE c.data_type END) || (CASE WHEN c.character_maximum_length IS NOT NULL THEN '(' || c.character_maximum_length || ')' ELSE '' END) as \"Type\", " +
      '(SELECT array_agg(e.enumlabel) FROM pg_catalog.pg_type t JOIN pg_catalog.pg_enum e ON t.oid=e.enumtypid WHERE t.typname=c.udt_name) AS "special", ' +
      '(SELECT pgd.description FROM pg_catalog.pg_statio_all_tables AS st INNER JOIN pg_catalog.pg_description pgd on (pgd.objoid=st.relid) WHERE c.ordinal_position=pgd.objsubid AND c.table_name=st.relname AND st.schemaname = c.table_schema) AS "Comment" ' +
      'FROM information_schema.columns c ' +
      'LEFT JOIN (SELECT tc.table_schema, tc.table_name, ' +
      'cu.column_name, tc.constraint_type ' +
      'FROM information_schema.TABLE_CONSTRAINTS tc ' +
      'JOIN information_schema.KEY_COLUMN_USAGE  cu ' +
      'ON tc.table_schema=cu.table_schema and tc.table_name=cu.table_name ' +
      'and tc.constraint_name=cu.constraint_name ' +
      "and tc.constraint_type='PRIMARY KEY') pk " +
      'ON pk.table_schema=c.table_schema ' +
      'AND pk.table_name=c.table_name ' +
      'AND pk.column_name=c.column_name ' +
      `WHERE c.table_name = ${this.escape(tableName)} AND c.table_schema = ${this.escape(schema)}`
    );
  };

  queryGenerator.describeTableQuery = describeTableQuery.bind(queryGenerator);
}

export function patchSequelizeQueryInterface(db: Database) {
  const queryInterface = db.sequelize.getQueryInterface();
  const select = queryInterface.select;
  queryInterface.select = async function (model, tableName, options) {
    preparePivotProjection(model, options, this.queryGenerator);
    let positionalReplacements = options?.[POSITIONAL_REPLACEMENTS];
    const queryCapture = options?.[ROOT_ELIGIBILITY_QUERY_CAPTURE];
    if (
      !(positionalReplacements instanceof PositionalReplacements) &&
      queryCapture instanceof RootEligibilityQueryCapture &&
      Array.isArray(options.replacements)
    ) {
      // Finder hooks can introduce the first positional array after tree planning.
      positionalReplacements = new PositionalReplacements(this.sequelize.dialect);
    }
    if (
      !(positionalReplacements instanceof PositionalReplacements) &&
      !(queryCapture instanceof RootEligibilityQueryCapture)
    ) {
      return select.call(this, model, tableName, options);
    }
    // Capture the same post-hook SQL used to select root IDs so later eligibility
    // checks cannot silently revert a finder hook's include policy.
    const queryOptions: any = { ...options, type: QueryTypes.SELECT, model };
    if (positionalReplacements instanceof PositionalReplacements) {
      Object.assign(queryOptions, positionalReplacements.normalize(queryOptions));
    }
    let eligibilitySql: string | undefined;
    if (queryCapture instanceof RootEligibilityQueryCapture) {
      const cloneIncludes = (includes: any[] = []) =>
        includes.map((include) => ({
          ...include,
          ...(include.include ? { include: cloneIncludes(include.include) } : {}),
          ...(include.through ? { through: { ...include.through } } : {}),
        }));
      const eligibilityQueryOptions = {
        ...queryOptions,
        include: cloneIncludes(queryOptions.include || []),
      };
      const primaryKey = queryOptions.model?.primaryKeyAttribute;
      delete eligibilityQueryOptions.limit;
      delete eligibilityQueryOptions.offset;
      const fullEligibilitySql = this.queryGenerator
        .selectQuery(tableName, eligibilityQueryOptions, model)
        .replace(/;\s*$/, '');
      if (primaryKey) {
        const eligibilityAlias = this.queryGenerator.quoteIdentifier('_tego_root_eligibility');
        const primaryKeyAlias = this.queryGenerator.quoteIdentifier(primaryKey);
        eligibilitySql = `SELECT ${eligibilityAlias}.${primaryKeyAlias} FROM (${fullEligibilitySql}) AS ${eligibilityAlias}`;
      } else {
        eligibilitySql = fullEligibilitySql;
      }
    }
    const sql = this.queryGenerator.selectQuery(tableName, queryOptions, model);
    const resolved =
      positionalReplacements instanceof PositionalReplacements
        ? positionalReplacements.resolve(sql, options.replacements)
        : { sql, replacements: queryOptions.replacements };
    if (queryCapture instanceof RootEligibilityQueryCapture) {
      const resolvedEligibility =
        positionalReplacements instanceof PositionalReplacements
          ? positionalReplacements.resolve(eligibilitySql!, queryOptions.replacements)
          : { sql: eligibilitySql!, replacements: queryOptions.replacements };
      const snapshotIncludes = (includes: any[] = []) =>
        includes.map((include) => ({
          association: include.association,
          required: include.required,
          where: include.where,
          through: include.through ? { as: include.through.as, where: include.through.where } : undefined,
          include: snapshotIncludes(include.include || []),
        }));
      queryCapture.query = {
        sql: resolvedEligibility.sql.replace(/;\s*$/, ''),
        replacements: resolvedEligibility.replacements,
        sourceReplacements: queryOptions.replacements,
        positionalReplacements,
        bind: queryOptions.bind,
        include: snapshotIncludes(queryOptions.include || []),
      };
    }
    if (positionalReplacements instanceof PositionalReplacements) queryOptions.replacements = resolved.replacements;
    delete queryOptions[ROOT_ELIGIBILITY_QUERY_CAPTURE];
    // ID selection can omit parameters used only by the response projection.
    // Keep the full values in the capture, but bind only this statement's references.
    if (queryOptions.bind && !Array.isArray(queryOptions.bind)) {
      const usedBinds = new Set<string>();
      AbstractQuery.formatBindParameters(
        resolved.sql,
        queryOptions.bind,
        this.sequelize.dialect.name,
        (match, key, values) => {
          if (values[key] === undefined) return undefined;
          usedBinds.add(key);
          return match;
        },
        { skipUnescape: true, skipValueReplace: true },
      );
      queryOptions.bind = lodash.pick(queryOptions.bind, [...usedBinds]);
    } else if (Array.isArray(queryOptions.bind)) {
      // Name the original slots so omitting $1 cannot renumber a retained $2.
      const statementBinds: Record<string, unknown> = {};
      [resolved.sql] = AbstractQuery.formatBindParameters(
        resolved.sql,
        queryOptions.bind,
        this.sequelize.dialect.name,
        (_match, key, values) => {
          if (values[key] === undefined) return undefined;
          const name = `tego_bind_${key}`;
          statementBinds[name] = values[key];
          return `$${name}`;
        },
        { skipUnescape: true, skipValueReplace: false },
      );
      queryOptions.bind = statementBinds;
    }
    return this.sequelize.query(resolved.sql, queryOptions);
  };

  if (db.inDialect('postgres')) {
    const commitTransaction = queryInterface.commitTransaction;
    queryInterface.commitTransaction = async function (transaction, options) {
      try {
        return await commitTransaction.call(this, transaction, options);
      } catch (error) {
        // Sequelize 6 runs these hooks in finally, even when COMMIT was rejected.
        // A failed commit must not publish successful-write notifications.
        const hooks = (transaction as typeof transaction & { _afterCommitHooks?: unknown[] })._afterCommitHooks;
        if (Array.isArray(hooks)) hooks.length = 0;
        throw error;
      }
    };
    //@ts-ignore
    const queryGenerator = db.sequelize.dialect.queryGenerator;
    patchShowConstraintsQuery(queryGenerator, db);
    patchDescribeTableQuery(queryGenerator);
  }
}

export function percent2float(value: string) {
  if (!value.endsWith('%')) {
    return NaN;
  }
  const val = value.substring(0, value.length - 1);
  if (isNaN(+val)) {
    return NaN;
  }
  const index = value.indexOf('.');
  if (index === -1) {
    return parseFloat(value) / 100;
  }
  const repeat = value.length - index - 2;
  const v = parseInt('1' + '0'.repeat(repeat));
  return (parseFloat(value) * v) / (100 * v);
}
