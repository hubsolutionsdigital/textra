import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { formatDate } from '../util.js';
import Modal from './Modal.jsx';

const SEVERITY = {
  high: { label: 'High', tone: 'red' },
  medium: { label: 'Medium', tone: 'amber' },
  low: { label: 'Low', tone: 'grey' },
};
const STATUS = {
  met: { icon: '✅', label: 'Met' },
  partly: { icon: '🟡', label: 'Partly' },
  missing: { icon: '❌', label: 'Missing' },
  not_applicable: { icon: '➖', label: 'N/A' },
};
const CATEGORY = {
  structure: 'Structure',
  content: 'Content',
  call_to_action: 'Call to action',
  navigation: 'Navigation',
  trust: 'Trust',
  accessibility: 'Accessibility',
  mobile: 'Mobile',
  flow: 'User flow',
  seo: 'SEO',
};

/**
 * Internal AI design review of one page (agency only): set the industry, brief and design principles,
 * run it, then read the summary, findings (with 👍/👎), section rationale and checklist.
 */
export default function AiReview({ project, screen, onClose }) {
  const base = `/api/projects/${project.id}`;
  const [status, setStatus] = useState(null);
  const [reviews, setReviews] = useState(null);
  const [current, setCurrent] = useState(null);
  const [setup, setSetup] = useState(false);
  const [industry, setIndustry] = useState('corporate');
  const [brief, setBrief] = useState('');
  const [principles, setPrinciples] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [st, list] = await Promise.all([api('GET', '/api/ai/status'), api('GET', `${base}/ai-reviews`)]);
    setStatus(st);
    setPrinciples(st.principles);
    if (list.industry) setIndustry(list.industry);
    setBrief(list.brief || '');
    const mine = list.reviews.filter((r) => r.screen_id === screen.id);
    setReviews(mine);
    setCurrent(mine[0] ?? null);
    setSetup(mine.length === 0);
  }, [base, screen.id]);
  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, [load]);

  // While a review runs, check every few seconds.
  useEffect(() => {
    if (current?.status !== 'running') return undefined;
    const t = setInterval(async () => {
      const { review } = await api('GET', `${base}/ai-reviews/${current.id}`).catch(() => ({}));
      if (review && review.status !== 'running') {
        setCurrent(review);
        setReviews((rs) => rs.map((r) => (r.id === review.id ? review : r)));
      }
    }, 4000);
    return () => clearInterval(t);
  }, [base, current]);

  const run = async () => {
    setBusy(true);
    setError('');
    try {
      await api('PUT', '/api/ai/principles', { principles });
      const { review } = await api('POST', `${base}/screens/${screen.id}/ai-review`, { industry, brief });
      setReviews((rs) => [review, ...(rs ?? [])]);
      setCurrent(review);
      setSetup(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const rate = async (key, verdict) => {
    const next = current.ratings[key] === verdict ? null : verdict;
    const { review } = await api('POST', `${base}/ai-reviews/${current.id}/rate`, { key, verdict: next });
    setCurrent(review);
    setReviews((rs) => rs.map((r) => (r.id === review.id ? review : r)));
  };

  const stale = current && screen.current_version && current.version_id !== screen.current_version.id;

  return (
    <Modal onClose={onClose} wide className="ai-review">
      <div className="ai-head">
        <div>
          <h2>✨ AI design review · {screen.title}</h2>
          <div className="muted small">Internal only: your client doesn’t see this.</div>
        </div>
        {reviews?.length > 1 && !setup && (
          <select
            value={current?.id}
            onChange={(e) => setCurrent(reviews.find((r) => r.id === Number(e.target.value)))}
            aria-label="Earlier reviews"
          >
            {reviews.map((r) => (
              <option key={r.id} value={r.id}>
                {formatDate(r.created_at)}
                {r.status === 'error' ? ' (failed)' : ''}
              </option>
            ))}
          </select>
        )}
      </div>
      {error && <div className="form-error">{error}</div>}
      {!status || !reviews ? (
        <div className="ai-running">
          <div className="spinner" />
        </div>
      ) : !status.configured ? (
        <div className="warn-box">
          AI review isn’t set up on the server yet. Add <code>ANTHROPIC_API_KEY</code> to the app’s environment variables
          (on Railway: your service → <strong>Variables</strong>), then redeploy.
        </div>
      ) : setup ? (
        <SetupForm
          status={status}
          {...{ industry, setIndustry, brief, setBrief, principles, setPrinciples, busy, run }}
          onCancel={reviews.length ? () => setSetup(false) : null}
        />
      ) : current?.status === 'running' ? (
        <div className="ai-running">
          <div className="spinner" />
          <div>
            <strong>Reviewing “{screen.title}”…</strong>
            <div className="muted small">This usually takes a minute or two. You can close this and come back.</div>
          </div>
        </div>
      ) : current?.status === 'error' ? (
        <div className="stack">
          <div className="form-error">The review didn’t finish: {current.error}</div>
          <div className="row">
            <button className="btn btn-primary" onClick={() => setSetup(true)}>
              Try again
            </button>
          </div>
        </div>
      ) : current?.result ? (
        <ReviewResult review={current} rate={rate} stale={stale} onRerun={() => setSetup(true)} />
      ) : null}
    </Modal>
  );
}

function SetupForm({ status, industry, setIndustry, brief, setBrief, principles, setPrinciples, busy, run, onCancel }) {
  return (
    <div className="stack">
      <label className="stack-sm">
        <span className="field-label">Industry</span>
        <select value={industry} onChange={(e) => setIndustry(e.target.value)}>
          {status.industries.map((i) => (
            <option key={i.key} value={i.key}>
              {i.label}
            </option>
          ))}
        </select>
        <span className="muted small">Picks the checklist of industry practices the page is checked against.</span>
      </label>
      <label className="stack-sm">
        <span className="field-label">Project brief (this project)</span>
        <textarea
          rows={3}
          value={brief}
          onChange={(e) => setBrief(e.target.value)}
          placeholder="Who the site is for and what it must achieve, e.g. “Procurement managers at manufacturers; goal: consultation requests.”"
        />
      </label>
      <label className="stack-sm">
        <span className="field-label">Your design principles (used in every review)</span>
        <textarea
          rows={4}
          value={principles}
          onChange={(e) => setPrinciples(e.target.value)}
          placeholder={'One per line, e.g.\n- One primary action per section\n- Proof before the contact form'}
        />
      </label>
      <p className="muted small">
        The page’s structure and copy (or the PDF) is sent to {status.model} for review. It usually takes a minute or two
        and costs roughly a few cents to twenty cents per page.
      </p>
      <div className="row-end">
        {onCancel && (
          <button className="btn btn-ghost" onClick={onCancel}>
            Back to the review
          </button>
        )}
        <button className="btn btn-primary" disabled={busy} onClick={run}>
          {busy ? 'Starting…' : '✨ Run AI review'}
        </button>
      </div>
    </div>
  );
}

function ReviewResult({ review, rate, stale, onRerun }) {
  const r = review.result;
  const sectionLabel = (n) => {
    if (!n) return 'Header / footer / whole page';
    const s = r.sections.find((x) => x.section === n);
    return `Section ${n}${s?.name ? ` · ${s.name}` : ''}`;
  };
  const counts = r.checklist.reduce((acc, c) => ({ ...acc, [c.status]: (acc[c.status] ?? 0) + 1 }), {});
  return (
    <div className="stack">
      {stale && (
        <div className="warn-box">
          A newer version of this page was uploaded after this review.{' '}
          <button className="link-btn" onClick={onRerun}>
            Review the latest version
          </button>
        </div>
      )}
      <div className="ai-summary">
        <p>{r.summary}</p>
        <p className="muted small">
          <strong>Page goal:</strong> {r.page_goal}
        </p>
        <div className="ai-counts">
          <span>✅ {counts.met ?? 0} met</span>
          <span>🟡 {counts.partly ?? 0} partly</span>
          <span>❌ {counts.missing ?? 0} missing</span>
          {counts.not_applicable ? <span className="muted">➖ {counts.not_applicable} not applicable</span> : null}
        </div>
      </div>

      <section>
        <h3>Findings ({r.findings.length})</h3>
        {r.findings.length === 0 && <p className="muted">No issues worth raising.</p>}
        <ul className="ai-findings">
          {r.findings.map((f, i) => {
            const key = `finding:${i}`;
            return (
              <li key={key} className={`sev-${f.severity}`}>
                <div className="row">
                  <span className={`badge badge-${SEVERITY[f.severity]?.tone ?? 'grey'}`}>{SEVERITY[f.severity]?.label}</span>
                  <span className="muted small">
                    {CATEGORY[f.category] ?? f.category} · 📍 {sectionLabel(f.section)}
                  </span>
                  <div className="grow" />
                  <RateButtons value={review.ratings[key]} onRate={(v) => rate(key, v)} />
                </div>
                <strong>{f.title}</strong>
                <p>{f.detail}</p>
                <p className="ai-rec">
                  <strong>Suggestion:</strong> {f.recommendation}
                </p>
              </li>
            );
          })}
        </ul>
      </section>

      <details open>
        <summary>
          <h3>Why each section is there</h3>
        </summary>
        <ul className="ai-sections">
          {r.sections.map((s, i) => (
            <li key={i}>
              <strong>{s.section ? sectionLabel(s.section) : s.name || 'Header / footer'}</strong>
              <div className="muted small">{s.purpose}</div>
              <div>{s.rationale}</div>
            </li>
          ))}
        </ul>
      </details>

      <details>
        <summary>
          <h3>Checklist ({r.checklist.length} practices)</h3>
        </summary>
        <table className="ai-checklist">
          <tbody>
            {r.checklist.map((c) => (
              <tr key={c.id}>
                <td title={STATUS[c.status]?.label}>{STATUS[c.status]?.icon}</td>
                <td>
                  <div>{c.text}</div>
                  <div className="muted small">{c.note}</div>
                </td>
                <td>
                  <RateButtons value={review.ratings[`check:${c.id}`]} onRate={(v) => rate(`check:${c.id}`, v)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>

      <section>
        <h3>User flow</h3>
        <p>{r.flow}</p>
      </section>

      <div className="row">
        <span className="muted small">
          {formatDate(review.created_at)} · {review.created_by} · {review.model}
          {review.input_tokens ? ` · ${review.input_tokens + (review.output_tokens ?? 0)} tokens` : ''}
        </span>
        <div className="grow" />
        <button className="btn" onClick={onRerun}>
          Run again
        </button>
      </div>
    </div>
  );
}

/** 👍 / 👎 so the team can judge whether the reviews are good enough to rely on. */
function RateButtons({ value, onRate }) {
  return (
    <span className="rate-buttons">
      <button className={value === 'useful' ? 'on' : ''} onClick={() => onRate('useful')} title="Useful" aria-label="Useful">
        👍
      </button>
      <button
        className={value === 'not_useful' ? 'on' : ''}
        onClick={() => onRate('not_useful')}
        title="Not useful"
        aria-label="Not useful"
      >
        👎
      </button>
    </span>
  );
}
