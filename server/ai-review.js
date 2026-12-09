import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { parseHTML } from 'linkedom';
import { UPLOAD_DIR } from './db.js';
import { describeTarget } from './export.js';
import { industryOf } from './ai-rubrics.js';

/**
 * AI design review (internal, phase 1): Claude reviews one page of a project against an industry checklist,
 * the project brief and the agency's own design principles. HTML pages are sent as a structured outline
 * (sections, headings, copy, buttons, links, images, forms); PDFs are sent as the document itself.
 */

export const AI_MODEL = process.env.AI_REVIEW_MODEL || 'claude-opus-5-5';
export const aiConfigured = () => !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);

// ---------- page outline (HTML) ----------

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trim()}…` : s);
const SKIP = 'script, style, noscript, template, svg title';

/** Readable text of an element, with <br> and block ends as spaces (like the comment locator). */
function textOf(el) {
  const out = [];
  const walk = (n) => {
    if (n.nodeType === 3) out.push(n.nodeValue);
    else if (n.nodeType === 1) {
      if (n.matches?.(SKIP)) return;
      if (n.tagName === 'BR') out.push(' ');
      for (const c of n.childNodes) walk(c);
      if (/^(DIV|P|LI|H[1-6]|SECTION|ARTICLE|TD|TH|FIGCAPTION|BUTTON|A)$/.test(n.tagName)) out.push(' ');
    }
  };
  walk(el);
  return clean(out.join(''));
}

/** Headings, copy, actions, images and forms of one part of the page, as indented outline lines. */
function describeBlock(el, { compact = false } = {}) {
  const lines = [];
  const seen = new Set();
  const once = (key) => (seen.has(key) ? false : (seen.add(key), true));
  for (const h of el.querySelectorAll('h1, h2, h3, h4')) {
    const t = cut(textOf(h), 140);
    if (t && once(`h:${t}`)) lines.push(`  ${h.tagName}: ${t}`);
  }
  if (!compact) {
    let n = 0;
    for (const p of el.querySelectorAll('p, li, blockquote')) {
      if (p.closest('nav')) continue;
      const t = textOf(p);
      if (t.length < 25 || !once(`p:${t}`)) continue;
      lines.push(`  Text: "${cut(t, 220)}"`);
      if (++n >= 5) break;
    }
  }
  const actions = [];
  for (const a of el.querySelectorAll('a, button, [role="button"], input[type="submit"], input[type="button"]')) {
    const label = cut(clean(a.getAttribute('aria-label')) || textOf(a) || clean(a.getAttribute('value')) || clean(a.getAttribute('title')), 60);
    const href = a.tagName === 'A' ? clean(a.getAttribute('href')) : '';
    const kind = a.tagName === 'A' ? 'link' : 'button';
    const item = `${kind} "${label || '(no label)'}"${href ? ` → ${cut(href, 80)}` : ''}`;
    if (once(`a:${item}`)) actions.push(item);
  }
  if (actions.length) lines.push(`  Actions (${actions.length}): ${actions.slice(0, compact ? 20 : 14).join('; ')}${actions.length > (compact ? 20 : 14) ? '; …' : ''}`);
  const imgs = [...el.querySelectorAll('img')];
  if (imgs.length) {
    const alts = imgs.map((i) => clean(i.getAttribute('alt'))).filter(Boolean);
    const missing = imgs.filter((i) => i.getAttribute('alt') === null).length;
    lines.push(
      `  Images: ${imgs.length}${alts.length ? ` (alt text: ${alts.slice(0, 6).map((a) => `"${cut(a, 50)}"`).join(', ')})` : ''}${missing ? `; ${missing} without an alt attribute` : ''}`,
    );
  }
  if (el.querySelector('video, iframe[src*="youtube"], iframe[src*="vimeo"]')) lines.push('  Video: yes');
  for (const form of el.querySelectorAll('form')) {
    const fields = [...form.querySelectorAll('input, select, textarea')]
      .filter((f) => !/^(hidden|submit|button)$/i.test(f.getAttribute('type') || ''))
      .map((f) => {
        const id = f.getAttribute('id');
        const label = (id && form.querySelector(`label[for="${id}"]`)) || f.closest('label');
        return cut(clean(label ? textOf(label) : '') || clean(f.getAttribute('placeholder')) || clean(f.getAttribute('name')) || f.tagName.toLowerCase(), 40);
      });
    lines.push(`  Form: ${fields.length} field(s)${fields.length ? `: ${fields.join(', ')}` : ''}`);
  }
  const words = textOf(el).split(' ').filter(Boolean).length;
  lines.push(`  Words: about ${words}`);
  return lines;
}

/** Structured outline of an HTML page, numbered with the same sections the comment locations use. */
export function htmlOutline(html) {
  const { document } = parseHTML(html);
  const lines = [];
  const title = clean(document.querySelector('title')?.textContent);
  const description = clean(document.querySelector('meta[name="description"]')?.getAttribute('content'));
  lines.push(`Page title: ${title || '(missing)'}`);
  lines.push(`Meta description: ${description ? `"${cut(description, 200)}"` : '(missing)'}`);
  lines.push(`Viewport meta (mobile scaling): ${document.querySelector('meta[name="viewport"]') ? 'present' : 'missing'}`);
  const h1s = [...document.querySelectorAll('h1')].map((h) => cut(textOf(h), 80));
  lines.push(`H1 headings on the page: ${h1s.length}${h1s.length ? ` (${h1s.map((h) => `"${h}"`).join(', ')})` : ''}`);

  const { sections, main } = describeTarget(document);
  const body = document.body;
  // Parts outside the numbered sections: header, navigation, footer, overlays.
  const outside = body
    ? [...body.children].filter(
        (c) =>
          !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|LINK|META)$/.test(c.tagName) &&
          !sections.some((s) => s.el === c || c.contains(s.el) || s.el.contains(c)) &&
          !(main && (c === main || c.contains(main))) &&
          textOf(c).length > 0,
      )
    : [];
  // Before the first section: header and navigation; after it: footer and overlays.
  const first = main ?? sections[0]?.el;
  const header = outside.filter((c) => (first ? !!(c.compareDocumentPosition(first) & 4) : true)).slice(0, 3);
  const footer = outside.filter((c) => !header.includes(c)).slice(-3);
  const label = (c) => {
    const t = c.tagName;
    if (t === 'HEADER' || c.getAttribute('role') === 'banner') return 'Header';
    if (t === 'FOOTER' || c.getAttribute('role') === 'contentinfo') return 'Footer';
    if (t === 'NAV') return 'Navigation';
    return `Outside the main sections (${t.toLowerCase()}${c.id ? `#${c.id}` : ''})`;
  };
  lines.push('');
  for (const c of header) lines.push(`[${label(c)}]`, ...describeBlock(c, { compact: true }));
  lines.push('', `Main content: ${sections.length} section(s)`);
  for (const s of sections) {
    lines.push('', `[Section ${s.index} of ${sections.length}${s.name ? ` "${s.name}"` : ''}]`, ...describeBlock(s.el));
  }
  if (footer.length) lines.push('');
  for (const c of footer) lines.push(`[${label(c)}]`, ...describeBlock(c, { compact: true }));
  return { text: lines.join('\n'), sections: sections.map((s) => ({ index: s.index, name: s.name })) };
}

// ---------- request ----------

const SYSTEM = `You are a senior UX strategist at a web design agency. Before a design goes to the client, you review it and write notes the design team can act on, and the rationale they could use to explain the design to the client.

