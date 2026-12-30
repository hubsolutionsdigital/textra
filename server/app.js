import express from 'express';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, UPLOAD_DIR, tx } from './db.js';
import {
  createMailer,
  decryptSecret,
  encryptSecret,
  explainMailError,
  smtpOptions,
  ZOHO_REGIONS,
} from './mailer.js';
import { parseEmails, roundSubmittedEmail } from './emails.js';
import { collectFeedback, exportFileName, locator, toDocx, toHtml } from './export.js';
import { AI_MODEL, aiConfigured, buildReviewRequest, callClaude, tidyResult } from './ai-review.js';
import { INDUSTRIES } from './ai-rubrics.js';
import { cleanImpactSettings, computeImpact, impactCsv, readImpactSettings } from './impact.js';
import { isHtmlName, isZipName, linkToEarlierSite, serveSiteFile, storeSite } from './sites.js';
import { fileURLToPath } from 'node:url';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const DESCRIBE_SOURCE = fs.readFileSync(path.join(PUBLIC_DIR, 'describe.js'), 'utf8');
/** The helper injected into prototypes, with the shared location describer inlined. */
const frameScript = () =>
  fs.readFileSync(path.join(PUBLIC_DIR, 'frame.js'), 'utf8').replace('/* @include describe.js */', () => DESCRIBE_SOURCE);
const DEVICES = ['desktop', 'laptop', 'tablet', 'mobile'];

/** Removes a stored upload: a single file, or a whole folder for HTML sites. */
const removeStored = (storedName) => fs.rmSync(path.join(UPLOAD_DIR, storedName), { recursive: true, force: true });

const SESSION_COOKIE = 'portal_session';
const SESSION_DAYS = 30;
const PRESET_KINDS = ['love', 'like', 'great', 'change', 'question'];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => {
  throw new HttpError(status, message);
};

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}

const token = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');

const DEFAULT_EXTENDED_TERMS =
  'This is an extended support round, added after the revision rounds included in our agreement. ' +
  'Please share all remaining feedback in this round: no further revisions will be made after it. ' +
  'Any changes requested after this round will be quoted separately as new work.';

const cleanName = (name) => String(name ?? '').trim().slice(0, 80);

function storedUpload(file, allowed) {
  if (!file) fail(400, 'No file uploaded');
  if (!allowed.includes(file.mimetype)) {
    fs.rmSync(file.path, { force: true });
    fail(400, `Unsupported file type: ${file.mimetype}`);
  }
  return path.basename(file.path);
}

/** Validates the notify list; at least one address is required. */
function requireEmails(input) {
  const { emails, invalid } = parseEmails(input);
  if (invalid.length) fail(400, `Not a valid email: ${invalid.join(', ')}`);
  if (!emails.length) fail(400, 'Add at least one email to notify when the client submits a round');
  return emails.join(', ');
}

/**
 * Where a comment sits on an HTML page: the clicked element (CSS selector) and the click position
 * inside it, plus page coordinates as a fallback if the element can't be found later.
 */
function parseAnchor(raw) {
  if (!raw) return null;
  let a;
  try {
    a = JSON.parse(raw);
  } catch {
    fail(400, 'Invalid comment position');
  }
  const num = (n, max) => Math.min(max, Math.max(0, Number(n) || 0));
  return {
    page: String(a.page ?? '').slice(0, 500),
    selector: String(a.selector ?? '').slice(0, 2000),
    fx: num(a.fx, 1),
    fy: num(a.fy, 1),
    px: num(a.px, 1e6),
    py: num(a.py, 1e7),
    vw: num(a.vw, 1e4) || 1440,
    where: cleanWhere(a.where),
  };
}

/** The location text the helper works out on click (see public/describe.js). */
function cleanWhere(w) {
  if (!w || typeof w !== 'object') return undefined;
  const str = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const int = (v) => Math.min(999, Math.max(0, Math.round(Number(v) || 0)));
  return { section: int(w.section), sections: int(w.sections), sectionName: str(w.sectionName, 80), element: str(w.element, 120) };
}

