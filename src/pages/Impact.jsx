import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import AppHeader from '../components/AppHeader.jsx';

const fmt = (n, unit = '') => (n == null ? '–' : `${Number(n).toLocaleString('en-GB')}${unit}`);

/** Before → now, e.g. "6 days → 2.1 days", with the change in brackets when there's a baseline. */
function Compare({ before, now, unit, lowerIsBetter = true }) {
  if (!before || now == null) return <span className="muted small">{before ? 'No data yet' : 'Add a baseline below'}</span>;
  const change = Math.round(((now - before) / before) * 100);
  const good = lowerIsBetter ? change < 0 : change > 0;
  return (
    <span className="small">
      Before the portal: {fmt(before, unit)} ·{' '}
      <strong className={good ? 'impact-good' : 'impact-bad'}>
        {change > 0 ? '+' : ''}
        {change}%
      </strong>
    </span>
  );
}

const LABELS = {
  compile_min_per_round: ['Compiling one round of feedback', 'minutes per round', 'Gathering a round’s comments from email / WhatsApp into one change list'],
  locate_min_per_comment: ['Finding where a comment applies', 'minutes per comment', 'Working out which part of the page a comment is about'],
  review_min_per_page: ['Senior pre-review of a page', 'minutes per page', 'What the AI design review replaces'],
  export_min_per_doc: ['Writing up a feedback document', 'minutes per document', 'What a Word / PDF export replaces'],
  team_size: ['People on UI/UX projects', 'people', 'For the per-person figures'],
};
const BASELINE = {
  baseline_rounds_per_project: ['Rounds per project', 'rounds'],
  baseline_turnaround_days: ['Turnaround: client feedback in → next version out', 'days'],
  baseline_days_to_approval: ['Days from kickoff to approval', 'days'],
  baseline_hours_per_round: ['Team hours spent handling one round of feedback', 'hours'],
};

/**
 * What the portal and its AI do for the agency: delivery speed, feedback handled, AI use and estimated hours
 * saved, month by month, against a "before the portal" baseline. Built for tracking results, e.g. for an award.
 */
