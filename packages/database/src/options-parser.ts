import lodash from 'lodash';
import qs from 'qs';
import {
  Association,
  FindAttributeOptions,
  Includeable,
  IncludeOptions,
  IncludeThroughOptions,
  Model,
  ModelStatic,
  Op,
  Sequelize,
  WhereOptions,
} from 'sequelize';

import { Collection } from './collection';
import { Database } from './database';
import FilterParser from './filter-parser';
import { Appends, Except, FindOptions } from './repository';

const debug = require('debug')('noco-database');

interface OptionsParserContext {
  collection: Collection;
  targetKey?: string;
}

type IncludeOptionsWithPolicy = IncludeOptions & {
  fromFilter?: boolean;
  filterWhere?: WhereOptions;
  selectionOnly?: boolean;
  /** Preserve caller visibility separately from root-filter predicates. */
  expansionWhere?: WhereOptions;
  options?: object;
};

function cloneIncludeOptions(include: IncludeOptionsWithPolicy): IncludeOptionsWithPolicy {
  return {
    ...include,
    ...(include.attributes
      ? {
          attributes: Array.isArray(include.attributes)
            ? [...include.attributes]
            : {
                ...include.attributes,
                include: include.attributes.include ? [...include.attributes.include] : undefined,
                exclude: include.attributes.exclude ? [...include.attributes.exclude] : undefined,
              },
        }
      : {}),
    ...(include.include ? { include: lodash.castArray(include.include) } : {}),
    ...(include.options ? { options: { ...include.options } } : {}),
    ...(include.through ? { through: { ...include.through } } : {}),
  };
}

function includeAssociationName(include: Includeable): string | undefined {
  if (typeof include === 'string') {
    return include;
  }

  if (!include || typeof include !== 'object') {
    return undefined;
  }

  if ('associationType' in include && 'as' in include) {
    return (include as Association).as;
  }

  const options = include as IncludeOptionsWithPolicy;
  if (typeof options.association === 'string') {
    return options.association;
  }

  return options.association?.as || options.as;
}

function mergeWhereOptions(left: WhereOptions | undefined, right: WhereOptions | undefined): WhereOptions | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return { [Op.and]: [left, right] };
}

function mergeThroughOptions(
  left: IncludeThroughOptions | undefined,
  right: IncludeThroughOptions | undefined,
): IncludeThroughOptions | undefined {
  if (!left) return right;
  if (!right) return left;

  return {
    ...left,
    ...right,
    where: mergeWhereOptions(left.where, right.where),
  };
}

export class OptionsParser {
  options: FindOptions;
  database: Database;
  collection: Collection;
  model: ModelStatic<any>;
  filterParser: FilterParser;
  context: OptionsParserContext;

  constructor(options: FindOptions, context: OptionsParserContext) {
    const { collection } = context;

    this.collection = collection;
    this.model = collection.model;
    this.options = options;
    this.database = collection.context.database;
    this.filterParser = new FilterParser(options?.filter, {
      collection,
      app: {
        ctx: options?.context,
      },
    });
    this.context = context;
  }

