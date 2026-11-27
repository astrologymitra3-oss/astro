const fs = require('fs');
const puppeteer = require('puppeteer-core');
const T = require('./template');
const SERVICES = require('../services');
const { S, X } = require('./reports');
const { askAI } = require('./ai');
const QUESTIONS = require('./questions');

const CHROME_PATHS = [process.env.CHROME_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean);
let browserP = null;
function browser() {
  if (!browserP) {
    const executablePath = CHROME_PATHS.find((p) => fs.existsSync(p));
    browserP = puppeteer.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'] })
      .then((b) => { b.on('disconnected', () => (browserP = null)); return b; })
      .catch((e) => { browserP = null; throw e; });
  }
  return browserP;
}

async function htmlToPdf(html) {
  const b = await browser();
  const page = await b.newPage();
  try {
    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const pages = await page.evaluate(async () => {
      await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 15000))]);
      return window.__paginate();
    });
    const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true, margin: { top: 0, right: 0, bottom: 0, left: 0 } });
    return { pdf: Buffer.from(pdf), pages };
  } finally { await page.close(); }
}

function coverLines(svc, inp) {
  if (svc.form === 'match') return [`${inp.boy.name} & ${inp.girl.name}`, []];
  const l = [inp.dob.split('-').reverse().join('/') + (inp.tob ? `     ${inp.tob}` : '')];
  if (inp.place) l.push(inp.place);
  return [inp.name, l];
}

// Builds the full report. ai = precomputed AI JSON (optional, used for testing)
async function buildReport(order, settings, ai) {
  const svc = SERVICES.find((s) => s.slug === order.service);
  const def = S[order.service];
  if (!svc || !def) throw new Error('Unknown service');
  const inp = order.input, lang = order.language === 'hi' ? 'hi' : 'en';
  const data = def.prep(inp, order);
  // every report answers the questions promised on its service page + the customer's own questions
  const own = [inp.question, ...String(inp.ask || '').split(/\n+|(?<=[?।])\s+/)].map((q) => String(q || '').trim()).filter((q) => q.length > 3).slice(0, 4);
  const qs = [...own, ...((QUESTIONS[order.service] || {})[lang] || [])];
  if (!ai) {
    const spec = def.ai(data, inp);
    spec.keys = [...spec.keys, ['answers', 'list', `exactly ${qs.length} items answering these questions in this order: ${qs.map((q, i) => `(${i + 1}) ${q}`).join(' ')}. Each item about 170 words in two paragraphs: first a direct, clear answer (yes/no/when/which), then the exact chart reasons (planet, sign, house, dasha, years/ages from the data) and one specific traditional remedy`]];
    if (own.length) spec.context += ` The customer asked: ${own.join(' | ')}`;
    ai = await askAI(settings, { lang, report: svc.name, ...spec });
  }
  const x = X(lang, Number(inp.tz ?? inp.boy?.tz ?? 5.5));
  T.setReport(lang === 'hi' ? svc.hi : svc.name);
  const [name, lines] = coverLines(svc, inp);
  const pages = def.render(data, ai, x, inp);
  const ans = T.toArr(ai.answers);
  if (qs.length && ans.length) {
    const qa = qs.map((q, i) => (ans[i] ? `<div class="qa"><div class="qa-q"><span>${i + 1}</span>${T.esc(q)}${i < own.length ? `<em>${lang === 'hi' ? 'आपका सवाल' : 'Your question'}</em>` : ''}</div>${T.para(ans[i])}</div>` : '')).join('');
    pages.splice(Math.max(1, pages.length - 1), 0, T.page(lang === 'hi' ? 'आपके सवालों के जवाब' : 'Your Questions Answered', lang === 'hi' ? 'आपकी कुंडली के आधार पर हर सवाल का सीधा जवाब' : 'A direct answer to each question, from your own chart', qa));
  }
  const body = T.cover({ title: lang === 'hi' ? svc.hi : svc.name, name, lines, hindi: lang === 'hi' }) + pages.join('');
  const html = T.doc(lang, body);
  const out = await htmlToPdf(html);
  return { pdf: out.pdf, pages: out.pages, usage: ai.__usage, html };
}

module.exports = { buildReport, htmlToPdf, browser };
