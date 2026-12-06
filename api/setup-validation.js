// A saved historical report. Serving this endpoint never requests market data
// and never changes a trading gate or a live detector's policy.
import { readFileSync } from 'node:fs';
import { renderValidationHtml } from '../lib/setup-validation-report.js';

const report = JSON.parse(readFileSync(new URL('../data/setup-validation-2026-12-06.json', import.meta.url), 'utf8'));

export default function handler(req, res) {
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (report.reproducibility?.inputSha256) res.setHeader('X-Validation-Input-SHA256', report.reproducibility.inputSha256);
  const method = req.method ?? 'GET';
  if (!['GET', 'HEAD'].includes(method)) {
    res.setHeader('Allow', 'GET, HEAD');
    return res.status(405).json({ error: 'method_not_allowed' });
  }
  const html = req.query?.view === 'ja';
  if (html) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
    return res.status(200).send(method === 'HEAD' ? '' : renderValidationHtml(report));
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (method === 'HEAD') return res.status(200).end();
  return res.status(200).json(report);
}
