# Design Review Portal

A guided feedback portal for UI/UX designs, similar to Frame.io but for PDFs. The agency uploads
PDF designs, sends the client **one link**, and the portal walks the client through reviewing each
page, leaving pinned comments, and submitting a fixed number of revision rounds. It ends with final
approval and a "development has started" hand-off.

## What it does

**Agency (signed-in)**
- Create a project, set how many revision rounds are included (default **3**), add a welcome message, and list the
  **emails to notify** (required).
- Every time the client submits a round, those addresses get an email summarising the comments. It includes a
  **team link** (`/t/…`) where anyone on the team can open the comments, see them pinned on the design, and mark
  them **Done** or **Discussed** or reply, without signing in.
- Upload one design per page: a **PDF**, a single **.html** file, or a **.zip** of an HTML prototype (HTML + CSS,
  JS, images and fonts) so animations, scroll effects and interactions work as built.
  Drag & drop several at once, then reorder or rename them, and add a note per page.
- For the next round, drop the revised zip on the page list (or use **Upload new version** on any page). Pages with the
  same file name get a new version, so comments from earlier rounds stay with them; only pages that are new become new pages.
- Wrong upload? **Select pages** to delete several at once, or **Delete all pages** to start over. Both ask twice
  (a summary, then typing DELETE), because the pages' comments are deleted too. The client link stays the same.
- Copy the client link. The same link works for every round. Under it: "👀 Viewed by Jane, Kei · 6 visits, last 2h
  ago" (a visit is counted when someone enters their name, then once per browser session). Your own visits while
  signed in to the dashboard aren't counted, here or on preview links.
- **Preview links for prospects** (on the project page): a comment-free link to the latest designs, valid 1–60 days.
  Viewers only enter their name, then land on the home page and browse it like the real website (through its own
  menus, with a loading screen between pages). You see who opened it and how often, and can turn a link off early.
  An expired (or turned-off) link can be **extended** by 1–60 days from today; the address stays the same, so a link
  you already sent works again. When it expires,
  the link and the prototype pages behind it stop working.
- See feedback live, mark comments **Done** or **Discussed**, and reply. Tick **📌 Important** on a reply when the
  client must see it. Each reply shows whether the client has read it ("Read by Kei · 2h ago").
- **Export feedback** from the Feedback tab as one document, page by page (Page 1: Home, Page 2: …): a **Word**
  file (.docx) or a print-ready page you can **Save as PDF**. Comments are numbered like their pins and include the
  type, status, who/when, screen size, the client's screenshots and your replies, plus **where** each comment is, in
  words: e.g. "Section 3 of 7 “Our games” → the “Play now” button · about 1,850px from the top" (HTML), or
  "PDF page 2, top left" (PDF). Sections are counted inside `<main>`; header, footer and overlays are named. The
  same 📍 line shows on comment cards in the dashboard. Comments left before this existed are located from the
  uploaded HTML. The export follows the round
  picker (one round or all) and the "Only open" filter. The team link in emails has the same buttons.
- Client gave feedback but never pressed Submit? **Client finished? Close round N** (on the "Waiting for the client"
  card) locks the round for them so you can upload the next round. **Settings → Round** sets the project to any
  round, with the client reviewing or the team revising, if it ever gets out of step. Comments and files are kept.
- When the client submits a round, upload updated PDFs, then click **Open round N+1**. After the last round, upload the finals and click **Send final for approval**.
- After approval you can still upload changes the client asks for later (drop zone or **Upload new version**, after
  a confirmation). They're saved as **After approval** versions for the record, earlier versions are kept, and the
  approval stays. Approved pages can't be deleted; the client sees an "Updated after approval" badge.