  static mergeIncludes(includes: Includeable[] = []): Includeable[] {
    const merged: Includeable[] = [];

    for (const rawInclude of includes) {
      const include: Includeable =
        typeof rawInclude === 'string'
          ? { association: rawInclude }
          : rawInclude && typeof rawInclude === 'object' && 'associationType' in rawInclude && 'as' in rawInclude
            ? { association: rawInclude as Association }
            : rawInclude;
      const associationName = includeAssociationName(include);
      const index = associationName
        ? merged.findIndex((existing) => includeAssociationName(existing) === associationName)
        : -1;

      if (index === -1) {
        merged.push(include);
        continue;
      }

      const current = merged[index] as IncludeOptionsWithPolicy;
      const update = include as IncludeOptionsWithPolicy;
      const isFilterAndExplicitMerge = Boolean(current.fromFilter) !== Boolean(update.fromFilter);
      const filterWhere = mergeWhereOptions(
        current.fromFilter ? (current.filterWhere ?? current.where) : current.filterWhere,
        update.fromFilter ? (update.filterWhere ?? update.where) : update.filterWhere,
      );
      const where = isFilterAndExplicitMerge
        ? current.fromFilter
          ? update.where
          : current.where
        : current.fromFilter && update.fromFilter
          ? undefined
          : mergeWhereOptions(current.where, update.where);
      const through = mergeThroughOptions(current.through, update.through);
      const required =
        current.required === true || update.required === true ? true : (update.required ?? current.required);
      const currentIncludes = current.include ? lodash.castArray(current.include) : [];
      const updateIncludes = update.include ? lodash.castArray(update.include) : [];
      const nestedIncludes = currentIncludes.length > 0 || updateIncludes.length > 0;

      const next: IncludeOptionsWithPolicy = {
        ...current,
        ...update,
        attributes: update.attributes ?? current.attributes,
        where,
        ...(filterWhere ? { filterWhere } : {}),
        through,
        ...(nestedIncludes ? { include: OptionsParser.mergeIncludes([...currentIncludes, ...updateIncludes]) } : {}),
        ...(current.selectionOnly || update.selectionOnly ? { selectionOnly: true } : {}),
      };

      if (current.fromFilter && update.fromFilter) {
        next.fromFilter = true;
      } else {
        delete next.fromFilter;
      }

      if (required === undefined) {
        delete next.required;
      } else {
        next.required = required;
      }

      merged[index] = next;
    }

    return merged;
  }

  static toRootQueryIncludes(includes: Includeable | Includeable[] = []): Includeable[] {
    return lodash.castArray(includes).map((include) => {
      if (typeof include === 'string') {
        return { association: include };
      }

      if (!include || typeof include !== 'object' || 'all' in include) {
        return include;
      }

      if ('associationType' in include && 'as' in include) {
        return { association: include as Association };
      }

      const { filterWhere, fromFilter, selectionOnly, ...options } = include as IncludeOptionsWithPolicy;
      const where = mergeWhereOptions(options.where, filterWhere);
      const hasFilterPredicate = fromFilter || filterWhere !== undefined;

      return {
        ...options,
        // Filter-derived predicates select roots; only the explicit where scopes expansion.
        ...(hasFilterPredicate
          ? {
              filterWhere: fromFilter ? where : filterWhere,
              expansionWhere: fromFilter ? undefined : options.where,
            }
          : {}),
        ...(where === undefined ? {} : { where }),
        ...(options.include ? { include: OptionsParser.toRootQueryIncludes(options.include) } : {}),
      };
    });
  }

  static normalizeAssociationIncludes(includes: Includeable | Includeable[], model: ModelStatic<any>): Includeable[] {
    return lodash.castArray(includes).map((include) => {
      if (typeof include === 'string') {
        return include;
      }

      if (!include || typeof include !== 'object' || 'all' in include) {
        return include;
      }

      if ('associationType' in include && 'as' in include) {
        return include;
      }

      const options = include as IncludeOptionsWithPolicy;
      const association =
        (typeof options.association === 'string' ? model.associations[options.association] : options.association) ||
        (options.as ? model.associations[options.as] : undefined);
      const normalizeModelAlias = !options.association && Boolean(options.model && options.as && association);
      const matchesTarget = !options.model || !association || options.model === association.target;
      const normalized = cloneIncludeOptions(options);

      if (association && matchesTarget && normalizeModelAlias) {
        normalized.association = association;
        delete normalized.model;
        delete normalized.as;
      }

      const nestedModel = association?.target || options.model;
      if (normalized.include && nestedModel) {
        normalized.include = OptionsParser.normalizeAssociationIncludes(
          normalized.include,
          nestedModel as ModelStatic<any>,
        );
      }

      return normalized;
    });
  }

