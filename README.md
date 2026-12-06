# Jobflow — Local-First Job Search & Application Assistant

A local-first, responsive PWA (Mac + iPhone) and Node/SQLite backend for managing your job search, public ATS career feeds, application drafts, approval inbox, and local n8n workflow integration.

## Key Architecture & Privacy Guarantees
- **100% Free & Local Runtime**: Uses Node's built-in `node:sqlite` (`data/jobflow.sqlite` in WAL mode) and your local n8n Community Edition (`http://127.0.0.1:5678`). No paid scraping APIs, cloud databases, or runtime LLM/Gemini API calls.
- **No Fake Sample Jobs**: Only real postings fetched from public employer ATS feeds (Greenhouse, Lever, Ashby) or logged by you from native alerts are stored.
- **Strict Résumé & Mailbox Privacy**: Never reads or uploads your résumé or personal files to any external AI service. Gmail integration in n8n is strictly outbound (send-only alerts to `mnytworks@gmail.com`); your mailbox is never read.
- **Durable Application Log**: Rejected, expired, filtered, or stale roles (>30 days inactive) are archived from active views and never permanently deleted.

## Running Locally
```bash
cd /Users/mnyt/Documents/Codex/2026-11-01/i-w/outputs/job-assistant
npm start
```
Then open `http://127.0.0.1:4321` in Safari/Chrome on Mac (or via local network IP on iPhone to "Add to Home Screen").

## Local n8n Webhook Contracts
- `POST http://127.0.0.1:4321/api/webhooks/n8n/jobs`: Ingests matched & deduplicated jobs from the n8n workflow `Job Monitor — Direct Career Feeds` (`JvBcRh9FfmMxMHLl`).
- `POST http://127.0.0.1:4321/api/webhooks/n8n/approvals`: Logs an approval blocker when an automated step encounters missing personal/eligibility/salary answers or a portal CAPTCHA.
- `GET http://127.0.0.1:4321/api/webhooks/n8n/filter-config`: Exposes live role, experience level (~2 YOE), location (India/NCR/Noida/Hyderabad/Remote), and freshness filter rules.