- Client wants more after the included rounds? **Open extended support round** (on the final-approval card, the last
  round's card, or even after approval) adds one more round, shown as "Round 4 · Extended support". You can edit the
  terms (default: no further revisions after this round); the client must tick "I understand…" and accept them before
  they can comment, and you see "Terms accepted by Jane on …".
- Add the live-site URL once it's up, and the client sees a **View your live site** button.
- The activity log records every step (who joined, submissions, uploads, approvals).

**Client (no account, name only)**
- Opens the link and enters their name. That's all.
- A short guided tour covers what to review, how to comment, and **this round's focus**.
  Round 1 focuses on *Layout & structure*, round 2 on *Content & visual style*, and the last round on *Final details*.
- A checklist of pages, a progress bar, and **Done with this page → next page** keep them moving.
- The first time they open a page, a **step-by-step walkthrough** highlights each control in turn: screen sizes,
  Comment vs Interact, how to comment, the comment list, this round's focus, "Done with this page" and Submit.
  It runs again at the start of every round and has to be stepped through (no Skip the first time). From round 2 it
  also shows where earlier feedback lives: the faint dots on the design, the **Earlier rounds** tab with each
  comment's status (Done / Discussed / Working on it), and the **Earlier feedback** show/hide toggle.
  A floating **?** button (bottom-left) brings it back any time, and on the pages overview it reopens the welcome
  guide. On a phone or tablet, the design opens at that size.
- Click anywhere on the design to comment. The comment popup leads with positive presets
  (❤️ Love it · 👍 Like this · 🎉 This is great) before ✏️ *Suggest a change* / ❓ *Ask a question*.
  Screenshots can be pasted with Ctrl/⌘+V or attached.
- **Submit round** stays greyed out (showing e.g. "1/3 pages") until the reviewer has clicked **Done with this page** on every page. The server enforces this too.
- After 10 minutes of review time with unsent comments, the portal asks whether they'd like to submit this batch.
- **Replies from the team** on the overview lists every reply to their comments, new ones first, with
  **See it on the page** and **Got it**. Pages with new replies get a badge, and each page says "The team replied
  to 2 comments on this page · Show me". Replies marked important pop up until the client clicks **I've read this**.
- Clients can **reply to the team's replies**. When a reply asks them something (it has a "?"), the reply box opens
  straight away and the reply is tagged "❓ Needs your answer". Their answers are highlighted for the team: a banner on
  the project ("The client answered 2 of your replies"), a count on the Feedback tab and the projects list, and an
  "Only new client answers" filter. Click **✓ Seen** (or reply again) to clear it. Answers are in the exports too.
- Submitting locks the round with a confetti celebration. When the next round opens, the client uses the same link.
  Earlier comments show as faint dots on the design, and hovering one reveals what was said, plus the agency's status and reply.
  While the team works, the client sees live progress ("2 of 3 done") and each change request marked
  ✅ Done, 💬 Discussed or ⏳ Working on it. When the next round opens, they see "What we changed from your round 1 feedback".
  Positive reactions (❤️ 👍 🎉) never count as work to do.
  A **Feedback log** lists every round.
- After the last round, a "that's a wrap" celebration shows. When the final design arrives, there's an **Approve design** button,
  and approving triggers the "Development has started 🚀" screen with the live URL once shared.

## Impact dashboard

**📈 Impact** (top bar) measures what the portal and its AI do for the team, from data the portal already records:
average turnaround (client feedback in → next version out), rounds per approved project, days from kickoff to
approval, client feedback handled, AI design reviews (findings, % rated useful, share of projects using it) and
feedback exports. **Estimated hours saved** multiplies those counts by time assumptions you set once (minutes per
task the manual way). Add a **"before the portal" baseline** from 3–5 past projects to see before/after changes.
Month-by-month figures download as CSV (e.g. for an award submission).

## AI design review (internal, phase 1)

- **✨ AI review** on each page (Pages tab, and the page view) reviews the design with Claude (`claude-opus-5-5`)
  before the client sees it. Only the agency sees it.
- Pick the industry (corporate / B2B, e-commerce, campaign or NGO microsite, other); each has a checklist of industry
  practices in `server/ai-rubrics.js`. Add the project brief, and your agency's design principles (saved once, used
  in every review).
- HTML pages are sent as a structured outline: the same numbered sections as comment locations, with headings,
  copy, buttons and links, images and alt text, and forms. It reviews structure and content, not visuals. PDFs are
  sent as the document, so layout is reviewed too.