  static appendInheritInspectAttribute(include, collection): any {
    // if include already has __tableName, __schemaName, skip
    if (include.find((item) => item?.[1] === '__tableName')) {
      return;
    }

    include.push([
      Sequelize.literal(`(select relname from pg_class where pg_class.oid = "${collection.name}".tableoid)`),
      '__tableName',
    ]);

    include.push([
      Sequelize.literal(`
        (SELECT n.nspname
        FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.oid = "${collection.name}".tableoid)
      `),
      '__schemaName',
    ]);
  }

  isAssociation(key: string) {
    return this.model.associations[key] !== undefined;
  }

  isAssociationPath(path: string) {
    return this.isAssociation(path.split('.')[0]);
  }

  filterByTkToWhereOption() {
    const filterByTkOption = this.options?.filterByTk;

    if (!filterByTkOption) {
      return {};
    }

    // multi filter target key
    if (lodash.isPlainObject(this.options.filterByTk)) {
      const where = {};
      for (const [key, value] of Object.entries(filterByTkOption)) {
        where[key] = value;
      }

      return where;
    }

    // single filter target key
    const filterTargetKey = this.context.targetKey || this.collection.filterTargetKey;

    if (Array.isArray(filterTargetKey)) {
      throw new Error('multi filter target key value must be object');
    }

    return {
      [filterTargetKey]: filterByTkOption,
    };
  }

  toSequelizeParams() {
    const queryParams = this.filterParser.toSequelizeParams();

    if (this.options?.filterByTk) {
      const filterByTkWhere = this.filterByTkToWhereOption();
      queryParams.where = {
        [Op.and]: [queryParams.where, filterByTkWhere],
      };
    }

    if (queryParams.include || this.options?.include) {
      queryParams.include = OptionsParser.mergeIncludes([
        ...(queryParams.include || []),
        ...(this.options?.include
          ? OptionsParser.normalizeAssociationIncludes(lodash.castArray(this.options.include), this.model)
          : []),
      ]);
    }

    return this.parseSort(this.parseFields(queryParams));
  }

  /**
   * parser sort options
   * @param filterParams
   * @protected
   */
  protected parseSort(filterParams) {
    let sort = this.options?.sort || [];

    if (typeof sort === 'string') {
      sort = sort.split(',');
    }

    const orderParams = [];

    for (const sortKey of sort) {
      let direction = sortKey.startsWith('-') ? 'DESC' : 'ASC';
      const sortField: Array<any> = sortKey.startsWith('-') ? sortKey.replace('-', '').split('.') : sortKey.split('.');

      if (this.database.inDialect('postgres', 'sqlite')) {
        direction = `${direction} NULLS LAST`;
      }

      let valid = true;
      // handle sort by association
      if (sortField.length > 1) {
        let associationModel = this.model;
        for (let i = 0; i < sortField.length - 1; i++) {
          const associationKey = sortField[i];
          const associationEntity = associationModel.associations[associationKey];
          if (!associationEntity) {
            valid = false;
            break;
          }
          if (!['BelongsTo', 'HasOne'].includes(associationEntity.associationType)) {
            continue;
          }
          const model = associationEntity.target;
          sortField[i] = {
            model,
            as: associationKey,
          };
          associationModel = model;
        }
      } else {
        const rawField = this.model.rawAttributes[sortField[0]];
        sortField[0] = rawField?.field || sortField[0];
      }

      if (!valid) {
        continue;
      }
      sortField.push(direction);

      // mysql null值排到最后, TODO: 多对一和一对一的环境仅考虑一层
      if (this.database.isMySQLCompatibleDialect()) {
        const fieldName = sortField[0];
        if (typeof fieldName === 'string') {
          if (this.model.rawAttributes[fieldName]) {
            orderParams.push([
              Sequelize.fn('ISNULL', Sequelize.col(`${this.model.name}.${this.model.rawAttributes[fieldName].field}`)),
              'ASC',
            ]);
          }
        } else {
          const secondField = sortField[1];
          const secondRawField = fieldName.model.rawAttributes[secondField].field || secondField;
          orderParams.push([Sequelize.fn('ISNULL', Sequelize.col(`${fieldName.as}.${secondRawField}`)), 'ASC']);
        }
      }
      orderParams.push(sortField);
    }

    if (orderParams.length > 0) {
      return {
        order: orderParams,
        ...filterParams,
      };
    }

    return filterParams;
  }

