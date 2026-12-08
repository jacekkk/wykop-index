// Read only consolidated income statements with an identifiable quarterly column.
// Exhibit layouts vary. Returning null leaves the release link available to readers.
function plain(html) {
  return html.replace(/&#58;/g, ':').replace(/<[^>]*>/g, ' ').replace(/&(?:nbsp|#160|#xA0);/gi, ' ')
    .replace(/&(?:minus|#8722);/gi, '-').replace(/\s+/g, ' ').trim();
}

function tableRows(table) {
  return Array.from(table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi), ([, row]) => {
    let end = 0;
    return Array.from(row.matchAll(/<t[dh]\b([^>]*)>([\s\S]*?)<\/t[dh]>/gi), ([, attrs, html]) => {
      const start = end;
      end += Number(attrs.match(/\bcolspan\s*=\s*["']?(\d+)/i)?.[1] ?? 1);
      return { start, end, text: plain(html) };
    }).filter(cell => cell.text);
  }).filter(row => row.length);
}

function quarterColumn(rows, releaseDate) {
  const i = rows.findIndex(row => row.some(cell => /^(?:three months|quarter) ended\b/i.test(cell.text)));
  if (i < 0) return null;
  const quarter = rows[i].find(cell => /^(?:three months|quarter) ended\b/i.test(cell.text));
  const headers = (rows[i + 1] ?? []).filter(cell => cell.start >= quarter.start && cell.start < quarter.end);
  const dates = [];
  for (const cell of headers) {
    if (/^(?:%?\s*change|y\/y|%)$/i.test(cell.text)) continue;
    const text = cell.text.replace(/(?:\([\da-z]{1,4}\)|\[[\da-z]{1,4}\]|[⁰¹²³⁴⁵⁶⁷⁸⁹*†‡]{1,4})$/i, '').trim();
    const dateText = /^20\d\d$/.test(text) ? `${quarter.text.replace(/^.*?ended\s*/i, '')} ${text}` : text;
    const parts = /^(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),?\s+(20\d\d)$/i.exec(dateText.trim());
    // Every labelled period must be identifiable before comparing dates.
    if (!parts) return null;
    const [, month, day, year] = parts;
    const date = Date.parse(`${month} ${day}, ${year} UTC`);
    if (!Number.isFinite(date) || new Date(date).getUTCDate() !== Number(day)) return null;
    dates.push({ ...cell, date });
  }
  dates.sort((a, b) => b.date - a.date);
  const latest = dates[0];
  if (!latest || dates[1]?.date === latest.date) return null;
  const age = Date.parse(releaseDate) - latest.date;
  return age >= 0 && age <= 120 * 86400000 ? { latest, quarter, headers } : null;
}

function numberInColumn(row, { latest, quarter, headers }) {
  // A number under a blank period header could be the actual current quarter.
  if (row.slice(1).some(cell => cell.start >= quarter.start && cell.start < quarter.end &&
      !headers.some(header => cell.start >= header.start && cell.start < header.end))) return null;
  const raw = row.filter(cell => cell.start >= latest.start && cell.start < latest.end)
    .map(cell => cell.text).join('').replace(/[\s$,]/g, '').replace(/^\((.+)\)$/, '-$1');
  return /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : null;
}

function dollarScale(details) {
  // A plain scale is common in domestic 8-Ks. An explicit currency qualifier
  // must identify US dollars because the display treats every figure as USD.
  const usd = /(?:USD\b|(?:U\.?S\.?|United States)\s+dollars?\b|US\$|\$)/i;
  const unit = new RegExp(`\\bin\\s+(?:${usd.source}\\s*)?(thousands|millions|billions)\\b`, 'i').exec(details);
  if (!unit) return null;
  const suffix = details.slice(unit.index + unit[0].length).trimStart();
  const rest = suffix.replace(new RegExp(`^(?:of\\s+)?${usd.source}`, 'i'), '').trimStart();
  if (rest && !/^(?:[,;)]|except\b|unaudited\b)/i.test(rest)) return null;
  if (/\b(?:canadian|australian|singapore|hong kong|new zealand|taiwan) dollars?\b|\b(?:euros?|pounds? sterling|yen|yuan|rupees?|francs?|pesos?|won|renminbi)\b|[€£¥₹₩]/i.test(details)) return null;
  return { thousands: 1e3, millions: 1e6, billions: 1e9 }[unit[1].toLowerCase()];
}

export function parseEarningsRelease(html, releaseDate) {
  const missing = { epsActual: null, revenueActual: null };
  const title = /consolidated statements? of (?:operations|income|earnings)\b/i;
  for (const match of html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
    const rows = tableRows(match[1]);
    const header = plain(html.slice(Math.max(0, match.index - 2400), match.index)).slice(-220)
      + ' ' + rows.slice(0, 7).flat().map(cell => cell.text).join(' ');
    const heading = title.exec(header);
    if (!heading || /(?:non[- ]gaap|adjusted|pro forma)\s*$/i.test(header.slice(0, heading.index))) continue;
    const details = header.slice(heading.index);
    if (/non[- ]gaap|adjusted|pro forma|guidance|canadian dollars|euros|\b(?:CAD|EUR|GBP|CNY)\b/i.test(details)) continue;
    const column = quarterColumn(rows, releaseDate);
    if (!column) continue;
    const scale = dollarScale(details);
    if (!scale) continue;
    let epsActual = null;
    let revenueActual = null;
    let section = '';
    for (const row of rows) {
      const label = row[0].text;
      if (row.length === 1) section = label;
      const value = numberInColumn(row, column);
      if (value === null) continue;
      if (/^total (?:net )?revenues?$/i.test(label) && scale) revenueActual = value * scale;
      const diluted = /^diluted$/i.test(label) && /^(?:net )?(?:earnings|income|loss) per share:?$/i.test(section);
      const epsLabel = /^(?:diluted net (?:income|loss) per share|net (?:income|loss) per share(?: attributable to [\w ]+)?, diluted)$/i;
      if (diluted || epsLabel.test(label)) epsActual = value;
    }
    if (epsActual !== null || revenueActual !== null) return { epsActual, revenueActual };
  }
  return missing;
}