export default function Impact() {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api('GET', '/api/impact').then(
      (d) => {
        setData(d);
        setForm(d.settings);
      },
      (e) => setError(e.message),
    );
  }, []);

  if (!data) return <div className="page-loading">{error || 'Loading…'}</div>;
  const { totals: t, months, projects, settings } = data;
  const maxHours = Math.max(1, ...months.map((m) => m.hours_saved));
  const b = t.hours_saved_breakdown;

  const save = async (e) => {
    e.preventDefault();
    setError('');
    try {
      const d = await api('PUT', '/api/impact/settings', form);
      setData(d);
      setForm(d.settings);
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <>
      <AppHeader>
        <Link to="/projects">Projects</Link> / <span>Impact</span>
      </AppHeader>
      <main className="container stack impact">
        <div className="page-head">
          <div>
            <h1>📈 Impact</h1>
            <div className="muted">
              What the portal and its AI do for the team, measured from your projects. Hours saved are estimates based
              on the time assumptions at the bottom of this page.
            </div>
          </div>
          <a className="btn" href="/api/impact.csv">
            ⬇ Download by month (CSV)
          </a>
        </div>

        <section className="impact-cards">
          <div className="impact-card hero">
            <span className="impact-label">Estimated hours saved</span>
            <strong>{fmt(t.hours_saved)} h</strong>
            <span className="small">{fmt(t.hours_saved_per_person)} h per person ({settings.team_size} people)</span>
          </div>
          <div className="impact-card">
            <span className="impact-label">Avg turnaround</span>
            <strong>{t.avg_turnaround_days == null ? '–' : `${fmt(t.avg_turnaround_days)} days`}</strong>
            <span className="muted small">Client feedback in → next version out</span>
            <Compare before={settings.baseline_turnaround_days} now={t.avg_turnaround_days} unit=" days" />
          </div>
          <div className="impact-card">
            <span className="impact-label">Rounds per approved project</span>
            <strong>{fmt(t.avg_rounds_per_approved_project)}</strong>
            <span className="muted small">{t.projects_approved} approved of {t.projects} projects</span>
            <Compare before={settings.baseline_rounds_per_project} now={t.avg_rounds_per_approved_project} />
          </div>
          <div className="impact-card">
            <span className="impact-label">Days to approval</span>
            <strong>{fmt(t.avg_days_to_approval)}</strong>
            <span className="muted small">Kickoff → client approval</span>
            <Compare before={settings.baseline_days_to_approval} now={t.avg_days_to_approval} unit=" days" />
          </div>
          <div className="impact-card">
            <span className="impact-label">AI design reviews</span>
            <strong>{fmt(t.ai_reviews)}</strong>
            <span className="muted small">
              {fmt(t.ai_findings)} findings · {t.ai_useful_rate == null ? 'not rated yet' : `${t.ai_useful_rate}% rated useful`} ·
              used on {t.ai_project_adoption}% of projects
            </span>
          </div>
          <div className="impact-card">
            <span className="impact-label">Client feedback handled</span>
            <strong>
              {fmt(t.change_requests_handled)} / {fmt(t.change_requests)}
            </strong>
            <span className="muted small">
              Change requests and questions · {fmt(t.comments)} comments in total
              {t.avg_resolve_hours != null ? ` · resolved in ${fmt(Math.round(t.avg_resolve_hours / 2.4) / 10)} days on average` : ''}
            </span>
          </div>
        </section>

        <section className="impact-panel">
          <h2>Where the hours come from</h2>
          <table className="impact-table">
            <tbody>
              <tr>
                <td>📍 Comments pinned to the exact spot, with the section described automatically</td>
                <td>{fmt(t.comments)} comments × {settings.locate_min_per_comment} min</td>
                <td>{fmt(b.locating)} h</td>
              </tr>
              <tr>
                <td>🗂 Rounds of feedback arriving already grouped by page (no compiling from email / WhatsApp)</td>
                <td>{fmt(t.rounds_submitted)} rounds × {settings.compile_min_per_round} min</td>
                <td>{fmt(b.compiling)} h</td>
              </tr>
              <tr>
                <td>✨ AI design reviews instead of a senior pre-review</td>
                <td>{fmt(t.ai_reviews)} reviews × {settings.review_min_per_page} min</td>
                <td>{fmt(b.ai_review)} h</td>
              </tr>
              <tr>
                <td>⬇ Feedback documents exported instead of written up</td>
                <td>{fmt(t.exports)} exports × {settings.export_min_per_doc} min</td>
                <td>{fmt(b.exports)} h</td>
              </tr>
              <tr className="total">
                <td colSpan={2}>Total (estimate)</td>
                <td>{fmt(t.hours_saved)} h</td>
              </tr>
            </tbody>
          </table>
          {t.rounds_submitted > 0 && (
            <p className="muted small">
              Per round of client feedback, the portal saves about{' '}
              <strong>{fmt(Math.round(((b.locating + b.compiling) / t.rounds_submitted) * 10) / 10)} h</strong> of handling
              {settings.baseline_hours_per_round
                ? `, against ${fmt(settings.baseline_hours_per_round)} h per round before the portal (about ${Math.round(
                    ((b.locating + b.compiling) / t.rounds_submitted / settings.baseline_hours_per_round) * 100,
                  )}% less work)`
                : ''}
              .
            </p>
          )}
        </section>

        <section className="impact-panel">
          <h2>Month by month</h2>
          {months.length === 0 ? (
            <p className="muted">Nothing yet: figures appear as clients comment and rounds are submitted.</p>
          ) : (
            <table className="impact-table">
              <thead>
                <tr>
                  <th>Month</th>
                  <th>Rounds</th>
                  <th>Comments</th>
                  <th>Turnaround</th>
                  <th>AI reviews</th>
                  <th>Exports</th>
                  <th>Hours saved (est.)</th>
                </tr>
              </thead>
              <tbody>
                {months.map((m) => (
                  <tr key={m.month}>
                    <td>{new Date(`${m.month}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' })}</td>
                    <td>{m.rounds_submitted}</td>
                    <td>{m.comments}</td>
                    <td>{m.avg_turnaround_days == null ? '–' : `${m.avg_turnaround_days} d`}</td>
                    <td>{m.ai_reviews}</td>
                    <td>{m.exports}</td>
                    <td>
                      <span className="impact-track">
                        <span className="impact-bar" style={{ width: `${(m.hours_saved / maxHours) * 100}%` }} />
                      </span>
                      {m.hours_saved} h
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section className="impact-panel">
          <h2>By project</h2>
          <table className="impact-table">
            <thead>
              <tr>
                <th>Project</th>
                <th>Rounds</th>
                <th>Comments</th>
                <th>Handled</th>
                <th>Turnaround</th>
                <th>AI reviews</th>
                <th>Days to approval</th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => (
                <tr key={p.id}>
                  <td>
                    <Link to={`/projects/${p.id}`}>{p.name}</Link>
                  </td>
                  <td>{p.rounds_submitted}</td>
                  <td>{p.comments}</td>
                  <td>{p.handled_pct == null ? '–' : `${p.handled_pct}%`}</td>
                  <td>{p.avg_turnaround_days == null ? '–' : `${p.avg_turnaround_days} d`}</td>
                  <td>{p.ai_reviews}</td>
                  <td>{p.days_to_approval ?? (p.stage === 'approved' ? '–' : 'In progress')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <form className="impact-panel stack" onSubmit={save}>
          <h2>Time assumptions and baseline</h2>
          <p className="muted small">
            How long each task took the manual way, and what projects looked like before the portal (from 3–5 past
            projects run over email / WhatsApp). These drive the estimates above; change them any time.
          </p>
          <div className="impact-form">
            {Object.entries(LABELS).map(([key, [label, unit, hint]]) => (
              <label key={key}>
                <span>{label}</span>
                <span className="impact-input">
                  <input type="number" min="0" step="any" value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
                  <span className="muted small">{unit}</span>
                </span>
                <span className="muted small">{hint}</span>
              </label>
            ))}
          </div>
          <h3>Before the portal</h3>
          <div className="impact-form">
            {Object.entries(BASELINE).map(([key, [label, unit]]) => (
              <label key={key}>
                <span>{label}</span>
                <span className="impact-input">
                  <input type="number" min="0" step="any" value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
                  <span className="muted small">{unit}</span>
                </span>
              </label>
            ))}
          </div>
          <label className="stack-sm">
            <span>Where the baseline comes from</span>
            <textarea
              rows={2}
              value={form.baseline_note}
              onChange={(e) => setForm({ ...form, baseline_note: e.target.value })}
              placeholder="e.g. Average of 4 projects from Jan–Sep 2026 (Acme, Trinax, …), run over email and WhatsApp"
            />
          </label>
          {error && <div className="form-error">{error}</div>}
          <div className="row">
            <button className="btn btn-primary">{saved ? 'Saved ✓' : 'Save'}</button>
          </div>
        </form>
      </main>
    </>
  );
}