  protected parseFields(filterParams: any) {
    const appends = this.options?.appends || [];
    const except = [];

    if (this.options?.attributes) {
      return {
        attributes: this.options.attributes,
      };
    }

    let attributes: FindAttributeOptions = {
      include: [],
      exclude: [],
    }; // out put all fields by default

    if (this.collection.isParent()) {
      OptionsParser.appendInheritInspectAttribute(attributes.include, this.collection);
    }

    if (this.options?.fields) {
      attributes = [];

      if (this.collection.isParent()) {
        OptionsParser.appendInheritInspectAttribute(attributes, this.collection);
      }

      // 将fields拆分为 attributes 和 appends
      for (const field of this.options.fields) {
        if (this.isAssociationPath(field)) {
          // field is association field
          appends.push(field);
        } else {
          // field is model attribute, change attributes to array type
          attributes.push(field);
        }
      }
    }

    if (this.options?.except) {
      for (const exceptKey of this.options.except) {
        if (this.isAssociationPath(exceptKey)) {
          // except association field
          except.push(exceptKey);
        } else {
          // if attributes is array form, ignore except
          if (Array.isArray(attributes)) continue;
          attributes.exclude.push(exceptKey);
        }
      }
    }

    return {
      attributes,
      ...this.parseExcept(except, this.parseAppends(appends, filterParams)),
    };
  }

  protected parseExcept(except: Except, filterParams: any) {
    if (!except) return filterParams;
    const setExcept = (queryParams: any, except: string) => {
      // split exceptKey to path form
      // posts.comments.content => ['posts', 'comments', 'content']
      // then set except on include attributes
      const exceptPath = except.split('.');
      const association = exceptPath[0];
      const lastLevel = exceptPath.length <= 2;

      const includes = queryParams['include'] || [];
      const existIncludeIndex = includes.findIndex((include) => includeAssociationName(include) === association);

      if (existIncludeIndex === -1) {
        // if include not exists, ignore this except
        return;
      }

      const include = includes[existIncludeIndex];

      if (lastLevel) {
        // if it not have exclude form
        if (Array.isArray(include['attributes'])) {
          return;
        }

        if (!include['attributes']) {
          include['attributes'] = { include: [], exclude: [] };
        } else if (!include['attributes']['exclude']) {
          include['attributes']['exclude'] = [];
        }

        include['attributes']['exclude'].push(exceptPath[1]);
      } else {
        setExcept(include, exceptPath.filter((_, index) => index !== 0).join('.'));
      }
    };

    for (const exceptKey of except) {
      setExcept(filterParams, exceptKey);
    }

    return filterParams;
  }

  protected parseAppendWithOptions(append: string) {
    const parts = append.split('(');
    const obj: { name: string; options?: object; raw?: string } = {
      name: parts[0],
    };

    if (parts.length > 1) {
      const optionsStr = parts[1].replace(')', '');
      obj.options = qs.parse(optionsStr);
      obj.raw = `(${optionsStr})`;
    }

    return obj;
  }

