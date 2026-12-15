/**
 * Impact dashboard: what the portal and its AI do for the agency, measured from what the portal already
 * records (rounds, comments, replies, AI reviews, exports), plus time estimates the agency sets once.
 * Used to track results over time, e.g. for an AI award submission.
 */

/** Minutes a task took the manual way (email / WhatsApp / spreadsheet), and the "before the portal" baseline. */
export const DEFAULT_IMPACT_SETTINGS = {
  // Time estimates: what each task took without the portal (minutes).
  compile_min_per_round: 60, // gathering a round's feedback from email/WhatsApp into one change list
  locate_min_per_comment: 2, // working out which part of the page a comment refers to
  review_min_per_page: 45, // a senior designer's pre-review of one page
  export_min_per_doc: 45, // writing up a feedback document for the team by hand
  team_size: 3, // people working on UI/UX projects, for "per person" figures
  // Baseline before the portal, from past projects (leave 0 if unknown).
  baseline_rounds_per_project: 0,
  baseline_turnaround_days: 0, // client feedback in → next version out
  baseline_days_to_approval: 0,
  baseline_hours_per_round: 0, // team hours spent handling one round of feedback
  baseline_note: '',
};

export function readImpactSettings(raw) {
  let saved = {};
  try {
    saved = raw ? JSON.parse(raw) : {};
  } catch {
    saved = {};
  }
  return { ...DEFAULT_IMPACT_SETTINGS, ...saved };
}

export function cleanImpactSettings(input) {
  const out = {};
  for (const [key, def] of Object.entries(DEFAULT_IMPACT_SETTINGS)) {
    if (input[key] === undefined) continue;
    if (typeof def === 'number') {
      const n = Number(input[key]);
      out[key] = Number.isFinite(n) && n >= 0 ? Math.min(n, 100000) : def;
    } else out[key] = String(input[key]).slice(0, 2000);
  }
  return out;
}

const ms = (s) => (s ? Date.parse(`${s.replace(' ', 'T')}Z`) : NaN);
const hours = (a, b) => (ms(b) - ms(a)) / 36e5;
const month = (s) => (s ? s.slice(0, 7) : '');
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const round1 = (n) => (n == null ? null : Math.round(n * 10) / 10);
const toDays = (h) => (h == null ? null : h / 24);
const POSITIVE = ['love', 'like', 'great'];