- The result: a summary and the page goal, findings ranked high / medium / low with the section they refer to and a
  suggestion, why each section is there, a checklist marked met / partly / missing, and the user flow. Rate findings
  👍 / 👎 to judge whether the reviews are good enough before showing anything like this to clients.
- Setup: add `ANTHROPIC_API_KEY` to the server's environment variables (Railway: service → Variables). Optional
  `AI_REVIEW_MODEL` to use another model. A review takes a minute or two and costs a few cents to about twenty cents
  per page.

## HTML prototypes

- Clients switch between **Desktop (1440×900), Laptop (1280×800), Tablet (768×950) and Mobile (390×750)**. Tablet
  and Mobile heights are what Safari actually gives a page on those devices (screen minus browser bars), so layouts
  sized from `vh`/`svh` match real phones. The whole screen is always shown, scaled down to fit when needed, and
  Tablet/Mobile hide desktop scrollbars like real touch devices.
- Switching screen size reloads the prototype at that size, because many pages size their layout once when they load.
  On Tablet and Mobile the page sees a matching device: screen size, touch support, a mobile user agent, and
  `(pointer: coarse)` / `(hover: none)` in `matchMedia`. CSS media queries on hover/pointer still follow your computer.
- **Comment / Interact** switch: in Comment mode, a click pins a comment to the exact element. In Interact mode, menus,
  sliders, links and forms work normally.
- Pins are anchored to the element (plus the click position inside it), so they follow scrolling, sticky headers and
  animations, and still land in the right place at other screen sizes. Each comment records the screen size it was left
  on. If its element isn't visible at the current size, the sidebar says so, and clicking it jumps to that size.
- **Multi-page zips become one review page per HTML file.** Top-level pages are ordered by the home page's menu,
  and `index.html` is named "Home". All of them share the one upload, so images aren't duplicated. Uploading a new
  version of the zip on any of those pages updates them all, and any new HTML page becomes a new review page. Links
  between pages still work inside the viewer, and pins only show on their own page.
- Safety: prototypes are served from `/sites/<random token>/` with a `Content-Security-Policy: sandbox` header and a
  sandboxed iframe (no same-origin), so their scripts can't read the portal, its cookies or other projects. Root-relative
  URLs (`/css/app.css`) are rewritten to the prototype's folder. Zips with `..` or absolute paths are rejected.
- Limitations: prototypes must be static files (no server code). Scripts in the prototype can't use cookies or
  `localStorage`, because of the sandbox.

## Stack

- **Server:** Node ≥ 22.5, Express 5, built-in `node:sqlite`, and multer for uploads. Files are stored on disk in `data/`.
- **Web:** React 19 + Vite, with `pdfjs-dist` for rendering PDFs to canvas and `canvas-confetti`.

## Running it

```bash
npm install
npm run dev          # API on :3001, web app on http://localhost:5173
```

Production:

```bash
npm run build
PORT=3000 npm start  # serves the built app and API from one process
```

## Deploying

The portal is one Node server that keeps its database and uploaded files on disk (`DATA_DIR`). It needs a host
that runs a long-lived server with a **persistent volume**. Serverless hosts such as Vercel won't work: they have no
lasting disk (projects and uploads would vanish), and they cap request size at a few MB (PDF and zip uploads would fail).

The included `Dockerfile` runs anywhere containers do. Railway (`railway.json` is included), Render and Fly.io all
work. Steps for Railway:

1. **New Project → Deploy from GitHub repo**, and pick this repository and the branch to deploy.
2. Add a **Volume** to the service, mounted at **`/data`**.
3. Under **Variables**, set:
   - `APP_URL` = `https://review.yourdomain.com`
   - `SECRET_KEY` = a long random string (e.g. from `openssl rand -base64 32`). Keep it, and never change it.
   - `TRUST_PROXY` = `true`
   - `SIGNUP_EMAIL_DOMAINS` = `yourdomain.com` (lets teammates with that email domain create accounts)
4. **Settings → Networking → Custom Domain**: add `review.yourdomain.com`, then create the CNAME record it shows you
   at your domain's DNS provider. HTTPS is set up automatically.
5. Open the site and create the first account. That one is always allowed, and sign-ups are then limited by
   `SIGNUP_EMAIL_DOMAINS`.