export function createApp(db, { mailer = createMailer(), aiReviewer = callClaude, aiReady = aiConfigured } = {}) {
  const app = express();
  const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 150 * 1024 * 1024 } });
  const imageUpload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 15 * 1024 * 1024, files: 6 } });

  if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? true : process.env.TRUST_PROXY);
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  // ---------- data helpers ----------

  const q = {
    project: db.prepare('SELECT * FROM projects WHERE id = ?'),
    projectByToken: db.prepare('SELECT * FROM projects WHERE share_token = ?'),
    projectByTeamToken: db.prepare('SELECT * FROM projects WHERE team_token = ?'),
    screens: db.prepare('SELECT * FROM screens WHERE project_id = ? ORDER BY position, id'),
    screen: db.prepare('SELECT * FROM screens WHERE id = ? AND project_id = ?'),
    versions: db.prepare(
      `SELECT v.* FROM versions v JOIN screens s ON s.id = v.screen_id
       WHERE s.project_id = ? ORDER BY v.id`,
    ),
    version: db.prepare(
      `SELECT v.* FROM versions v JOIN screens s ON s.id = v.screen_id
       WHERE v.id = ? AND s.project_id = ?`,
    ),
    comments: db.prepare('SELECT * FROM comments WHERE project_id = ? ORDER BY id'),
    comment: db.prepare('SELECT * FROM comments WHERE id = ? AND project_id = ?'),
    attachments: db.prepare(
      `SELECT a.* FROM attachments a JOIN comments c ON c.id = a.comment_id
       WHERE c.project_id = ? ORDER BY a.id`,
    ),
    attachment: db.prepare(
      `SELECT a.* FROM attachments a JOIN comments c ON c.id = a.comment_id
       WHERE a.id = ? AND c.project_id = ?`,
    ),
    reviews: db.prepare('SELECT * FROM screen_reviews WHERE project_id = ?'),
    events: db.prepare('SELECT * FROM events WHERE project_id = ? ORDER BY id DESC LIMIT 200'),
    addEvent: db.prepare(
      'INSERT INTO events (project_id, round, actor, type, message) VALUES (?, ?, ?, ?, ?)',
    ),
  };

  const logEvent = (project, actor, type, message) =>
    q.addEvent.run(project.id, project.current_round, actor, type, message);

  /** A round beyond those originally included ("extended support round"). */
  const isExtendedRound = (p) => !!p.included_rounds && p.current_round > p.included_rounds;

  /** The agency checking its own link while signed in isn't a client visit. */
  const isOwnerVisit = (req, projectOwnerId) => currentUser(req)?.id === projectOwnerId;
  const recordShareView = (req, p, name) => {
    if (!isOwnerVisit(req, p.owner_id)) db.prepare('INSERT INTO share_views (project_id, name) VALUES (?, ?)').run(p.id, name);
  };
  /** "Viewed by Jane, Kei · 6 visits, last …" for the client review link. */
  const shareViewers = (p) => {
    const rows = db.prepare('SELECT name, viewed_at FROM share_views WHERE project_id = ? ORDER BY id DESC').all(p.id);
    const names = [];
    for (const r of rows) if (!names.some((n) => n.toLowerCase() === r.name.toLowerCase())) names.push(r.name);
    return { names, visits: rows.length, last: rows[0]?.viewed_at ?? null };
  };

  /** Everything a viewer (agency or client) needs to render a project. */
  function projectBundle(project, { forClient }) {
    // site_group: pages from the same upload, or added later on top of it, belong together.
    const versions = q.versions.all(project.id).map((v) => (v.kind === 'html' ? { ...v, site_group: v.asset_base || v.stored_name } : v));
    const attachments = q.attachments.all(project.id);
    const screens = q.screens.all(project.id).map((s) => {
      const own = versions.filter((v) => v.screen_id === s.id);
      return { ...s, versions: own, current_version: own.at(-1) ?? null };
    });
    // The team also gets each comment's location in words ("Section 3 of 9 → the “Play now” button").
    const locate = !forClient && locator();
    const versionById = new Map(versions.map((v) => [v.id, v]));
    const comments = q.comments.all(project.id).map((c) => ({
      ...c,
      attachments: attachments.filter((a) => a.comment_id === c.id).map((a) => a.id),
      ...(locate && {
        location: locate(c, versionById.get(c.version_id) ?? screens.find((s) => s.id === c.screen_id)?.current_version),
      }),
    }));
    const out = {
      project: publicProject(project, { forClient }),
      screens: forClient ? screens.filter((s) => s.current_version) : screens,
      comments,
      reviews: q.reviews.all(project.id),
      events: q.events.all(project.id),
      ...(!forClient && { share_viewers: shareViewers(project) }),
    };
    return out;
  }

  function publicProject(p, { forClient }) {
    const { owner_id, ...rest } = p;
    if (forClient) {
      // Never leak the team link or the agency's notification list to the client.
      delete rest.team_token;
      delete rest.notify_emails;
      const owner = db.prepare('SELECT name FROM users WHERE id = ?').get(owner_id);
      rest.agency_name = owner?.name ?? '';
    }
    return rest;
  }

  const clientCanComment = (p) => p.stage === 'review';

  // Health check for the hosting platform: confirms the app is up and the database answers.
  app.get('/api/health', (req, res) => {
    db.prepare('SELECT 1').get();
    let storage;
    try {
      const st = fs.statfsSync(DATA_DIR);
      const gb = (n) => Math.round((n * st.bsize) / 1e8) / 10;
      storage = { free_gb: gb(st.bavail), total_gb: gb(st.blocks) };
    } catch {
      storage = undefined;
    }
    res.json({ ok: true, storage });
  });

  // ---------- auth ----------

  function currentUser(req) {
    const t = req.cookies?.[SESSION_COOKIE];
    if (!t) return null;
    return (
      db
        .prepare(
          `SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.token = ? AND s.expires_at > datetime('now')`,
        )
        .get(t) ?? null
    );
  }

  /**
   * Secure cookies only over HTTPS. Safari (unlike Chrome) refuses to store a Secure cookie on
   * http://localhost, which would make sign-in silently fail when running the production build locally.
   */
  const useSecureCookie = (req) =>
    req.secure ||
    (process.env.NODE_ENV === 'production' &&
      process.env.INSECURE_COOKIES !== '1' &&
      !['localhost', '127.0.0.1', '::1'].includes(req.hostname));

  function startSession(req, res, userId) {
    const t = token(32);
    db.prepare(
      `INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+${SESSION_DAYS} days'))`,
    ).run(t, userId);
    res.cookie(SESSION_COOKIE, t, {
      httpOnly: true,
      sameSite: 'lax',
      secure: useSecureCookie(req),
      maxAge: SESSION_DAYS * 86400_000,
    });
  }

  const requireUser = (req, res, next) => {
    req.user = currentUser(req);
    if (!req.user) return res.status(401).json({ error: 'Please sign in' });
    next();
  };

  /** Loads :projectId for the signed-in agency user. */
  function ownedProject(req) {
    const p = q.project.get(Number(req.params.projectId));
    if (!p || p.owner_id !== req.user.id) fail(404, 'Project not found');
    return p;
  }

  /** Loads the project behind a team (agency staff) link from a notification email. */
  function teamProject(req) {
    const p = q.projectByTeamToken.get(String(req.params.teamToken));
    if (!p) fail(404, 'This team link is not valid');
    return p;
  }

  /** Loads the project behind a client share link. */
  function sharedProject(req) {
    const p = q.projectByToken.get(String(req.params.token));
    if (!p) fail(404, 'This review link is not valid');
    return p;
  }

  /**
   * Who may create an agency account: anyone while the portal has no accounts (first-run setup),
   * then only addresses on SIGNUP_EMAIL_DOMAINS (e.g. "yourstudio.com"), or anyone if ALLOW_SIGNUPS=true.
   */
  function signupAllowed(email) {
    if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) return true;
    if (process.env.ALLOW_SIGNUPS === 'true') return true;
    const domains = String(process.env.SIGNUP_EMAIL_DOMAINS ?? '')
      .split(/[\s,]+/)
      .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
      .filter(Boolean);
    return domains.includes(email.split('@')[1]);
  }

  app.post('/api/auth/register', (req, res) => {
    const email = String(req.body.email ?? '').trim().toLowerCase();
    const name = cleanName(req.body.name);
    const password = String(req.body.password ?? '');
    if (!/^\S+@\S+\.\S+$/.test(email)) fail(400, 'Enter a valid email');
    if (!name) fail(400, 'Enter your agency name');
    if (password.length < 8) fail(400, 'Password must be at least 8 characters');
    if (!signupAllowed(email)) {
      fail(403, 'Sign-ups are closed on this portal. Ask your admin to add your email domain, or to create your account.');
    }
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) fail(409, 'That email is already registered');
    const { lastInsertRowid } = db
      .prepare('INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?)')
      .run(email, name, hashPassword(password));
    startSession(req, res, Number(lastInsertRowid));
    res.json({ user: { id: Number(lastInsertRowid), email, name } });
  });

  app.post('/api/auth/login', (req, res) => {
    const email = String(req.body.email ?? '').trim().toLowerCase();
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || !verifyPassword(String(req.body.password ?? ''), user.password_hash)) {
      fail(401, 'Wrong email or password');
    }
    startSession(req, res, user.id);
    res.json({ user: { id: user.id, email: user.email, name: user.name } });
  });

  app.post('/api/auth/logout', (req, res) => {
    const t = req.cookies?.[SESSION_COOKIE];
    if (t) db.prepare('DELETE FROM sessions WHERE token = ?').run(t);
    res.clearCookie(SESSION_COOKIE);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', (req, res) => {
    res.json({ user: currentUser(req) });
  });

  // ---------- agency: projects ----------

  app.get('/api/projects', requireUser, (req, res) => {
    const projects = db
      .prepare(
        `SELECT p.*,
           (SELECT COUNT(*) FROM screens s WHERE s.project_id = p.id) AS screen_count,
           (SELECT COUNT(*) FROM comments c WHERE c.project_id = p.id AND c.round = p.current_round) AS round_comment_count,
           (SELECT COUNT(*) FROM comments c WHERE c.project_id = p.id AND c.status = 'open' AND c.kind IN ('change', 'question')) AS open_comment_count,
           (SELECT COUNT(*) FROM comments c WHERE c.project_id = p.id AND c.client_reply != '' AND c.client_reply_seen_at IS NULL) AS new_answer_count
         FROM projects p WHERE p.owner_id = ? ORDER BY p.id DESC`,
      )
      .all(req.user.id);
    res.json({ projects });
  });

  app.post('/api/projects', requireUser, (req, res) => {
    const name = cleanName(req.body.name);
    if (!name) fail(400, 'Give the project a name');
    const notifyEmails = requireEmails(req.body.notify_emails);
    const maxRounds = Math.min(10, Math.max(1, Number(req.body.max_rounds) || 3));
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO projects (owner_id, name, client_name, welcome_message, share_token, team_token, max_rounds, notify_emails)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        req.user.id,
        name,
        cleanName(req.body.client_name),
        String(req.body.welcome_message ?? '').slice(0, 2000),
        token(18),
        token(18),
        maxRounds,
        notifyEmails,
      );
    const project = q.project.get(Number(lastInsertRowid));
    logEvent(project, req.user.name, 'created', `Project "${name}" created`);
    res.json({ project });
  });

  app.get('/api/projects/:projectId', requireUser, (req, res) => {
    res.json(projectBundle(ownedProject(req), { forClient: false }));
  });

  app.patch('/api/projects/:projectId', requireUser, (req, res) => {
    const p = ownedProject(req);
    const next = {
      name: req.body.name !== undefined ? cleanName(req.body.name) || p.name : p.name,
      client_name: req.body.client_name !== undefined ? cleanName(req.body.client_name) : p.client_name,
      welcome_message:
        req.body.welcome_message !== undefined ? String(req.body.welcome_message).slice(0, 2000) : p.welcome_message,
      live_url: req.body.live_url !== undefined ? String(req.body.live_url).trim().slice(0, 500) : p.live_url,
      max_rounds:
        req.body.max_rounds !== undefined
          ? Math.min(10, Math.max(p.current_round, Number(req.body.max_rounds) || p.max_rounds))
          : p.max_rounds,
    };
    next.notify_emails = req.body.notify_emails !== undefined ? requireEmails(req.body.notify_emails) : p.notify_emails;
    if (next.live_url && !/^https?:\/\//i.test(next.live_url)) next.live_url = `https://${next.live_url}`;
    db.prepare(
      `UPDATE projects SET name = ?, client_name = ?, welcome_message = ?, live_url = ?, max_rounds = ?, notify_emails = ?
       WHERE id = ?`,
    ).run(next.name, next.client_name, next.welcome_message, next.live_url, next.max_rounds, next.notify_emails, p.id);
    if (next.live_url && next.live_url !== p.live_url) {
      logEvent(p, req.user.name, 'live_url', `Live site shared: ${next.live_url}`);
    }
    res.json(projectBundle(q.project.get(p.id), { forClient: false }));
  });

  app.delete('/api/projects/:projectId', requireUser, (req, res) => {
    const p = ownedProject(req);
    const files = [
      ...db
        .prepare('SELECT v.stored_name FROM versions v JOIN screens s ON s.id = v.screen_id WHERE s.project_id = ?')
        .all(p.id),
      ...q.attachments.all(p.id),
    ];
    db.prepare('DELETE FROM projects WHERE id = ?').run(p.id);
    for (const f of files) removeStored(f.stored_name);
    res.json({ ok: true });
  });

  /**
   * Stage transitions driven by the agency:
   *  - next_round: revising -> review (round + 1), only while rounds remain
   *  - send_final: revising -> final
   *  - reopen:     revising -> review (same round), e.g. client submitted too early
   */
  app.post('/api/projects/:projectId/advance', requireUser, (req, res) => {
    const p = ownedProject(req);
    const action = req.body.action;
    if (action === 'next_round') {
      if (p.stage !== 'revising') fail(409, 'The client has not submitted this round yet');
      if (p.current_round >= p.max_rounds) fail(409, 'All revision rounds are used — send the final design instead');
      db.prepare(`UPDATE projects SET stage = 'review', current_round = current_round + 1 WHERE id = ?`).run(p.id);
      logEvent(q.project.get(p.id), req.user.name, 'round_started', `Round ${p.current_round + 1} opened for review`);
    } else if (action === 'send_final') {
      if (p.stage !== 'revising') fail(409, 'The client has not submitted this round yet');
      db.prepare(`UPDATE projects SET stage = 'final' WHERE id = ?`).run(p.id);
      logEvent(p, req.user.name, 'final_sent', 'Final design sent for approval');
    } else if (action === 'reopen') {
      if (p.stage !== 'revising') fail(409, 'This round is already open');
      tx(db, () => {
        db.prepare(`UPDATE projects SET stage = 'review' WHERE id = ?`).run(p.id);
        // Anything uploaded while the round was closed (labelled for the next round) is now part of this round.
        db.prepare(
          `UPDATE versions SET round = ? WHERE round = ? AND screen_id IN (SELECT id FROM screens WHERE project_id = ?)`,
        ).run(p.current_round, p.current_round + 1, p.id);
      });
      logEvent(p, req.user.name, 'round_reopened', `Round ${p.current_round} reopened for more feedback`);
    } else if (action === 'extend_round') {
      // One more round after the included ones are used up, even after the final was sent or approved.
      // The client has to accept the terms (e.g. no revisions after this round) before reviewing.
      const lastUsed = p.stage === 'final' || p.stage === 'approved' || (p.stage === 'revising' && p.current_round >= p.max_rounds);
      if (!lastUsed) fail(409, 'An extended round can be opened once the included rounds are used up');
      const terms = String(req.body.terms ?? '').trim().slice(0, 4000) || DEFAULT_EXTENDED_TERMS;
      const round = p.max_rounds + 1;
      db.prepare(
        `UPDATE projects SET included_rounds = COALESCE(included_rounds, max_rounds), max_rounds = ?, current_round = ?,
           stage = 'review', extended_terms = ?, terms_ack_round = NULL, terms_ack_by = NULL, terms_ack_at = NULL,
           approved_by = NULL, approved_at = NULL
         WHERE id = ?`,
      ).run(round, round, terms, p.id);
      logEvent(
        q.project.get(p.id),
        req.user.name,
        'extended_round',
        `Extended support round (round ${round}) opened${p.stage === 'approved' ? `, after approval by ${p.approved_by}` : ''}`,
      );
    } else if (action === 'close_round') {
      // The client gave their feedback but never pressed Submit: lock the round for them.
      if (p.stage !== 'review') fail(409, 'This round is not open for review');
      db.prepare(`UPDATE projects SET stage = 'revising' WHERE id = ?`).run(p.id);
      logEvent(p, req.user.name, 'round_closed', `Round ${p.current_round} closed by ${req.user.name} on the client’s behalf`);
    } else if (action === 'set_round') {
      // Manual override: put the project at any round, either with the client reviewing or with the team revising.
      if (!['review', 'revising'].includes(p.stage)) fail(409, 'Rounds can only be changed before the final design is sent');
      const round = Number(req.body.round);
      if (!Number.isInteger(round) || round < 1 || round > p.max_rounds) fail(400, `Choose a round from 1 to ${p.max_rounds}`);
      const stage = req.body.stage === 'revising' ? 'revising' : 'review';
      const uploadsFor = stage === 'review' ? round : round + 1;
      tx(db, () => {
        db.prepare('UPDATE projects SET stage = ?, current_round = ? WHERE id = ?').run(stage, round, p.id);
        // Going back: uploads labelled for a later round now belong to the round the client will see next.
        db.prepare(
          `UPDATE versions SET round = ? WHERE round > ? AND round <= ? AND screen_id IN (SELECT id FROM screens WHERE project_id = ?)`,
        ).run(uploadsFor, uploadsFor, p.max_rounds, p.id);
      });
      logEvent(
        p,
        req.user.name,
        'round_set',
        `Round set to ${round} (${stage === 'review' ? 'client reviewing' : 'client submitted, team revising'}) by ${req.user.name}`,
      );
    } else {
      fail(400, 'Unknown action');
    }
    res.json(projectBundle(q.project.get(p.id), { forClient: false }));
  });

  // ---------- agency: screens & versions ----------

  /** Which round a freshly uploaded file belongs to, given the project stage. */
  const uploadRound = (p) =>
    p.stage === 'review' ? p.current_round : p.stage === 'revising' ? p.current_round + 1 : p.max_rounds + 1;

  /** Uploads after the client approved stay allowed (late changes, for the record) and are marked as such. */
  const afterApproval = (p) => (p.stage === 'approved' ? 1 : 0);
  /** "final version", "round 2 version" or "after-approval update", for upload notes and the activity log. */
  const uploadLabel = (p) => {
    if (p.stage === 'approved') return 'after-approval update';
    const round = Math.min(uploadRound(p), p.max_rounds + 1);
    return round > p.max_rounds ? 'final version' : `round ${round} version`;
  };

  /** Stores an uploaded design: a PDF, a single .html page, or a .zip of a static site. */
  /** Stores the upload; returns { missing } for HTML sites so the agency can be warned about absent files. */
  const addVersion = (p, screenId, file) => {
    if (!file) fail(400, 'No file uploaded');
    const round = Math.min(uploadRound(p), p.max_rounds + 1);
    const name = file.originalname.slice(0, 200);
    if (isHtmlName(name) || isZipName(name)) {
      const site = linkToEarlierSite(storeSite(file), siteCandidates(p));
      db.prepare(
        `INSERT INTO versions (screen_id, round, original_name, stored_name, kind, site_token, entry, asset_base, after_approval)
         VALUES (?, ?, ?, ?, 'html', ?, ?, ?, ?)`,
      ).run(screenId, round, name, site.storedName, token(18), site.entry, site.assetBase ?? null, afterApproval(p));
      return { missing: site.missing };
    }
    const stored = storedUpload(file, ['application/pdf']);
    db.prepare(
      'INSERT INTO versions (screen_id, round, original_name, stored_name, after_approval) VALUES (?, ?, ?, ?, ?)',
    ).run(screenId, round, name, stored, afterApproval(p));
    return {};
  };

  /** "index.html" -> "Home", "play-area.html" -> "Play area". */
  const pageTitle = (file) => {
    const base = file.replace(/\.html?$/i, '');
    if (/^(index|home)$/i.test(base)) return 'Home';
    const t = base.replace(/[-_]+/g, ' ').trim();
    return t.charAt(0).toUpperCase() + t.slice(1);
  };

  const createScreen = (p, title, note = '') => {
    const pos = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM screens WHERE project_id = ?').get(p.id).n;
    return Number(
      db.prepare('INSERT INTO screens (project_id, title, note, position) VALUES (?, ?, ?, ?)').run(p.id, title, note, pos)
        .lastInsertRowid,
    );
  };

  const insertSiteVersion = (p, screenId, fileName, site, entry) =>
    db
      .prepare(
        `INSERT INTO versions (screen_id, round, original_name, stored_name, kind, site_token, entry, asset_base, after_approval)
         VALUES (?, ?, ?, ?, 'html', ?, ?, ?, ?)`,
      )
      .run(
        screenId,
        Math.min(uploadRound(p), p.max_rounds + 1),
        fileName,
        site.storedName,
        token(18),
        entry,
        site.assetBase ?? null,
        afterApproval(p),
      );

  /** Earlier HTML uploads in this project (the root of each group) that a new upload could draw files from. */
  const siteCandidates = (p) =>
    q.screens
      .all(p.id)
      .map((sc) => latestVersion(sc.id))
      .filter((v) => v?.kind === 'html')
      .map((v) => v.asset_base || v.stored_name);

  const latestVersion = (screenId) => db.prepare('SELECT * FROM versions WHERE screen_id = ? ORDER BY id DESC LIMIT 1').get(screenId);

  /** Runs fn in a transaction; if it fails, deletes the site folder that was just unpacked. */
  const withSite = (site, fn) => {
    try {
      return tx(db, fn);
    } catch (err) {
      removeStored(site.storedName);
      throw err;
    }
  };

  /**
   * Places an unpacked HTML upload: pages whose file name matches an existing review page get a new
   * version of it (preferring the pages of the same earlier upload), and the rest become new pages.
   * With a target (its "Upload new version" button), the target is always updated.
   */
  const placeSite = (p, site, fileName, { target, title, note = '' } = {}) => {
    const group = (v) => v && (v.asset_base || v.stored_name);
    const existing = q.screens
      .all(p.id)
      .map((sc) => ({ screen: sc, version: latestVersion(sc.id) }))
      .filter(({ version }) => version?.kind === 'html' && site.pages.includes(version.entry));
    const overlap = (g) => new Set(existing.filter((e) => group(e.version) === g).map((e) => e.version.entry)).size;
    const targetVersion = target && latestVersion(target.id);
    const preferred =
      targetVersion?.kind === 'html'
        ? group(targetVersion)
        : existing.map((e) => group(e.version)).sort((a, b) => overlap(b) - overlap(a))[0];
    // Same upload first, then any other page with that file name (e.g. one added on its own later).
    existing.sort((a, b) => (group(b.version) === preferred) - (group(a.version) === preferred));

    const updated = [];
    const added = [];
    const claimed = new Set();
    const updatedIds = new Set();
    withSite(site, () => {
      for (const { screen, version } of existing) {
        if (claimed.has(version.entry) || updatedIds.has(screen.id)) continue;
        insertSiteVersion(p, screen.id, fileName, site, version.entry);
        claimed.add(version.entry);
        updatedIds.add(screen.id);
        updated.push(screen.title);
      }
      if (target && !updatedIds.has(target.id)) {
        const entry = site.pages.find((pg) => !claimed.has(pg)) ?? site.entry;
        insertSiteVersion(p, target.id, fileName, site, entry);
        claimed.add(entry);
        updated.push(target.title);
      }
      const rest = site.pages.filter((pg) => !claimed.has(pg));
      if (!target && !updated.length && rest.length <= 1) {
        // A single new page keeps the title given for it.
        insertSiteVersion(p, createScreen(p, title || pageTitle(site.entry), note), fileName, site, site.entry);
        added.push(title || pageTitle(site.entry));
      } else if (site.pages.length > 1) {
        for (const page of rest) {
          insertSiteVersion(p, createScreen(p, pageTitle(page)), fileName, site, page);
          added.push(pageTitle(page));
        }
      }
    });
    return { updated, added };
  };

  const versionNote = (p, fileName, updated, added) => {
    let note = `New ${uploadLabel(p)} from ${fileName}: updated ${updated.join(', ')}`;
    if (added.length) note += `; added new page${added.length === 1 ? '' : 's'} ${added.join(', ')}`;
    return `${note}.`;
  };

  /** New version of an HTML page from its "Upload new version" button. */
  const replaceSite = (p, target, file) => {
    const site = linkToEarlierSite(storeSite(file), siteCandidates(p));
    const fileName = file.originalname.slice(0, 200);
    const { updated, added } = placeSite(p, site, fileName, { target });
    return { note: versionNote(p, fileName, updated, added), site };
  };

  /** Added a page after the client submitted: point out that reopening the round lets them review it now. */
  const lateAdditionNote = (p, titles) =>
    p.stage === 'revising'
      ? `${titles.join(', ')} added for round ${Math.min(p.current_round + 1, p.max_rounds)}. The client already submitted round ${p.current_round}; to have ${titles.length === 1 ? 'it' : 'them'} reviewed in round ${p.current_round}, click “Reopen round ${p.current_round}” above.`
      : undefined;

  const uploadWarning = (fileName, result) => {
    const m = result?.missing;
    if (!m || (!m.total && !m.computerPaths.length && !m.pages.length)) return undefined;
    return { file: fileName, ...m };
  };

  app.post('/api/projects/:projectId/screens', requireUser, upload.single('file'), (req, res) => {
    const p = ownedProject(req);
    // No title given: name the page after the file, the same way the upload page does (about.html -> "About").
    const title =
      cleanName(req.body.title) || cleanName(req.file ? pageTitle(req.file.originalname.replace(/\.(pdf|zip)$/i, '')) : '');
    if (!title) fail(400, 'Give the page a title');
    const fileName = req.file?.originalname?.slice(0, 200);

    // HTML/zip: a zip with several pages becomes one review page per HTML file, all sharing the same upload.
    // Pages that already exist (same file name) get a new version instead of a duplicate page, so dropping
    // the revised zip here works the same as "Upload new version".
    if (req.file && (isZipName(fileName) || isHtmlName(fileName))) {
      const site = linkToEarlierSite(storeSite(req.file), siteCandidates(p));
      const { updated, added } = placeSite(p, site, fileName, {
        title,
        note: String(req.body.note ?? '').slice(0, 1000),
      });
      let note;
      if (updated.length) {
        note = versionNote(p, fileName, updated, added);
        logEvent(p, req.user.name, 'version_uploaded', note);
      } else if (added.length > 1) {
        note = `${fileName} has ${added.length} pages, so it was added as ${added.length} review pages: ${added.join(', ')}.`;
        logEvent(p, req.user.name, 'screen_added', `${fileName} added as ${added.length} pages: ${added.join(', ')}`);
      } else {
        logEvent(p, req.user.name, 'screen_added', `Page "${added[0]}" added`);
      }
      return res.json({
        ...projectBundle(q.project.get(p.id), { forClient: false }),
        upload_warning: uploadWarning(fileName, site),
        upload_note: [note, added.length ? lateAdditionNote(p, added) : undefined].filter(Boolean).join(' ') || undefined,
      });
    }

    const result = tx(db, () => {
      const pos = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM screens WHERE project_id = ?').get(p.id).n;
      const { lastInsertRowid } = db
        .prepare('INSERT INTO screens (project_id, title, note, position) VALUES (?, ?, ?, ?)')
        .run(p.id, title, String(req.body.note ?? '').slice(0, 1000), pos);
      return req.file ? addVersion(p, Number(lastInsertRowid), req.file) : {};
    });
    logEvent(p, req.user.name, 'screen_added', `Page "${title}" added`);
    res.json({
      ...projectBundle(q.project.get(p.id), { forClient: false }),
      upload_warning: uploadWarning(req.file?.originalname, result),
      upload_note: lateAdditionNote(p, [title]),
    });
  });

  app.patch('/api/projects/:projectId/screens/:screenId', requireUser, (req, res) => {
    const p = ownedProject(req);
    const s = q.screen.get(Number(req.params.screenId), p.id) ?? fail(404, 'Page not found');
    db.prepare('UPDATE screens SET title = ?, note = ? WHERE id = ?').run(
      req.body.title !== undefined ? cleanName(req.body.title) || s.title : s.title,
      req.body.note !== undefined ? String(req.body.note).slice(0, 1000) : s.note,
      s.id,
    );
    res.json(projectBundle(q.project.get(p.id), { forClient: false }));
  });

  app.post('/api/projects/:projectId/reorder', requireUser, (req, res) => {
    const p = ownedProject(req);
    const move = db.prepare('UPDATE screens SET position = ? WHERE id = ? AND project_id = ?');
    tx(db, () => (req.body.order ?? []).forEach((id, i) => move.run(i, Number(id), p.id)));
    res.json(projectBundle(q.project.get(p.id), { forClient: false }));
  });

  /** Deletes pages with their versions, comments and files; returns the titles removed. */
  const deleteScreens = (p, screens) => {
    const files = [];
    const versionFiles = db.prepare('SELECT stored_name FROM versions WHERE screen_id = ?');
    const attachmentFiles = db.prepare(
      'SELECT a.stored_name FROM attachments a JOIN comments c ON c.id = a.comment_id WHERE c.screen_id = ?',
    );
    const remove = db.prepare('DELETE FROM screens WHERE id = ? AND project_id = ?');
    tx(db, () => {
      for (const s of screens) {
        files.push(...versionFiles.all(s.id), ...attachmentFiles.all(s.id));
        remove.run(s.id, p.id);
      }
    });
    // Pages split from one zip share its folder; only remove it once no page uses it.
    const stillUsed = db.prepare('SELECT 1 FROM versions WHERE stored_name = ? OR asset_base = ? LIMIT 1');
    for (const f of new Set(files.map((f) => f.stored_name))) if (!stillUsed.get(f, f)) removeStored(f);
  };

  app.delete('/api/projects/:projectId/screens/:screenId', requireUser, (req, res) => {
    const p = ownedProject(req);
    const s = q.screen.get(Number(req.params.screenId), p.id) ?? fail(404, 'Page not found');
    // After approval the approved pages are the record; only a page added since then can be removed.
    if (p.stage === 'approved' && db.prepare('SELECT 1 FROM versions WHERE screen_id = ? AND after_approval = 0').get(s.id)) {
      fail(409, 'This page was approved by the client, so it can’t be deleted');
    }
    deleteScreens(p, [s]);
    logEvent(p, req.user.name, 'screen_removed', `Page "${s.title}" removed`);
    res.json(projectBundle(q.project.get(p.id), { forClient: false }));
  });

  /** Removes several pages at once: `{ all: true }` or `{ ids: [...] }`. */
  app.post('/api/projects/:projectId/screens/bulk-delete', requireUser, (req, res) => {
    const p = ownedProject(req);
    if (p.stage === 'approved') fail(400, 'This project is approved, so its pages can no longer be deleted');
    const all = db.prepare('SELECT * FROM screens WHERE project_id = ? ORDER BY position').all(p.id);
    const ids = new Set((Array.isArray(req.body.ids) ? req.body.ids : []).map(Number));
    const screens = req.body.all === true ? all : all.filter((s) => ids.has(s.id));
    if (!screens.length) fail(400, 'Choose at least one page to delete');
    deleteScreens(p, screens);
    const msg =
      screens.length === all.length
        ? `All ${screens.length} page${screens.length === 1 ? '' : 's'} removed`
        : `${screens.length} page${screens.length === 1 ? '' : 's'} removed: ${screens.map((s) => `"${s.title}"`).join(', ')}`;
    logEvent(p, req.user.name, 'screen_removed', msg);
    res.json(projectBundle(q.project.get(p.id), { forClient: false }));
  });

  app.post(
    '/api/projects/:projectId/screens/:screenId/versions',
    requireUser,
    upload.single('file'),
    (req, res) => {
      const p = ownedProject(req);
      const s = q.screen.get(Number(req.params.screenId), p.id) ?? fail(404, 'Page not found');
      const fileName = req.file?.originalname?.slice(0, 200) ?? '';
      if (req.file && (isZipName(fileName) || isHtmlName(fileName))) {
        const { note, site } = replaceSite(p, s, req.file);
        logEvent(p, req.user.name, 'version_uploaded', note);
        return res.json({
          ...projectBundle(q.project.get(p.id), { forClient: false }),
          upload_warning: uploadWarning(fileName, site),
          upload_note: note,
        });
      }
      const result = addVersion(p, s.id, req.file);
      logEvent(p, req.user.name, 'version_uploaded', `New ${uploadLabel(p)} of "${s.title}" uploaded`);
      res.json({
        ...projectBundle(q.project.get(p.id), { forClient: false }),
        upload_warning: uploadWarning(req.file?.originalname, result),
      });
    },
  );

  // ---------- agency: comments ----------

  /** Status/reply changes made by the agency, from the dashboard or a team link. */
  function updateComment(p, req) {
    const c = q.comment.get(Number(req.params.commentId), p.id) ?? fail(404, 'Comment not found');
    const status = req.body.status !== undefined ? String(req.body.status) : c.status;
    if (!['open', 'done', 'wontfix'].includes(status)) fail(400, 'Unknown status');
    const reply = req.body.agency_reply !== undefined ? String(req.body.agency_reply).trim().slice(0, 4000) : c.agency_reply;
    const important = req.body.reply_important !== undefined ? (req.body.reply_important ? 1 : 0) : c.reply_important;
    // A new or changed reply (or one newly marked important) counts as unread by the client again.
    const fresh = reply !== c.agency_reply || (important && !c.reply_important);
    db.prepare(
      `UPDATE comments SET status = ?, agency_reply = ?, reply_important = ?,
         status_changed_at = CASE WHEN status = ? THEN status_changed_at ELSE datetime('now') END,
         replied_at = CASE WHEN ? THEN datetime('now') ELSE replied_at END,
         reply_seen_at = CASE WHEN ? THEN NULL ELSE reply_seen_at END,
         reply_seen_by = CASE WHEN ? THEN NULL ELSE reply_seen_by END
       WHERE id = ?`,
    ).run(status, reply, reply ? important : 0, status, fresh ? 1 : 0, fresh ? 1 : 0, fresh ? 1 : 0, c.id);
    // The team has seen the client's answer (they clicked Seen, or they replied again).
    if (c.client_reply && (req.body.client_reply_seen || reply !== c.agency_reply)) {
      db.prepare(`UPDATE comments SET client_reply_seen_at = datetime('now') WHERE id = ? AND client_reply_seen_at IS NULL`).run(c.id);
    }
  }

  app.patch('/api/projects/:projectId/comments/:commentId', requireUser, (req, res) => {
    const p = ownedProject(req);
    updateComment(p, req);
    res.json(projectBundle(q.project.get(p.id), { forClient: false }));
  });

  // ---------- agency team link (from notification emails, no sign-in) ----------

  app.get('/api/team/:teamToken', (req, res) => {
    res.json(projectBundle(teamProject(req), { forClient: false }));
  });

  app.patch('/api/team/:teamToken/comments/:commentId', (req, res) => {
    const p = teamProject(req);
    updateComment(p, req);
    res.json(projectBundle(q.project.get(p.id), { forClient: false }));
  });

  app.get('/api/team/:teamToken/versions/:versionId/file', (req, res) => {
    const p = teamProject(req);
    const v = q.version.get(Number(req.params.versionId), p.id) ?? fail(404, 'File not found');
    sendStored(res, v.stored_name, 'application/pdf', v.original_name);
  });

  app.get('/api/team/:teamToken/attachments/:attachmentId', (req, res) => {
    const p = teamProject(req);
    const a = q.attachment.get(Number(req.params.attachmentId), p.id) ?? fail(404, 'File not found');
    sendStored(res, a.stored_name, a.mime);
  });

  // ---------- impact dashboard ----------

  const impactFor = (req) => {
    const raw = db.prepare('SELECT impact_settings FROM users WHERE id = ?').get(req.user.id)?.impact_settings;
    return computeImpact(db, req.user.id, readImpactSettings(raw));
  };
  app.get('/api/impact', requireUser, (req, res) => res.json(impactFor(req)));
  app.put('/api/impact/settings', requireUser, (req, res) => {
    const current = readImpactSettings(db.prepare('SELECT impact_settings FROM users WHERE id = ?').get(req.user.id)?.impact_settings);
    const next = { ...current, ...cleanImpactSettings(req.body ?? {}) };
    db.prepare('UPDATE users SET impact_settings = ? WHERE id = ?').run(JSON.stringify(next), req.user.id);
    res.json(impactFor(req));
  });
  app.get('/api/impact.csv', requireUser, (req, res) => {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="portal-impact-by-month.csv"');
    res.send(impactCsv(impactFor(req)));
  });

  // ---------- AI design review (internal) ----------

  const aiRow = (r) =>
    r && {
      ...r,
      result: r.result ? JSON.parse(r.result) : null,
      ratings: JSON.parse(r.ratings || '{}'),
    };

  app.get('/api/ai/status', requireUser, (req, res) => {
    const me = db.prepare('SELECT ai_principles FROM users WHERE id = ?').get(req.user.id);
    res.json({
      configured: aiReady(),
      model: AI_MODEL,
      principles: me?.ai_principles ?? '',
      industries: Object.entries(INDUSTRIES).map(([key, v]) => ({ key, label: v.label })),
    });
  });

  app.put('/api/ai/principles', requireUser, (req, res) => {
    db.prepare('UPDATE users SET ai_principles = ? WHERE id = ?').run(String(req.body.principles ?? '').slice(0, 6000), req.user.id);
    res.json({ ok: true });
  });

  app.get('/api/projects/:projectId/ai-reviews', requireUser, (req, res) => {
    const p = ownedProject(req);
    const rows = db.prepare('SELECT * FROM ai_reviews WHERE project_id = ? ORDER BY id DESC').all(p.id).map(aiRow);
    res.json({ reviews: rows, industry: p.ai_industry, brief: p.ai_brief });
  });

  app.post('/api/projects/:projectId/screens/:screenId/ai-review', requireUser, (req, res) => {
    const p = ownedProject(req);
    if (!aiReady()) fail(503, 'AI review isn’t set up yet: add ANTHROPIC_API_KEY to the server’s environment variables');
    const s = q.screen.get(Number(req.params.screenId), p.id) ?? fail(404, 'Page not found');
    const version = latestVersion(s.id) ?? fail(400, 'Upload a design for this page first');
    const industry = INDUSTRIES[req.body.industry] ? req.body.industry : p.ai_industry || 'corporate';
    const brief = req.body.brief !== undefined ? String(req.body.brief).slice(0, 4000) : p.ai_brief;
    db.prepare('UPDATE projects SET ai_industry = ?, ai_brief = ? WHERE id = ?').run(industry, brief, p.id);
    if (db.prepare(`SELECT 1 FROM ai_reviews WHERE screen_id = ? AND status = 'running' AND created_at > datetime('now', '-15 minutes')`).get(s.id)) {
      fail(409, 'A review of this page is already running');
    }

    // Other pages of the site, and where this page links to, so the review can comment on the flow.
    const others = q.screens.all(p.id).filter((o) => o.id !== s.id).map((o) => ({ title: o.title, v: latestVersion(o.id) }));
    const siteContext = others.length
      ? others.map((o) => `- ${o.title}${o.v?.entry ? ` (${o.v.entry})` : ''}`).join('\n')
      : '';
    const principles = db.prepare('SELECT ai_principles FROM users WHERE id = ?').get(req.user.id)?.ai_principles ?? '';
    const request = buildReviewRequest({ project: p, screen: s, version, siteContext, principles, industry, brief });

    const { lastInsertRowid } = db
      .prepare('INSERT INTO ai_reviews (project_id, screen_id, version_id, industry, created_by, model) VALUES (?, ?, ?, ?, ?, ?)')
      .run(p.id, s.id, version.id, industry, req.user.name, AI_MODEL);
    const id = Number(lastInsertRowid);
    // Runs in the background (a review takes a minute or two); the page polls for the result.
    Promise.resolve()
      .then(() => aiReviewer(request))
      .then(({ result, usage, model }) => {
        db.prepare(
          `UPDATE ai_reviews SET status = 'done', result = ?, model = ?, input_tokens = ?, output_tokens = ?, finished_at = datetime('now') WHERE id = ?`,
        ).run(JSON.stringify(tidyResult(result, request.checklist)), model ?? AI_MODEL, usage?.input_tokens ?? null, usage?.output_tokens ?? null, id);
      })
      .catch((err) => {
        console.error(`[ai review ${id}]`, err);
        db.prepare(`UPDATE ai_reviews SET status = 'error', error = ?, finished_at = datetime('now') WHERE id = ?`).run(
          String(err?.message || err).slice(0, 500),
          id,
        );
      });
    res.json({ review: aiRow(db.prepare('SELECT * FROM ai_reviews WHERE id = ?').get(id)) });
  });

  app.get('/api/projects/:projectId/ai-reviews/:reviewId', requireUser, (req, res) => {
    const p = ownedProject(req);
    const r = db.prepare('SELECT * FROM ai_reviews WHERE id = ? AND project_id = ?').get(Number(req.params.reviewId), p.id);
    res.json({ review: aiRow(r ?? fail(404, 'Review not found')) });
  });

  /** The team's 👍 / 👎 on one finding or checklist item ("finding:2", "check:proof"), to judge the reviews. */
  app.post('/api/projects/:projectId/ai-reviews/:reviewId/rate', requireUser, (req, res) => {
    const p = ownedProject(req);
    const r = db.prepare('SELECT * FROM ai_reviews WHERE id = ? AND project_id = ?').get(Number(req.params.reviewId), p.id) ?? fail(404, 'Review not found');
    const key = String(req.body.key ?? '').slice(0, 80) || fail(400, 'Missing item');
    const verdict = ['useful', 'not_useful'].includes(req.body.verdict) ? req.body.verdict : null;
    const ratings = JSON.parse(r.ratings || '{}');
    if (verdict) ratings[key] = verdict;
    else delete ratings[key];
    db.prepare('UPDATE ai_reviews SET ratings = ? WHERE id = ?').run(JSON.stringify(ratings), r.id);
    res.json({ review: aiRow(db.prepare('SELECT * FROM ai_reviews WHERE id = ?').get(r.id)) });
  });

  // ---------- prospect preview links ----------

  const PREVIEW_MAX_DAYS = 60;
  /** A preview link that still works (not expired, not revoked), or null. */
  const livePreview = (tok) =>
    db
      .prepare(`SELECT * FROM preview_links WHERE token = ? AND revoked_at IS NULL AND expires_at > datetime('now')`)
      .get(String(tok)) ?? null;
  const previewLinks = (p) =>
    db
      .prepare('SELECT * FROM preview_links WHERE project_id = ? ORDER BY id DESC')
      .all(p.id)
      .map((l) => ({
        ...l,
        views: db.prepare('SELECT name, viewed_at FROM preview_views WHERE link_id = ? ORDER BY id DESC').all(l.id),
      }));

  app.get('/api/projects/:projectId/previews', requireUser, (req, res) => {
    res.json({ links: previewLinks(ownedProject(req)) });
  });

  app.post('/api/projects/:projectId/previews', requireUser, (req, res) => {
    const p = ownedProject(req);
    const days = Math.round(Number(req.body.days ?? PREVIEW_MAX_DAYS));
    if (!(days >= 1 && days <= PREVIEW_MAX_DAYS)) fail(400, `A preview link can last 1 to ${PREVIEW_MAX_DAYS} days`);
    const label = cleanName(req.body.label);
    db.prepare(
      `INSERT INTO preview_links (project_id, token, label, expires_at) VALUES (?, ?, ?, datetime('now', ?))`,
    ).run(p.id, token(18), label, `+${days} days`);
    logEvent(p, req.user.name, 'preview_created', `Preview link created${label ? ` for ${label}` : ''} (valid ${days} day${days === 1 ? '' : 's'})`);
    res.json({ links: previewLinks(p) });
  });

  app.delete('/api/projects/:projectId/previews/:linkId', requireUser, (req, res) => {
    const p = ownedProject(req);
    db.prepare(`UPDATE preview_links SET revoked_at = datetime('now') WHERE id = ? AND project_id = ? AND revoked_at IS NULL`).run(
      Number(req.params.linkId),
      p.id,
    );
    res.json({ links: previewLinks(p) });
  });

  /** Gives a link (expired, turned off or still running) a fresh 1–60 days from now, keeping the same address. */
  app.post('/api/projects/:projectId/previews/:linkId/extend', requireUser, (req, res) => {
    const p = ownedProject(req);
    const days = Math.round(Number(req.body.days ?? PREVIEW_MAX_DAYS));
    if (!(days >= 1 && days <= PREVIEW_MAX_DAYS)) fail(400, `A preview link can last 1 to ${PREVIEW_MAX_DAYS} days`);
    const link =
      db.prepare('SELECT * FROM preview_links WHERE id = ? AND project_id = ?').get(Number(req.params.linkId), p.id) ??
      fail(404, 'Preview link not found');
    db.prepare(`UPDATE preview_links SET expires_at = datetime('now', ?), revoked_at = NULL WHERE id = ?`).run(`+${days} days`, link.id);
    logEvent(p, req.user.name, 'preview_extended', `Preview link${link.label ? ` for ${link.label}` : ''} extended by ${days} day${days === 1 ? '' : 's'}`);
    res.json({ links: previewLinks(p) });
  });

  /** The project as a prospect sees it: the latest version of each page and nothing else. */
  const previewBundle = (link) => {
    const p = q.project.get(link.project_id);
    const owner = db.prepare('SELECT name FROM users WHERE id = ?').get(p.owner_id);
    const screens = q.screens
      .all(p.id)
      .map((s) => {
        const v = latestVersion(s.id);
        if (!v) return null;
        const version = {
          id: v.id,
          kind: v.kind,
          entry: v.entry,
          original_name: v.original_name,
          ...(v.kind === 'html' && { site_token: `pv.${link.token}.${v.id}`, site_group: v.asset_base || v.stored_name }),
        };
        return { id: s.id, title: s.title, note: s.note, position: s.position, versions: [version], current_version: version };
      })
      .filter(Boolean);
    return {
      project: { name: p.name, client_name: p.client_name, agency_name: owner?.name ?? '', stage: 'preview', current_round: 1, max_rounds: p.max_rounds },
      screens,
      expires_at: link.expires_at,
      label: link.label,
    };
  };
  /** The working link, or an error that says why not: unknown address, turned off, or expired (and when). */
  const previewLink = (req) => {
    const live = livePreview(req.params.previewToken);
    if (live) return live;
    const any = db.prepare('SELECT * FROM preview_links WHERE token = ?').get(String(req.params.previewToken));
    if (!any) fail(404, 'We couldn’t find this preview link. Please check that the whole link was copied, or ask for a new one.');
    if (any.revoked_at) fail(410, 'This preview link has been turned off. Please ask for a new one.');
    fail(410, `This preview link expired on ${new Date(`${any.expires_at.replace(' ', 'T')}Z`).toUTCString().slice(5, 16)}. Please ask for a new one.`);
  };
  // Never let a browser or proxy keep an old "expired" answer after the link is extended.
  app.use('/api/preview', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get('/api/preview/:previewToken', (req, res) => {
    res.json(previewBundle(previewLink(req)));
  });

  app.post('/api/preview/:previewToken/view', (req, res) => {
    const link = previewLink(req);
    const name = cleanName(req.body.name) || fail(400, 'Please enter your name');
    const owner = db.prepare('SELECT owner_id FROM projects WHERE id = ?').get(link.project_id)?.owner_id;
    if (!isOwnerVisit(req, owner)) db.prepare('INSERT INTO preview_views (link_id, name) VALUES (?, ?)').run(link.id, name);
    res.json(previewBundle(link));
  });

  app.get('/api/preview/:previewToken/versions/:versionId/file', (req, res) => {
    const link = previewLink(req);
    const v = q.version.get(Number(req.params.versionId), link.project_id) ?? fail(404, 'File not found');
    sendStored(res, v.stored_name, 'application/pdf', v.original_name);
  });

  // ---------- feedback export ----------

  /** One document with every comment, page by page: ?format=docx|html&round=all|N&open=1 */
  const sendExport = async (req, res, p) => {
    const round = req.query.round && req.query.round !== 'all' ? Number(req.query.round) || fail(400, 'Unknown round') : 'all';
    const data = collectFeedback(db, p, { round, onlyOpen: req.query.open === '1' });
    data.project = { ...p, agency_name: db.prepare('SELECT name FROM users WHERE id = ?').get(p.owner_id)?.name ?? '' };
    const read = (a) => {
      try {
        return fs.readFileSync(path.join(UPLOAD_DIR, a.stored_name));
      } catch {
        return null;
      }
    };
    const disposition = (kind, name) =>
      `${kind}; filename="${name.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    res.setHeader('Cache-Control', 'private, no-store');
    logEvent(p, req.user?.name ?? 'Team', 'exported', `Feedback exported as ${req.query.format === 'html' ? 'PDF / print' : 'Word'}`);
    if (req.query.format === 'html') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Disposition', disposition('inline', exportFileName(data, 'html')));
      return res.send(toHtml(data, read));
    }
    const buf = await toDocx(data, read);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', disposition('attachment', exportFileName(data, 'docx')));
    res.send(buf);
  };
  app.get('/api/projects/:projectId/export', requireUser, (req, res) => sendExport(req, res, ownedProject(req)));
  app.get('/api/team/:teamToken/export', (req, res) => sendExport(req, res, teamProject(req)));

  // ---------- files ----------

  const sendStored = (res, storedName, mime, downloadName) => {
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (downloadName) res.setHeader('Content-Disposition', `inline; filename="${downloadName.replace(/"/g, '')}"`);
    res.sendFile(path.join(UPLOAD_DIR, storedName));
  };

  app.get('/api/projects/:projectId/versions/:versionId/file', requireUser, (req, res) => {
    const p = ownedProject(req);
    const v = q.version.get(Number(req.params.versionId), p.id) ?? fail(404, 'File not found');
    sendStored(res, v.stored_name, 'application/pdf', v.original_name);
  });

  app.get('/api/projects/:projectId/attachments/:attachmentId', requireUser, (req, res) => {
    const p = ownedProject(req);
    const a = q.attachment.get(Number(req.params.attachmentId), p.id) ?? fail(404, 'File not found');
    sendStored(res, a.stored_name, a.mime);
  });

  app.get('/api/share/:token/versions/:versionId/file', (req, res) => {
    const p = sharedProject(req);
    const v = q.version.get(Number(req.params.versionId), p.id) ?? fail(404, 'File not found');
    sendStored(res, v.stored_name, 'application/pdf', v.original_name);
  });

  app.get('/api/share/:token/attachments/:attachmentId', (req, res) => {
    const p = sharedProject(req);
    const a = q.attachment.get(Number(req.params.attachmentId), p.id) ?? fail(404, 'File not found');
    sendStored(res, a.stored_name, a.mime);
  });

  // ---------- client (share link, no account) ----------

  app.get('/api/share/:token', (req, res) => {
    res.json(projectBundle(sharedProject(req), { forClient: true }));
  });

  app.post('/api/share/:token/join', (req, res) => {
    const p = sharedProject(req);
    const name = cleanName(req.body.name);
    if (!name) fail(400, 'Please enter your name');
    logEvent(p, name, 'joined', `${name} opened the review`);
    recordShareView(req, p, name);
    res.json({ ok: true });
  });

  /** A returning reviewer (name remembered in their browser) opened the link again; sent once per browser session. */
  app.post('/api/share/:token/visit', (req, res) => {
    const p = sharedProject(req);
    const name = cleanName(req.body.name) || fail(400, 'Please enter your name');
    recordShareView(req, p, name);
    res.json({ ok: true });
  });

  app.post('/api/share/:token/comments', imageUpload.array('images', 6), (req, res) => {
    const p = sharedProject(req);
    const cleanup = () => (req.files ?? []).forEach((f) => fs.rmSync(f.path, { force: true }));
    try {
      if (!clientCanComment(p)) fail(409, 'This round is closed for comments');
      if (isExtendedRound(p) && p.terms_ack_round !== p.current_round) fail(409, 'Please accept the terms for this round first');
      const author = cleanName(req.body.author_name) || fail(400, 'Please enter your name first');
      const s = q.screen.get(Number(req.body.screen_id), p.id) ?? fail(404, 'Page not found');
      const kind = PRESET_KINDS.includes(req.body.kind) ? req.body.kind : fail(400, 'Unknown comment type');
      const body = String(req.body.body ?? '').trim().slice(0, 5000);
      if ((kind === 'change' || kind === 'question') && !body && !req.files?.length) {
        fail(400, 'Tell us a bit more so we can get it right');
      }
      const clamp = (n) => Math.min(1, Math.max(0, Number(n) || 0));
      const version = db.prepare('SELECT id FROM versions WHERE screen_id = ? ORDER BY id DESC LIMIT 1').get(s.id);
      const anchor = parseAnchor(req.body.anchor);
      const device = DEVICES.includes(req.body.device) ? req.body.device : null;
      const files = (req.files ?? []).map((f) => ({
        stored: storedUpload(f, ['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
        mime: f.mimetype,
      }));
      tx(db, () => {
        const { lastInsertRowid } = db
          .prepare(
            `INSERT INTO comments (project_id, screen_id, version_id, round, pdf_page, x, y, kind, body, author_name, anchor, device)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            p.id,
            s.id,
            version?.id ?? null,
            p.current_round,
            Math.max(1, Number(req.body.pdf_page) || 1),
            clamp(req.body.x),
            clamp(req.body.y),
            kind,
            body,
            author,
            anchor ? JSON.stringify(anchor) : null,
            device,
          );
        const addAtt = db.prepare('INSERT INTO attachments (comment_id, stored_name, mime) VALUES (?, ?, ?)');
        for (const f of files) addAtt.run(Number(lastInsertRowid), f.stored, f.mime);
      });
    } catch (err) {
      cleanup();
      throw err;
    }
    res.json(projectBundle(q.project.get(p.id), { forClient: true }));
  });

  /** The client answers the team's reply, e.g. "Could you confirm if it should be free?" */
  app.post('/api/share/:token/comments/:commentId/answer', (req, res) => {
    const p = sharedProject(req);
    const author = cleanName(req.body.author_name) || fail(400, 'Please enter your name first');
    const c = q.comment.get(Number(req.params.commentId), p.id) ?? fail(404, 'Comment not found');
    if (!c.agency_reply) fail(409, 'The team hasn’t replied to this comment yet');
    const body = String(req.body.body ?? '').trim().slice(0, 4000);
    if (!body) fail(400, 'Write your answer first');
    db.prepare(
      `UPDATE comments SET client_reply = ?, client_reply_by = ?, client_reply_at = datetime('now'), client_reply_seen_at = NULL,
         reply_seen_at = COALESCE(reply_seen_at, datetime('now')), reply_seen_by = COALESCE(reply_seen_by, ?)
       WHERE id = ?`,
    ).run(body, author, author, c.id);
    const screen = db.prepare('SELECT title FROM screens WHERE id = ?').get(c.screen_id);
    logEvent(p, author, 'client_answered', `${author} answered the team’s reply on ${screen?.title ?? 'a page'}: “${body.slice(0, 80)}${body.length > 80 ? '…' : ''}”`);
    res.json(projectBundle(q.project.get(p.id), { forClient: true }));
  });

  /** The client accepts the extended round's terms before reviewing it. */
  app.post('/api/share/:token/accept-terms', (req, res) => {
    const p = sharedProject(req);
    const name = cleanName(req.body.author_name) || fail(400, 'Please enter your name first');
    if (!isExtendedRound(p) || p.stage !== 'review') fail(409, 'There are no terms to accept right now');
    if (p.terms_ack_round !== p.current_round) {
      db.prepare(`UPDATE projects SET terms_ack_round = ?, terms_ack_by = ?, terms_ack_at = datetime('now') WHERE id = ?`).run(
        p.current_round,
        name,
        p.id,
      );
      logEvent(p, name, 'terms_accepted', `${name} accepted the terms of the extended support round`);
    }
    res.json(projectBundle(q.project.get(p.id), { forClient: true }));
  });

  /** The client confirms they've read the team's replies ("Got it"). */
  app.post('/api/share/:token/replies/seen', (req, res) => {
    const p = sharedProject(req);
    const author = cleanName(req.body.author_name) || fail(400, 'Please enter your name first');
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 500);
    const mark = db.prepare(
      `UPDATE comments SET reply_seen_at = datetime('now'), reply_seen_by = ?
       WHERE id = ? AND project_id = ? AND agency_reply != '' AND reply_seen_at IS NULL`,
    );
    tx(db, () => ids.forEach((id) => mark.run(author, id, p.id)));
    res.json(projectBundle(q.project.get(p.id), { forClient: true }));
  });

  app.delete('/api/share/:token/comments/:commentId', (req, res) => {
    const p = sharedProject(req);
    const c = q.comment.get(Number(req.params.commentId), p.id) ?? fail(404, 'Comment not found');
    if (!clientCanComment(p) || c.round !== p.current_round) fail(409, 'Comments from a submitted round can’t be changed');
    if (c.author_name !== cleanName(req.body.author_name)) fail(403, 'You can only remove your own comments');
    const files = db.prepare('SELECT stored_name FROM attachments WHERE comment_id = ?').all(c.id);
    db.prepare('DELETE FROM comments WHERE id = ?').run(c.id);
    for (const f of files) removeStored(f.stored_name);
    res.json(projectBundle(q.project.get(p.id), { forClient: true }));
  });

  app.post('/api/share/:token/screens/:screenId/reviewed', (req, res) => {
    const p = sharedProject(req);
    const s = q.screen.get(Number(req.params.screenId), p.id) ?? fail(404, 'Page not found');
    const name = cleanName(req.body.author_name) || fail(400, 'Please enter your name first');
    if (req.body.reviewed === false) {
      db.prepare('DELETE FROM screen_reviews WHERE screen_id = ? AND round = ? AND reviewer_name = ?').run(
        s.id,
        p.current_round,
        name,
      );
    } else {
      db.prepare(
        'INSERT OR IGNORE INTO screen_reviews (project_id, screen_id, round, reviewer_name) VALUES (?, ?, ?, ?)',
      ).run(p.id, s.id, p.current_round, name);
    }
    res.json(projectBundle(q.project.get(p.id), { forClient: true }));
  });

  app.post('/api/share/:token/submit', (req, res) => {
    const p = sharedProject(req);
    if (p.stage !== 'review') fail(409, 'This round has already been submitted');
    const name = cleanName(req.body.author_name) || fail(400, 'Please enter your name first');
    const unreviewed = db
      .prepare(
        `SELECT COUNT(*) AS n FROM screens s
         WHERE s.project_id = ?
           AND EXISTS (SELECT 1 FROM versions v WHERE v.screen_id = s.id)
           AND NOT EXISTS (SELECT 1 FROM screen_reviews r
                           WHERE r.screen_id = s.id AND r.round = ? AND r.reviewer_name = ?)`,
      )
      .get(p.id, p.current_round, name).n;
    if (unreviewed > 0) fail(409, 'Please review every page before submitting this round');
    const count = db
      .prepare('SELECT COUNT(*) AS n FROM comments WHERE project_id = ? AND round = ?')
      .get(p.id, p.current_round).n;
    db.prepare(`UPDATE projects SET stage = 'revising' WHERE id = ?`).run(p.id);
    logEvent(
      p,
      name,
      'round_submitted',
      `${name} submitted round ${p.current_round} of ${p.max_rounds} with ${count} comment${count === 1 ? '' : 's'}`,
    );
    res.json(projectBundle(q.project.get(p.id), { forClient: true }));
    notifyRoundSubmitted(p, name, baseUrl(req));
  });

  app.post('/api/share/:token/approve', (req, res) => {
    const p = sharedProject(req);
    if (p.stage !== 'final') fail(409, 'There is no final design waiting for approval');
    const name = cleanName(req.body.author_name) || fail(400, 'Please enter your name first');
    db.prepare(`UPDATE projects SET stage = 'approved', approved_by = ?, approved_at = datetime('now') WHERE id = ?`).run(
      name,
      p.id,
    );
    logEvent(p, name, 'approved', `${name} approved the final design — development can start 🚀`);
    res.json(projectBundle(q.project.get(p.id), { forClient: true }));
  });

  // ---------- agency email account (Zoho Mail / Gmail / SMTP) ----------

  const PROVIDERS = ['zoho', 'gmail', 'zeptomail', 'resend', 'smtp'];

  /** Saved settings for a user with the password decrypted, or null. */
  function mailSettingsFor(userId) {
    const row = db.prepare('SELECT * FROM mail_settings WHERE user_id = ?').get(userId);
    if (!row) return null;
    try {
      return { ...row, password: decryptSecret(row.password_enc) };
    } catch {
      return null; // key changed; treat as not configured
    }
  }

  const publicMailSettings = (row) =>
    row && {
      provider: row.provider,
      region: row.region,
      zoho_account: row.zoho_account,
      host: row.host,
      port: row.port,
      username: row.username,
      from_name: row.from_name,
      verified_at: row.verified_at,
      has_password: true,
      server: smtpOptions(row).host,
    };

  /** Validates a settings form; a blank password keeps the saved one. */
  function readMailForm(req) {
    const b = req.body ?? {};
    const provider = PROVIDERS.includes(b.provider) ? b.provider : fail(400, 'Choose how to send email');
    const username = String(b.username ?? '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username)) fail(400, 'Enter the email address you send from');
    const saved = mailSettingsFor(req.user.id);
    let password = String(b.password ?? '');
    // Google shows app passwords in groups of four ("abcd efgh ijkl mnop"); the spaces aren't part of it.
    if (provider === 'gmail') password = password.replace(/\s+/g, '');
    password ||= saved?.password;
    if (!password) {
      fail(400, { zeptomail: 'Paste your ZeptoMail Send Mail token', resend: 'Paste your Resend API key', smtp: 'Enter the password' }[provider] ?? 'Enter the app password');
    }
    const form = {
      provider,
      region: ZOHO_REGIONS[b.region] ? b.region : 'com',
      zoho_account: b.zoho_account === 'personal' ? 'personal' : 'business',
      host: String(b.host ?? '').trim(),
      port: Number(b.port) || 465,
      username,
      password,
      from_name: cleanName(b.from_name) || req.user.name,
    };
    if (provider === 'smtp' && !/^[\w.-]+$/.test(form.host)) fail(400, 'Enter the SMTP server, e.g. smtp.example.com');
    return form;
  }

  app.get('/api/mail-settings', requireUser, (req, res) => {
    res.json({
      settings: publicMailSettings(mailSettingsFor(req.user.id)),
      zoho_regions: Object.entries(ZOHO_REGIONS).map(([value, r]) => ({ value, label: r.label })),
      server_default: mailer.envConfigured,
    });
  });

  /** Logs in to the mail server and sends a test email to the signed-in user before saving. */
  app.put('/api/mail-settings', requireUser, async (req, res) => {
    const form = readMailForm(req);
    try {
      await mailer.verify(form);
      await mailer.send(
        {
          to: req.user.email,
          subject: 'Your review portal can send email ✅',
          text: `This is a test from your Design Review Portal. Round notifications will be sent from ${form.username}.`,
          html: `<p>This is a test from your Design Review Portal. ✅</p><p>Round notifications will be sent from <strong>${form.username}</strong>.</p>`,
        },
        { settings: form },
      );
    } catch (err) {
      fail(400, explainMailError(err, form.provider));
    }
    db.prepare(
      `INSERT INTO mail_settings (user_id, provider, region, zoho_account, host, port, username, password_enc, from_name, verified_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET provider = excluded.provider, region = excluded.region,
         zoho_account = excluded.zoho_account, host = excluded.host, port = excluded.port,
         username = excluded.username, password_enc = excluded.password_enc, from_name = excluded.from_name,
         verified_at = excluded.verified_at, updated_at = excluded.updated_at`,
    ).run(
      req.user.id,
      form.provider,
      form.region,
      form.zoho_account,
      form.host,
      form.port,
      form.username,
      encryptSecret(form.password),
      form.from_name,
    );
    res.json({ settings: publicMailSettings(mailSettingsFor(req.user.id)), test_sent_to: req.user.email });
  });

  app.delete('/api/mail-settings', requireUser, (req, res) => {
    db.prepare('DELETE FROM mail_settings WHERE user_id = ?').run(req.user.id);
    res.json({ settings: null });
  });

  // ---------- notifications ----------

  const baseUrl = (req) => (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');

  /** Emails the agency's notify list after a round is submitted. Runs after the response; never throws. */
  async function notifyRoundSubmitted(p, author, base) {
    const to = parseEmails(p.notify_emails).emails;
    if (!to.length) return;
    try {
      const bundle = projectBundle(p, { forClient: false });
      const email = roundSubmittedEmail({
        project: p,
        round: p.current_round,
        author,
        screens: bundle.screens,
        comments: bundle.comments.filter((c) => c.round === p.current_round),
        teamUrl: `${base}/t/${p.team_token}?round=${p.current_round}`,
        adminUrl: `${base}/projects/${p.id}`,
      });
      const settings = mailSettingsFor(p.owner_id);
      const info = await mailer.send({ to: to.join(', '), ...email }, { settings });
      logEvent(
        p,
        'Portal',
        info?.outbox ? 'email_outbox' : 'email_sent',
        info?.outbox
          ? `Round ${p.current_round} summary not sent: no email account set up (saved to the outbox instead)`
          : `Round ${p.current_round} summary emailed to ${to.join(', ')}${settings ? ` from ${settings.username}` : ''}`,
      );
    } catch (err) {
      console.error('[mail] failed to send round notification', err);
      const settings = mailSettingsFor(p.owner_id);
      logEvent(
        p,
        'Portal',
        'email_failed',
        `Couldn’t email the round ${p.current_round} summary: ${explainMailError(err, settings?.provider)}`,
      );
    }
  }

  // ---------- uploaded HTML prototypes ----------

  // The site token is unguessable and only handed to people who can see the project, the same
  // model as the share link. Pages are sandboxed by serveSiteFile.
  app.get('/__portal/frame.js', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.type('text/javascript').send(frameScript());
  });

  app.get(['/sites/:siteToken', '/sites/:siteToken/*rest'], (req, res) => {
    // Prospect previews reach a page through their own link ("pv.<preview token>.<version id>"), so the page
    // stops working when the preview expires or is revoked. Everyone else uses the version's own site token.
    const pv = /^pv\.([\w-]+)\.(\d+)$/.exec(req.params.siteToken);
    const link = pv && livePreview(pv[1]);
    const v = pv
      ? link && db.prepare(
          `SELECT v.* FROM versions v JOIN screens s ON s.id = v.screen_id WHERE v.id = ? AND s.project_id = ? AND v.kind = 'html'`,
        ).get(Number(pv[2]), link.project_id)
      : db.prepare(`SELECT * FROM versions WHERE site_token = ? AND kind = 'html'`).get(req.params.siteToken);
    if (!v) return res.status(pv ? 410 : 404).type('text/plain').send(pv ? 'This preview link has expired' : 'Not found');
    if (pv) v.site_token = req.params.siteToken;
    const parts = [].concat(req.params.rest ?? []);
    // Optional first segment "~mobile" etc.: the screen size being previewed (see serveSiteFile).
    const device = /^~(desktop|laptop|tablet|mobile)$/.exec(parts[0] ?? '')?.[1] ?? null;
    if (device) parts.shift();
    const rest = parts.join('/');
    if (!rest) return res.redirect(`/sites/${v.site_token}/${device ? `~${device}/` : ''}${v.entry}`);
    serveSiteFile(res, v.stored_name, v.site_token, rest, device, v.asset_base);
  });

  // ---------- errors ----------

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'That file is too large' : err.message });
    }
    // File-system problems while unpacking an upload: say what happened instead of a bare error.
    const fsMessage = {
      ENOSPC: 'The server’s storage is full, so the upload couldn’t be saved. Delete old projects, or give the Railway volume more space, then try again.',
      EDQUOT: 'The server’s storage is full, so the upload couldn’t be saved. Delete old projects, or give the Railway volume more space, then try again.',
      EISDIR: 'The zip has a file and a folder with the same name, so it couldn’t be unpacked. Rename one of them and zip it again.',
      ENOTDIR: 'The zip has a file and a folder with the same name, so it couldn’t be unpacked. Rename one of them and zip it again.',
      EEXIST: 'The zip has a file and a folder with the same name, so it couldn’t be unpacked. Rename one of them and zip it again.',
      ENAMETOOLONG: 'A file or folder name in the zip is too long. Shorten it and zip it again.',
    }[err.code];
    if (fsMessage) {
      console.error(`[${req.method} ${req.path}]`, err);
      return res.status(err.code === 'ENOSPC' || err.code === 'EDQUOT' ? 507 : 400).json({ error: fsMessage });
    }
    const status = err.status ?? 500;
    if (status >= 500) {
      // A short reference shown to the user and logged with the details, to find it in the server logs.
      const ref = crypto.randomBytes(3).toString('hex');
      console.error(`[error ${ref}] ${req.method} ${req.path}`, err);
      return res.status(status).json({ error: `Something went wrong (error ${ref}). Please try again; if it keeps happening, search the server logs for ${ref}.` });
    }
    res.status(status).json({ error: err.message });
  });

  return app;
}