How to review:
- Judge only from what you are given: the page outline (or PDF), the brief, the checklist and the agency's principles. For HTML pages you see structure and copy, not visuals, so do not comment on colours, spacing, typography or imagery quality unless the outline shows a structural issue (for example images with no alt text).
- Refer to parts of the page exactly as the outline names them: "Section 3 of 7 'Our services'", "Header", "Footer". Use section 0 for the header, footer or the page as a whole.
- Explain rationale in terms of the audience and their decisions (what they need to see, in which order, and why), so the team can say "we placed X here because…".
- Do not invent statistics, studies, percentages or sources. State practices as practices.
- Be specific and brief. Prefer a few useful findings over many generic ones; do not pad. If something is good, say so in the section rationale rather than as a finding.
- Write in plain, confident English a client could read.`;

/** The user message: brief, principles, checklist, then the page itself. */
export function buildReviewRequest({ project, screen, version, siteContext, principles, industry, brief }) {
  const rubric = industryOf(industry);
  const intro = [
    `Project: ${project.name}${project.client_name ? ` (client: ${project.client_name})` : ''}`,
    `Page being reviewed: "${screen.title}"${version.entry ? ` (${version.entry})` : ''}`,
    `Industry: ${rubric.label}. Typical audience: ${rubric.audience}.`,
    brief ? `\nProject brief from the agency:\n${brief}` : '\nNo project brief was given; infer the goal from the page.',
    principles ? `\nThe agency's design principles (apply them):\n${principles}` : '',
    siteContext ? `\nThe rest of the site:\n${siteContext}` : '',
    `\nChecklist (assess every item; use these exact ids):\n${rubric.checklist.map(([id, text]) => `- ${id}: ${text}`).join('\n')}`,
  ]
    .filter(Boolean)
    .join('\n');

  const content = [];
  if (version.kind === 'html') {
    const file = path.join(UPLOAD_DIR, version.stored_name, version.entry || 'index.html');
    const fallback = version.asset_base && path.join(UPLOAD_DIR, version.asset_base, version.entry || 'index.html');
    const src = fs.existsSync(file) ? file : fallback && fs.existsSync(fallback) ? fallback : null;
    if (!src) throw Object.assign(new Error('The page file could not be found'), { status: 404 });
    const outline = htmlOutline(fs.readFileSync(src, 'utf8'));
    content.push({ type: 'text', text: `${intro}\n\nPage outline (from the HTML):\n${outline.text}` });
  } else {
    const file = path.join(UPLOAD_DIR, version.stored_name);
    const data = fs.readFileSync(file);
    if (data.length > 30 * 1024 * 1024) throw Object.assign(new Error('This PDF is too large to review (over 30 MB)'), { status: 400 });
    content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: data.toString('base64') } });
    content.push({ type: 'text', text: `${intro}\n\nThe page design is the attached PDF. Here you can also judge visual hierarchy and layout.` });
  }
  content.push({ type: 'text', text: 'Review this page now.' });
  return { system: SYSTEM, content, checklist: rubric.checklist };
}