6. Connect Zoho Mail or Gmail under **Email settings**. The test email confirms that your host allows outgoing mail;
   some hosts block email ports on cheaper plans.

Run a **single instance** (SQLite and uploads live on one volume) and back up the volume regularly.
`npm run reset-password` works from the host's shell or console.

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3001` | HTTP port |
| `DATA_DIR` | `./data` | SQLite database and uploaded files. Put this on a persistent volume. |
| `APP_URL` | request host | Public URL used for links in emails, e.g. `https://review.yourstudio.com`. **Set this in production.** |
| `SMTP_URL` | unset | SMTP connection, e.g. `smtps://user:pass@smtp.example.com`. Or use `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` (`SMTP_SECURE=true` for implicit TLS). |
| `MAIL_FROM` | `Design Review Portal <no-reply@localhost>` | Sender address for notification emails. |
| `SECRET_KEY` | auto-generated file | Key used to encrypt saved mailbox passwords. If you set it, keep it stable. |
| `TRUST_PROXY` | unset | Express `trust proxy` setting when running behind a reverse proxy. |
| `SIGNUP_EMAIL_DOMAINS` | unset | After the first account, only emails on these domains can sign up, e.g. `yourstudio.com`. |
| `ALLOW_SIGNUPS` | unset | Set to `true` to let anyone create an agency account. |
| `INSECURE_COOKIES` | unset | Set to `1` to allow login over plain HTTP when `NODE_ENV=production` (e.g. local testing). |

Run the API tests with `npm test`.

**Forgot a password?** In the project folder, run:

```bash
npm run reset-password -- you@studio.com              # prints a new random password
npm run reset-password -- you@studio.com NewPass123   # or set one yourself
npm run reset-password                                # lists all accounts
```

This signs the account out everywhere, and it works while the portal is running.

### Sending email

**On Railway's Trial or Hobby plan, use ZeptoMail (by Zoho) or Resend.** Railway blocks outgoing SMTP (ports
465/587) below the Pro plan, so Zoho Mail and Gmail can't connect there. ZeptoMail and Resend send over HTTPS, which
always works:

- **ZeptoMail:** at zeptomail.zoho.com, add and verify your domain (DNS records), then copy the agent's
  *Send Mail token* (Mail Agents → SMTP/API → API). In the portal, choose ZeptoMail, pick the same data centre as your
  Zoho account, send from an address on that domain, and paste the token.
- **Resend:** at resend.com, verify your domain, then create an API key and paste it.

Zoho Mail / Gmail over SMTP:

Sign in, then open **✉️ Email settings** (top right). Pick **Zoho Mail**, **Gmail / Google Workspace** or
**Other (SMTP)**, and enter the address and app password. The portal logs in and sends you a test email before
saving, so you know right away if it works. You can switch accounts anytime. Passwords are encrypted at rest with
`SECRET_KEY`, or an auto-generated `DATA_DIR/secret.key` if that isn't set.

- **Zoho Mail:** choose the data centre you log in at (mail.zoho.com / .eu / .in / .com.au / .jp / zohocloud.ca /
  .sa), and *Business* for your own domain (uses `smtppro.zoho.*`) or *Personal* for @zoho.com (uses `smtp.zoho.*`).
  With two-factor on, create an app password under accounts.zoho.com → Security → App Passwords.
- **Gmail:** turn on 2-Step Verification, then create an app password at myaccount.google.com/apppasswords.

The `SMTP_*` environment variables are an optional server-wide fallback, used when an agency hasn't connected a mailbox.
When neither is set, emails aren't sent. They're saved as `.eml` files in `DATA_DIR/outbox/` so you can open and
check them. The project's activity log records every email sent, or the error if sending failed.

## Notes and limits
- The team link in notification emails works without signing in, so anyone who has it can change comment statuses.
  Only send it to your team.

- Clients are identified only by the name they type. That's intentional to keep things frictionless, but it means
  anyone with the link can comment, so treat the link like a password.
- Pins are stored as relative (0–1) positions on a PDF page, so they stay in place at any zoom level. Pins from earlier
  rounds are shown on the newest version at the same spot.
