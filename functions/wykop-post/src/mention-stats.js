import { schema } from './archive-schema.js';
import { aggregate } from './archive-metrics.js';
import { excerpt, fold, handle, recordsFor } from './archive-text.js';

const aliases = [
  ['nvidia', 'nvda'], ['microsoft', 'msft', 'okniorz'], ['micron', 'mu'],
  ['xtb', 'szczur'], ['orlen', 'olejorz'], ['bitcoin', 'btc'],
];
const normalize = text => fold(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function matches(actual, type, { op, value }) {
  if (type === 'handles') return actual.includes(handle(value));
  if (type === 'handle') return actual === handle(value);
  if (type === 'assets') {
    const key = normalize(value);
    const terms = aliases.find(group => group.includes(key)) ?? [key];
    return actual.some(asset => terms.some(term => ` ${normalize(asset)} `.includes(` ${term} `)));
  }
  if (op === 'contains') return fold(actual).includes(fold(value.trim()));
  if (type === 'ticker') return actual === value.toUpperCase();
  if (type === 'boolean') return String(actual) === value;
  const target = type === 'number' ? Number(value) : value;
  switch (op) {
    case 'eq': return actual === target;
    case 'lt': return actual < target;
    case 'lte': return actual <= target;
    case 'gt': return actual > target;
    case 'gte': return actual >= target;
    default: return false;
  }
}

function query(rows, { fields, order, sortBy, limit, filters }, types) {
  const direction = order === 'desc' ? -1 : 1;
  // Break ties by recency, including intraday observations.
  const sorted = [...rows].reverse().sort((a, b) => {
    if (a[sortBy] === b[sortBy]) return 0;
    return (a[sortBy] < b[sortBy] ? -1 : 1) * direction;
  });
  const records = [];
  let clippedLists = false;
  for (const row of sorted.slice(0, limit)) {
    const record = {};
    for (const field of fields) {
      let value = row[field];
      if (types[field] === 'text') {
        const term = filters.find(f => f.field === field)?.value.trim();
        value = excerpt(value, term, field === 'quote' ? 220 : 550);
      } else if (Array.isArray(value) && value.length > 10) {
        value = value.slice(0, 10);
        clippedLists = true;
      }
      record[field] = value;
    }
    records.push(record);
  }
  return { records, clippedLists, truncated: records.length < rows.length };
}

// Never forward raw records. Numeric results cover the full matching set
// even when only a few projected rows or groups fit in the answer budget.
export function evaluate({ name, args }, rawRows) {
  const { table, view, filters, sortBy, operation, field, otherField } = args;
  if (name === 'describeDatabase') return table ? { [table]: schema[table] } : schema;
  const types = schema[table][view];
  const source = recordsFor(rawRows, args);
  const needed = [field, otherField, sortBy, ...filters.map(f => f.field)].filter(Boolean);
  const available = source.filter(row => needed.every(key => row[key] != null));
  const rows = available.filter(row => filters.every(f => matches(row[f.field], types[f.field], f)));
  const coverage = { total: source.length, available: available.length, matched: rows.length };
  const result = operation ? aggregate(rows, args, available) : query(rows, args, types);
  if (result.first?.rankedDays != null) {
    coverage.firstRankedDays = result.first.rankedDays;
    coverage.secondRankedDays = result.second.rankedDays;
  }
  if (result.rankings) {
    coverage.rankedDays = Object.fromEntries(Object.entries(result.rankings).map(([key, r]) => [key, r.available]));
  }
  const facts = { coverage, ...result };
  const list = facts.records ?? facts.groups;
  while (list?.length && JSON.stringify(facts).length > 6000) {
    list.pop();
    facts.truncated = true;
  }
  if (JSON.stringify(facts).length > 6000) throw new Error('Archive output exceeds budget');
  return facts;
}