  protected parseAppends(appends: Appends, filterParams: any) {
    if (!appends) return filterParams;

    // sort appends by path length
    appends = lodash.sortBy(appends, (append) => append.split('.').length);

    /**
     * set include params
     * @param model
     * @param queryParams
     * @param append
     */
    const setInclude = (model: ModelStatic<any>, queryParams: any, append: string) => {
      const appendWithOptions = this.parseAppendWithOptions(append);

      append = appendWithOptions.name;

      const appendFields = append.split('.');
      const appendAssociation = appendFields[0];

      const associations = model.associations;

      // if append length less or equal 2
      // example:
      //  appends: ['posts']
      //  appends: ['posts.title']
      //  All of these can be seen as last level
      let lastLevel = false;

      if (appendFields.length === 1) {
        lastLevel = true;
      }

      if (appendFields.length === 2) {
        const association = associations[appendFields[0]];
        if (!association) {
          throw new Error(`association ${appendFields[0]} in ${model.name} not found`);
        }

        const associationModel = associations[appendFields[0]].target;
        if (associationModel.rawAttributes[appendFields[1]]) {
          lastLevel = true;
        }
      }

      // find association index
      if (queryParams['include'] === undefined) {
        queryParams['include'] = [];
      }

      let existIncludeIndex = queryParams['include'].findIndex(
        (include) => includeAssociationName(include) === appendAssociation,
      );

      // if include from filter, remove fromFilter attribute
      if (existIncludeIndex !== -1) {
        const existingInclude = cloneIncludeOptions(
          queryParams['include'][existIncludeIndex] as IncludeOptionsWithPolicy,
        );
        queryParams['include'][existIncludeIndex] = existingInclude;
        if (lastLevel && appendWithOptions.options) {
          existingInclude.options = { ...appendWithOptions.options, ...existingInclude.options };
        }
        if (existingInclude.fromFilter && existingInclude.where) {
          existingInclude.filterWhere = mergeWhereOptions(existingInclude.filterWhere, existingInclude.where);
          delete existingInclude.where;
        }
        delete existingInclude['fromFilter'];
        if (existingInclude.selectionOnly) {
          delete existingInclude.attributes;
        }
        delete existingInclude['selectionOnly'];

        // set include attributes to all attributes
        if (
          Array.isArray(queryParams['include'][existIncludeIndex]['attributes']) &&
          queryParams['include'][existIncludeIndex]['attributes'].length === 0
        ) {
          queryParams['include'][existIncludeIndex]['attributes'] = {
            include: [],
          };
        }
      }

      if (
        lastLevel &&
        existIncludeIndex !== -1 &&
        lodash.get(queryParams, ['include', existIncludeIndex, 'attributes', 'include'])?.length === 0
      ) {
        // if append is last level and association exists, ignore it
        return;
      }

      // if association not exist, create it
      if (existIncludeIndex === -1) {
        // association not exists
        queryParams['include'].push({
          association: appendAssociation,
          options: appendWithOptions.options || {},
        });

        existIncludeIndex = queryParams['include'].length - 1;
      }

      // end appends
      // without nests association
      if (lastLevel) {
        // get exist association attributes
        let attributes = queryParams['include'][existIncludeIndex]['attributes'] || {
          include: [], // all fields are output by default
        };

        // if need set attribute
        if (appendFields.length === 2) {
          if (!Array.isArray(attributes)) {
            attributes = [];
          }

          const attributeName = appendFields[1];

          // push field to it
          attributes.push(attributeName);
        } else {
          // if attributes is empty array, change it to object
          if (Array.isArray(attributes) && attributes.length === 0) {
            attributes = {
              include: [],
            };
          }
        }

        // set new attributes
        queryParams['include'][existIncludeIndex] = {
          ...queryParams['include'][existIncludeIndex],
          attributes,
        };
      } else {
        const existInclude = queryParams['include'][existIncludeIndex];
        if (existInclude.attributes && Array.isArray(existInclude.attributes) && existInclude.attributes.length === 0) {
          existInclude.attributes = {
            include: [],
          };
        }

        let nextAppend = appendFields.filter((_, index) => index !== 0).join('.');
        if (appendWithOptions.raw) {
          nextAppend += appendWithOptions.raw;
        }

        const includeAssociation = queryParams['include'][existIncludeIndex].association;
        const association =
          typeof includeAssociation === 'string' ? model.associations[includeAssociation] : includeAssociation;
        setInclude(association.target, queryParams['include'][existIncludeIndex], nextAppend);
      }
    };

    // handle every appends
    for (const append of appends) {
      setInclude(this.model, filterParams, append);
    }

    debug('filter params: %o', filterParams);
    return filterParams;
  }
}