/** JSON schema of a review (structured output). */
export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'page_goal', 'sections', 'checklist', 'findings', 'flow'],
  properties: {
    summary: { type: 'string', description: '2-4 sentences: overall verdict and the most important improvement' },
    page_goal: { type: 'string', description: 'What this page must achieve for its audience, in one sentence' },
    sections: {
      type: 'array',
      description: 'One entry per part of the page, in order (section 0 for header/footer)',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['section', 'name', 'purpose', 'rationale'],
        properties: {
          section: { type: 'integer' },
          name: { type: 'string' },
          purpose: { type: 'string', description: 'Its job on the page, in one sentence' },
          rationale: { type: 'string', description: 'Why it is placed and built this way for this audience, or what to change' },
        },
      },
    },
    checklist: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'status', 'note'],
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['met', 'partly', 'missing', 'not_applicable'] },
          note: { type: 'string', description: 'One sentence of evidence, naming the section' },
        },
      },
    },
    findings: {
      type: 'array',
      description: 'Concrete improvements, most important first',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'category', 'section', 'title', 'detail', 'recommendation'],
        properties: {
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
          category: {
            type: 'string',
            enum: ['structure', 'content', 'call_to_action', 'navigation', 'trust', 'accessibility', 'mobile', 'flow', 'seo'],
          },
          section: { type: 'integer', description: '0 for the header, footer or whole page' },
          title: { type: 'string' },
          detail: { type: 'string' },
          recommendation: { type: 'string' },
        },
      },
    },
    flow: { type: 'string', description: 'How a visitor moves through this page and on to the rest of the site; 2-4 sentences' },
  },
};

/** Calls Claude and returns { result, usage, model }. Swappable in tests. */
export async function callClaude({ system, content }) {
  const client = new Anthropic();
  const stream = client.beta.messages.stream({
    model: AI_MODEL,
    max_tokens: 32000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high', format: { type: 'json_schema', schema: REVIEW_SCHEMA } },
    system,
    messages: [{ role: 'user', content }],
  });
  const message = await stream.finalMessage();
  if (message.stop_reason === 'refusal') throw new Error('The AI declined to review this page');
  if (message.stop_reason === 'max_tokens') throw new Error('The review was cut off; try again');
  const text = message.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  return { result: JSON.parse(text), usage: message.usage, model: message.model };
}

/** Keeps only checklist items the rubric knows, adds any the model skipped, and orders findings by severity. */
export function tidyResult(result, checklist) {
  const byId = new Map(result.checklist.map((c) => [c.id, c]));
  const order = { high: 0, medium: 1, low: 2 };
  return {
    ...result,
    checklist: checklist.map(([id, text]) => ({
      id,
      text,
      ...(byId.get(id) ?? { status: 'not_applicable', note: 'Not assessed.' }),
    })),
    findings: [...result.findings].sort((a, b) => order[a.severity] - order[b.severity]),
  };
}
