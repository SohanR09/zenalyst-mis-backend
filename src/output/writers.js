import fs from 'node:fs';
import path from 'node:path';

const esc = (v) => {
  if (v == null) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(rows, columns) {
  return [columns.join(','), ...rows.map((r) => columns.map((c) => esc(r[c])).join(','))].join('\n') + '\n';
}

export const MATCH_COLUMNS = ['match_id', 'left_source', 'left_id', 'right_source', 'right_id', 'match_type', 'confidence', 'reason'];
export const EXCEPTION_COLUMNS = ['source', 'record_id', 'exception_type', 'note'];

const fmtConfidence = (c) => (Number.isInteger(c) ? c.toFixed(1) : String(c));

/** Write the three scored files into `dir`. */
export function writeOutputFolder(dir, { matches, exceptions, mis }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'matches.csv'), toCsv(matches.map((m) => ({ ...m, confidence: fmtConfidence(m.confidence) })), MATCH_COLUMNS));
  fs.writeFileSync(path.join(dir, 'exceptions.csv'), toCsv(exceptions, EXCEPTION_COLUMNS));
  fs.writeFileSync(path.join(dir, 'mis_summary.json'), `${JSON.stringify(mis, null, 2)}\n`);
}
