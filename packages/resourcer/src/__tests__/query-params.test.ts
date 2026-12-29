import Koa from 'koa';
import supertest from 'supertest';

import { Resourcer } from '../resourcer';
import { parseQuery } from '../utils';

function listQuery(name: string, values: string[], format: 'brackets' | 'indices' | 'repeat' = 'brackets') {
  return values
    .map((value, index) => {
      const key = format === 'brackets' ? `${name}[]` : format === 'indices' ? `${name}[${index}]` : name;
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join('&');
}

describe('query list parameters', () => {
  it.each([20, 21, 1000])('preserves all %i bracketed appends', (length) => {
    const appends = Array.from({ length }, (_, index) => `items.field${index}`);
    expect(parseQuery(listQuery('appends', appends))).toEqual({ appends });
  });

  it.each(['brackets', 'indices', 'repeat'] as const)('preserves %s list syntax past twenty entries', (format) => {
    const appends = Array.from({ length: 25 }, (_, index) => `items.field${index}`);
    expect(parseQuery(listQuery('appends', appends, format))).toEqual({ appends });
  });

  it.each(['fields', 'except', 'sort', 'whitelist', 'blacklist'])('preserves long %s lists', (name) => {
    const values = Array.from({ length: 25 }, (_, index) => `field${index}`);
    expect(parseQuery(listQuery(name, values))).toEqual({ [name]: values });
  });

  it('preserves nested filter lists without changing ordinary filter objects', () => {
    const values = Array.from({ length: 25 }, (_, index) => String(index));
    expect(parseQuery(`${listQuery('filter[id][$in]', values)}&filter[status][$eq]=open`)).toEqual({
      filter: { id: { $in: values }, status: { $eq: 'open' } },
    });
    expect(parseQuery('filter[21]=value&filter[label]=name')).toEqual({ filter: { 21: 'value', label: 'name' } });
  });

  it('preserves the last filter at the existing query parameter limit', () => {
    const query = `${listQuery('appends', Array(999).fill('items'))}&filter[status][$eq]=open`;
    const parsed = parseQuery(query);
    expect(parsed.appends).toHaveLength(999);
    expect(parsed.filter).toEqual({ status: { $eq: 'open' } });
  });

  it('rejects an over-limit query instead of dropping its trailing filter', () => {
    const query = `${listQuery('appends', Array(1000).fill('items'))}&filter[status][$eq]=open`;
    expect(() => parseQuery(query)).toThrow();
  });

  it('rejects an array index beyond the bounded list size', () => {
    expect(() => parseQuery('appends[1000000]=items')).toThrow();
  });

  it('retains JSON filters, JSON search and strict null handling', () => {
    const filter = { id: { $in: Array.from({ length: 25 }, (_, index) => index) } };
    const search = { fields: ['title'], keywords: 'a&b=c' };
    expect(
      parseQuery(
        `filter=${encodeURIComponent(JSON.stringify(filter))}&search=${encodeURIComponent(JSON.stringify(search))}&flag&empty=&sort=-title,createdAt`,
      ),
    ).toEqual({ filter, search, flag: null, empty: '', sort: '-title,createdAt' });
  });
});

describe('query parameters through Koa and Action.mergeParams', () => {
  let agent: ReturnType<typeof supertest.agent>;

  beforeEach(() => {
    const app = new Koa();
    const resourcer = new Resourcer({ prefix: '/api' });
    resourcer.define({
      name: 'test',
      actions: {
        list: {
          appends: ['creator'],
          handler(ctx) {
            ctx.body = ctx.action.params;
          },
        },
      },
    });
    app.use(async (ctx, next) => {
      // Reading Koa's cached query must not replace the raw query used by the resource manager.
      // Koa 的查询缓存不应覆盖资源管理器使用的原始查询。
      void ctx.query;
      await next();
    });
    app.use(resourcer.middleware());
    agent = supertest.agent(app.callback());
  });

  it.each(['/api/test', '/api/test:list', '/resourcer/test:list'])(
    'retains long appends and defaults on %s',
    async (path) => {
      const appends = Array.from({ length: 25 }, (_, index) => `items.field${index}`);
      const response = await agent.get(`${path}?${listQuery('appends', appends)}&filter[status][$eq]=open`);
      expect(response.status).toBe(200);
      expect(response.body.appends).toEqual(['creator', ...appends]);
      expect(response.body.filter).toEqual({ status: { $eq: 'open' } });
    },
  );

  it.each([
    ['parameter count', `${Array(1000).fill('p=x').join('&')}&filter[status][$eq]=open`],
    ['array index', 'appends[1000000]=items'],
  ])('returns HTTP 400 for the %s limit without executing an action', async (_, query) => {
    const response = await agent.get(`/api/test?${query}`);
    expect(response.status).toBe(400);
    expect(response.text).toBe('Invalid query parameters');
    expect(response.body.appends).toBeUndefined();
  });

  it.each(['filter', 'search'])('returns HTTP 400 for malformed JSON %s', async (name) => {
    const response = await agent.get(`/api/test?${name}=%7B`);
    expect(response.status).toBe(400);
    expect(response.text).toBe('Invalid query parameters');
  });
});
