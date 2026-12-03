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
  const dates = [];
  for (const cell of rows[i + 1] ?? []) {
    if (cell.start < quarter.start || cell.start >= quarter.end) continue;
    const dateText = /^20\d\d$/.test(cell.text) ? quarter.text.replace(/^.*?ended\s*/i, '') + ' ' + cell.text : cell.text;
    if (!/^[A-Za-z]+\s+\d{1,2},?\s+20\d\d$/.test(dateText.trim())) continue;
    const date = Date.parse(dateText + ' UTC');
    if (Number.isFinite(date)) dates.push({ ...cell, date });
  }
  dates.sort((a, b) => b.date - a.date);
  const latest = dates[0];
  if (!latest || dates[1]?.date === latest.date) return null;
  const age = Date.parse(releaseDate) - latest.date;
  return age >= 0 && age <= 120 * 86400000 ? latest : null;
}

function numberInColumn(row, column) {
  const raw = row.filter(cell => cell.start >= column.start && cell.start < column.end)
    .map(cell => cell.text).join('').replace(/[\s$,]/g, '').replace(/^\((.+)\)$/, '-$1');
  return /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : null;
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
    const unit = details.match(/\bin (thousands|millions|billions)\b/i)?.[1];
    const scale = { thousands: 1e3, millions: 1e6, billions: 1e9 }[unit?.toLowerCase()];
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
