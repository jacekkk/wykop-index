const warsaw = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Warsaw' });
export const warsawDay = date => warsaw.format(date);
export const dayMs = 86_400_000;

export function validDate(value) {
  if (typeof value !== 'string' || !/^20\d\d-\d\d-\d\d$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

// Logical fields only. The schema is local, never fetched with console credentials.
const snapshot = {
  date: 'date', index: 'number', posts: 'number', users: 'number', followers: 'number',
  postLeaders: 'handles', commentLeaders: 'handles', combinedLeaders: 'handles', tripleCrowns: 'handles',
  topics: 'assets', summary: 'text', commentary: 'text',
};
export const schema = {
  sentiment: {
    daily: snapshot,
    readings: snapshot,
    quotes: { date: 'date', user: 'handle', mood: 'mood', quote: 'text' },
    videos: { date: 'date', title: 'text', analysis: 'text', publishedAt: 'timestamp' },
  },
  earnings: {
    reports: {
      date: 'date', symbol: 'ticker', epsActual: 'number', epsEstimated: 'number',
      revenueActual: 'number', revenueEstimate: 'number', surprise: 'number', gaapEps: 'boolean',
    },
  },
};

export const leaderColumns = {
  postLeaders: 'mostEntriesLast24h',
  commentLeaders: 'mostCommentsLast24h',
  combinedLeaders: 'mostCombinedLast24h',
};

const sources = {
  date: [], index: ['sentiment'], posts: ['entriesLast24h'], users: ['uniqueUsersLast24h'], followers: ['followers'],
  ...Object.fromEntries(Object.entries(leaderColumns).map(([key, column]) => [key, [column]])),
  tripleCrowns: Object.values(leaderColumns), topics: ['mostDiscussed'], summary: ['summary'],
  commentary: ['summary', 'mostDiscussed', 'tomekAnalysis'],
};

export function columnsFor(args) {
  if (args.table === 'earnings') return ['earnings', 'posted'];
  if (args.table !== 'sentiment') throw new Error('Unknown archive table');
  if (args.view === 'quotes') return ['topQuotes'];
  if (args.view === 'videos') return ['tomekAnalysis'];
  const allRankings = args.operation === 'frequency' && !args.field && args.username;
  const keys = [...(args.fields ?? []), allRankings ? 'tripleCrowns' : args.field, args.otherField, args.sortBy,
    ...args.filters.map(f => f.field)].filter(Boolean);
  return keys.flatMap(key => {
    if (!Object.hasOwn(sources, key)) throw new Error('Invalid archive column');
    return sources[key];
  });
}

const tables = Object.keys(schema);
const operations = ['count', 'distinctDays', 'stats', 'average', 'min', 'max', 'trend', 'correlation',
  'streak', 'compare', 'frequency', 'shareChange'];
const operators = ['eq', 'lt', 'lte', 'gt', 'gte', 'contains'];
const str = description => ({ type: 'STRING', description });
const choice = values => ({ type: 'STRING', enum: values });
const question = { type: 'INTEGER', description: 'Question number from the input' };
const common = {
  question, table: choice(tables), view: choice(Object.values(schema).flatMap(Object.keys)),
  from: str('Inclusive start YYYY-MM-DD'), to: str('Inclusive end YYYY-MM-DD'),
  filters: {
    type: 'ARRAY', description: 'Up to 3 AND conditions. Use contains for text or list membership.',
    items: { type: 'OBJECT', properties: {
      field: str('Public field in the chosen view'), op: choice(operators), value: str('Single literal, including numbers as strings'),
    }, required: ['field', 'op', 'value'] },
  },
};
const declaration = (name, description, properties, required) => ({
  name, description, parameters: { type: 'OBJECT', properties, required },
});
export const functionDeclarations = [
  declaration('describeDatabase', 'List the public tables, views and field types. Optional table.', {
    question, table: choice(tables),
  }, ['question']),
  declaration('queryDatabase', 'Filter, sort and project public records. Defaults to newest first.', {
    ...common, fields: { type: 'ARRAY', items: str('One public field'), description: '1 to 7 distinct fields' },
    sortBy: str('A scalar date, numeric or categorical field'), order: choice(['asc', 'desc']),
    limit: { type: 'INTEGER', description: 'Maximum records, 1 to 15' },
  }, ['question', 'table', 'fields']),
  declaration('aggregateDatabase', 'Compute statistics over all matching records before limiting output.', {
    ...common, operation: choice(operations), field: str('Measure or list field'),
    otherField: str('Second numeric field for correlation'), groupBy: str('month, weekday, symbol, user or mood'),
    compareFrom: str('Second period start YYYY-MM-DD'), compareTo: str('Second period end YYYY-MM-DD'),
    username: str('Optional single leader for frequency or shareChange'),
  }, ['question', 'table', 'operation']),
];

const plain = obj => obj && typeof obj === 'object' && Object.getPrototypeOf(obj) === Object.prototype;
const only = (obj, keys) => plain(obj) && Object.keys(obj).every(k => keys.includes(k));
const handlePattern = /^@?[A-Za-z0-9_-]{1,40}$/;
const numberPattern = /^-?\d+(?:\.\d+)?$/;
const typeOf = (fields, key) => typeof key === 'string' && Object.hasOwn(fields, key) ? fields[key] : null;

function validFilter(f, fields) {
  if (!only(f, ['field', 'op', 'value']) || !operators.includes(f.op)) return false;
  const type = typeOf(fields, f.field);
  const value = f.value;
  if (type === 'number') {
    if (f.op === 'contains' || !(typeof value === 'number' ||
        (typeof value === 'string' && value.length <= 24 && numberPattern.test(value)))) return false;
    const n = Number(value);
    return Number.isFinite(n) && (f.field !== 'index' || (n >= 0 && n <= 100));
  }
  if (typeof value !== 'string' || value.length > 60 || !value.trim()) return false;
  if (type === 'date') return f.op !== 'contains' && validDate(value);
  if (type === 'handles') return f.op === 'contains' && handlePattern.test(value);
  if (type === 'text' || type === 'assets') {
    return f.op === 'contains' && /^[\p{L}\p{N}][\p{L}\p{N} &.'-]*$/u.test(value);
  }
  if (f.op !== 'eq') return false;
  if (type === 'handle') return handlePattern.test(value);
  if (type === 'ticker') return /^[A-Za-z][A-Za-z0-9.-]{0,9}$/.test(value);
  if (type === 'mood') return ['bullish', 'bearish', 'neutral', 'unknown'].includes(value);
  if (type === 'boolean') return ['true', 'false'].includes(value);
  return false;
}

function validAggregate(a, fields) {
  const { operation: op, field, otherField, groupBy } = a;
  if (!operations.includes(op)) return false;
  const type = typeOf(fields, field);
  if ('groupBy' in a && (!['count', 'distinctDays', 'stats', 'average', 'min', 'max'].includes(op) ||
      !(['month', 'weekday'].includes(groupBy) || ['ticker', 'handle', 'mood'].includes(typeOf(fields, groupBy))))) return false;
  if ('username' in a) {
    if (typeof a.username !== 'string' || !handlePattern.test(a.username)) return false;
    if (op === 'frequency' && !('field' in a)) return a.view === 'daily' && !('otherField' in a);
    if (!['frequency', 'shareChange'].includes(op) || type !== 'handles') return false;
  }
  if ('otherField' in a && op !== 'correlation') return false;
  if (op === 'count' || op === 'distinctDays') return !('field' in a);
  if (op === 'streak') return a.view === 'daily' && a.filters.length > 0 && !('field' in a);
  if (op === 'frequency') return a.view === 'daily' && (type === 'handles' || type === 'assets');
  if (op === 'shareChange') return type === 'handles' && a.view === 'daily' && !a.filters.length;
  if (op === 'correlation' && (field === otherField || typeOf(fields, otherField) !== 'number')) return false;
  return type === 'number';
}

export function validateCall(call, today, count) {
  const spec = functionDeclarations.find(d => d.name === call?.name);
  const input = call?.args;
  if (!spec || !only(input, Object.keys(spec.parameters.properties)) ||
      spec.parameters.required.some(k => !Object.hasOwn(input, k)) ||
      !Number.isInteger(input.question) || input.question < 0 || input.question >= count) return null;
  if ('table' in input && !tables.includes(input.table)) return null;
  if (call.name === 'describeDatabase') return { ...input };

  const a = { view: input.table === 'sentiment' ? 'daily' : 'reports', filters: [], ...input };
  const fields = typeOf(schema[a.table], a.view);
  if (!fields || !Array.isArray(a.filters) || a.filters.length > 3 ||
      !a.filters.every(f => validFilter(f, fields))) return null;

  const paired = a.operation === 'shareChange' || a.operation === 'compare';
  const ago = n => new Date(Date.parse(today) - n * dayMs).toISOString().slice(0, 10);
  if (!['from', 'to', 'compareFrom', 'compareTo'].some(k => k in a)) {
    if (paired) Object.assign(a, { from: ago(60), to: ago(31), compareFrom: ago(30), compareTo: ago(1) });
    else Object.assign(a, { from: ago(365), to: today });
  }
  if (!validDate(a.from) || !validDate(a.to) || a.from > a.to || a.to > today) return null;
  if (paired) {
    if (!validDate(a.compareFrom) || !validDate(a.compareTo) || a.compareFrom > a.compareTo ||
        a.compareTo > today || a.to >= a.compareFrom) return null;
  } else if ('compareFrom' in a || 'compareTo' in a) return null;
  if (Date.parse(a.compareTo ?? a.to) - Date.parse(a.from) >= 366 * dayMs) return null;
  if (call.name === 'aggregateDatabase') return validAggregate(a, fields) ? a : null;
  if (!Array.isArray(a.fields) || a.fields.length < 1 || a.fields.length > 7 ||
      new Set(a.fields).size !== a.fields.length || a.fields.some(key => !typeOf(fields, key))) return null;
  const query = { sortBy: 'date', order: 'desc', limit: 8, ...a };
  if (!['date', 'number', 'ticker', 'handle', 'mood', 'timestamp'].includes(typeOf(fields, query.sortBy)) ||
      !['asc', 'desc'].includes(query.order) || !Number.isInteger(query.limit) || query.limit < 1 || query.limit > 15) return null;
  return query;
}