/** All the numbers for one agency user's projects. */
export function computeImpact(db, userId, settings) {
  const projects = db.prepare('SELECT * FROM projects WHERE owner_id = ? ORDER BY id').all(userId);
  const ids = projects.map((p) => p.id);
  if (!ids.length) return { settings, totals: emptyTotals(), months: [], projects: [] };
  const inIds = `(${ids.join(',')})`;
  const events = db.prepare(`SELECT * FROM events WHERE project_id IN ${inIds} ORDER BY id`).all();
  const comments = db.prepare(`SELECT * FROM comments WHERE project_id IN ${inIds}`).all();
  const reviews = db.prepare(`SELECT * FROM ai_reviews WHERE project_id IN ${inIds}`).all();

  // Turnaround: a round handed back by the client (submitted, or closed for them) → the next version going out.
  const turnarounds = []; // { project_id, at, hours }
  const submissions = events.filter((e) => e.type === 'round_submitted' || e.type === 'round_closed');
  for (const s of submissions) {
    const next = events.find(
      (e) =>
        e.project_id === s.project_id &&
        e.id > s.id &&
        ['round_started', 'final_sent', 'extended_round', 'round_reopened'].includes(e.type),
    );
    if (next && next.type !== 'round_reopened') turnarounds.push({ project_id: s.project_id, at: next.created_at, hours: hours(s.created_at, next.created_at) });
  }

  const exports = events.filter((e) => e.type === 'exported');
  const doneReviews = reviews.filter((r) => r.status === 'done');
  const findings = doneReviews.reduce((n, r) => n + (JSON.parse(r.result || '{}').findings?.length ?? 0), 0);
  const ratings = doneReviews.flatMap((r) => Object.values(JSON.parse(r.ratings || '{}')));
  const actionable = comments.filter((c) => !POSITIVE.includes(c.kind));
  const handled = actionable.filter((c) => c.status !== 'open');
  const resolveHours = handled.filter((c) => c.status_changed_at).map((c) => hours(c.created_at, c.status_changed_at)).filter((h) => h >= 0);
  const approved = projects.filter((p) => p.approved_at);
  const roundsOf = (pid) => submissions.filter((s) => s.project_id === pid).length;

  const minutesSaved = (rows) =>
    rows.comments * settings.locate_min_per_comment +
    rows.rounds * settings.compile_min_per_round +
    rows.reviews * settings.review_min_per_page +
    rows.exports * settings.export_min_per_doc;

  const totalsRows = { comments: comments.length, rounds: submissions.length, reviews: doneReviews.length, exports: exports.length };
  const totalMinutes = minutesSaved(totalsRows);
  const totals = {
    projects: projects.length,
    projects_approved: approved.length,
    rounds_submitted: submissions.length,
    comments: comments.length,
    change_requests: actionable.length,
    change_requests_handled: handled.length,
    avg_resolve_hours: round1(avg(resolveHours)),
    questions_answered_by_client: comments.filter((c) => c.client_reply).length,
    avg_turnaround_days: round1(toDays(avg(turnarounds.map((t) => t.hours)))),
    avg_rounds_per_approved_project: round1(avg(approved.map((p) => roundsOf(p.id)))),
    avg_days_to_approval: round1(avg(approved.map((p) => hours(p.created_at, p.approved_at) / 24))),
    ai_reviews: doneReviews.length,
    ai_findings: findings,
    ai_useful_rate: ratings.length ? Math.round((ratings.filter((r) => r === 'useful').length / ratings.length) * 100) : null,
    ai_ratings: ratings.length,
    ai_project_adoption: projects.length ? Math.round((new Set(doneReviews.map((r) => r.project_id)).size / projects.length) * 100) : 0,
    exports: exports.length,
    hours_saved: round1(totalMinutes / 60),
    hours_saved_per_person: round1(totalMinutes / 60 / Math.max(1, settings.team_size)),
    hours_saved_breakdown: {
      locating: round1((totalsRows.comments * settings.locate_min_per_comment) / 60),
      compiling: round1((totalsRows.rounds * settings.compile_min_per_round) / 60),
      ai_review: round1((totalsRows.reviews * settings.review_min_per_page) / 60),
      exports: round1((totalsRows.exports * settings.export_min_per_doc) / 60),
    },
  };

  // Month by month, so the trend (and the "6 months of use") shows.
  const keys = new Set([
    ...comments.map((c) => month(c.created_at)),
    ...submissions.map((e) => month(e.created_at)),
    ...doneReviews.map((r) => month(r.created_at)),
    ...exports.map((e) => month(e.created_at)),
  ]);
  const months = [...keys]
    .filter(Boolean)
    .sort()
    .map((m) => {
      const rows = {
        comments: comments.filter((c) => month(c.created_at) === m).length,
        rounds: submissions.filter((e) => month(e.created_at) === m).length,
        reviews: doneReviews.filter((r) => month(r.created_at) === m).length,
        exports: exports.filter((e) => month(e.created_at) === m).length,
      };
      return {
        month: m,
        rounds_submitted: rows.rounds,
        comments: rows.comments,
        ai_reviews: rows.reviews,
        exports: rows.exports,
        avg_turnaround_days: round1(toDays(avg(turnarounds.filter((t) => month(t.at) === m).map((t) => t.hours)))),
        hours_saved: round1(minutesSaved(rows) / 60),
      };
    });

  const perProject = projects.map((p) => {
    const pc = comments.filter((c) => c.project_id === p.id);
    const pa = pc.filter((c) => !POSITIVE.includes(c.kind));
    return {
      id: p.id,
      name: p.name,
      client_name: p.client_name,
      stage: p.stage,
      current_round: p.current_round,
      rounds_submitted: roundsOf(p.id),
      comments: pc.length,
      handled_pct: pa.length ? Math.round((pa.filter((c) => c.status !== 'open').length / pa.length) * 100) : null,
      avg_turnaround_days: round1(toDays(avg(turnarounds.filter((t) => t.project_id === p.id).map((t) => t.hours)))),
      ai_reviews: doneReviews.filter((r) => r.project_id === p.id).length,
      days_to_approval: p.approved_at ? round1(hours(p.created_at, p.approved_at) / 24) : null,
      created_at: p.created_at,
    };
  });

  return { settings, totals, months, projects: perProject };
}

function emptyTotals() {
  return {
    projects: 0,
    projects_approved: 0,
    rounds_submitted: 0,
    comments: 0,
    change_requests: 0,
    change_requests_handled: 0,
    avg_resolve_hours: null,
    questions_answered_by_client: 0,
    avg_turnaround_days: null,
    avg_rounds_per_approved_project: null,
    avg_days_to_approval: null,
    ai_reviews: 0,
    ai_findings: 0,
    ai_useful_rate: null,
    ai_ratings: 0,
    ai_project_adoption: 0,
    exports: 0,
    hours_saved: 0,
    hours_saved_per_person: 0,
    hours_saved_breakdown: { locating: 0, compiling: 0, ai_review: 0, exports: 0 },
  };
}

/** Month-by-month figures as CSV, for the award submission or a spreadsheet. */
export function impactCsv(data) {
  const head = ['Month', 'Rounds submitted', 'Client comments', 'Avg turnaround (days)', 'AI reviews', 'Feedback exports', 'Est. hours saved'];
  const rows = data.months.map((m) => [m.month, m.rounds_submitted, m.comments, m.avg_turnaround_days ?? '', m.ai_reviews, m.exports, m.hours_saved]);
  return [head, ...rows].map((r) => r.map((v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v)).join(',')).join('\n');
}
