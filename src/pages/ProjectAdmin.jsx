import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, fileUrls } from '../api.js';
import AppHeader from '../components/AppHeader.jsx';
import CommentCard from '../components/CommentCard.jsx';
import Modal from '../components/Modal.jsx';
import AiReview from '../components/AiReview.jsx';
import { isActionable, isExtendedRound, roundName, versionLabel } from '../guidance.js';
import { shareUrl, stageInfo } from '../stage.js';
import { formatDate, parseDate, plural, timeAgo } from '../util.js';

export default function ProjectAdmin() {
  const { projectId } = useParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('pages');
  const [feedbackFilter, setFeedbackFilter] = useState(null); // 'answers' to open Feedback on the client's answers

  const load = useCallback(
    () => api('GET', `/api/projects/${projectId}`).then(setData, (e) => setError(e.message)),
    [projectId],
  );
  useEffect(() => {
    load();
  }, [load]);

  /** Runs a mutating request that returns the fresh project bundle. */
  const [uploadWarnings, setUploadWarnings] = useState([]);
  const [uploadNote, setUploadNote] = useState('');

  const mutate = async (method, url, body) => {
    setError('');
    try {
      const { upload_warning: warning, upload_note: note, ...bundle } = await api(
        method,
        `/api/projects/${projectId}${url}`,
        body,
      );
      setData(bundle);
      if (note) setUploadNote(note);
      // Pages added since a warning was shown are no longer missing.
      const entries = new Set(bundle.screens.map((sc) => sc.current_version?.entry).filter(Boolean));
      setUploadWarnings((cur) =>
        cur
          .map((w) => ({ ...w, pages: w.pages.filter((pg) => !entries.has(pg)) }))
          .filter((w) => w.total > 0 || w.computerPaths.length > 0 || w.pages.length > 0),
      );
      if ((method === 'DELETE' && url.startsWith('/screens/')) || url === '/screens/bulk-delete') {
        setUploadWarnings([]); // the page they referred to is gone
      } else if (method === 'POST' && url.endsWith('/versions')) {
        // A replacement upload supersedes earlier warnings (e.g. the zip that fixes a lone index.html).
        setUploadWarnings(warning ? [warning] : []);
      } else if (warning) {
        setUploadWarnings((cur) => [...cur.filter((w) => w.file !== warning.file), warning]);
      }
    } catch (err) {
      setError(err.message);
      throw err;
    }
  };

  if (!data) return <div className="page-loading">{error || 'Loading…'}</div>;
  const { project, screens, comments, events } = data;
  const s = stageInfo(project);
  const urls = fileUrls({ projectId });

  return (
    <>
      <AppHeader>
        <Link to="/projects">Projects</Link> / <span>{project.name}</span>
      </AppHeader>
      <main className="container">
        <div className="page-head">
          <div>
            <h1>{project.name}</h1>
            <div className="muted">
              {project.client_name || 'Client'} · <span className={`badge badge-${s.tone}`}>{s.label}</span>
            </div>
          </div>
        </div>

        <RoundStepper project={project} />
        <ShareBox project={project} viewers={data.share_viewers} />
        <PreviewLinks project={project} />
        <NextStep project={project} screens={screens} comments={comments} mutate={mutate} />
        <NewAnswersBanner
          comments={comments}
          onView={() => {
            setFeedbackFilter('answers');
            setTab('feedback');
          }}
        />
        {error && <div className="form-error">{error}</div>}

        <div className="tabs tabs-lg">
          {[
            ['pages', `Pages (${screens.length})`],
            ['feedback', `Feedback (${comments.length})${newAnswers(comments) ? ` · 💬 ${newAnswers(comments)} new` : ''}`],
            ['activity', 'Activity log'],
            ['settings', 'Settings'],
          ].map(([k, label]) => (
            <button key={k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
              {label}
            </button>
          ))}
        </div>

        {tab === 'pages' && uploadNote && (
          <div className="upload-note" role="status">
            <span className="grow">✅ {uploadNote}</span>
            <button className="link-btn" onClick={() => setUploadNote('')}>
              Dismiss
            </button>
          </div>
        )}
        {tab === 'pages' && uploadWarnings.length > 0 && (
          <MissingFilesWarning warnings={uploadWarnings} onDismiss={() => setUploadWarnings([])} />
        )}
        {tab === 'pages' && <PagesTab project={project} screens={screens} comments={comments} mutate={mutate} />}
        {tab === 'feedback' && (
          <FeedbackTab
            project={project}
            screens={screens}
            comments={comments}
            urls={urls}
            mutate={mutate}
            screenHref={(s) => `/projects/${project.id}/screens/${s.id}`}
            key={feedbackFilter ?? 'all'}
            initialFilter={feedbackFilter}
          />
        )}
        {tab === 'activity' && <ActivityTab events={events} />}
        {tab === 'settings' && <SettingsTab project={project} mutate={mutate} />}
      </main>
    </>
  );
}

const newAnswers = (comments) => comments.filter((c) => c.client_reply && !c.client_reply_seen_at).length;

/** "The client answered 3 of your replies": answers to the team's questions shouldn't sit unnoticed. */
export function NewAnswersBanner({ comments, onView }) {
  const n = newAnswers(comments);
  if (!n) return null;
  return (
    <div className="answers-banner">
      <span className="grow">
        💬 <strong>The client answered {n === 1 ? 'one of your replies' : `${n} of your replies`}.</strong> Take a look
        and mark {n === 1 ? 'it' : 'them'} seen.
      </span>
      <button className="btn btn-sm btn-primary" onClick={onView}>
        View {n === 1 ? 'answer' : 'answers'} →
      </button>
    </div>
  );
}

export function RoundStepper({ project }) {
  const steps = [
    ...Array.from({ length: project.max_rounds }, (_, i) => ({ key: i + 1, label: roundName(project, i + 1) })),
    { key: 'final', label: 'Final approval' },
    { key: 'approved', label: 'Development' },
  ];
  const state = (step) => {
    const { stage, current_round: r } = project;
    if (step.key === 'approved') return stage === 'approved' ? 'current' : '';
    if (step.key === 'final') return stage === 'approved' ? 'done' : stage === 'final' ? 'current' : '';
    if (['final', 'approved'].includes(stage) || step.key < r) return 'done';
    if (step.key === r) return stage === 'review' ? 'current' : 'done';
    return '';
  };
  return (
    <ol className="stepper">
      {steps.map((st) => (
        <li key={st.key} className={state(st)}>
          <span className="step-dot" />
          {st.label}
        </li>
      ))}
    </ol>
  );
}

/** "👀 Viewed by Jane, Kei · 6 visits, last 2h ago", or "Not opened yet". */
export function ViewedBy({ names, visits, last }) {
  if (!visits) return <div className="muted small">Not opened yet</div>;
  return (
    <div className="muted small">
      👀 Viewed by {names.join(', ')} · {visits} visit{visits === 1 ? '' : 's'}, last {timeAgo(last)}
    </div>
  );
}

function ShareBox({ project, viewers }) {
  const url = shareUrl(project);
  const [copied, setCopied] = useState(false);
  return (
    <div className="share-box">
      <div>
        <strong>Client review link</strong>
        <div className="muted small">
          The same link works for every round. Clients just enter their name, no account needed.
        </div>
      </div>
      <div className="share-row">
        <input readOnly value={url} onFocus={(e) => e.target.select()} />
        <button
          className="btn"
          onClick={() => {
            navigator.clipboard?.writeText(url);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? 'Copied ✓' : 'Copy'}
        </button>
        <a className="btn btn-ghost" href={url} target="_blank" rel="noreferrer">
          Open as client ↗
        </a>
      </div>
      {viewers && (
        <div className="share-viewers">
          <ViewedBy {...viewers} />
        </div>
      )}
    </div>
  );
}

/** Comment-free preview links for prospects: valid 1–60 days, each viewer leaves their name. */
const PREVIEW_DAY_OPTIONS = [1, 2, 3, 5, 7, 14, 21, 30, 45, 60];

function PreviewLinks({ project }) {
  const [links, setLinks] = useState(null);
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState(5);
  const [label, setLabel] = useState('');
  const [copied, setCopied] = useState(null);
  const [error, setError] = useState('');
  const base = `/api/projects/${project.id}/previews`;
  useEffect(() => {
    api('GET', base).then((d) => setLinks(d.links), () => setLinks([]));
  }, [base]);
  const run = async (method, url, body) => {
    setError('');
    try {
      setLinks((await api(method, url, body)).links);
    } catch (err) {
      setError(err.message);
    }
  };
  if (!links) return null;
  const urlOf = (l) => `${window.location.origin}/p/${l.token}`;
  const live = (l) => !l.revoked_at && parseDate(l.expires_at) > new Date();
  // Links that ran out in the last two weeks stay in view, so one already sent is easy to extend.
  const recent = (l) => live(l) || parseDate(l.revoked_at || l.expires_at) > new Date(Date.now() - 14 * 864e5);
  const active = links.filter(recent);
  const shown = open ? links : active;

  return (
    <div className="preview-box">
      <div className="row">
        <div className="grow">
          <strong>Preview links for prospects</strong>
          <div className="muted small">
            Just the designs: no comments or review steps. Viewers enter their name; links expire after up to 60 days.
          </div>
        </div>
        {links.length > active.length && (
          <button className="link-btn" onClick={() => setOpen((v) => !v)}>
            {open ? 'Hide older links' : `Show older links (${links.length - active.length})`}
          </button>
        )}
      </div>
      <form
        className="row preview-create"
        onSubmit={(e) => {
          e.preventDefault();
          run('POST', base, { days, label }).then(() => setLabel(''));
        }}
      >
        <input
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="Who is it for? (optional, e.g. Acme Pte Ltd)"
          maxLength={80}
        />
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Valid for">
          {PREVIEW_DAY_OPTIONS.map((d) => (
            <option key={d} value={d}>
              Valid {d} day{d === 1 ? '' : 's'}
            </option>
          ))}
        </select>
        <button className="btn btn-primary">Create preview link</button>
      </form>
      {error && <div className="form-error">{error}</div>}
      {shown.length > 0 && (
        <ul className="preview-list">
          {shown.map((l) => (
            <li key={l.id} className={live(l) ? '' : 'expired'}>
              <div className="row">
                <div className="grow">
                  <strong>{l.label || 'Preview link'}</strong>{' '}
                  <span className="muted small">
                    {l.revoked_at
                      ? '· turned off'
                      : live(l)
                        ? `· expires ${formatDate(l.expires_at)}`
                        : `· expired ${formatDate(l.expires_at)}`}
                  </span>
                </div>
                {!live(l) && (
                  <ExtendLink label="Extend link" onExtend={(days) => run('POST', `${base}/${l.id}/extend`, { days })} />
                )}
                {live(l) && (
                  <>
                    <button
                      className="btn btn-sm"
                      onClick={() => {
                        navigator.clipboard?.writeText(urlOf(l));
                        setCopied(l.id);
                        setTimeout(() => setCopied(null), 1500);
                      }}
                    >
                      {copied === l.id ? 'Copied ✓' : 'Copy link'}
                    </button>
                    <a className="btn btn-sm btn-ghost" href={urlOf(l)} target="_blank" rel="noreferrer">
                      Open ↗
                    </a>
                    <ExtendLink label="Extend" compact onExtend={(days) => run('POST', `${base}/${l.id}/extend`, { days })} />
                    <button
                      className="btn btn-sm btn-ghost danger"
                      onClick={() =>
                        window.confirm('Turn off this preview link now? Anyone using it will lose access.') &&
                        run('DELETE', `${base}/${l.id}`)
                      }
                    >
                      Turn off
                    </button>
                  </>
                )}
              </div>
              <code className="preview-url">{urlOf(l)}</code>
              {!live(l) && (
                <div className="muted small">
                  Extending keeps this same link, so anyone you already sent it to can use it again.
                </div>
              )}
              <ViewedBy
                names={[...new Map(l.views.map((v) => [v.name.toLowerCase(), v.name])).values()]}
                visits={l.views.length}
                last={l.views[0]?.viewed_at}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** "Extend link" with how many days from today (1–60); the link address stays the same. */
function ExtendLink({ label, onExtend, compact }) {
  const [days, setDays] = useState(5);
  const [picking, setPicking] = useState(!compact);
  if (!picking) {
    return (
      <button className="btn btn-sm btn-ghost" onClick={() => setPicking(true)}>
        {label}
      </button>
    );
  }
  return (
    <span className="extend-link">
      <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Extend by">
        {PREVIEW_DAY_OPTIONS.map((d) => (
          <option key={d} value={d}>
            {d} day{d === 1 ? '' : 's'} from today
          </option>
        ))}
      </select>
      <button
        className="btn btn-sm btn-primary"
        onClick={async () => {
          await onExtend(days);
          if (compact) setPicking(false);
        }}
      >
        {label}
      </button>
    </span>
  );
}

const DEFAULT_TERMS =
  'This is an extended support round, added after the revision rounds included in our agreement. Please share all ' +
  'remaining feedback in this round: no further revisions will be made after it. Any changes requested after this ' +
  'round will be quoted separately as new work.';

/** Opens one more round after the included ones, with terms the client must accept before reviewing. */
function ExtendRoundButton({ project, mutate, afterApproval }) {
  const [open, setOpen] = useState(false);
  const [terms, setTerms] = useState(project.extended_terms || DEFAULT_TERMS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const next = project.max_rounds + 1;
  return (
    <>
      <button className="btn btn-ghost" onClick={() => setOpen(true)}>
        ➕ Open extended support round (round {next})
      </button>
      {open && (
        <Modal onClose={busy ? undefined : () => setOpen(false)} wide>
          <h2>Open an extended support round?</h2>
          <p className="muted">
            Round {next} opens on the same link as <strong>“Round {next} · Extended support”</strong>.{' '}
            {afterApproval
              ? `The approval by ${project.approved_by} is set aside so the client can review again (it stays in the activity log). `
              : ''}
            Upload the latest designs first if you haven’t: the client sees the newest version of every page. Before
            they can comment, they must accept these terms:
          </p>
          <label className="stack-sm">
            <span className="field-label">Terms shown to the client</span>
            <textarea rows={5} value={terms} onChange={(e) => setTerms(e.target.value)} maxLength={4000} />
          </label>
          {error && <div className="form-error">{error}</div>}
          <div className="row-end">
            <button className="btn btn-ghost" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button
              className="btn btn-primary"
              disabled={busy || !terms.trim()}
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  await mutate('POST', '/advance', { action: 'extend_round', terms });
                  setOpen(false);
                } catch (err) {
                  setError(err.message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? 'Opening…' : `Open round ${next}`}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

function NextStep({ project, screens, comments, mutate }) {
  const r = project.current_round;
  const roundComments = comments.filter((c) => c.round === r);
  const open = roundComments.filter((c) => c.status === 'open' && isActionable(c)).length;
  const lastRound = r >= project.max_rounds;
  const updatedForNext = screens.filter((s) => s.current_version && s.current_version.round > r).length;
  const confirmAndAdvance = (action, message) => window.confirm(message) && mutate('POST', '/advance', { action });

  if (screens.length === 0) {
    return (
      <div className="next-step">
        <div className="next-emoji">📤</div>
        <div>
          <strong>Start by uploading your designs</strong>
          <p className="muted">Add one PDF per page (Home, About, Contact…). Your client will review them one by one.</p>
        </div>
      </div>
    );
  }

  switch (project.stage) {
    case 'review':
      return (
        <div className="next-step">
          <div className="next-emoji">👀</div>
          <div>
            <strong>Waiting for the client to review {isExtendedRound(project) ? 'the extended support round' : `round ${r}`}</strong>
            {isExtendedRound(project) && (
              <p className={project.terms_ack_round === r ? 'terms-status ok' : 'terms-status'}>
                {project.terms_ack_round === r
                  ? `✅ Terms accepted by ${project.terms_ack_by} on ${formatDate(project.terms_ack_at)}`
                  : '⏳ The client has to accept the terms (no revisions after this round) before they can comment.'}
              </p>
            )}
            <p className="muted">
              {plural(roundComments.length, 'comment')} so far. You’ll see them live; the round locks once they submit.
              {project.notify_emails
                ? ` We’ll email ${project.notify_emails} when they do.`
                : ' Add notification emails in Settings to get an email when they do.'}
            </p>
            {roundComments.length > 0 && (
              <div className="row">
                <button
                  className="btn btn-ghost"
                  onClick={() =>
                    confirmAndAdvance(
                      'close_round',
                      `Close round ${r} for the client?\n\nUse this when they’ve finished giving feedback but haven’t pressed Submit. ` +
                        `Their ${plural(roundComments.length, 'comment')} stay, the round locks for them, and you can upload ` +
                        `${lastRound ? 'the final designs' : `round ${r + 1} versions`}.`,
                    )
                  }
                >
                  Client finished? Close round {r} →
                </button>
              </div>
            )}
          </div>
        </div>
      );
    case 'revising':
      return (
        <div className="next-step highlight">
          <div className="next-emoji">🛠️</div>
          <div className="grow">
            <strong>
              Round {r} submitted with {plural(roundComments.length, 'comment')}
              {open > 0 && ` · ${open} still open`}
            </strong>
            <p className="muted">
              Work through the feedback, mark comments done and upload updated PDFs ({updatedForNext}/{screens.length}{' '}
              pages updated).{' '}
              {lastRound
                ? 'This was the last revision round, so upload the final designs and send them for approval.'
                : `Then open round ${r + 1} and the client can review again using the same link.`}
            </p>
            <div className="row">
              {lastRound ? (
                <>
                  <button
                    className="btn btn-primary"
                    onClick={() =>
                      confirmAndAdvance('send_final', 'Send the final designs to the client for approval?')
                    }
                  >
                    Send final for approval →
                  </button>
                  <ExtendRoundButton project={project} mutate={mutate} />
                </>
              ) : (
                <>
                  <button
                    className="btn btn-primary"
                    onClick={() =>
                      confirmAndAdvance(
                        'next_round',
                        `Open round ${r + 1}? The client will see the latest uploaded versions.`,
                      )
                    }
                  >
                    Open round {r + 1} →
                  </button>
                  <button
                    className="btn btn-ghost"
                    onClick={() =>
                      confirmAndAdvance(
                        'send_final',
                        'Skip remaining rounds and send the final designs for approval?',
                      )
                    }
                  >
                    Skip to final approval
                  </button>
                </>
              )}
              <button
                className="btn btn-ghost"
                onClick={() =>
                  confirmAndAdvance('reopen', `Reopen round ${r} so the client can add more comments?`)
                }
              >
                Reopen round {r}
              </button>
            </div>
          </div>
        </div>
      );
    case 'final':
      return (
        <div className="next-step">
          <div className="next-emoji">⏳</div>
          <div>
            <strong>Final design sent, waiting for the client to approve</strong>
            <p className="muted">
              Once they approve, you’ll see it here and development can start. If they ask for another round of
              changes instead, open an extended support round.
            </p>
            <div className="row">
              <ExtendRoundButton project={project} mutate={mutate} />
            </div>
          </div>
        </div>
      );
    case 'approved':
      return (
        <div className="next-step success">
          <div className="next-emoji">🚀</div>
          <div className="grow">
            <strong>
              Approved by {project.approved_by} on {formatDate(project.approved_at)}. Development can start!
            </strong>
            <p className="muted">
              {project.live_url
                ? `The client can see the live site: ${project.live_url}`
                : 'When the site is live, add the URL in Settings and it will show on the client’s page.'}
            </p>
            <div className="row">
              <ExtendRoundButton project={project} mutate={mutate} afterApproval />
            </div>
          </div>
        </div>
      );
    default:
      return null;
  }
}

/** Shown after uploading an HTML page whose images, fonts or scripts weren't included in the upload. */
function MissingFilesWarning({ warnings, onDismiss }) {
  const filesMissing = warnings.some((w) => w.total > 0 || w.computerPaths.length > 0);
  if (!filesMissing) {
    // Only links to pages that aren't in the upload: worth knowing, not a problem.
    return (
      <div className="missing-files info" role="status">
        <div className="row">
          <span className="grow small">
            ℹ️ Uploaded. Some links in the menu go to pages that aren’t part of this upload (
            <span className="missing-list">{[...new Set(warnings.flatMap((w) => w.pages))].slice(0, 8).join(', ')}</span>
            ). That’s fine if they aren’t designed yet; clients will see a “Not found” page if they click them in
            Interact mode.
          </span>
          <button className="link-btn" onClick={onDismiss}>
            Dismiss
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="missing-files" role="alert">
      <div className="row">
        <strong className="grow">⚠️ Some files your design needs weren’t uploaded</strong>
        <button className="link-btn" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
      {warnings.map((w) => (
        <div key={w.file} className="small">
          <strong>{w.file}</strong>{' '}
          {w.total > 0 && (
            <>
              refers to {w.total} file{w.total === 1 ? '' : 's'} that aren’t in the upload:{' '}
              <span className="missing-list">
                {w.files.slice(0, 8).join(', ')}
                {w.total > 8 && `, and ${w.total - 8} more`}
              </span>
              .{' '}
            </>
          )}
          {w.computerPaths.length > 0 && (
            <>
              It also links to files on your computer (<code>{w.computerPaths[0]}</code>), which won’t work online.{' '}
            </>
          )}
          {w.pages.length > 0 && (
            <span className="muted">
              Menu links to pages not in the upload ({w.pages.slice(0, 5).join(', ')}) are fine if they aren’t designed yet.
            </span>
          )}
        </div>
      ))}
      <p className="small">
        <strong>To fix it:</strong> in Finder, right-click the folder that holds the HTML file and its images, choose{' '}
        <strong>Compress</strong>, then use <strong>Upload new version</strong> on that page and pick the{' '}
        <strong>.zip</strong>. On Windows, right-click the folder and choose <strong>Send to → Compressed (zipped)
        folder</strong>.
      </p>
    </div>
  );
}

const ACCEPTED = /\.(pdf|html?|zip)$/i;
const ACCEPT_ATTR = 'application/pdf,.pdf,text/html,.html,.htm,application/zip,.zip';

const APPROVED_UPLOAD_CONFIRM =
  'The client has already approved this project.\n\nUpload anyway as an “after approval” update? It becomes the latest ' +
  'version for your records (and what the client sees), and the approval stays in place.';

function uploadTarget(project) {
  if (project.stage === 'review') return `round ${project.current_round}`;
  if (project.stage === 'revising') {
    return project.current_round >= project.max_rounds ? 'the final version' : `round ${project.current_round + 1}`;
  }
  return 'the final version';
}

function PagesTab({ project, screens, comments, mutate }) {
  const [busy, setBusy] = useState(false);
  const approved = project.stage === 'approved';
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [deleting, setDeleting] = useState(null); // the pages awaiting confirmation
  const locked = project.stage === 'approved';
  const chosen = screens.filter((s) => selected.has(s.id));

  const toggle = (id) =>
    setSelected((cur) => {
      const next = new Set(cur);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  const stopSelecting = () => {
    setSelecting(false);
    setSelected(new Set());
  };

  const addFiles = async (files) => {
    if (!files.length || (approved && !window.confirm(APPROVED_UPLOAD_CONFIRM))) return;
    setBusy(true);
    try {
      for (const file of files) {
        const fd = new FormData();
        const title = file.name.replace(/\.(pdf|html?|zip)$/i, '').replace(/[-_]+/g, ' ').trim();
        fd.append('title', title.charAt(0).toUpperCase() + title.slice(1));
        fd.append('file', file);
        await mutate('POST', '/screens', fd);
      }
    } finally {
      setBusy(false);
    }
  };

  const move = (index, dir) => {
    const order = screens.map((s) => s.id);
    const [id] = order.splice(index, 1);
    order.splice(index + dir, 0, id);
    mutate('POST', '/reorder', { order });
  };

  return (
    <div className="stack">
      {approved && (
        <div className="approved-note">
          ✅ <strong>Approved{project.approved_by ? ` by ${project.approved_by}` : ''}.</strong> You can still upload
          changes the client asks for later: they’re saved as <strong>After approval</strong> versions for your records,
          and the approval stays. Approved pages can’t be deleted.
        </div>
      )}
      <label
        className={`dropzone ${busy ? 'busy' : ''}`}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          addFiles([...e.dataTransfer.files].filter((f) => ACCEPTED.test(f.name)));
        }}
      >
        <input
          type="file"
          accept={ACCEPT_ATTR}
          multiple
          hidden
          onChange={(e) => {
            addFiles([...e.target.files]);
            e.target.value = '';
          }}
        />
        <div className="dropzone-emoji">📄</div>
        <strong>{busy ? 'Uploading…' : 'Drop designs here or click to add pages'}</strong>
        <span className="muted small">
          One file per page: a <strong>PDF</strong>, an <strong>.html</strong> file, or a <strong>.zip</strong> of an
          HTML prototype (with its CSS, JS, images and fonts, for animations and scroll effects). Rename pages after.
          {screens.length > 0 && (
            <>
              <br />
              Revised designs can go here too: pages with the same file name (e.g. <code>about.html</code>) get a new
              version instead of a duplicate page.
            </>
          )}
        </span>
      </label>
      {screens.length > 0 && project.stage !== 'approved' && (
        <div className="muted small">New uploads will be shown to the client as {uploadTarget(project)}.</div>
      )}
      {screens.length > 0 && !locked && (
        <div className="pages-toolbar">
          {selecting ? (
            <>
              <label className="check-inline">
                <input
                  type="checkbox"
                  checked={chosen.length === screens.length}
                  ref={(el) => el && (el.indeterminate = chosen.length > 0 && chosen.length < screens.length)}
                  onChange={(e) => setSelected(new Set(e.target.checked ? screens.map((s) => s.id) : []))}
                />
                {chosen.length ? `${chosen.length} of ${screens.length} selected` : 'Select all'}
              </label>
              <div className="grow" />
              <button className="btn btn-sm btn-ghost" onClick={stopSelecting}>
                Cancel
              </button>
              <button
                className="btn btn-sm btn-danger"
                disabled={!chosen.length}
                onClick={() => setDeleting(chosen)}
              >
                Delete selected{chosen.length ? ` (${chosen.length})` : ''}
              </button>
            </>
          ) : (
            <>
              <div className="grow" />
              {screens.length > 1 && (
                <button className="btn btn-sm btn-ghost" onClick={() => setSelecting(true)}>
                  Select pages
                </button>
              )}
              <button className="btn btn-sm btn-ghost danger" onClick={() => setDeleting(screens)}>
                Delete all pages
              </button>
            </>
          )}
        </div>
      )}
      {screens.map((s, i) => (
        <ScreenRow
          key={s.id}
          project={project}
          screen={s}
          comments={comments.filter((c) => c.screen_id === s.id)}
          mutate={mutate}
          onMove={(dir) => move(i, dir)}
          first={i === 0}
          last={i === screens.length - 1}
          selecting={selecting}
          selected={selected.has(s.id)}
          onToggle={() => toggle(s.id)}
        />
      ))}
      {deleting && (
        <DeletePagesModal
          pages={deleting}
          all={deleting.length === screens.length}
          commentCount={comments.filter((c) => deleting.some((d) => d.id === c.screen_id)).length}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            const all = deleting.length === screens.length;
            await mutate('POST', '/screens/bulk-delete', all ? { all: true } : { ids: deleting.map((d) => d.id) });
            setDeleting(null);
            stopSelecting();
          }}
        />
      )}
    </div>
  );
}

/** Two-step confirmation: review what will go, then type DELETE. */
function DeletePagesModal({ pages, all, commentCount, onClose, onConfirm }) {
  const [step, setStep] = useState(1);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const what = all && pages.length > 1 ? `all ${plural(pages.length, 'page')}` : plural(pages.length, 'page');

  return (
    <Modal onClose={busy ? undefined : onClose}>
      <div className="big-emoji">🗑️</div>
      <h2>Delete {what}?</h2>
      {step === 1 ? (
        <>
          <ul className="delete-list">
            {pages.slice(0, 8).map((pg) => (
              <li key={pg.id}>{pg.title}</li>
            ))}
            {pages.length > 8 && <li className="muted">and {pages.length - 8} more</li>}
          </ul>
          <div className="warn-box">
            This removes the uploaded files and every earlier version of {pages.length === 1 ? 'this page' : 'these pages'}
            {commentCount > 0 ? <>, plus <strong>{plural(commentCount, 'client comment')}</strong> on them</> : ''}. The
            share link keeps working, so you can upload the correct designs straight after.
          </div>
          <div className="row-end">
            <button className="btn btn-ghost" onClick={onClose}>
              Cancel
            </button>
            <button className="btn btn-danger" onClick={() => setStep(2)}>
              Continue
            </button>
          </div>
        </>
      ) : (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError('');
            try {
              await onConfirm();
            } catch (err) {
              setError(err.message);
              setBusy(false);
            }
          }}
        >
          <p className="muted">
            This cannot be undone. Type <strong>DELETE</strong> to confirm.
          </p>
          <input
            autoFocus
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder="DELETE"
            aria-label="Type DELETE to confirm"
          />
          {error && <div className="form-error">{error}</div>}
          <div className="row-end">
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setStep(1)}>
              Back
            </button>
            <button className="btn btn-danger" disabled={busy || typed.trim().toUpperCase() !== 'DELETE'}>
              {busy ? 'Deleting…' : `Delete ${what}`}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function ScreenRow({ project, screen, comments, mutate, onMove, first, last, selecting, selected, onToggle }) {
  const [editing, setEditing] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [title, setTitle] = useState(screen.title);
  const [note, setNote] = useState(screen.note);
  const open = comments.filter((c) => c.status === 'open' && isActionable(c)).length;
  const locked = project.stage === 'approved';
  const needsUpdate =
    project.stage === 'revising' && (!screen.current_version || screen.current_version.round <= project.current_round);

  const upload = (file) => {
    if (locked && !window.confirm(APPROVED_UPLOAD_CONFIRM)) return;
    const fd = new FormData();
    fd.append('file', file);
    mutate('POST', `/screens/${screen.id}/versions`, fd);
  };

  return (
    <div className={`screen-row ${selected ? 'selected' : ''}`}>
      {aiOpen && <AiReview project={project} screen={screen} onClose={() => setAiOpen(false)} />}
      {selecting && (
        <input
          type="checkbox"
          className="screen-check"
          checked={selected}
          onChange={onToggle}
          aria-label={`Select ${screen.title}`}
        />
      )}
      <div className="reorder">
        <button className="icon-btn" disabled={first} onClick={() => onMove(-1)} aria-label="Move up">
          ▲
        </button>
        <button className="icon-btn" disabled={last} onClick={() => onMove(1)} aria-label="Move down">
          ▼
        </button>
      </div>
      <div className="grow">
        {editing ? (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              mutate('PATCH', `/screens/${screen.id}`, { title, note }).then(() => setEditing(false));
            }}
          >
            <input value={title} onChange={(e) => setTitle(e.target.value)} required />
            <textarea
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Note for the client, e.g. “Focus on the order of sections below the hero”"
            />
            <div className="row">
              <button className="btn btn-sm btn-primary">Save</button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setEditing(false)}>
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <>
            <div className="row">
              <Link to={`/projects/${project.id}/screens/${screen.id}`} className="screen-title">
                {screen.title}
              </Link>
              <span className="badge badge-grey">{versionLabel(screen.current_version, project.max_rounds)}</span>
              {screen.current_version?.kind === 'html' && <span className="badge badge-blue">HTML</span>}
              {needsUpdate && <span className="badge badge-amber">Needs updated design</span>}
            </div>
            {screen.note && <div className="muted small">📝 {screen.note}</div>}
            <div className="muted small">
              {plural(comments.length, 'comment')} · {open} open · {plural(screen.versions.length, 'version')}
            </div>
          </>
        )}
      </div>
      {!editing && (
        <div className="row">
          <Link className="btn btn-sm" to={`/projects/${project.id}/screens/${screen.id}`}>
            View feedback
          </Link>
          <label className="btn btn-sm btn-ghost">
            Upload new version
            <input
              type="file"
              accept={ACCEPT_ATTR}
              hidden
              onChange={(e) => {
                if (e.target.files[0]) upload(e.target.files[0]);
                e.target.value = '';
              }}
            />
          </label>
          {screen.current_version && (
            <button className="btn btn-sm btn-ghost" onClick={() => setAiOpen(true)} title="Internal AI design review">
              ✨ AI review
            </button>
          )}
          <button className="btn btn-sm btn-ghost" onClick={() => setEditing(true)}>
            Edit
          </button>
          {(!locked || screen.versions.every((v) => v.after_approval)) && (
            <button
              className="btn btn-sm btn-ghost danger"
              onClick={() =>
                window.confirm(`Delete “${screen.title}” and all its comments?`) &&
                mutate('DELETE', `/screens/${screen.id}`)
              }
            >
              Delete
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Comments grouped by page with done/reply controls. Shared by the dashboard and the team link page. */
export function FeedbackTab({ project, screens, comments, urls, mutate, screenHref, initialRound, initialFilter }) {
  const [round, setRound] = useState(initialFilter === 'answers' ? 'all' : (initialRound ?? project.current_round));
  const [onlyOpen, setOnlyOpen] = useState(false);
  const [onlyAnswers, setOnlyAnswers] = useState(initialFilter === 'answers');
  const answerCount = newAnswers(comments);
  const rounds = [...new Set(comments.map((c) => c.round))].sort((a, b) => b - a);
  const shown = comments.filter(
    (c) =>
      (round === 'all' || c.round === round) &&
      (!onlyOpen || (c.status === 'open' && isActionable(c))) &&
      (!onlyAnswers || (c.client_reply && !c.client_reply_seen_at)),
  );
  const inScope = comments.filter((c) => (round === 'all' || c.round === round) && isActionable(c));
  const handled = inScope.filter((c) => c.status !== 'open').length;

  return (
    <div className="stack">
      {inScope.length > 0 && (
        <div className="done-progress">
          <div className="row">
            <strong>
              {handled} of {inScope.length} change requests handled
            </strong>
            {handled === inScope.length && <span className="badge badge-green">All done 🎉</span>}
          </div>
          <div className="progress">
            <div style={{ width: `${(handled / inScope.length) * 100}%` }} />
          </div>
        </div>
      )}
      <div className="row">
        <select value={round} onChange={(e) => setRound(e.target.value === 'all' ? 'all' : Number(e.target.value))}>
          <option value="all">All rounds</option>
          {[...new Set([project.current_round, ...rounds])].map((r) => (
            <option key={r} value={r}>
              Round {r}
            </option>
          ))}
        </select>
        <label className="toggle">
          <input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} />
          <span>Only open</span>
        </label>
        {(answerCount > 0 || onlyAnswers) && (
          <label className="toggle">
            <input type="checkbox" checked={onlyAnswers} onChange={(e) => setOnlyAnswers(e.target.checked)} />
            <span>Only new client answers ({answerCount})</span>
          </label>
        )}
        <div className="grow" />
        {comments.length > 0 && (
          <div className="export-buttons">
            <span className="muted small">Export {round === 'all' ? 'all rounds' : `round ${round}`}:</span>
            <a className="btn btn-sm" href={urls.feedbackExport({ format: 'docx', round, onlyOpen })} download>
              ⬇ Word
            </a>
            <a
              className="btn btn-sm"
              href={urls.feedbackExport({ format: 'html', round, onlyOpen })}
              target="_blank"
              rel="noreferrer"
            >
              🖨 PDF / print
            </a>
          </div>
        )}
      </div>
      {shown.length === 0 && <div className="empty-note">No feedback here yet.</div>}
      {screens.map((s) => {
        const list = shown.filter((c) => c.screen_id === s.id);
        if (!list.length) return null;
        return (
          <section key={s.id} className="feedback-group">
            <div className="row">
              <h3>{s.title}</h3>
              <Link className="link-btn" to={screenHref(s)}>
                Open on design →
              </Link>
            </div>
            <div className="feedback-cards">
              {list.map((c) => (
                <CommentCard
                  key={c.id}
                  comment={c}
                  urls={urls}
                  mode="agency"
                  onUpdate={(cm, patch) => mutate('PATCH', `/comments/${cm.id}`, patch)}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

export function ActivityTab({ events }) {
  return (
    <ul className="timeline">
      {events.map((e) => (
        <li key={e.id} className={`event-${e.type}`}>
          <span className="round-chip">R{e.round}</span>
          <span className="grow">{e.message}</span>
          <span className="muted small">{formatDate(e.created_at)}</span>
        </li>
      ))}
    </ul>
  );
}

function TeamLink({ project }) {
  const url = `${window.location.origin}/t/${project.team_token}`;
  const [copied, setCopied] = useState(false);
  return (
    <div className="stack-sm">
      <span className="field-label">Team feedback link</span>
      <div className="share-row">
        <input readOnly value={url} onFocus={(e) => e.target.select()} />
        <button
          type="button"
          className="btn"
          onClick={() => {
            navigator.clipboard?.writeText(url);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? 'Copied ✓' : 'Copy'}
        </button>
      </div>
      <span className="muted small">
        Included in every notification email. Anyone with it can view comments and mark them done, so keep it inside
        your team.
      </span>
    </div>
  );
}

function SettingsTab({ project, mutate }) {
  const navigate = useNavigate();
  const [form, setForm] = useState({
    name: project.name,
    client_name: project.client_name,
    welcome_message: project.welcome_message,
    live_url: project.live_url,
    max_rounds: project.max_rounds,
    notify_emails: project.notify_emails,
  });
  const [saved, setSaved] = useState(false);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  return (
    <div className="stack">
      <form
        className="stack settings"
        onSubmit={async (e) => {
          e.preventDefault();
          await mutate('PATCH', '', form);
          setSaved(true);
          setTimeout(() => setSaved(false), 1500);
        }}
      >
        <label>
          Project name
          <input value={form.name} onChange={set('name')} required />
        </label>
        <label>
          Client / company name
          <input value={form.client_name} onChange={set('client_name')} />
        </label>
        <label>
          Revision rounds included
          <input type="number" min={project.current_round} max={10} value={form.max_rounds} onChange={set('max_rounds')} />
        </label>
        <label>
          Welcome message shown to the client
          <textarea rows={3} value={form.welcome_message} onChange={set('welcome_message')} />
        </label>
        <label>
          Notify these emails when the client submits a round
          <input
            value={form.notify_emails}
            onChange={set('notify_emails')}
            placeholder="pm@studio.com, designer@studio.com"
            required
          />
          <span className="muted small">
            Separate addresses with commas. Each email has a link where the team can mark comments done, with no
            sign-in needed.
          </span>
        </label>
        <TeamLink project={project} />
        <label>
          Live site URL <span className="muted">(shown to the client after approval)</span>
          <input value={form.live_url} onChange={set('live_url')} placeholder="https://staging.client-site.com" />
        </label>
        <div className="row">
          <button className="btn btn-primary">{saved ? 'Saved ✓' : 'Save settings'}</button>
          <div className="grow" />
          <button
            type="button"
            className="btn btn-ghost danger"
            onClick={async () => {
              if (!window.confirm('Delete this project, its files and all feedback? This cannot be undone.')) return;
              await api('DELETE', `/api/projects/${project.id}`);
              navigate('/projects');
            }}
          >
            Delete project
          </button>
        </div>
      </form>
      {['review', 'revising'].includes(project.stage) && <RoundControl project={project} mutate={mutate} />}
    </div>
  );
}

/** Manual override for where the project is: any round, with the client reviewing or the team revising. */
function RoundControl({ project, mutate }) {
  const [round, setRound] = useState(project.current_round);
  const [stage, setStage] = useState(project.stage);
  const [error, setError] = useState('');
  const unchanged = round === project.current_round && stage === project.stage;
  const describe = (r, st) => (st === 'review' ? `client reviewing round ${r}` : `round ${r} submitted, team revising`);

  return (
    <div className="card stack-sm round-control">
      <strong>Round</strong>
      <span className="muted small">
        Now: {describe(project.current_round, project.stage)}. Change it if the project is out of step, e.g. the client
        sent feedback another way, or you’re already on the next round.
      </span>
      <div className="row">
        <select value={round} onChange={(e) => setRound(Number(e.target.value))} aria-label="Round">
          {Array.from({ length: project.max_rounds }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>
              Round {n}
            </option>
          ))}
        </select>
        <select value={stage} onChange={(e) => setStage(e.target.value)} aria-label="Status">
          <option value="review">Client reviewing (uploads go to this round)</option>
          <option value="revising">Client submitted, team revising (uploads go to the next round)</option>
        </select>
        <button
          type="button"
          className="btn"
          disabled={unchanged}
          onClick={async () => {
            if (!window.confirm(`Set the project to: ${describe(round, stage)}?\n\nComments and files are kept.`)) return;
            setError('');
            await mutate('POST', '/advance', { action: 'set_round', round, stage }).catch((e) => setError(e.message));
          }}
        >
          Apply
        </button>
      </div>
      {error && <div className="form-error">{error}</div>}
    </div>
  );
}
