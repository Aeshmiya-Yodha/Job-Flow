const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { openAndAutofillJob } = require('./autofill-agent');

function sendMacDesktopNotification({ title = 'Jobflow', subtitle = '', message = '' } = {}) {
  try {
    const clean = (s) => String(s || '').replace(/["\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 180);
    const script = subtitle
      ? `display notification "${clean(message)}" with title "${clean(title)}" subtitle "${clean(subtitle)}" sound name "Glass"`
      : `display notification "${clean(message)}" with title "${clean(title)}" sound name "Glass"`;
    execFile('osascript', ['-e', script], { timeout: 4000 }, () => {});
  } catch {}
}

function ensureMacLaunchAgents() {
  try {
    const launchAgentsDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
    if (!fs.existsSync(launchAgentsDir)) {
      fs.mkdirSync(launchAgentsDir, { recursive: true });
    }
    const nodeBin = process.execPath;
    const jobflowPlistPath = path.join(launchAgentsDir, 'com.jobflow.server.plist');
    const n8nPlistPath = path.join(launchAgentsDir, 'com.jobflow.n8n.plist');

    const jobflowPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.jobflow.server</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>--no-warnings</string>
    <string>${path.join(__dirname, 'server.js')}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${__dirname}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${path.join(__dirname, 'data', 'jobflow-launchd.log')}</string>
  <key>StandardErrorPath</key>
  <string>${path.join(__dirname, 'data', 'jobflow-launchd.err.log')}</string>
</dict>
</plist>`;

    const n8nBin = '/Users/mnyt/Documents/Codex/2026-11-01/i-w/work/n8n/node_modules/.bin/n8n';
    const n8nData = '/Users/mnyt/Documents/Codex/2026-11-01/i-w/work/n8n-data';
    const n8nPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.jobflow.n8n</string>
  <key>ProgramArguments</key>
  <array>
    <string>${n8nBin}</string>
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>N8N_USER_FOLDER</key>
    <string>${n8nData}</string>
    <key>N8N_SECURE_COOKIE</key>
    <string>false</string>
    <key>N8N_SKIP_AUTH_ON_OAUTH_CALLBACK</key>
    <string>true</string>
    <key>PATH</key>
    <string>${path.dirname(nodeBin)}:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${path.join(__dirname, 'data', 'n8n-launchd.log')}</string>
  <key>StandardErrorPath</key>
  <string>${path.join(__dirname, 'data', 'n8n-launchd.err.log')}</string>
</dict>
</plist>`;

    fs.writeFileSync(jobflowPlistPath, jobflowPlist, 'utf8');
    fs.writeFileSync(n8nPlistPath, n8nPlist, 'utf8');
    return {
      enabled: true,
      jobflowPlistPath,
      n8nPlistPath
    };
  } catch (err) {
    return { enabled: false, error: err.message };
  }
}
const BOOT_AUTO_START = ensureMacLaunchAgents();

const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Load local .env if present (never committed)
const envPath = path.join(ROOT_DIR, '.env');
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (!(k in process.env)) process.env[k] = v;
    }
  }
}

const PORT = Number(process.env.PORT || 4321);
const N8N_BASE_URL = process.env.N8N_BASE_URL || 'http://127.0.0.1:5678';
const N8N_WORKFLOW_ID = process.env.N8N_WORKFLOW_ID || 'JvBcRh9FfmMxMHLl';
const N8N_SQLITE_PATH =
  process.env.N8N_SQLITE_PATH ||
  '/Users/mnyt/Documents/Codex/2026-11-01/i-w/work/n8n-data/.n8n/database.sqlite';

const DB_PATH = path.join(DATA_DIR, 'jobflow.sqlite');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 8000;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    external_id TEXT UNIQUE,
    title TEXT NOT NULL,
    company TEXT NOT NULL,
    location TEXT NOT NULL,
    source TEXT NOT NULL,
    source_type TEXT NOT NULL DEFAULT 'direct_ats',
    posting_date TEXT,
    match_score INTEGER NOT NULL DEFAULT 85,
    match_reason TEXT NOT NULL,
    application_link TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'New',
    archive_reason TEXT,
    draft_json TEXT,
    baseline_seeded INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    category TEXT NOT NULL,
    question TEXT NOT NULL,
    blocker_detail TEXT NOT NULL,
    page_link TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    answer TEXT,
    reusable_key TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );

  CREATE TABLE IF NOT EXISTS activity_log (
    id TEXT PRIMARY KEY,
    job_id TEXT,
    event_type TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    stage_badge TEXT,
    badge_tone TEXT DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS profile_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS feed_seen_baseline (
    external_id TEXT PRIMARY KEY,
    company TEXT NOT NULL,
    title TEXT NOT NULL,
    first_seen_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS gmail_events (
    id TEXT PRIMARY KEY,
    message_id TEXT UNIQUE,
    sender TEXT NOT NULL,
    subject TEXT NOT NULL,
    snippet TEXT NOT NULL,
    classification TEXT NOT NULL,
    matched_job_id TEXT,
    company_guess TEXT,
    role_guess TEXT,
    action_taken TEXT NOT NULL,
    received_at TEXT NOT NULL,
    processed_at TEXT NOT NULL
  );
`);

const VALID_STAGES = [
  'New',
  'Applied',
  'In Progress',
  'Interview',
  'Offer',
  'Archived'
];

// Normalize any legacy 'Needs Review' or 'Ready to Apply' jobs into 'Applied' (since those were opened/autofilled)
try {
  db.prepare("UPDATE jobs SET stage = 'Applied' WHERE stage IN ('Needs Review', 'Ready to Apply')").run();
} catch {}

const DEFAULT_PROFILE = {
  resumeSyncedVersion: 'manyat_sde_v2',
  candidateName: 'Manyat Jindal',
  email: 'mnytworks@gmail.com',
  phone: '+91 98723-34359',
  linkedinUrl: 'https://www.linkedin.com/in/manyat-jindal/',
  githubUrl: 'https://github.com/Aeshmiya-Yodha',
  portfolioUrl: 'https://leetcode.com/u/sdA50Ri7JB/',
  currentCompany: 'MAQ Software',
  resumeFilePath: '/Users/mnyt/Downloads/Stuff/Manyat_SDE.pdf',
  candidateSkills: [
    'C#',
    'Python',
    'C++',
    'SQL',
    'ASP.NET Core',
    '.NET',
    'FastAPI',
    'REST APIs',
    'Entity Framework Core',
    'Pydantic',
    'PostgreSQL',
    'SQL Server',
    'Snowflake',
    'dbt',
    'Azure',
    'Azure Synapse',
    'Azure Data Factory',
    'Microsoft Fabric',
    'Databricks',
    'Docker',
    'Git',
    'CI/CD',
    'Linux',
    'Azure AI Foundry',
    'LLM Integration',
    'GitHub Copilot',
    'Data Structures & Algorithms',
    'System Design',
    'OOP',
    'DBMS',
    'Operating Systems'
  ],
  yearsOfExperience: 2,
  currentLocation: 'NCR / Noida, India',
  preferredLocations: [
    'Noida',
    'Gurugram',
    'Gurgaon',
    'Delhi',
    'NCR',
    'Hyderabad',
    'Bengaluru',
    'Bangalore',
    'Pune',
    'India',
    'Remote'
  ],
  targetRoles: [
    'Software Engineer',
    'Software Developer',
    'Backend Engineer',
    'Platform Engineer',
    'Cloud Engineer',
    'AI Infrastructure Engineer',
    'Site Reliability Engineer',
    'Infrastructure Engineer',
    'Systems Engineer',
    'Distributed Systems'
  ],
  excludedKeywords: [
    'Director',
    'Manager',
    'Senior',
    'Sr',
    'Staff',
    'Principal',
    'Lead',
    'Head',
    'VP',
    'Intern',
    'Internship',
    'Graduate',
    'New Grad',
    'ETL',
    'Data Engineer',
    'Embedded',
    'Kernel',
    'Device Driver',
    'Firmware',
    'Sales',
    'Account Executive',
    'Solutions Architect',
    'Support Engineer',
    'Software Engineer 3',
    'Software Engineer III',
    'SDE III',
    'SDE 3',
    'L5',
    'L6'
  ],
  maxPostingAgeDays: 45,
  staleAutoArchiveDays: 30,
  resumePrivacyNote: 'Local-only: Résumé and personal files are never read or uploaded to any external AI or cloud service without explicit prompt approval.',
  reusableAnswers: {
    workAuthorizationIndia: {
      label: 'Authorized to work in India without sponsorship',
      value: 'Yes — authorized to work in India without visa sponsorship.',
      approvedForAutoUse: false
    },
    workAuthorizationUS: {
      label: 'Authorized to work in the US / foreign jurisdiction without sponsorship',
      value: '',
      approvedForAutoUse: false
    },
    noticePeriod: {
      label: 'Notice period / earliest join date',
      value: '30 days (negotiable)',
      approvedForAutoUse: false
    },
    salaryExpectation: {
      label: 'Expected compensation range (INR / USD)',
      value: '',
      approvedForAutoUse: false
    },
    legalAttestation: {
      label: 'Background check & employment attestation',
      value: '',
      approvedForAutoUse: false
    }
  },
  sourceAutoSubmit: {
    greenhouse: false,
    lever: false,
    ashby: false
  },
  n8nConfig: {
    baseUrl: N8N_BASE_URL,
    workflowId: N8N_WORKFLOW_ID,
    webhookIngestPath: '/api/webhooks/n8n/jobs',
    webhookApprovalPath: '/api/webhooks/n8n/approvals',
    gmailAlertsTarget: 'mnytworks@gmail.com',
    mailboxReadAccess: false
  }
};

const SOURCE_ADAPTERS = [
  {
    id: 'direct-greenhouse-databricks',
    name: 'Databricks Careers',
    platform: 'Direct Employer Career Feed (Greenhouse API)',
    category: 'direct_ats',
    atsType: 'greenhouse',
    company: 'Databricks',
    url: 'https://boards-api.greenhouse.io/v1/boards/databricks/jobs?content=false',
    careersUrl: 'https://www.databricks.com/company/careers',
    status: 'connected',
    statusLabel: 'Connected · Public JSON Feed',
    methodNote: 'Official public Greenhouse Board API (`boards-api.greenhouse.io`). Monitored by local app & n8n workflow.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Requires Greenhouse Partner API key or manual review submit'
  },
  {
    id: 'direct-greenhouse-tower',
    name: 'Tower Research Capital',
    platform: 'Direct Employer Career Feed (Greenhouse API)',
    category: 'direct_ats',
    atsType: 'greenhouse',
    company: 'Tower Research Capital',
    url: 'https://boards-api.greenhouse.io/v1/boards/towerresearchcapital/jobs?content=false',
    careersUrl: 'https://www.tower-research.com/open-positions/',
    status: 'connected',
    statusLabel: 'Connected · Public JSON Feed',
    methodNote: 'Official public Greenhouse Board API (`boards-api.greenhouse.io`). Strong Gurgaon/NCR engineering presence.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Requires Greenhouse Partner API key or manual review submit'
  },
  {
    id: 'direct-greenhouse-rubrik',
    name: 'Rubrik Careers',
    platform: 'Direct Employer Career Feed (Greenhouse API)',
    category: 'direct_ats',
    atsType: 'greenhouse',
    company: 'Rubrik',
    url: 'https://boards-api.greenhouse.io/v1/boards/rubrik/jobs?content=false',
    careersUrl: 'https://www.rubrik.com/company/careers',
    status: 'connected',
    statusLabel: 'Connected · Public JSON Feed',
    methodNote: 'Official public Greenhouse Board API (`boards-api.greenhouse.io`). India Cloud & Platform engineering roles.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Requires Greenhouse Partner API key or manual review submit'
  },
  {
    id: 'direct-greenhouse-stripe',
    name: 'Stripe Careers',
    platform: 'Direct Employer Career Feed (Greenhouse API)',
    category: 'direct_ats',
    atsType: 'greenhouse',
    company: 'Stripe',
    url: 'https://boards-api.greenhouse.io/v1/boards/stripe/jobs?content=false',
    careersUrl: 'https://stripe.com/jobs',
    status: 'connected',
    statusLabel: 'Connected · Public JSON Feed',
    methodNote: 'Official public Greenhouse Board API (`boards-api.greenhouse.io`). India backend & core technology roles.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Requires Greenhouse Partner API key or manual review submit'
  },
  {
    id: 'direct-greenhouse-gitlab',
    name: 'GitLab Careers',
    platform: 'Direct Employer Career Feed (Greenhouse API)',
    category: 'direct_ats',
    atsType: 'greenhouse',
    company: 'GitLab',
    url: 'https://boards-api.greenhouse.io/v1/boards/gitlab/jobs?content=false',
    careersUrl: 'https://about.gitlab.com/jobs/',
    status: 'connected',
    statusLabel: 'Connected · Public JSON Feed',
    methodNote: 'Official public Greenhouse Board API (`boards-api.greenhouse.io`). India & Remote backend/platform roles.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Requires Greenhouse Partner API key or manual review submit'
  },
  {
    id: 'direct-lever-zeta',
    name: 'Zeta Suite Careers',
    platform: 'Direct Employer Career Feed (Lever API)',
    category: 'direct_ats',
    atsType: 'lever',
    company: 'Zeta',
    url: 'https://api.lever.co/v0/postings/zeta?mode=json',
    careersUrl: 'https://jobs.lever.co/zeta',
    status: 'connected',
    statusLabel: 'Connected · Public JSON Feed',
    methodNote: 'Official public Lever Postings API (`api.lever.co`). Hyderabad & Bengaluru Cloud/SRE II roles.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Requires Lever Postings API key or manual form completion'
  },
  {
    id: 'direct-ashby-supabase',
    name: 'Supabase Careers',
    platform: 'Direct Employer Career Feed (Ashby API)',
    category: 'direct_ats',
    atsType: 'ashby',
    company: 'Supabase',
    url: 'https://api.ashbyhq.com/posting-api/job-board/supabase',
    careersUrl: 'https://jobs.ashbyhq.com/supabase',
    status: 'connected',
    statusLabel: 'Connected · Public JSON Feed',
    methodNote: 'Official public Ashby Job Board API (`api.ashbyhq.com`). Global Remote Cloud, Platform, and AI Infra roles.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Requires Ashby API form token or manual review submit'
  },
  {
    id: 'direct-ashby-posthog',
    name: 'PostHog Careers',
    platform: 'Direct Employer Career Feed (Ashby API)',
    category: 'direct_ats',
    atsType: 'ashby',
    company: 'PostHog',
    url: 'https://api.ashbyhq.com/posting-api/job-board/posthog',
    careersUrl: 'https://jobs.ashbyhq.com/posthog',
    status: 'connected',
    statusLabel: 'Connected · Public JSON Feed',
    methodNote: 'Official public Ashby Job Board API (`api.ashbyhq.com`). Global Remote Infrastructure & Product Engineering.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Requires Ashby API form token or manual review submit'
  },
  {
    id: 'platform-naukri',
    name: 'Naukri.com',
    platform: 'Naukri',
    category: 'native_alert',
    status: 'native_alert',
    statusLabel: 'Connect native alert',
    careersUrl: 'https://www.naukri.com',
    methodNote: 'No public unauthenticated job search feed; scraping logged-in pages or bypassing CAPTCHAs is prohibited by Terms of Use. Configure native Naukri job alerts or import a job URL directly for review.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Manual review on Naukri portal only'
  },
  {
    id: 'platform-linkedin',
    name: 'LinkedIn Jobs',
    platform: 'LinkedIn',
    category: 'native_alert',
    status: 'native_alert',
    statusLabel: 'Connect native alert',
    careersUrl: 'https://www.linkedin.com/jobs/',
    methodNote: 'No public unauthenticated job feed; automated scraping or Easy Apply bot submission violates LinkedIn User Agreement. Use native LinkedIn job alerts or add a job link for local tracking.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Manual review on LinkedIn only'
  },
  {
    id: 'platform-indeed',
    name: 'Indeed India',
    platform: 'Indeed',
    category: 'native_alert',
    status: 'native_alert',
    statusLabel: 'Connect native alert',
    careersUrl: 'https://in.indeed.com',
    methodNote: 'Public RSS feeds were deprecated and Cloudflare/CAPTCHA protects search pages. Use native Indeed email alerts or log job links manually.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Manual review on Indeed only'
  },
  {
    id: 'platform-wellfound',
    name: 'Wellfound (formerly AngelList Talent)',
    platform: 'Wellfound',
    category: 'manual_review',
    status: 'manual_review',
    statusLabel: 'Manual review',
    careersUrl: 'https://wellfound.com/jobs',
    methodNote: 'Requires authenticated session and anti-bot protections forbid automated scraping. Use Wellfound saved-search alerts or paste a role URL to generate a local application draft.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Manual review on Wellfound only'
  },
  {
    id: 'platform-yc',
    name: 'Y Combinator (Work at a Startup)',
    platform: 'YC Jobs',
    category: 'manual_review',
    status: 'manual_review',
    statusLabel: 'Manual review',
    careersUrl: 'https://www.workatastartup.com',
    methodNote: 'Work at a Startup requires founder-messaged logged-in profiles; many YC companies (e.g., Supabase, PostHog) expose public Ashby/Greenhouse feeds above. Use manual review for direct YC profiles.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Manual review on Work at a Startup'
  }
];

// ---- Expanded public ATS feeds (verified reachable on 2026-11-01; documented public board APIs) ----
const PUBLIC_ATS_BOARDS = {
  greenhouse: [
    ['databricks', 'Databricks'], ['stripe', 'Stripe'], ['rubrik', 'Rubrik'], ['gitlab', 'GitLab'],
    ['towerresearchcapital', 'Tower Research Capital'], ['highradius', 'HighRadius'], ['okta', 'Okta'],
    ['purestorage', 'Pure Storage'], ['zscaler', 'Zscaler'], ['mongodb', 'MongoDB'], ['coinbase', 'Coinbase'],
    ['elastic', 'Elastic'], ['airbnb', 'Airbnb'], ['hackerrank', 'HackerRank'], ['starburst', 'Starburst'],
    ['celonis', 'Celonis'], ['planetscale', 'PlanetScale'], ['inmobi', 'InMobi'], ['samsara', 'Samsara'],
    ['cloudflare', 'Cloudflare'], ['reddit', 'Reddit'], ['twilio', 'Twilio'], ['vercel', 'Vercel'],
    ['groww', 'Groww'], ['discord', 'Discord'], ['asana', 'Asana'], ['affirm', 'Affirm'], ['datadog', 'Datadog'],
    ['duolingo', 'Duolingo'], ['brex', 'Brex'], ['dropbox', 'Dropbox'], ['wise', 'Wise'], ['figma', 'Figma'],
    ['instacart', 'Instacart'], ['slice', 'slice'], ['mixpanel', 'Mixpanel'], ['braze', 'Braze'],
    ['airtable', 'Airtable'], ['yugabyte', 'Yugabyte'], ['newrelic', 'New Relic'], ['agoda', 'Agoda'],
    ['fivetran', 'Fivetran'], ['pinterest', 'Pinterest'], ['adyen', 'Adyen'], ['pagerduty', 'PagerDuty'],
    ['cockroachlabs', 'Cockroach Labs'], ['anthropic', 'Anthropic'], ['scaleai', 'Scale AI'], ['gusto', 'Gusto'],
    ['lyft', 'Lyft'], ['robinhood', 'Robinhood'], ['intercom', 'Intercom'], ['druva', 'Druva'], ['toast', 'Toast'],
    ['monzo', 'Monzo'], ['circleci', 'CircleCI'], ['buildkite', 'Buildkite'], ['commvault', 'Commvault'],
    ['grafanalabs', 'Grafana Labs'], ['launchdarkly', 'LaunchDarkly'], ['algolia', 'Algolia'], ['remote', 'Remote'],
    ['squarespace', 'Squarespace'], ['chime', 'Chime'], ['contentful', 'Contentful'], ['mercury', 'Mercury'],
    ['apolloio', 'Apollo.io'], ['attentive', 'Attentive'], ['klaviyo', 'Klaviyo'], ['checkr', 'Checkr'],
    ['lattice', 'Lattice'], ['carta', 'Carta'], ['ramp', 'Ramp'], ['sofi', 'SoFi'], ['tanium', 'Tanium'],
    ['veracode', 'Veracode'], ['bitwarden', 'Bitwarden'], ['alloy', 'Alloy'],
    ['abnormalsecurity', 'Abnormal Security'], ['netlify', 'Netlify'], ['chainguard', 'Chainguard'],
    ['tailscale', 'Tailscale'], ['fastly', 'Fastly'], ['togetherai', 'Together AI'], ['assemblyai', 'AssemblyAI'],
    ['branch', 'Branch'], ['moloco', 'Moloco'], ['workato', 'Workato'], ['epicgames', 'Epic Games'],
    ['roblox', 'Roblox'], ['appsflyer', 'AppsFlyer'], ['applovin', 'AppLovin'], ['riotgames', 'Riot Games'],
    ['khanacademy', 'Khan Academy'], ['udemy', 'Udemy'], ['dialpad', 'Dialpad'], ['coursera', 'Coursera'],
    ['scopely', 'Scopely'], ['calendly', 'Calendly'], ['wrike', 'Wrike'], ['smartsheet', 'Smartsheet'],
    ['medium', 'Medium'], ['calm', 'Calm'], ['nextdoor', 'Nextdoor'], ['oura', 'Oura'], ['zocdoc', 'Zocdoc'],
    ['nuro', 'Nuro'], ['oscar', 'Oscar Health'], ['waymo', 'Waymo'], ['peloton', 'Peloton'],
    ['project44', 'project44'], ['tripactions', 'Navan'], ['flexport', 'Flexport'],
    ['getyourguide', 'GetYourGuide'], ['motive', 'Motive'], ['careem', 'Careem'],
    ['lucidmotors', 'Lucid Motors'], ['doordashusa', 'DoorDash'], ['deliveroo', 'Deliveroo'],
    ['lightmatter', 'Lightmatter'], ['ionq', 'IonQ'], ['tenstorrent', 'Tenstorrent'],
    ['graphcore', 'Graphcore'], ['psiquantum', 'PsiQuantum'], ['descope', 'Descope'],
    ['beyondtrust', 'BeyondTrust'], ['pingidentity', 'Ping Identity'], ['singlestore', 'SingleStore'],
    ['neo4j', 'Neo4j'], ['vonage', 'Vonage'], ['sendbird', 'Sendbird'], ['zuora', 'Zuora'],
    ['onestream', 'OneStream'], ['anaplan', 'Anaplan'], ['icarus', 'Icarus']
  ],
  lever: [
    ['zeta', 'Zeta'], ['cred', 'CRED'], ['meesho', 'Meesho'], ['mindtickle', 'Mindtickle'], ['fampay', 'FamPay'],
    ['paytm', 'Paytm'], ['spotify', 'Spotify'], ['outreach', 'Outreach'], ['neon', 'Neon'],
    ['palantir', 'Palantir'], ['aircall', 'Aircall'], ['zilliz', 'Zilliz'], ['ro', 'Ro'], ['zoox', 'Zoox'],
    ['gopuff', 'Gopuff'], ['rigetti', 'Rigetti'], ['saviynt', 'Saviynt'], ['coupa', 'Coupa'],
    ['floqast', 'FloQast'], ['pigment', 'Pigment']
  ],
  ashby: [
    ['supabase', 'Supabase'], ['posthog', 'PostHog'], ['sarvam', 'Sarvam AI'], ['cursor', 'Cursor'],
    ['baseten', 'Baseten'], ['clickhouse', 'ClickHouse'], ['uipath', 'UiPath'], ['notion', 'Notion'],
    ['plaid', 'Plaid'], ['temporal', 'Temporal'], ['snyk', 'Snyk'], ['sentry', 'Sentry'], ['cohere', 'Cohere'],
    ['linear', 'Linear'], ['openai', 'OpenAI'], ['modal', 'Modal'], ['perplexity', 'Perplexity'],
    ['airbyte', 'Airbyte'], ['replit', 'Replit'], ['zapier', 'Zapier'], ['miro', 'Miro'], ['atlan', 'Atlan'],
    ['amplitude', 'Amplitude'], ['n8n', 'n8n'], ['snowflake', 'Snowflake'], ['1password', '1Password'],
    ['pinecone', 'Pinecone'], ['elevenlabs', 'ElevenLabs'], ['deepgram', 'Deepgram'], ['prefect', 'Prefect'],
    ['weaviate', 'Weaviate'], ['anyscale', 'Anyscale'], ['hightouch', 'Hightouch'], ['astronomer', 'Astronomer'],
    ['quora', 'Quora'], ['substack', 'Substack'], ['patreon', 'Patreon'], ['benchling', 'Benchling'],
    ['clickup', 'ClickUp'], ['strava', 'Strava'], ['whoop', 'WHOOP'], ['cerebras', 'Cerebras'],
    ['influxdata', 'InfluxData'], ['redis', 'Redis'], ['clerk', 'Clerk'], ['workos', 'WorkOS'],
    ['hopper', 'Hopper'], ['mux', 'Mux'], ['livekit', 'LiveKit'], ['stream', 'Stream'], ['paddle', 'Paddle']
  ]
};

const ATS_URLS = {
  greenhouse: (b) => `https://boards-api.greenhouse.io/v1/boards/${b}/jobs?content=false`,
  lever: (b) => `https://api.lever.co/v0/postings/${b}?mode=json`,
  ashby: (b) => `https://api.ashbyhq.com/posting-api/job-board/${b}`
};
const ATS_LABEL = { greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby' };
const ATS_CAREERS = {
  greenhouse: (b) => `https://job-boards.greenhouse.io/${b}`,
  lever: (b) => `https://jobs.lever.co/${b}`,
  ashby: (b) => `https://jobs.ashbyhq.com/${b}`
};

// Big-tech portals: no public feed, applications need your own logged-in account → tracked as "Your account" sources.
const ACCOUNT_PORTALS = [
  ['Microsoft', 'https://jobs.careers.microsoft.com/global/en/search?lc=India&q=software%20engineer'],
  ['Amazon', 'https://www.amazon.jobs/en/search?base_query=software+development+engineer&loc_query=India'],
  ['Google', 'https://www.google.com/about/careers/applications/jobs/results/?location=India&q=software%20engineer'],
  ['Apple', 'https://jobs.apple.com/en-in/search?location=india-INDC&key=software%20engineer'],
  ['Meta', 'https://www.metacareers.com/jobs?q=software%20engineer'],
  ['Netflix', 'https://explore.jobs.netflix.net/careers?query=software%20engineer&location=India'],
  ['Adobe', 'https://careers.adobe.com/us/en/search-results?keywords=software%20engineer&location=India'],
  ['Salesforce', 'https://careers.salesforce.com/en/jobs/?search=software+engineer&country=India'],
  ['NVIDIA', 'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite?q=software%20engineer&locationHierarchy1=2fcb99c455831013ea52bbe14cf9326c'],
  ['Atlassian', 'https://www.atlassian.com/company/careers/all-jobs?team=Engineering&location=India'],
  ['Uber', 'https://www.uber.com/global/en/careers/list/?query=software%20engineer&location=IND-Karnataka-Bangalore'],
  ['Flipkart', 'https://www.flipkartcareers.com/#!/joblist'],
  ['Swiggy', 'https://careers.swiggy.com/#/'],
  ['Zomato', 'https://www.zomato.com/careers'],
  ['Razorpay', 'https://razorpay.com/jobs/'],
  ['PhonePe', 'https://www.phonepe.com/careers/'],
  ['PayPal', 'https://careers.pypl.com/home/'],
  ['Walmart Global Tech', 'https://careers.walmart.com/results?q=software%20engineer&page=1&sort=rank&expand=department,brand,type,rate&jobCity=Bangalore'],
  ['Oracle', 'https://careers.oracle.com/jobs/#en/sites/jobsearch/requisitions?keyword=software%20engineer&location=India'],
  ['Intuit', 'https://jobs.intuit.com/search-jobs/software%20engineer/India'],
  ['ServiceNow', 'https://careers.servicenow.com/jobs?keywords=software%20engineer&location=India'],
  ['Workday', 'https://workday.wd5.myworkdayjobs.com/Workday?q=software%20engineer'],
  ['Cisco', 'https://jobs.cisco.com/jobs/SearchJobs/software%20engineer?21178=%5B169482%5D'],
  ['Qualcomm', 'https://careers.qualcomm.com/careers?query=software%20engineer&location=India'],
  ['AMD', 'https://careers.amd.com/careers-home/jobs?keywords=software%20engineer&location=India'],
  ['Samsung R&D India', 'https://sec.wd3.myworkdayjobs.com/Samsung_Careers?q=software%20engineer'],
  ['Goldman Sachs', 'https://higher.gs.com/results?LOCATION=Bengaluru|Hyderabad&search=software%20engineer'],
  ['Morgan Stanley', 'https://www.morganstanley.com/people-opportunities/students-graduates/programs/technology/'],
  ['JPMorgan Chase', 'https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/requisitions?keyword=software+engineer&location=India'],
  ['D. E. Shaw India', 'https://www.deshawindia.com/careers'],
  ['Arcesium', 'https://www.arcesium.com/careers/'],
  ['Expedia Group', 'https://lifeatexpediagroup.com/jobs?keyword=software%20engineer&location=India'],
  ['MakeMyTrip', 'https://careers.makemytrip.com/prod/jobs'],
  ['Booking Holdings', 'https://jobs.booking.com/booking/jobs?keywords=software%20engineer&location=India'],
  ['SAP Labs India', 'https://jobs.sap.com/search/?q=software+engineer&locationsearch=India'],
  ['IBM India Software Labs', 'https://www.ibm.com/in-en/careers/search?field_keyword_08%5B0%5D=Software%20Engineering']
];

// ---- Public Amazon & Workday Career APIs (Big-Tech direct JSON feeds) ----
const PUBLIC_CUSTOM_FEEDS = [
  {
    id: 'direct-amazon-india',
    name: 'Amazon',
    company: 'Amazon',
    platform: 'Public Amazon Jobs API',
    category: 'direct_ats',
    atsType: 'amazon',
    url: 'https://www.amazon.jobs/en/search.json?base_query=software+development+engineer&country=IND&result_limit=50',
    careersUrl: 'https://www.amazon.jobs/en/search?base_query=software+development+engineer&country=IND',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official public Amazon Jobs JSON API (country=IND).',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on Amazon Jobs'
  },
  {
    id: 'direct-workday-nvidia',
    name: 'NVIDIA',
    company: 'NVIDIA',
    platform: 'Public Workday Feed',
    category: 'direct_ats',
    atsType: 'workday',
    url: 'https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/NVIDIAExternalCareerSite/jobs',
    careersUrl: 'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite',
    searchText: 'Software Engineer India',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official public Workday Career Site JSON API.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on NVIDIA Workday'
  },
  {
    id: 'direct-workday-adobe',
    name: 'Adobe',
    company: 'Adobe',
    platform: 'Public Workday Feed',
    category: 'direct_ats',
    atsType: 'workday',
    url: 'https://adobe.wd5.myworkdayjobs.com/wday/cxs/adobe/external_experienced/jobs',
    careersUrl: 'https://adobe.wd5.myworkdayjobs.com/en-US/external_experienced',
    searchText: 'Software Engineer India',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official public Workday Career Site JSON API.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on Adobe Workday'
  },
  {
    id: 'direct-workday-salesforce',
    name: 'Salesforce',
    company: 'Salesforce',
    platform: 'Public Workday Feed',
    category: 'direct_ats',
    atsType: 'workday',
    url: 'https://salesforce.wd12.myworkdayjobs.com/wday/cxs/salesforce/External_Career_Site/jobs',
    careersUrl: 'https://salesforce.wd12.myworkdayjobs.com/en-US/External_Career_Site',
    searchText: 'Software Engineer India',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official public Workday Career Site JSON API.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on Salesforce Workday'
  },
  {
    id: 'direct-workday-mastercard',
    name: 'Mastercard',
    company: 'Mastercard',
    platform: 'Public Workday Feed',
    category: 'direct_ats',
    atsType: 'workday',
    url: 'https://mastercard.wd1.myworkdayjobs.com/wday/cxs/mastercard/CorporateCareers/jobs',
    careersUrl: 'https://mastercard.wd1.myworkdayjobs.com/en-US/CorporateCareers',
    searchText: 'Software Engineer India',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official public Workday Career Site JSON API.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on Mastercard Workday'
  },
  {
    id: 'direct-workday-paypal',
    name: 'PayPal',
    company: 'PayPal',
    platform: 'Public Workday Feed',
    category: 'direct_ats',
    atsType: 'workday',
    url: 'https://paypal.wd1.myworkdayjobs.com/wday/cxs/paypal/jobs/jobs',
    careersUrl: 'https://paypal.wd1.myworkdayjobs.com/en-US/jobs',
    searchText: 'Software Engineer India',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official public Workday Career Site JSON API.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on PayPal Workday'
  },
  {
    id: 'direct-workday-cisco',
    name: 'Cisco',
    company: 'Cisco',
    platform: 'Public Workday Feed',
    category: 'direct_ats',
    atsType: 'workday',
    url: 'https://cisco.wd5.myworkdayjobs.com/wday/cxs/cisco/Cisco_Careers/jobs',
    careersUrl: 'https://cisco.wd5.myworkdayjobs.com/en-US/Cisco_Careers',
    searchText: 'Software Engineer India',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official public Workday Career Site JSON API.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on Cisco Workday'
  },
  {
    id: 'direct-workday-workday',
    name: 'Workday',
    company: 'Workday',
    platform: 'Public Workday Feed',
    category: 'direct_ats',
    atsType: 'workday',
    url: 'https://workday.wd5.myworkdayjobs.com/wday/cxs/workday/Workday/jobs',
    careersUrl: 'https://workday.wd5.myworkdayjobs.com/en-US/Workday',
    searchText: 'Software Engineer',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official public Workday Career Site JSON API.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on Workday Careers'
  },
  {
    id: 'direct-workday-samsung',
    name: 'Samsung R&D India',
    company: 'Samsung R&D India',
    platform: 'Public Workday Feed',
    category: 'direct_ats',
    atsType: 'workday',
    url: 'https://sec.wd3.myworkdayjobs.com/wday/cxs/sec/Samsung_Careers/jobs',
    careersUrl: 'https://sec.wd3.myworkdayjobs.com/en-US/Samsung_Careers',
    searchText: 'Software Engineer India',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official public Workday Career Site JSON API.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on Samsung Workday'
  },
  {
    id: 'direct-workday-morganstanley',
    name: 'Morgan Stanley',
    company: 'Morgan Stanley',
    platform: 'Public Workday Feed',
    category: 'direct_ats',
    atsType: 'workday',
    url: 'https://ms.wd5.myworkdayjobs.com/wday/cxs/ms/External/jobs',
    careersUrl: 'https://ms.wd5.myworkdayjobs.com/en-US/External',
    searchText: 'Software Engineer India',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official public Workday Career Site JSON API.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on Morgan Stanley Workday'
  },
  {
    id: 'direct-atlassian-json',
    name: 'Atlassian',
    company: 'Atlassian',
    platform: 'Public Atlassian Careers JSON',
    category: 'direct_ats',
    atsType: 'atlassian',
    url: 'https://www.atlassian.com/endpoint/careers/listings',
    careersUrl: 'https://www.atlassian.com/company/careers/all-jobs',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official Atlassian public JSON listings endpoint with full JD.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on Atlassian Careers'
  },
  {
    id: 'direct-smartrecruiters-servicenow',
    name: 'ServiceNow',
    company: 'ServiceNow',
    platform: 'Public SmartRecruiters API',
    category: 'direct_ats',
    atsType: 'smartrecruiters',
    srCompany: 'ServiceNow',
    url: 'https://api.smartrecruiters.com/v1/companies/ServiceNow/postings?q=software%20india&limit=25',
    careersUrl: 'https://careers.servicenow.com/jobs',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official SmartRecruiters public JSON API with deep JD lookup.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on ServiceNow Careers'
  },
  {
    id: 'direct-smartrecruiters-bosch',
    name: 'Bosch Global Software',
    company: 'Bosch Global Software',
    platform: 'Public SmartRecruiters API',
    category: 'direct_ats',
    atsType: 'smartrecruiters',
    srCompany: 'BoschGroup',
    url: 'https://api.smartrecruiters.com/v1/companies/BoschGroup/postings?q=software%20india&limit=20',
    careersUrl: 'https://www.bosch.in/careers/',
    status: 'connected',
    statusLabel: 'Connected',
    methodNote: 'Official SmartRecruiters public JSON API.',
    supportsDraft: true,
    supportsOfficialSubmit: 'Apply on Bosch Careers'
  }
];

{
  const legacyDirect = SOURCE_ADAPTERS.filter((a) => a.category === 'direct_ats');
  const others = SOURCE_ADAPTERS.filter((a) => a.category !== 'direct_ats');
  SOURCE_ADAPTERS.length = 0;
  const seen = new Set();
  for (const [ats, list] of Object.entries(PUBLIC_ATS_BOARDS)) {
    for (const [board, company] of list) {
      if (seen.has(ats + board)) continue;
      seen.add(ats + board);
      SOURCE_ADAPTERS.push({
        id: `direct-${ats}-${board}`,
        name: company,
        platform: `Public ${ATS_LABEL[ats]} feed`,
        category: 'direct_ats',
        atsType: ats,
        company,
        url: ATS_URLS[ats](board),
        careersUrl: ATS_CAREERS[ats](board),
        status: 'connected',
        statusLabel: 'Connected',
        methodNote: `Official public ${ATS_LABEL[ats]} job board API.`,
        supportsDraft: true,
        supportsOfficialSubmit: 'Apply on employer page'
      });
    }
  }
  for (const custom of PUBLIC_CUSTOM_FEEDS) {
    SOURCE_ADAPTERS.push(custom);
  }
  void legacyDirect;
  const customNames = new Set(PUBLIC_CUSTOM_FEEDS.map((c) => c.company));
  for (const [company, url] of ACCOUNT_PORTALS) {
    if (customNames.has(company)) continue;
    SOURCE_ADAPTERS.push({
      id: `account-${company.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      name: company,
      platform: 'Company careers portal (your account)',
      category: 'account_portal',
      status: 'native_alert',
      statusLabel: 'Your account · set job alert',
      careersUrl: url,
      methodNote: 'No public feed. Turn on the portal’s own job alert (email) for India software roles, then log roles here with “+ Add role”.',
      supportsDraft: true,
      supportsOfficialSubmit: 'Apply while signed in'
    });
  }
  SOURCE_ADAPTERS.push(...others);
}

// ---- Scheduled background refresh (runs while this local server is running) ----
const SYNC_STATE = { lastSyncAt: null, lastResult: null, nextSyncAt: null, running: false, intervalMinutes: 30 };

function getProfile() {
  const row = db.prepare('SELECT value_json FROM profile_settings WHERE key = ?').get('profile');
  if (!row) {
    const now = new Date().toISOString();
    db.prepare('INSERT INTO profile_settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
      'profile',
      JSON.stringify(DEFAULT_PROFILE),
      now
    );
    return structuredClone(DEFAULT_PROFILE);
  }
  try {
    const parsed = JSON.parse(row.value_json);
    if (parsed.resumeSyncedVersion !== 'manyat_sde_v2') {
      const migrated = {
        ...structuredClone(DEFAULT_PROFILE),
        updatedAt: new Date().toISOString()
      };
      db.prepare('UPDATE profile_settings SET value_json = ?, updated_at = ? WHERE key = ?').run(
        JSON.stringify(migrated),
        migrated.updatedAt,
        'profile'
      );
      return migrated;
    }
    return { ...structuredClone(DEFAULT_PROFILE), ...parsed };
  } catch {
    return structuredClone(DEFAULT_PROFILE);
  }
}

function saveProfile(nextProfile) {
  const merged = {
    ...getProfile(),
    ...nextProfile,
    resumeSyncedVersion: 'manyat_sde_v2',
    updatedAt: new Date().toISOString()
  };
  db.prepare(
    'INSERT INTO profile_settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at'
  ).run('profile', JSON.stringify(merged), merged.updatedAt);
  return merged;
}

function logActivity({ jobId = null, eventType, title, detail, stageBadge = '', badgeTone = '' }) {
  const id = 'act_' + crypto.randomUUID().slice(0, 12);
  const createdAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO activity_log (id, job_id, event_type, title, detail, stage_badge, badge_tone, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, jobId, eventType, title, detail, stageBadge, badgeTone, createdAt);
  return { id, jobId, eventType, title, detail, stageBadge, badgeTone, createdAt };
}

function buildDraftForJob(job, profile) {
  const ans = profile.reusableAnswers || {};
  const isIndiaRole = /\b(india|ncr|noida|gurugram|gurgaon|delhi|hyderabad|bengaluru|bangalore|pune|mumbai|chennai)\b/i.test(job.location);
  const blockers = [];

  if (isIndiaRole) {
    if (!ans.workAuthorizationIndia?.value || !ans.workAuthorizationIndia?.approvedForAutoUse) {
      blockers.push({
        category: 'Eligibility & Work Authorization',
        reusableKey: 'workAuthorizationIndia',
        question: `Confirm work authorization in India for ${job.company} (${job.title})`,
        blockerDetail: 'Application rule requires explicit user approval on work eligibility/sponsorship before submission.'
      });
    }
  } else {
    if (!ans.workAuthorizationUS?.value || !ans.workAuthorizationUS?.approvedForAutoUse) {
      blockers.push({
        category: 'Cross-Border Eligibility / Sponsorship',
        reusableKey: 'workAuthorizationUS',
        question: `What work authorization / remote contractor eligibility applies for ${job.company} (${job.location})?`,
        blockerDetail: 'Global/Remote role requires explicit confirmation of local tax/contracting or visa sponsorship status.'
      });
    }
  }

  if (!ans.salaryExpectation?.value || !ans.salaryExpectation?.approvedForAutoUse) {
    blockers.push({
      category: 'Compensation Expectation',
      reusableKey: 'salaryExpectation',
      question: `Provide approved compensation expectation for ${job.company} (${job.title})`,
      blockerDetail: 'Assistant never guesses or fabricates expected CTC / base salary ranges.'
    });
  }

  if (!ans.legalAttestation?.value || !ans.legalAttestation?.approvedForAutoUse) {
    blockers.push({
      category: 'Legal & Privacy Attestation',
      reusableKey: 'legalAttestation',
      question: `Approve employer privacy policy & background verification attestation for ${job.company}`,
      blockerDetail: 'Legal attestations require explicit candidate sign-off.'
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    candidateName: profile.candidateName,
    email: profile.email,
    yearsOfExperience: profile.yearsOfExperience,
    currentLocation: profile.currentLocation,
    targetRoleFit: `${job.title} at ${job.company} (${job.location})`,
    tailoredSummary: `Early-career Software / Platform / Backend Engineer (~${profile.yearsOfExperience} years experience) based in ${profile.currentLocation}, focusing on distributed systems, backend services, cloud infrastructure, and reliability. Applying for ${job.title} at ${job.company}. (Draft prepared strictly from local profile settings — zero fabricated claims.)`,
    fields: {
      fullName: profile.candidateName,
      email: profile.email,
      experienceYears: `${profile.yearsOfExperience} years`,
      location: profile.currentLocation,
      workAuthorization: isIndiaRole
        ? (ans.workAuthorizationIndia?.value || '[Pending your approval]')
        : (ans.workAuthorizationUS?.value || '[Pending your approval]'),
      noticePeriod: ans.noticePeriod?.value || '[Pending your approval]',
      salaryExpectation: ans.salaryExpectation?.value || '[Pending your approval]',
      legalAttestation: ans.legalAttestation?.value || '[Pending your approval]'
    },
    pendingBlockersCount: blockers.length,
    blockers
  };
}

function cleanJdText(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#43;/g, '+')
    .replace(/&#x2b;/gi, '+')
    .replace(/&#39;|&apos;|&rsquo;|&lsquo;/gi, "'")
    .replace(/&quot;|&ldquo;|&rdquo;/gi, '"')
    .replace(/&ndash;|&#8211;|&mdash;|&#8212;/gi, '-')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractYoeAndSkillsFromJD(title, rawDescription) {
  const jdText = cleanJdText(rawDescription);
  const fullText = `${title} \n ${jdText}`;

  // Strip company-history / age-law / degree-waiver phrases so they aren't mistaken for required YOE
  const sanitizedForYoe = fullText
    .replace(/\b(?:for\s+over|more\s+than|over\s+the\s+past|over\s+the\s+last|in\s+the\s+last|founded|established|celebrating|history\s+of|track\s+record\s+of)\s+\d{1,3}\+?\s*(?:years?|yrs?)\b/gi, ' ')
    .replace(/\b\d{1,3}\+?\s*(?:year|yr)\s+(?:track\s+record|history|legacy|company)\b/gi, ' ')
    .replace(/\b\d{1,2}\s*(?:years?|yrs?)\s+of\s+age\b/gi, ' ')
    .replace(/\bwithin\s+\d{1,2}\s*(?:months?|years?)\b/gi, ' ')
    .replace(/\bor\s+\d{1,2}\+?\s*(?:years?|yrs?)\s+(?:of\s+[\w\s]{1,25}?)?(?:without\s+a\s+degree|in\s+lieu\s+of\s+(?:a\s+)?degree|equivalent\s+practical)\b/gi, ' ');

  const foundMinYears = [];
  let explicitRangeLabel = null;

  // 1. Check Title for explicit YOE
  const titleYoe = title.match(/\b(\d{1,2})\s*(?:\+|\s*(?:-|to|–|—)\s*(\d{1,2})\+?)?\s*(?:years?|yrs?)\b/i);
  if (titleYoe) {
    const n1 = Number(titleYoe[1]);
    if (n1 >= 0 && n1 <= 25) {
      foundMinYears.push(n1);
      explicitRangeLabel = titleYoe[2] ? `${n1}–${titleYoe[2]} yrs` : `${n1}+ yrs`;
    }
  }

  // 2. Check JD body for experience requirements
  const jdPatterns = [
    /\b(\d{1,2})\s*(?:\+|\s*(?:-|to|–|—)\s*(\d{1,2})\+?)?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:[\w/+.,()-]+\s+){0,8}?(?:experience|exp\b|software|engineering|development|programming|coding|production|building|designing|working|background|hands-on|professional|industry|relevant|in\s+a\s+similar|in\s+backend|in\s+cloud|in\s+distributed|in\s+devops|in\s+sre|in\s+infrastructure|in\s+security)/gi,
    /\b(?:minimum(?:\s+of)?|at\s+least|requires?|requiring|typically|ideally|bring|possess|have|with|having)\s+(?:at\s+least\s+)?(\d{1,2})\s*(?:\+|\s*(?:-|to|–|—)\s*(\d{1,2})\+?)?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:[\w/+.,()-]+\s+){0,6}?(?:experience|exp\b|software|engineering|development|programming|industry|work|relevant|professional|hands-on)/gi,
    /(?:^|[•·\-*.;:\n])\s*(\d{1,2})\s*\+\s*(?:years?|yrs?)\s+of\s+/gim
  ];

  for (const rx of jdPatterns) {
    let m;
    while ((m = rx.exec(sanitizedForYoe)) !== null) {
      const n1 = Number(m[1]);
      const n2 = m[2] ? Number(m[2]) : null;
      if (n1 >= 0 && n1 <= 20) {
        if (n2 && n2 < n1) continue;
        foundMinYears.push(n1);
        if (!explicitRangeLabel) {
          explicitRangeLabel = n2 ? `${n1}–${n2} yrs` : `${n1}+ yrs`;
        }
      }
    }
  }

  const maxRequiredYears = foundMinYears.length > 0 ? Math.max(...foundMinYears) : null;
  if (maxRequiredYears !== null && (!explicitRangeLabel || !explicitRangeLabel.startsWith(String(maxRequiredYears)))) {
    explicitRangeLabel = `${maxRequiredYears}+ yrs`;
  }

  // Check if JD body explicitly defines the role as Senior/Staff/Principal/Lead
  const jdSeniorityMatch = jdText.match(
    /\b(?:as\s+a\s+(principal|staff|senior|lead|distinguished)\s+(?:software\s+|systems\s+|cloud\s+|platform\s+|infrastructure\s+|security\s+|backend\s+)?(?:engineer|member\s+of\s+technical\s+staff|architect|developer)|mentor\s+senior\s+engineers)\b/i
  );

  // Extract matched technical skills from the JD
  const skillChecks = [
    ['Java', /\bjava\b/i],
    ['Python', /\bpython\b/i],
    ['Go', /\b(?:golang|go\s+programming|in\s+go)\b/i],
    ['C++', /\bc\+\+\b/i],
    ['TypeScript/Node', /\b(?:typescript|node\.?js)\b/i],
    ['Distributed Systems', /\bdistributed\s+systems?\b/i],
    ['Microservices', /\bmicroservices?\b/i],
    ['AWS/Cloud', /\b(?:aws|amazon\s+web\s+services|gcp|google\s+cloud|azure)\b/i],
    ['Kubernetes/Docker', /\b(?:kubernetes|k8s|docker|containers?)\b/i],
    ['Kafka/Queues', /\b(?:kafka|rabbitmq|pulsar|event[\s-]driven)\b/i],
    ['Postgres/SQL', /\b(?:postgres|postgresql|mysql|rdbms|nosql|redis|dynamodb)\b/i],
    ['Terraform/IaC', /\b(?:terraform|iac|ci\/cd|linux)\b/i]
  ];
  const matchedSkills = [];
  for (const [label, rx] of skillChecks) {
    if (rx.test(fullText)) matchedSkills.push(label);
  }

  return {
    hasJd: jdText.length > 80,
    maxRequiredYears,
    yoeLabel: explicitRangeLabel,
    jdSeniorityExclusion: jdSeniorityMatch ? jdSeniorityMatch[0] : null,
    matchedSkills
  };
}

const JD_TECH_TAXONOMY = [
  // Manyat's Core Languages & Frameworks (from Manyat_SDE.pdf)
  { name: 'Python', rx: /\bpython\b/i },
  { name: 'C# / .NET', rx: /\b(?:c#|\.net|dotnet)\b/i },
  { name: 'ASP.NET Core / EF Core', rx: /\b(?:asp\.net(?:\s+core)?|entity\s+framework(?:\s+core)?|ef\s+core)\b/i },
  { name: 'FastAPI / Pydantic', rx: /\b(?:fastapi|pydantic)\b/i },
  { name: 'C++', rx: /\bc\+\+\b/i },
  { name: 'SQL / PostgreSQL / SQL Server', rx: /\b(?:sql|postgres|postgresql|sql\s+server|t-sql|rdbms|dbms)\b/i },
  { name: 'Snowflake / dbt', rx: /\b(?:snowflake|dbt)\b/i },
  { name: 'Azure / Synapse / Fabric', rx: /\b(?:azure|synapse|microsoft\s+fabric|data\s+factory)\b/i },
  { name: 'Databricks', rx: /\bdatabricks\b/i },
  { name: 'REST APIs', rx: /\b(?:rest(?:ful)?(?:\s+apis?)?|web\s+apis?|api\s+design|api\s+integration)\b/i },
  { name: 'Docker / Containers', rx: /\b(?:docker|containers?|containerization)\b/i },
  { name: 'CI/CD & Git', rx: /\b(?:ci\/cd|github\s+actions|git\b|automated\s+test(?:ing)?)\b/i },
  { name: 'Linux / OS', rx: /\b(?:linux|unix|operating\s+systems?)\b/i },
  { name: 'LLM / GenAI / AI Agents', rx: /\b(?:llm|large\s+language\s+models?|genai|generative\s+ai|ai\s+agents?|copilot|ai\s+foundry|nl[\s-]to[\s-]sql|rag)\b/i },
  { name: 'DSA / OOP / System Design', rx: /\b(?:data\s+structures|algorithms|object[\s-]oriented|oop|system\s+design|distributed\s+systems)\b/i },

  // Other Industry Tech (not on Manyat's resume unless added by user -> flagged as Missing JD Keywords)
  { name: 'Java', rx: /\bjava\b/i },
  { name: 'Spring Boot', rx: /\bspring(?:\s+boot)?\b/i },
  { name: 'TypeScript', rx: /\btypescript\b/i },
  { name: 'JavaScript', rx: /\bjavascript\b/i },
  { name: 'Node.js', rx: /\bnode\.?js\b/i },
  { name: 'React / Frontend', rx: /\b(?:react(?:\.js)?|next\.?js|angular|vue\.?js)\b/i },
  { name: 'Go / Golang', rx: /\b(?:golang|go\s+programming|in\s+go)\b/i },
  { name: 'Rust', rx: /\brust\b/i },
  { name: 'AWS', rx: /\b(?:aws|amazon\s+web\s+services|ec2|s3|lambda|eks)\b/i },
  { name: 'GCP', rx: /\b(?:gcp|google\s+cloud)\b/i },
  { name: 'Kubernetes', rx: /\b(?:kubernetes|k8s|helm)\b/i },
  { name: 'Terraform / IaC', rx: /\b(?:terraform|infrastructure\s+as\s+code|iac|cloudformation|pulumi)\b/i },
  { name: 'Kafka / Event Streaming', rx: /\b(?:kafka|rabbitmq|pulsar|kinesis)\b/i },
  { name: 'Redis / NoSQL', rx: /\b(?:redis|mongodb|dynamodb|cassandra)\b/i }
];

const RESUME_CORPUS_TOKENS = [
  'python', 'c#', 'c++', 'sql', 'asp.net', '.net', 'fastapi', 'pydantic', 'postgresql',
  'snowflake', 'dbt', 'azure', 'synapse', 'fabric', 'databricks', 'docker', 'ci/cd',
  'git', 'linux', 'rest', 'api', 'entity framework', 'jwt', 'authentication', 'pipeline',
  'queue', 'worker', 'migration', 'validation', 'testing', 'llm', 'copilot', 'ai',
  'algorithms', 'data structures', 'oop', 'system design', 'backend', 'cloud', 'schema'
];

function computeEnterpriseAtsScore({ title = '', location = '', publishedAt = null, jdText = '' }, profile) {
  const cleanJd = cleanJdText(jdText || '');
  const combined = `${title} \n ${cleanJd}`;
  const lowerCombined = combined.toLowerCase();
  const jdInfo = extractYoeAndSkillsFromJD(title, cleanJd);
  const targetYoe = Number(profile.yearsOfExperience || 2);

  const userSkillList =
    Array.isArray(profile.candidateSkills) && profile.candidateSkills.length > 0
      ? profile.candidateSkills
      : DEFAULT_PROFILE.candidateSkills;
  const userSkillsBlob = userSkillList.join(' · ');

  const matchedSkills = [];
  const missingSkills = [];
  for (const item of JD_TECH_TAXONOMY) {
    if (item.rx.test(combined)) {
      if (item.rx.test(userSkillsBlob)) {
        matchedSkills.push(item.name);
      } else {
        missingSkills.push(item.name);
      }
    }
  }

  // Do NOT fabricate matched skills when JD has none — keep evaluation honest
  const hasRealJd = cleanJd.length >= 120;

  // --- FACTOR 1: Technical Stack & Keyword Alignment (0–40 pts) ---
  // Check if title or JD mandates a primary language NOT in candidate's profile
  const titleRequiresForeignLang =
    /\b(java|spring|golang|go\s+engineer|rust|ruby|rails|scala|php|node\.?js|typescript|react|angular|vue|frontend|front-end|ui\s+engineer|ios|android|flutter|salesforce|sap|servicenow|solidity|blockchain)\b/i.test(title) &&
    !/\b(python|c\+\+|c#|\.net)\b/i.test(title) &&
    !new RegExp(
      title.match(/\b(java|spring|golang|rust|typescript|javascript|react|node\.?js)\b/i)?.[0] || '___none___',
      'i'
    ).test(userSkillsBlob);

  const jdHasCandidateCoreLang = /\b(python|c\+\+|c#|\.net|fastapi|asp\.net|entity\s+framework|sql|snowflake|dbt|azure|databricks)\b/i.test(combined);
  const jdRequiresOnlyForeignLang =
    !jdHasCandidateCoreLang &&
    /\b(java|spring\s+boot|typescript|node\.?js|golang|rust|ruby|react|angular|vue|php)\b/i.test(cleanJd);

  let techScore = 0;
  let stackMismatchWarning = null;

  if (titleRequiresForeignLang) {
    techScore = Math.min(14, matchedSkills.length * 3);
    stackMismatchWarning = `Title specifies non-profile stack (${title})`;
  } else if (jdRequiresOnlyForeignLang) {
    techScore = Math.min(16, matchedSkills.length * 3);
    stackMismatchWarning = `JD primary stack (${missingSkills.slice(0, 2).join(', ') || 'Java/TS/Go'}) not in résumé`;
  } else if (!hasRealJd) {
    // Thin/missing JD: only award modest points if title explicitly names candidate's core stack
    techScore = /\b(python|c\+\+|c#|\.net|fastapi|backend)\b/i.test(title) ? 14 : 6;
    stackMismatchWarning = 'JD text too short/missing to verify full tech requirements';
  } else if (matchedSkills.length === 0) {
    techScore = 0;
    stackMismatchWarning = 'No matching technical skills found in JD';
  } else {
    const totalDetected = matchedSkills.length + missingSkills.length;
    const coverageRatio = totalDetected > 0 ? matchedSkills.length / totalDetected : 0;
    const baseFromMatches = Math.min(24, matchedSkills.length * 4);
    const ratioPts = Math.round(coverageRatio * 16);
    techScore = Math.max(0, Math.min(40, Math.round(baseFromMatches + ratioPts)));
  }

  // --- FACTOR 2: Experience & Level Calibration (0–25 pts) ---
  const isExplicitLevel1 =
    /\b(sde\s*i|sde\s*1|swe\s*i|swe\s*1|engineer\s*i|engineer\s*1|amts|associate|junior|early[\s-]?career)\b/i.test(title) &&
    !/\b(ii|2|iii|3)\b/i.test(title);
  const isLevel2 = /\b(ii|2|sde2|swe2)\b/i.test(title);

  let yoeScore = 16;
  let yoeBadge = '0–2 yrs (Not specified)';
  let isStretch = false;

  if (jdInfo.maxRequiredYears !== null) {
    if (jdInfo.maxRequiredYears <= targetYoe) {
      yoeScore = 25;
      yoeBadge = `${jdInfo.yoeLabel} (Exact fit)`;
    } else if (jdInfo.maxRequiredYears === targetYoe + 1) {
      yoeScore = 12;
      yoeBadge = `${jdInfo.yoeLabel} (Stretch)`;
      isStretch = true;
    } else {
      yoeScore = 6;
      yoeBadge = `${jdInfo.yoeLabel} (Stretch)`;
      isStretch = true;
    }
  } else if (isExplicitLevel1) {
    yoeScore = 25;
    yoeBadge = 'Level I (0–2 yrs)';
  } else if (isLevel2) {
    yoeScore = 14;
    yoeBadge = 'Level II (~2–3 yrs)';
  }

  // --- FACTOR 3: Role & Domain Alignment with MAQ Software Experience (0–15 pts) ---
  let domainScore = 8;
  if (/\b(backend|software\s+development\s+engineer|software\s+engineer|sde|member\s+of\s+technical\s+staff|mts|amts|api|python|\.net|c\+\+|ai|llm|platform|data\s+platform)\b/i.test(title)) {
    domainScore = 15;
  } else if (/\b(cloud|infrastructure|devops|site\s+reliability|sre|distributed)\b/i.test(title)) {
    domainScore = 11;
  } else if (/\b(security|network|qa|test|reliability|support|customer)\b/i.test(title)) {
    domainScore = 5;
  }

  // --- FACTOR 4: Résumé Corpus TF-IDF / BM25 Keyword Density (0–10 pts) ---
  let corpusHits = 0;
  for (const tok of RESUME_CORPUS_TOKENS) {
    if (lowerCombined.includes(tok)) corpusHits++;
  }
  const densityScore = hasRealJd
    ? Math.min(10, Math.round((corpusHits / 14) * 10))
    : 0;

  // --- FACTOR 5: Location & Posting Recency (0–10 pts) ---
  let locScore = 4;
  let locationLabel = 'India hub';
  if (/\b(noida|ncr|gurugram|gurgaon|delhi|hyderabad)\b/i.test(location)) {
    locScore = 6;
    locationLabel = 'Priority hub (NCR/Hyd)';
  } else if (/\bremote\b/i.test(location)) {
    locScore = 6;
    locationLabel = 'Remote';
  }

  let freshScore = 2;
  let ageDays = null;
  if (publishedAt) {
    const pubMs = Date.parse(publishedAt);
    if (!Number.isNaN(pubMs)) {
      ageDays = Math.max(0, Math.round((Date.now() - pubMs) / 86400000));
      if (ageDays <= 7) freshScore = 4;
      else if (ageDays <= 14) freshScore = 3;
      else if (ageDays <= 30) freshScore = 2;
      else freshScore = 1;
    }
  }

  const totalScore = Math.max(0, Math.min(97, techScore + yoeScore + domainScore + densityScore + locScore + freshScore));

  return {
    totalScore,
    yoeBadge,
    isStretch,
    matchedSkills,
    missingSkills,
    stackMismatchWarning,
    jdInfo,
    ageDays,
    locationLabel,
    breakdown: {
      techScore, // out of 40
      yoeScore, // out of 25
      domainScore, // out of 15
      densityScore, // out of 10
      locFreshScore: locScore + freshScore // out of 10
    }
  };
}

function analyzeResumeToJdGap(jobRow, profile) {
  const title = jobRow.title || '';
  const company = jobRow.company || '';
  const jdText = cleanJdText(jobRow.jd_text || '');
  const ats = computeEnterpriseAtsScore(
    {
      title,
      location: jobRow.location || '',
      publishedAt: jobRow.posting_date,
      jdText
    },
    profile
  );

  const { yoeBadge, isStretch, matchedSkills, missingSkills, stackMismatchWarning, breakdown } = ats;
  const topMatched = matchedSkills.slice(0, 4).join(', ') || 'Python, C#, C++, SQL & REST APIs';

  const tailoredNote = `Hi ${company} Hiring Team — I'm Manyat Jindal, a Software Engineer I at MAQ Software (B.E. CSE, Thapar University, 8.36 CGPA) with hands-on experience building production REST APIs, backend services, and AI/data pipelines using ${topMatched}. I'm excited to apply for the ${title} role (${(jobRow.location || 'India').split(',')[0]}) and can contribute immediately to your engineering team.`;

  const referralQuery = `${company} ("Software Engineer" OR "Engineering Manager" OR "SDE") India`;
  const recruiterQuery = `${company} ("Technical Recruiter" OR "Talent Acquisition") India`;
  const referralSearchUrl = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(referralQuery)}`;
  const recruiterSearchUrl = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(recruiterQuery)}`;

  const referralDmNote = `Hi! I'm Manyat, a Software Engineer I at MAQ Software (${matchedSkills.slice(0, 3).join(', ') || 'Python, C#/.NET, C++, SQL'}). I noticed the open ${title} role at ${company} (${(jobRow.location || 'India').split(',')[0]}) and would love to ask if you'd be open to referring me? Happy to share my résumé & job ID. Thanks!`;

  const followUpNote = `Hi ${company} Recruiting Team — Following up on my application for ${title} (${(jobRow.location || 'India').split(',')[0]}). With my production experience at MAQ Software in ${topMatched}, I remain very excited about contributing to ${company}. Please let me know if I can share any additional details.`;

  const updatedMs = jobRow.updated_at ? Date.parse(jobRow.updated_at) : Date.now();
  const daysInStage = Number.isNaN(updatedMs) ? 0 : Math.max(0, Math.floor((Date.now() - updatedMs) / 86400000));
  const needsFollowUp = (jobRow.stage === 'Applied' || jobRow.stage === 'In Progress') && daysInStage >= 5;

  const resumeTips = [
    `Matched from your MAQ Software / SmartShop résumé: ${matchedSkills.slice(0, 5).join(', ') || 'Python, C#/.NET, C++, SQL, REST APIs'}.`,
    stackMismatchWarning
      ? `⚠️ ATS Stack Alert: ${stackMismatchWarning}. Consider prioritizing roles that match your Python / C# (.NET) / C++ / SQL / Azure stack.`
      : missingSkills.length > 0
      ? `Missing JD Keywords: ${company}'s JD also mentions ${missingSkills.slice(0, 4).join(', ')}. Only add them if you have hands-on experience.`
      : `100% Technical Keyword Coverage: Your résumé covers every core technical skill detected in ${company}'s JD.`,
    isStretch
      ? `Stretch YOE (${yoeBadge}): Lead with your MAQ Software impact (900K+ records validated, <2d turnaround, 50+ users on Azure AI Foundry NL-to-SQL).`
      : `Level Fit (${yoeBadge}): Aligns directly with your Software Engineer I background.`
  ];

  let jdExcerpt = '';
  if (jdText.length > 60) {
    const qualIdx = jdText.search(/\b(qualifications|requirements|what you'll bring|what we look for|who you are|about you|experience)\b/i);
    const start = qualIdx > 0 ? Math.max(0, qualIdx - 20) : 0;
    jdExcerpt = jdText.slice(start, start + 380).trim() + (jdText.length > start + 380 ? '…' : '');
  }

  return {
    yoeBadge,
    isStretch,
    matchedSkills,
    missingSkills,
    stackMismatchWarning,
    atsBreakdown: breakdown,
    tailoredNote,
    referralSearchUrl,
    recruiterSearchUrl,
    referralDmNote,
    followUpNote,
    daysInStage,
    needsFollowUp,
    resumeTips,
    jdExcerpt
  };
}

function evaluateJobAgainstProfile(rawJob, profile) {
  const title = (rawJob.title || '').trim();
  const location = (rawJob.location || '').trim();
  const company = (rawJob.company || 'Unknown').trim();
  const link = (rawJob.link || '').trim();
  const publishedAt = rawJob.publishedAt || null;
  const description = rawJob.description || rawJob.jdText || '';

  if (!title || !link) {
    return { matched: false, reason: 'Missing title or application URL' };
  }

  const wantedRegex =
    /\b(software engineer|software development engineer|software developer|sde|member of technical staff|mts|amts|backend|platform|cloud|devops|site reliability|sre|infrastructure|c\+\+|\.net|python|ai|data platform|full[\s-]?stack|systems engineer|system software|distributed systems|product engineer|forward deployed engineer|security engineer|application engineer)\b/i;

  const excludedRegex =
    /\b(senior|sr\.?|staff|principal|pmts|lmts|smts|architect|director|manager|lead|tech\s*lead|team\s*lead|head|vp|vice president|chief|distinguished|fellow|intern|internship|graduate|new grad|university|apprentice|android|ios|mobile|frontend|front-end|react|angular|vue|flutter|embedded|kernel|device driver|driver|firmware|hardware|escalation engineer|field application|sales|account executive|solutions architect|specialist|support engineer|technical support|customer success|technical solutions|consulting|recruiter|counsel|marketing|finance|operations manager|analyst|designer|product manager|qa|sdet|manual\s*test|salesforce|sap|servicenow|workday|blockchain|solidity|wordpress|shopify|sde\s*iii|sde\s*3|swe\s*iii|swe\s*3|software\s+development\s+engineer\s*(?:3|iii|4|iv)|software\s+engineer\s*(?:3|iii|4|iv)|systems engineer\s*iii|engineer\s*iii|engineer\s*-\s*iii|se\s*iii|mts\s*3|mts\s*iii|l5|l6|l7|l8|people systems)\b/i;

  const customExcluded = (profile.excludedKeywords || [])
    .map((k) => k.trim())
    .filter(Boolean);
  for (const kw of customExcluded) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(`\\b${escaped}\\b`, 'i');
    if (rx.test(title)) {
      return { matched: false, reason: `Excluded by level/role preference (${kw})` };
    }
  }

  if (excludedRegex.test(title)) {
    return { matched: false, reason: `Excluded by seniority/role in title (${title})` };
  }

  const customTargetMatch = (profile.targetRoles || []).some((role) => {
    const escaped = role.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return escaped && new RegExp(escaped, 'i').test(title);
  });

  if (!wantedRegex.test(title) && !customTargetMatch) {
    return { matched: false, reason: 'Role title outside target engineering domains' };
  }

  // Location check: India or Remote
  const isTargetLoc =
    /\b(noida|ncr|gurugram|gurgaon|delhi|hyderabad|india|bengaluru|bangalore|pune|mumbai|chennai)\b/i.test(location) ||
    /^IN\s*[-,]/i.test(location) ||
    /\b(remote\s*[-,]\s*india|india\s*[-,]\s*remote|remote\s*\(india\))\b/i.test(location) ||
    /^\s*remote\s*$/i.test(location) ||
    /\bremote\s*[-,(]\s*(global|worldwide|anywhere|apac)\b/i.test(location);

  if (!isTargetLoc) {
    return { matched: false, reason: `Location outside target region (${location || 'Unspecified'})` };
  }

  // Freshness check
  const maxAgeDays = Number(profile.maxPostingAgeDays || 45);
  if (publishedAt) {
    const pubMs = Date.parse(publishedAt);
    if (!Number.isNaN(pubMs)) {
      const ageDays = Math.max(0, Math.round((Date.now() - pubMs) / 86400000));
      if (ageDays > maxAgeDays) {
        return { matched: false, reason: `Older than ${maxAgeDays}d freshness window (${ageDays}d old)` };
      }
    }
  }

  // Deep JD analysis: check Senior/Principal statements and required YOE inside the actual JD text
  const targetYoe = Number(profile.yearsOfExperience || 2);
  const ats = computeEnterpriseAtsScore({ title, location, publishedAt, jdText: description }, profile);

  if (ats.jdInfo.jdSeniorityExclusion) {
    return {
      matched: false,
      reason: `JD specifies senior/principal level ("${ats.jdInfo.jdSeniorityExclusion}")`
    };
  }

  if (ats.jdInfo.maxRequiredYears !== null && ats.jdInfo.maxRequiredYears >= targetYoe + 2) {
    return {
      matched: false,
      reason: `JD requires ${ats.jdInfo.maxRequiredYears}+ years experience (target is ~${targetYoe} YOE)`
    };
  }

  // Disqualify roles requiring non-India work authorization or security clearance
  if (/\b(security\s+clearance|active\s+ts\/sci|us\s+citizen(?:ship)?\s+(?:only|required)|must\s+be\s+(?:a\s+)?u\.?s\.?\s+citizen)\b/i.test(description)) {
    return {
      matched: false,
      reason: 'JD requires US citizenship / security clearance'
    };
  }

  // Filter out weak/unverified matches instead of letting random postings onto the board
  if (ats.totalScore < 55 || (ats.stackMismatchWarning && ats.totalScore < 65)) {
    return {
      matched: false,
      reason: ats.stackMismatchWarning || `ATS Score ${ats.totalScore}% below 55% quality threshold`
    };
  }

  const b = ats.breakdown;
  const reasonParts = [
    `ATS Score ${ats.totalScore}% (Tech ${b.techScore}/40 · YOE ${b.yoeScore}/25 · Role ${b.domainScore}/15 · Density ${b.densityScore}/10 · Loc ${b.locFreshScore}/10)`,
    ats.stackMismatchWarning
      ? `⚠️ ${ats.stackMismatchWarning}`
      : `Matched: ${ats.matchedSkills.slice(0, 4).join(', ')}`
  ];

  return {
    matched: true,
    score: ats.totalScore,
    matchReason: reasonParts.join(' · ')
  };
}

async function fetchAdapterJobs(adapter) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 11000);
  try {
    let list = [];
    if (adapter.atsType === 'workday') {
      const res = await fetch(adapter.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          appliedFacets: {},
          limit: 20,
          offset: 0,
          searchText: adapter.searchText || 'Software Engineer India'
        }),
        signal: controller.signal
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const rawPostings = data.jobPostings || [];
      const baseApi = adapter.url.replace(/\/jobs$/, '');

      list = await Promise.all(
        rawPostings.map(async (x) => {
          const locText = x.locationsText || '';
          const isMultiLocIndia = /locations/i.test(locText) && /india/i.test(adapter.searchText || '');
          const resolvedLoc = isMultiLocIndia ? `${locText} (India)` : locText;
          let pubIso = null;
          if (/today|yesterday/i.test(x.postedOn || '')) {
            pubIso = new Date().toISOString();
          } else {
            const m = (x.postedOn || '').match(/(\d+)\s+day/i);
            if (m && !/30\+/.test(x.postedOn || '')) {
              pubIso = new Date(Date.now() - Number(m[1]) * 86400000).toISOString();
            }
          }
          let description = '';
          if (x.externalPath && /\b(india|hyderabad|bangalore|bengaluru|pune|noida|gurugram|gurgaon|chennai|mumbai|delhi)\b/i.test(resolvedLoc)) {
            try {
              const dRes = await fetch(`${baseApi}${x.externalPath}`, {
                headers: { Accept: 'application/json' },
                signal: controller.signal
              });
              if (dRes.ok) {
                const dJson = await dRes.json();
                description = cleanJdText(dJson.jobPostingInfo?.jobDescription || '');
              }
            } catch {}
          }
          return {
            externalId: `${adapter.company}:${x.bulletFields?.[0] || x.externalPath}`,
            title: x.title || '',
            company: adapter.company,
            location: resolvedLoc,
            source: `${adapter.company} (Workday)`,
            sourceType: 'direct_ats',
            publishedAt: pubIso,
            link: `${adapter.careersUrl}${x.externalPath || ''}`,
            description
          };
        })
      );
      return { ok: true, jobs: list };
    }

    const fetchUrl =
      adapter.atsType === 'greenhouse'
        ? `${adapter.url}${adapter.url.includes('?') ? '&' : '?'}content=true`
        : adapter.url;
    const res = await fetch(fetchUrl, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (adapter.atsType === 'amazon') {
      list = (data.jobs || []).map((x) => ({
        externalId: `Amazon:${x.id_icims || x.id}`,
        title: x.title || '',
        company: 'Amazon',
        location: x.normalized_location || x.location || 'India',
        source: 'Amazon Jobs (India)',
        sourceType: 'direct_ats',
        publishedAt: x.posted_date ? new Date(x.posted_date).toISOString() : null,
        link: `https://www.amazon.jobs${x.job_path || ''}`,
        description: cleanJdText(
          [x.basic_qualifications, x.preferred_qualifications, x.description, x.description_short]
            .filter(Boolean)
            .join(' \n ')
        )
      }));
    } else if (adapter.atsType === 'greenhouse') {
      list = (data.jobs || []).map((x) => ({
        externalId: `${adapter.company}:${x.id}`,
        title: x.title || '',
        company: adapter.company,
        location: x.location?.name || '',
        source: `${adapter.company} (Greenhouse)`,
        sourceType: 'direct_ats',
        publishedAt: x.first_published || x.updated_at || null,
        link: x.absolute_url || '',
        description: cleanJdText(x.content || '')
      }));
    } else if (adapter.atsType === 'lever') {
      list = (Array.isArray(data) ? data : []).map((x) => ({
        externalId: `${adapter.company}:${x.id}`,
        title: x.text || '',
        company: adapter.company,
        location: [x.categories?.location, x.workplaceType].filter(Boolean).join(' · '),
        source: `${adapter.company} (Lever)`,
        sourceType: 'direct_ats',
        publishedAt: x.createdAt ? new Date(x.createdAt).toISOString() : null,
        link: x.hostedUrl || '',
        description: cleanJdText(
          [
            x.descriptionPlain,
            x.additionalPlain,
            ...(x.lists || []).map((l) => `${l.text || ''}: ${l.content || ''}`)
          ]
            .filter(Boolean)
            .join(' \n ')
        )
      }));
    } else if (adapter.atsType === 'ashby') {
      list = (data.jobs || []).map((x) => ({
        externalId: `${adapter.company}:${x.id || x.jobUrl}`,
        title: x.title || '',
        company: adapter.company,
        location: x.location || '',
        source: `${adapter.company} (Ashby)`,
        sourceType: 'direct_ats',
        publishedAt: x.publishedAt || null,
        link: x.jobUrl || '',
        description: cleanJdText(x.descriptionPlain || x.descriptionHtml || '')
      }));
    } else if (adapter.atsType === 'atlassian') {
      const items = Array.isArray(data) ? data : [];
      list = items
        .filter((x) => Array.isArray(x.locations) && x.locations.some((l) => /india|bengaluru|remote/i.test(l)))
        .map((x) => {
          const indLoc = (x.locations || []).find((l) => /india|bengaluru/i.test(l)) || (x.locations || [])[0] || 'Bengaluru, India';
          return {
            externalId: `Atlassian:${x.id}`,
            title: x.title || '',
            company: 'Atlassian',
            location: indLoc.replace(/\s+/g, ' ').trim(),
            source: 'Atlassian (Careers JSON)',
            sourceType: 'direct_ats',
            publishedAt: x.portalJobPost?.updatedDate ? new Date(x.portalJobPost.updatedDate).toISOString() : null,
            link: x.portalJobPost?.portalUrl || `https://www.atlassian.com/company/careers/details/${x.id}`,
            description: cleanJdText([x.overview, x.responsibilities, x.qualifications].filter(Boolean).join(' \n '))
          };
        });
    } else if (adapter.atsType === 'smartrecruiters') {
      const rawItems = data.content || [];
      const srComp = adapter.srCompany || adapter.company;
      list = await Promise.all(
        rawItems.map(async (x) => {
          const locStr = x.location?.fullLocation || [x.location?.city, x.location?.country].filter(Boolean).join(', ');
          let description = '';
          let applyLink = `https://jobs.smartrecruiters.com/${srComp}/${x.id}`;
          if (x.id && /\b(india|hyderabad|bangalore|bengaluru|pune|noida|gurugram|gurgaon|chennai|mumbai|in)\b/i.test(locStr)) {
            try {
              const dRes = await fetch(`https://api.smartrecruiters.com/v1/companies/${srComp}/postings/${x.id}`, {
                signal: controller.signal
              });
              if (dRes.ok) {
                const dJson = await dRes.json();
                applyLink = dJson.postingUrl || dJson.applyUrl || applyLink;
                const sec = dJson.jobAd?.sections || {};
                description = cleanJdText(
                  [sec.jobDescription?.text, sec.qualifications?.text, sec.additionalInformation?.text]
                    .filter(Boolean)
                    .join(' \n ')
                );
              }
            } catch {}
          }
          return {
            externalId: `${adapter.company}:${x.id}`,
            title: (x.name || '').trim(),
            company: adapter.company,
            location: locStr,
            source: `${adapter.company} (SmartRecruiters)`,
            sourceType: 'direct_ats',
            publishedAt: x.releasedDate || null,
            link: applyLink,
            description
          };
        })
      );
    }
    return { ok: true, jobs: list };
  } catch (err) {
    return { ok: false, error: err.message, jobs: [] };
  } finally {
    clearTimeout(timer);
  }
}

function upsertRealJob(jobInput, profile, { isBaseline = false, initialStage = 'New' } = {}) {
  const existing = db
    .prepare('SELECT * FROM jobs WHERE external_id = ? OR application_link = ?')
    .get(jobInput.externalId, jobInput.link);

  const now = new Date().toISOString();
  const draft = buildDraftForJob(jobInput, profile);
  const jdSnippet = (jobInput.description || '').slice(0, 12000);

  // Record in baseline table so n8n and local feed scanner know it was seen
  db.prepare(
    `INSERT INTO feed_seen_baseline (external_id, company, title, first_seen_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(external_id) DO NOTHING`
  ).run(jobInput.externalId, jobInput.company, jobInput.title, now);

  if (existing) {
    // Keep match_score, match_reason, and jd_text updated with the latest JD-verified evaluation
    db.prepare(
      `UPDATE jobs
       SET match_score = ?, match_reason = ?, jd_text = COALESCE(NULLIF(?, ''), jd_text)
       WHERE id = ?`
    ).run(jobInput.matchScore || existing.match_score, jobInput.matchReason || existing.match_reason, jdSnippet, existing.id);
    return { inserted: false, job: existing };
  }

  const id = 'job_' + crypto.randomUUID().slice(0, 10);
  db.prepare(
    `INSERT INTO jobs (
      id, external_id, title, company, location, source, source_type,
      posting_date, match_score, match_reason, application_link,
      stage, archive_reason, draft_json, baseline_seeded, created_at, updated_at, jd_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
  ).run(
    id,
    jobInput.externalId,
    jobInput.title,
    jobInput.company,
    jobInput.location,
    jobInput.source,
    jobInput.sourceType || 'direct_ats',
    jobInput.publishedAt,
    jobInput.matchScore || 84,
    jobInput.matchReason,
    jobInput.link,
    initialStage,
    JSON.stringify(draft),
    isBaseline ? 1 : 0,
    now,
    now,
    jdSnippet
  );

  logActivity({
    jobId: id,
    eventType: isBaseline ? 'baseline_indexed' : 'match_found',
    title: isBaseline ? 'Baseline role indexed (no email sent)' : 'New matching role discovered',
    detail: `${jobInput.title} · ${jobInput.company} · ${jobInput.location} · ${jobInput.matchScore}% match · Source: ${jobInput.source}`,
    stageBadge: initialStage,
    badgeTone: initialStage === 'Needs Review' ? 'amber' : ''
  });

  if (!isBaseline && Number(jobInput.matchScore || 0) >= 88) {
    sendMacDesktopNotification({
      title: `Jobflow · ${jobInput.matchScore}% Match at ${jobInput.company}`,
      subtitle: jobInput.title,
      message: `${jobInput.location} · Added to New on your board`
    });
  }

  return { inserted: true, id };
}

async function runFeedSync({ establishBaselineIfEmpty = true } = {}) {
  const profile = getProfile();
  const baselineCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM feed_seen_baseline').get();
  const isFirstBaselineRun = establishBaselineIfEmpty && (!baselineCountRow || baselineCountRow.cnt === 0);

  const directAdapters = SOURCE_ADAPTERS.filter((a) => a.category === 'direct_ats');
  const results = new Array(directAdapters.length);
  let cursor = 0;
  async function worker() {
    while (cursor < directAdapters.length) {
      const idx = cursor++;
      results[idx] = await fetchAdapterJobs(directAdapters[idx]);
    }
  }
  await Promise.all(Array.from({ length: 16 }, worker));

  let totalScanned = 0;
  let totalMatched = 0;
  let newlyAdded = 0;
  let archivedCount = 0;

  for (let i = 0; i < directAdapters.length; i++) {
    const adapter = directAdapters[i];
    const res = results[i];
    if (!res.ok) continue;

    for (const rawJob of res.jobs) {
      totalScanned++;
      const evalResult = evaluateJobAgainstProfile(rawJob, profile);
      if (evalResult.matched) {
        totalMatched++;
        const up = upsertRealJob(
          {
            ...rawJob,
            matchScore: evalResult.score,
            matchReason: evalResult.matchReason
          },
          profile,
          {
            isBaseline: isFirstBaselineRun,
            initialStage: 'New'
          }
        );
        if (up.inserted) newlyAdded++;
      } else {
        // If an existing job on the board fails the JD experience/seniority check, archive it automatically
        const existingOnBoard = db
          .prepare("SELECT id, stage FROM jobs WHERE (external_id = ? OR application_link = ?) AND stage != 'Archived'")
          .get(rawJob.externalId, rawJob.link);
        if (existingOnBoard) {
          const hasGmailConf = db
            .prepare('SELECT id FROM gmail_events WHERE matched_job_id = ?')
            .get(existingOnBoard.id);
          const now = new Date().toISOString();
          const jdSnippet = (rawJob.description || '').slice(0, 12000);
          if (!hasGmailConf) {
            db.prepare(
              "UPDATE jobs SET stage = 'Archived', match_score = 42, match_reason = ?, archive_reason = ?, jd_text = COALESCE(NULLIF(?, ''), jd_text), updated_at = ? WHERE id = ?"
            ).run(`Excluded by JD check: ${evalResult.reason}`, evalResult.reason, jdSnippet, now, existingOnBoard.id);
            archivedCount++;
          } else {
            db.prepare(
              "UPDATE jobs SET match_score = 55, match_reason = ?, jd_text = COALESCE(NULLIF(?, ''), jd_text) WHERE id = ?"
            ).run(`⚠️ ${evalResult.reason}`, jdSnippet, existingOnBoard.id);
          }
        }
      }
    }
  }

  // Auto-archive stale active jobs older than staleAutoArchiveDays with no updates
  const staleDays = Number(profile.staleAutoArchiveDays || 30);
  const cutoffIso = new Date(Date.now() - staleDays * 86400000).toISOString();
  const staleRows = db
    .prepare(
      `SELECT id, title, company FROM jobs
       WHERE stage NOT IN ('Archived', 'Applied', 'Interview', 'Offer')
       AND updated_at < ?`
    )
    .all(cutoffIso);

  for (const s of staleRows) {
    const now = new Date().toISOString();
    db.prepare(`UPDATE jobs SET stage = 'Archived', archive_reason = ?, updated_at = ? WHERE id = ?`).run(
      `Stale (> ${staleDays} days without activity)`,
      now,
      s.id
    );
    logActivity({
      jobId: s.id,
      eventType: 'auto_archived',
      title: 'Role auto-archived (stale)',
      detail: `${s.title} · ${s.company} moved to Archive after ${staleDays} days without update.`,
      stageBadge: 'Archived',
      badgeTone: 'red'
    });
  }

  if (isFirstBaselineRun) {
    logActivity({
      jobId: null,
      eventType: 'baseline_established',
      title: 'First-run feed baseline established',
      detail: `Scanned ${totalScanned} live postings across ${directAdapters.length} public ATS boards. Indexed ${newlyAdded} early-career India/Remote matches and archived ${archivedCount} senior/old Databricks postings without sending bulk emails.`,
      stageBadge: 'Baseline ready',
      badgeTone: 'green'
    });
  } else if (newlyAdded > 0) {
    logActivity({
      jobId: null,
      eventType: 'feed_sync',
      title: 'Public career feeds synced',
      detail: `Scanned ${totalScanned} live postings; added ${newlyAdded} new matching role(s).`,
      stageBadge: `+${newlyAdded} new`,
      badgeTone: 'green'
    });
  }

  return {
    isFirstBaselineRun,
    totalScanned,
    totalMatched,
    newlyAdded,
    archivedCount,
    syncedAt: new Date().toISOString()
  };
}

function ensureApprovalItemsForStage(job, profile) {
  const draft = buildDraftForJob(
    {
      title: job.title,
      company: job.company,
      location: job.location,
      link: job.application_link
    },
    profile
  );

  // Update job draft
  const now = new Date().toISOString();
  db.prepare('UPDATE jobs SET draft_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(draft),
    now,
    job.id
  );

  const created = [];
  for (const b of draft.blockers) {
    const existing = db
      .prepare('SELECT * FROM approvals WHERE job_id = ? AND reusable_key = ? AND status = ?')
      .get(job.id, b.reusableKey, 'pending');
    if (!existing) {
      const appId = 'apr_' + crypto.randomUUID().slice(0, 10);
      db.prepare(
        `INSERT INTO approvals (
          id, job_id, category, question, blocker_detail, page_link,
          status, answer, reusable_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`
      ).run(
        appId,
        job.id,
        b.category,
        b.question,
        b.blockerDetail,
        job.application_link,
        b.reusableKey,
        now
      );
      created.push(appId);
    }
  }
  return { draft, createdCount: created.length };
}

async function getSystemConnectionsStatus() {
  // Check local SQLite
  const jobCount = db.prepare('SELECT COUNT(*) AS cnt FROM jobs').get().cnt;
  const logCount = db.prepare('SELECT COUNT(*) AS cnt FROM activity_log').get().cnt;
  const baselineCount = db.prepare('SELECT COUNT(*) AS cnt FROM feed_seen_baseline').get().cnt;

  // Check local n8n HTTP status
  let n8nReachable = false;
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 2000);
    const r = await fetch(`${N8N_BASE_URL}/rest/settings`, { signal: controller.signal });
    clearTimeout(t);
    n8nReachable = r.ok;
  } catch {
    n8nReachable = false;
  }

  // Inspect n8n SQLite database for workflow & Gmail credential status (read-only)
  let workflowInfo = {
    id: N8N_WORKFLOW_ID,
    name: 'Job Monitor — Direct Career Feeds',
    active: false,
    found: false,
    gmailCredentialConnected: false,
    credentialCount: 0
  };

  if (fs.existsSync(N8N_SQLITE_PATH)) {
    try {
      const n8nDb = new DatabaseSync(N8N_SQLITE_PATH, { readOnly: true });
      const wfRow = n8nDb
        .prepare('SELECT id, name, active, nodes FROM workflow_entity WHERE id = ?')
        .get(N8N_WORKFLOW_ID);
      const credRows = n8nDb
        .prepare('SELECT id, name, type FROM credentials_entity')
        .all();
      const gmailCred = credRows.find((c) => /gmail/i.test(c.type || '') || /gmail/i.test(c.name || ''));
      if (wfRow) {
        let hasNodeCred = false;
        try {
          const nodes = JSON.parse(wfRow.nodes || '[]');
          const gmailNode = nodes.find((n) => n.type === 'n8n-nodes-base.gmail');
          hasNodeCred = Boolean(gmailNode && gmailNode.credentials && Object.keys(gmailNode.credentials).length > 0);
        } catch {}
        workflowInfo = {
          id: wfRow.id,
          name: wfRow.name,
          active: Boolean(wfRow.active),
          found: true,
          gmailCredentialConnected: Boolean(gmailCred && hasNodeCred),
          credentialCount: credRows.length
        };
      }
      n8nDb.close();
    } catch {}
  }

  return {
    database: {
      status: 'connected',
      label: 'Connected · SQLite WAL',
      path: DB_PATH,
      jobCount,
      logCount,
      baselineCount
    },
    n8n: {
      status: n8nReachable ? 'connected' : 'offline',
      label: n8nReachable
        ? `Running at ${N8N_BASE_URL} (${workflowInfo.active ? 'Active' : 'Inactive — safe mode'})`
        : `Unreachable at ${N8N_BASE_URL}`,
      baseUrl: N8N_BASE_URL,
      workflow: workflowInfo,
      webhookContracts: [
        {
          method: 'POST',
          path: '/api/webhooks/n8n/jobs',
          description: 'Ingests newly matched & deduplicated jobs from n8n Direct Career Feeds workflow into local SQLite.'
        },
        {
          method: 'POST',
          path: '/api/webhooks/n8n/gmail-events',
          description: 'Classifies job-related Gmail messages (Applied, OA/In Progress, Interview, Offer, Rejection) and moves board cards automatically.'
        },
        {
          method: 'POST',
          path: '/api/webhooks/n8n/approvals',
          description: 'Creates an approval blocker in the inbox when an automated step pauses for missing/personal info.'
        },
        {
          method: 'GET',
          path: '/api/webhooks/n8n/filter-config',
          description: 'Exposes the user’s live role, level, location, and freshness filter settings to n8n.'
        }
      ]
    },
    gmail: {
      status: workflowInfo.gmailCredentialConnected ? 'connected' : 'auth_needed',
      label: workflowInfo.gmailCredentialConnected
        ? 'Connected in n8n (Alerts + Response Tracker)'
        : 'Connect OAuth in n8n (Alerts + Response Tracker ready)',
      sendTarget: 'mnytworks@gmail.com',
      mailboxReadEnabled: true,
      note: 'n8n workflow "Gmail Job Response Tracker" polls job-related emails every 15m (Greenhouse, Lever, Ashby, Workday, LinkedIn, Naukri, Amazon, Microsoft) and moves cards automatically once you connect your Gmail OAuth credential.'
    },
    sources: SOURCE_ADAPTERS,
    sync: { ...SYNC_STATE },
    bootAutoStart: BOOT_AUTO_START
  };
}

function classifyAndProcessGmailEvent(rawEmail, profile) {
  const messageId = String(rawEmail.messageId || rawEmail.id || 'msg_' + crypto.randomUUID().slice(0, 12));
  const existing = db.prepare('SELECT * FROM gmail_events WHERE message_id = ?').get(messageId);
  if (existing) {
    return { skipped: true, reason: 'Already processed', event: existing };
  }

  const sender = String(rawEmail.from || rawEmail.sender || '').trim();
  const subject = String(rawEmail.subject || '').trim();
  const snippet = String(rawEmail.snippet || rawEmail.bodyPreview || '')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .trim();
  const receivedAt = rawEmail.receivedAt || rawEmail.date || new Date().toISOString();
  const combined = `${subject} ${snippet}`;

  // Ignore promotional / course / newsletter spam
  if (/\b(codingninjas|monsterindia|foundit|coursera|udemy|scaler|crio|upgrad|newsletter|unsubscribe|low-salary|webinar)\b/i.test(sender + ' ' + subject)) {
    return { skipped: true, reason: 'Ignored promotional/course email' };
  }

  // 1. Classify stage transition using deterministic local rules
  let classification = null;
  let targetStage = null;
  let archiveReason = null;

  if (
    /\b(offer letter|pleased to offer|extend an offer|compensation package|formal offer|job offer)\b/i.test(combined)
  ) {
    classification = 'Offer';
    targetStage = 'Offer';
  } else if (
    /\b(unfortunately|not moving forward|will not be moving forward|other candidates|not selected|regret to inform|decided not to proceed|unable to offer)\b/i.test(
      combined
    )
  ) {
    classification = 'Rejected';
    targetStage = 'Archived';
    archiveReason = 'Rejected via employer email';
  } else if (
    /\b(schedule an interview|interview invitation|your availability|invite you to interview|technical interview|phone screen|interview with|calendly\.com|goodtime\.io)\b/i.test(
      combined
    )
  ) {
    classification = 'Interview';
    targetStage = 'Interview';
  } else if (
    /\b(online assessment|hackerrank|codesignal|codility|take-home|coding challenge|technical assessment|next steps in our hiring)\b/i.test(
      combined
    )
  ) {
    classification = 'In Progress';
    targetStage = 'In Progress';
  } else if (
    /\b(thanks for applying|thank you for applying|thank you for your application|we've received your application|application received|we received your application|your application was sent|application submitted|applied to|thank you for your interest in|thrilled that you are considering)\b/i.test(
      combined
    )
  ) {
    classification = 'Applied';
    targetStage = 'Applied';
  } else {
    return { skipped: true, reason: 'Not a recognized job status email' };
  }

  // 2. Extract company and role hints from sender / subject / snippet
  let companyGuess = '';
  let roleGuess = '';

  const liMatch =
    subject.match(/application was sent to\s+(.+)$/i) ||
    subject.match(/update from\s+([A-Za-z0-9\s.&-]{2,30}):/i) ||
    subject.match(/application to\s+([A-Za-z0-9\s.&-]{2,30}?)(?:[:!|-]|$)/i) ||
    combined.match(/applied for\s+([^.]+?)\s+at\s+([A-Z][A-Za-z0-9\s.&-]{1,35})/i);
  if (liMatch) {
    if (liMatch[2]) {
      roleGuess = liMatch[1].trim();
      companyGuess = liMatch[2].trim();
    } else {
      companyGuess = liMatch[1].trim();
    }
  }

  if (!companyGuess) {
    const atMatch =
      subject.match(/\b(?:at|to|with|from)\s+([A-Z][A-Za-z0-9\s.&-]{1,30})(?:[|!:-]|$)/) ||
      snippet.match(/\b(?:applying to|application to|interest in|considering|interview with|offer from)\s+([A-Z][A-Za-z0-9\s.&-]{1,30}?)(?:\s+as\s+|[.,!]|$)/i);
    if (atMatch) companyGuess = atMatch[1].trim();
  }

  if (!roleGuess) {
    const subColonRole = subject.match(/application to\s+[A-Za-z0-9\s.&-]+:\s*(.+)$/i);
    if (subColonRole) {
      roleGuess = subColonRole[1].trim();
    } else {
      const roleMatch = combined.match(
        /\b(?:applying for(?:\s+the)?|application for(?:\s+the)?|role of|position of|applied for(?:\s+the)?)\s+([A-Za-z0-9\s/()+,-]{3,75}?)(?:\s+at\s+|\s+with\s+|\s+role\b|\s+position\b|\s*[–—.!]|$)/i
      );
      if (roleMatch) roleGuess = roleMatch[1].replace(/^the\s+/i, '').trim();
    }
  }

  if (!companyGuess && sender) {
    const disp = sender.split('<')[0].replace(/["']/g, '').replace(/\b(careers|recruiting|talent|acquisition|jobs|hiring|no-reply|noreply|team)\b/gi, '').trim();
    if (disp && disp.length >= 2 && !/linkedin|naukri|indeed|greenhouse|lever|ashby|workday/i.test(disp)) {
      companyGuess = disp;
    }
  }

  // 3. Match against existing active or archived jobs in SQLite
  const allJobs = db.prepare('SELECT * FROM jobs ORDER BY updated_at DESC').all();
  const hay = `${sender} ${subject} ${snippet}`.toLowerCase();

  let candidates = allJobs.filter((j) => {
    const comp = (j.company || '').toLowerCase().trim();
    return comp.length >= 2 && hay.includes(comp);
  });

  if (candidates.length > 1) {
    const exactTitleMatch = candidates.filter((j) => j.title && hay.includes(j.title.toLowerCase().trim()));
    if (exactTitleMatch.length > 0) {
      candidates = exactTitleMatch;
    } else if (roleGuess) {
      const rg = roleGuess.toLowerCase();
      const narrowed = candidates.filter((j) => j.title.toLowerCase().includes(rg) || rg.includes(j.title.toLowerCase()));
      if (narrowed.length > 0) candidates = narrowed;
    } else {
      const alreadyApplied = candidates.filter((j) => j.stage === 'Applied' || j.stage === 'In Progress' || j.stage === 'Interview');
      if (alreadyApplied.length > 0) {
        candidates = alreadyApplied;
      } else {
        const nonArchived = candidates.filter((j) => j.stage !== 'Archived');
        if (nonArchived.length > 0) candidates = nonArchived;
      }
    }
  }

  const now = new Date().toISOString();
  let matchedJobId = null;
  let actionTaken = '';

  if (candidates.length >= 1) {
    const job = candidates[0];
    matchedJobId = job.id;
    // Don't downgrade Interview/Offer back to Applied if an old confirmation email is scanned
    const stageOrder = { New: 1, Applied: 2, 'In Progress': 3, Interview: 4, Offer: 5 };
    const shouldUpdateStage =
      targetStage === 'Archived' ||
      (stageOrder[targetStage] || 0) >= (stageOrder[job.stage] || 0);

    const finalStage = shouldUpdateStage ? targetStage : job.stage;
    db.prepare('UPDATE jobs SET stage = ?, archive_reason = ?, updated_at = ? WHERE id = ?').run(
      finalStage,
      archiveReason,
      now,
      job.id
    );
    actionTaken =
      job.stage === finalStage
        ? `Verified ${job.title} at ${job.company} in ${finalStage}`
        : `Moved ${job.title} at ${job.company} (${job.stage} → ${finalStage})`;
    logActivity({
      jobId: job.id,
      eventType: 'gmail_auto_stage',
      title: `Gmail tracker: ${classification} (${job.company})`,
      detail: `Email "${subject}" matched ${job.title} at ${job.company} → ${finalStage}.`,
      stageBadge: finalStage,
      badgeTone: finalStage === 'Archived' ? 'red' : 'green'
    });
    if (['In Progress', 'Interview', 'Offer'].includes(finalStage)) {
      sendMacDesktopNotification({
        title: `Jobflow · ${classification} from ${job.company}`,
        subtitle: job.title,
        message: subject.slice(0, 140)
      });
    }
  } else if (candidates.length === 0 && classification === 'Applied' && companyGuess) {
    const newId = 'job_' + crypto.randomUUID().slice(0, 10);
    const inferredTitle = roleGuess || 'Software Engineer';
    const inferredSource = /linkedin/i.test(sender + subject)
      ? 'LinkedIn (Gmail confirmation)'
      : /naukri/i.test(sender + subject)
      ? 'Naukri (Gmail confirmation)'
      : 'Email confirmation';
    const draft = buildDraftForJob(
      { title: inferredTitle, company: companyGuess, location: 'India / Remote', link: 'https://mail.google.com' },
      profile
    );
    db.prepare(
      `INSERT INTO jobs (
        id, external_id, title, company, location, source, source_type,
        posting_date, match_score, match_reason, application_link,
        stage, archive_reason, draft_json, baseline_seeded, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'India / Remote', ?, 'gmail_auto', ?, 90, ?, 'https://mail.google.com', 'Applied', NULL, ?, 0, ?, ?)`
    ).run(
      newId,
      `gmail:${messageId}`,
      inferredTitle,
      companyGuess,
      inferredSource,
      receivedAt,
      `Captured automatically from confirmation email: "${subject}"`,
      JSON.stringify(draft),
      now,
      now
    );
    matchedJobId = newId;
    actionTaken = `Added ${inferredTitle} at ${companyGuess} in Applied`;
    logActivity({
      jobId: newId,
      eventType: 'gmail_job_created',
      title: `Gmail tracker added applied role (${companyGuess})`,
      detail: `Confirmation email "${subject}" added ${inferredTitle} at ${companyGuess} directly to Applied.`,
      stageBadge: 'Applied',
      badgeTone: 'green'
    });
  } else {
    actionTaken = `Logged ${classification} email (${companyGuess || sender})`;
  }

  const evId = 'gme_' + crypto.randomUUID().slice(0, 10);
  db.prepare(
    `INSERT INTO gmail_events (
      id, message_id, sender, subject, snippet, classification,
      matched_job_id, company_guess, role_guess, action_taken, received_at, processed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    evId,
    messageId,
    sender,
    subject,
    snippet,
    classification,
    matchedJobId,
    companyGuess || null,
    roleGuess || null,
    actionTaken || 'Logged',
    receivedAt,
    now
  );

  return {
    skipped: false,
    id: evId,
    classification,
    targetStage,
    matchedJobId,
    companyGuess,
    roleGuess,
    actionTaken
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,X-Webhook-Secret'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function ensureInitialSeed() {
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM jobs').get().cnt;
  if (count === 0) {
    console.log('Performing initial baseline sync from live public ATS feeds...');
    await runFeedSync({ establishBaselineIfEmpty: true });
    // Prepare one real job into "Needs Review" with draft & approval items ready so the user can inspect how drafts and approval blockers work on a real listing
    const firstJob = db
      .prepare("SELECT * FROM jobs WHERE stage = 'New' ORDER BY match_score DESC LIMIT 1")
      .get();
    if (firstJob) {
      const profile = getProfile();
      db.prepare("UPDATE jobs SET stage = 'Needs Review', updated_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        firstJob.id
      );
      ensureApprovalItemsForStage(firstJob, profile);
    }
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-Webhook-Secret'
    });
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    // API: Full State
    if (req.method === 'GET' && pathname === '/api/state') {
      const profile = getProfile();
      const jobs = db
        .prepare('SELECT * FROM jobs ORDER BY match_score DESC, updated_at DESC')
        .all()
        .map((j) => {
          const jdAnalysis = analyzeResumeToJdGap(j, profile);
          const atsScore = jdAnalysis?.atsBreakdown?.totalScore || j.match_score;
          return {
            id: j.id,
            externalId: j.external_id,
            title: j.title,
            company: j.company,
            location: j.location,
            source: j.source,
            sourceType: j.source_type,
            postingDate: j.posting_date,
            matchScore: atsScore,
            matchReason: j.match_reason,
            applicationLink: j.application_link,
            stage: j.stage,
            archiveReason: j.archive_reason,
            draft: j.draft_json ? JSON.parse(j.draft_json) : null,
            jdAnalysis,
            baselineSeeded: Boolean(j.baseline_seeded),
            createdAt: j.created_at,
            updatedAt: j.updated_at
          };
        })
        .sort((a, b) => b.matchScore - a.matchScore);

      const approvals = db
        .prepare(
          `SELECT a.*, j.title AS job_title, j.company AS job_company, j.location AS job_location, j.stage AS job_stage
           FROM approvals a
           LEFT JOIN jobs j ON a.job_id = j.id
           ORDER BY CASE WHEN a.status = 'pending' THEN 0 ELSE 1 END, a.created_at DESC`
        )
        .all()
        .map((a) => ({
          id: a.id,
          jobId: a.job_id,
          jobTitle: a.job_title || 'Unknown Role',
          jobCompany: a.job_company || 'Unknown Employer',
          jobLocation: a.job_location || '',
          jobStage: a.job_stage || '',
          category: a.category,
          question: a.question,
          blockerDetail: a.blocker_detail,
          pageLink: a.page_link,
          status: a.status,
          answer: a.answer,
          reusableKey: a.reusable_key,
          createdAt: a.created_at,
          resolvedAt: a.resolved_at
        }));

      const activities = db
        .prepare('SELECT * FROM activity_log ORDER BY created_at DESC LIMIT 200')
        .all()
        .map((act) => ({
          id: act.id,
          jobId: act.job_id,
          eventType: act.event_type,
          title: act.title,
          detail: act.detail,
          stageBadge: act.stage_badge,
          badgeTone: act.badge_tone,
          createdAt: act.created_at
        }));

      const gmailEvents = db
        .prepare('SELECT * FROM gmail_events ORDER BY processed_at DESC LIMIT 30')
        .all();

      const connections = await getSystemConnectionsStatus();

      return sendJson(res, 200, {
        ok: true,
        stages: VALID_STAGES,
        jobs,
        approvals,
        activities,
        gmailEvents,
        profile,
        connections
      });
    }

    // API: Refresh / Sync Public ATS Feeds
    if (req.method === 'POST' && pathname === '/api/feeds/sync') {
      const syncResult = await runFeedSync({ establishBaselineIfEmpty: true });
      return sendJson(res, 200, { ok: true, syncResult });
    }

    // API: Add a manual or alert-sourced job (Naukri, LinkedIn, Indeed, Wellfound, YC, or direct URL)
    if (req.method === 'POST' && pathname === '/api/jobs') {
      const body = await readJsonBody(req);
      const profile = getProfile();
      const title = (body.title || '').trim();
      const company = (body.company || '').trim();
      const location = (body.location || 'India').trim();
      const source = (body.source || 'Manual / Native Alert').trim();
      const link = (body.applicationLink || '').trim();
      const stage = VALID_STAGES.includes(body.stage) ? body.stage : 'New';

      if (!title || !company || !link) {
        return sendJson(res, 400, { ok: false, error: 'Job title, company, and application link are required.' });
      }

      const evalRes = evaluateJobAgainstProfile(
        { title, company, location, link, publishedAt: new Date().toISOString() },
        profile
      );

      const now = new Date().toISOString();
      const id = 'job_' + crypto.randomUUID().slice(0, 10);
      const externalId = `manual:${crypto.createHash('sha1').update(link).digest('hex').slice(0, 12)}`;
      const draft = buildDraftForJob({ title, company, location, link }, profile);

      db.prepare(
        `INSERT INTO jobs (
          id, external_id, title, company, location, source, source_type,
          posting_date, match_score, match_reason, application_link,
          stage, archive_reason, draft_json, baseline_seeded, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'manual_alert', ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`
      ).run(
        id,
        externalId,
        title,
        company,
        location,
        source,
        now,
        evalRes.matched ? evalRes.score : 75,
        body.matchReason || (evalRes.matched ? evalRes.matchReason : `Logged from ${source} (${evalRes.reason})`),
        link,
        stage,
        JSON.stringify(draft),
        now,
        now
      );

      logActivity({
        jobId: id,
        eventType: 'manual_job_added',
        title: 'Role added to board',
        detail: `${title} · ${company} (${location}) via ${source}`,
        stageBadge: stage,
        badgeTone: ''
      });

      return sendJson(res, 201, { ok: true, id });
    }

    // API: Update job stage / archive (never deletes history)
    if (req.method === 'PATCH' && pathname.startsWith('/api/jobs/')) {
      const id = pathname.split('/')[3];
      const body = await readJsonBody(req);
      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
      if (!job) {
        return sendJson(res, 404, { ok: false, error: 'Job not found' });
      }

      const profile = getProfile();
      const nextStage = VALID_STAGES.includes(body.stage) ? body.stage : job.stage;
      const archiveReason =
        nextStage === 'Archived'
          ? body.archiveReason || job.archive_reason || 'Archived by user'
          : null;
      const now = new Date().toISOString();

      const updatedDraft = buildDraftForJob(
        {
          title: job.title,
          company: job.company,
          location: job.location,
          link: job.application_link
        },
        profile
      );

      db.prepare(
        `UPDATE jobs
         SET stage = ?, archive_reason = ?, draft_json = ?, updated_at = ?
         WHERE id = ?`
      ).run(nextStage, archiveReason, JSON.stringify(updatedDraft), now, id);

      if (nextStage === 'Needs Review' || nextStage === 'Ready to Apply') {
        ensureApprovalItemsForStage(job, profile);
      }

      const toneMap = {
        Archived: 'red',
        Applied: 'green',
        Interview: 'green',
        Offer: 'green',
        'Needs Review': 'amber',
        'Ready to Apply': 'amber'
      };

      logActivity({
        jobId: id,
        eventType: nextStage === 'Archived' ? 'job_archived' : 'stage_changed',
        title: nextStage === 'Archived' ? `Role archived (${archiveReason})` : `Stage updated → ${nextStage}`,
        detail: `${job.title} · ${job.company} (${job.location})`,
        stageBadge: nextStage,
        badgeTone: toneMap[nextStage] || ''
      });

      return sendJson(res, 200, { ok: true, id, stage: nextStage, archiveReason });
    }

    // API: Prepare or Attempt Application Submission (enforces strict application rules)
    if (req.method === 'POST' && pathname.endsWith('/apply-attempt') && pathname.startsWith('/api/jobs/')) {
      const id = pathname.split('/')[3];
      const body = await readJsonBody(req);
      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
      if (!job) return sendJson(res, 404, { ok: false, error: 'Job not found' });

      const profile = getProfile();
      const { draft, createdCount } = ensureApprovalItemsForStage(job, profile);
      const pendingApprovals = db
        .prepare("SELECT * FROM approvals WHERE job_id = ? AND status = 'pending'")
        .all(id);

      const now = new Date().toISOString();

      // Rule 1: Pause if any eligibility, sponsorship, salary, or legal attestation answer is unapproved
      if (pendingApprovals.length > 0) {
        db.prepare("UPDATE jobs SET stage = 'Needs Review', updated_at = ? WHERE id = ?").run(now, id);
        logActivity({
          jobId: id,
          eventType: 'application_paused_approval',
          title: 'Application paused — approval needed',
          detail: `${job.title} · ${job.company} · Blocked on ${pendingApprovals.length} personal/eligibility/salary question(s).`,
          stageBadge: 'Needs Review',
          badgeTone: 'amber'
        });
        return sendJson(res, 200, {
          ok: true,
          status: 'paused_for_approval',
          message: `Application paused: ${pendingApprovals.length} required personal/legal question(s) need your approval in the "Needs you" inbox before submission.`,
          pendingApprovalsCount: pendingApprovals.length,
          createdCount,
          draft
        });
      }

      // Rule 2: If user explicitly recorded that they submitted on the official career page
      if (body.mode === 'record_manual_submit') {
        db.prepare("UPDATE jobs SET stage = 'Applied', updated_at = ? WHERE id = ?").run(now, id);
        logActivity({
          jobId: id,
          eventType: 'application_submitted',
          title: 'Application submitted (official employer portal)',
          detail: `${job.title} · ${job.company} · Draft answers verified & recorded in permanent application log.`,
          stageBadge: 'Applied',
          badgeTone: 'green'
        });
        return sendJson(res, 200, {
          ok: true,
          status: 'submitted',
          message: `Recorded official application submission for ${job.title} at ${job.company}.`
        });
      }

      // Rule 3: Auto-submit check
      const atsKey = /greenhouse/i.test(job.source)
        ? 'greenhouse'
        : /lever/i.test(job.source)
        ? 'lever'
        : /ashby/i.test(job.source)
        ? 'ashby'
        : 'other';

      const autoEnabled = Boolean(profile.sourceAutoSubmit && profile.sourceAutoSubmit[atsKey]);
      if (!autoEnabled) {
        db.prepare("UPDATE jobs SET stage = 'Ready to Apply', updated_at = ? WHERE id = ?").run(now, id);
        logActivity({
          jobId: id,
          eventType: 'draft_ready',
          title: 'Application draft prepared & verified',
          detail: `${job.title} · ${job.company} · All profile answers approved. Auto-submit is disabled for ${atsKey}; ready for 1-click official portal apply.`,
          stageBadge: 'Ready to Apply',
          badgeTone: 'green'
        });
        return sendJson(res, 200, {
          ok: true,
          status: 'ready_manual_submit',
          message: 'All reusable answers are approved! Auto-submit is off by default for safety — open the official application link and click "Mark Applied" once submitted.'
        });
      }

      // Rule 4: If auto-submit is enabled for the source, check if official unauthenticated submission API exists or if form blocks automation (e.g., CAPTCHA / candidate token)
      const blockerId = 'apr_' + crypto.randomUUID().slice(0, 10);
      db.prepare(
        `INSERT INTO approvals (
          id, job_id, category, question, blocker_detail, page_link,
          status, answer, reusable_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, 'form_automation_blocker', ?)`
      ).run(
        blockerId,
        id,
        'Portal Form Blocker (CAPTCHA / Resume Upload)',
        `Complete final submit on ${job.company}'s hosted ${atsKey.toUpperCase()} form`,
        `Hosted ${atsKey} application page requires interactive CAPTCHA / direct file selection. Assistant never bypasses CAPTCHAs or uploads your résumé without permission. Draft answers are ready to copy.`,
        job.application_link,
        now
      );

      db.prepare("UPDATE jobs SET stage = 'Ready to Apply', updated_at = ? WHERE id = ?").run(now, id);
      logActivity({
        jobId: id,
        eventType: 'automation_blocked_portal',
        title: 'Automation paused at portal verification',
        detail: `${job.title} · ${job.company} · Created approval item with direct page link (${job.application_link}) instead of bypassing CAPTCHA.`,
        stageBadge: 'Needs you',
        badgeTone: 'amber'
      });

      return sendJson(res, 200, {
        ok: true,
        status: 'blocked_by_portal',
        message: 'Portal requires interactive CAPTCHA / resume file attachment. Created an approval item with the page link and prepared draft.'
      });
    }

    // API: Resolve Approval Item & Resume Workflow
    if (req.method === 'POST' && pathname.startsWith('/api/approvals/') && pathname.endsWith('/resolve')) {
      const appId = pathname.split('/')[3];
      const body = await readJsonBody(req);
      const answer = (body.answer || '').trim();
      const saveAsReusable = body.saveAsReusable !== false;

      if (!answer) {
        return sendJson(res, 400, { ok: false, error: 'Please provide an answer or approval note.' });
      }

      const approval = db.prepare('SELECT * FROM approvals WHERE id = ?').get(appId);
      if (!approval) {
        return sendJson(res, 404, { ok: false, error: 'Approval item not found.' });
      }

      const now = new Date().toISOString();
      db.prepare(
        "UPDATE approvals SET status = 'approved', answer = ?, resolved_at = ? WHERE id = ?"
      ).run(answer, now, appId);

      const profile = getProfile();
      if (
        saveAsReusable &&
        approval.reusable_key &&
        approval.reusable_key !== 'form_automation_blocker' &&
        profile.reusableAnswers[approval.reusable_key]
      ) {
        profile.reusableAnswers[approval.reusable_key].value = answer;
        profile.reusableAnswers[approval.reusable_key].approvedForAutoUse = true;
        saveProfile(profile);

        // Also resolve identical pending reusable questions across other jobs if user saved as reusable
        db.prepare(
          "UPDATE approvals SET status = 'approved', answer = ?, resolved_at = ? WHERE reusable_key = ? AND status = 'pending'"
        ).run(answer, now, approval.reusable_key);
      }

      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(approval.job_id);
      if (job) {
        const refreshedProfile = getProfile();
        const nextDraft = buildDraftForJob(
          {
            title: job.title,
            company: job.company,
            location: job.location,
            link: job.application_link
          },
          refreshedProfile
        );

        const remainingPending = db
          .prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE job_id = ? AND status = 'pending'")
          .get(job.id).cnt;

        let nextStage = job.stage;
        if (approval.reusable_key === 'form_automation_blocker' && body.markApplied) {
          nextStage = 'Applied';
        } else if (remainingPending === 0 && (job.stage === 'New' || job.stage === 'Needs Review')) {
          nextStage = 'Ready to Apply';
        }

        db.prepare('UPDATE jobs SET stage = ?, draft_json = ?, updated_at = ? WHERE id = ?').run(
          nextStage,
          JSON.stringify(nextDraft),
          now,
          job.id
        );

        logActivity({
          jobId: job.id,
          eventType: 'approval_resolved',
          title: `Approved: ${approval.category}`,
          detail: `${job.title} · ${job.company} · Answer recorded (“${answer}”). ${
            remainingPending === 0 ? `Workflow resumed → ${nextStage}.` : `${remainingPending} item(s) remaining.`
          }`,
          stageBadge: nextStage,
          badgeTone: remainingPending === 0 ? 'green' : 'amber'
        });
      }

      return sendJson(res, 200, { ok: true, id: appId, resolvedAt: now });
    }

    // API: Create a manual approval / question item
    if (req.method === 'POST' && pathname === '/api/approvals') {
      const body = await readJsonBody(req);
      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(body.jobId);
      if (!job) return sendJson(res, 404, { ok: false, error: 'Job not found' });

      const now = new Date().toISOString();
      const id = 'apr_' + crypto.randomUUID().slice(0, 10);
      db.prepare(
        `INSERT INTO approvals (
          id, job_id, category, question, blocker_detail, page_link,
          status, answer, reusable_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`
      ).run(
        id,
        job.id,
        body.category || 'Application Question',
        body.question || `Question for ${job.title}`,
        body.blockerDetail || 'Paused for candidate input.',
        body.pageLink || job.application_link,
        body.reusableKey || 'custom_question',
        now
      );

      db.prepare("UPDATE jobs SET stage = 'Needs Review', updated_at = ? WHERE id = ?").run(now, job.id);
      logActivity({
        jobId: job.id,
        eventType: 'blocker_created',
        title: `Blocker logged: ${body.category || 'Application Question'}`,
        detail: `${job.title} · ${job.company} · ${body.question}`,
        stageBadge: 'Needs Review',
        badgeTone: 'amber'
      });

      return sendJson(res, 201, { ok: true, id });
    }

    // API: Save Profile & Preferences
    if (req.method === 'PUT' && pathname === '/api/profile') {
      const body = await readJsonBody(req);
      const updated = saveProfile(body);
      recalculateAllJobMatchScores();
      logActivity({
        jobId: null,
        eventType: 'profile_updated',
        title: 'Profile & filter preferences updated',
        detail: `Target roles (${(updated.targetRoles || []).length}), locations (${(updated.preferredLocations || []).length}), and résumé skills re-scored across all jobs.`,
        stageBadge: 'Saved',
        badgeTone: 'green'
      });
      return sendJson(res, 200, { ok: true, profile: updated });
    }

    // WEBHOOK CONTRACT 1: n8n -> Local App Job Ingest
    if (req.method === 'POST' && pathname === '/api/webhooks/n8n/jobs') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body) ? body : body.jobs ? body.jobs : [body];
      const profile = getProfile();
      let ingested = 0;

      for (const raw of items) {
        if (!raw || !raw.title || !raw.link) continue;
        const evalRes = evaluateJobAgainstProfile(raw, profile);
        if (!evalRes.matched && !raw.forceIngest) continue;
        const up = upsertRealJob(
          {
            externalId: raw.externalId || `${raw.company || 'n8n'}:${raw.link}`,
            title: raw.title,
            company: raw.company || 'Direct Career Feed',
            location: raw.location || 'India / Remote',
            source: raw.source || 'n8n Direct Career Feed',
            sourceType: 'direct_ats',
            publishedAt: raw.publishedAt || new Date().toISOString(),
            link: raw.link,
            matchScore: evalRes.score || 88,
            matchReason: raw.matchReason || evalRes.matchReason || 'Matched via n8n Direct Career Monitor'
          },
          profile,
          { isBaseline: false, initialStage: 'New' }
        );
        if (up.inserted) ingested++;
      }

      return sendJson(res, 200, { ok: true, ingested });
    }

    // WEBHOOK CONTRACT 2: n8n -> Local App Approval Blocker Ingest
    if (req.method === 'POST' && pathname === '/api/webhooks/n8n/approvals') {
      const body = await readJsonBody(req);
      const job = db
        .prepare('SELECT * FROM jobs WHERE id = ? OR external_id = ? OR application_link = ?')
        .get(body.jobId || '', body.externalId || '', body.pageLink || '');

      if (!job) {
        return sendJson(res, 404, { ok: false, error: 'Target job not found for approval webhook' });
      }

      const now = new Date().toISOString();
      const id = 'apr_' + crypto.randomUUID().slice(0, 10);
      db.prepare(
        `INSERT INTO approvals (
          id, job_id, category, question, blocker_detail, page_link,
          status, answer, reusable_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`
      ).run(
        id,
        job.id,
        body.category || 'n8n Automation Blocker',
        body.question || 'Action required to continue workflow',
        body.blockerDetail || 'n8n workflow paused for manual approval.',
        body.pageLink || job.application_link,
        body.reusableKey || 'custom_question',
        now
      );

      db.prepare("UPDATE jobs SET stage = 'Needs Review', updated_at = ? WHERE id = ?").run(now, job.id);
      return sendJson(res, 201, { ok: true, approvalId: id });
    }

    // API: Supervised Chrome Autofill Assistant (opens visible Chrome, fills known fields, stops at Submit)
    if (req.method === 'POST' && pathname.endsWith('/autofill') && pathname.startsWith('/api/jobs/')) {
      const id = pathname.split('/')[3];
      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
      if (!job) return sendJson(res, 404, { ok: false, error: 'Job not found' });

      const profile = getProfile();
      const now = new Date().toISOString();

      try {
        const result = await openAndAutofillJob({ job, profile, dataDir: DATA_DIR });

        const nextStage = job.stage === 'New' || job.stage === 'Needs Review' || job.stage === 'Ready to Apply' ? 'Applied' : job.stage;
        db.prepare('UPDATE jobs SET stage = ?, updated_at = ? WHERE id = ?').run(nextStage, now, job.id);

        logActivity({
          jobId: job.id,
          eventType: 'chrome_autofill_launched',
          title: `Opened & moved to Applied (${job.company})`,
          detail: `Filled ${result.filled.length} field(s) (${result.filled.join(', ') || 'opened page'}). Card moved to Applied; Gmail tracker will handle In Progress / Interview / Offer / Rejection updates.`,
          stageBadge: nextStage,
          badgeTone: 'green'
        });

        return sendJson(res, 200, {
          ok: true,
          filledCount: result.filled.length,
          filledFields: result.filled,
          unknownQuestions: result.unknownQuestions,
          hasCaptcha: result.hasCaptcha,
          hasLoginWall: result.hasLoginWall,
          resumeAttached: result.resumeAttached,
          message:
            result.filled.length > 0
              ? `Opened Chrome, filled ${result.filled.length} field(s) & moved to Applied!`
              : `Opened ${job.company} in Chrome & moved card to Applied!`
        });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: `Autofill error: ${err.message}` });
      }
    }

    // WEBHOOK CONTRACT 4: n8n -> Local App Gmail Response Tracker
    if (req.method === 'POST' && pathname === '/api/webhooks/n8n/gmail-events') {
      const body = await readJsonBody(req);
      const list = Array.isArray(body) ? body : body.messages ? body.messages : [body];
      const profile = getProfile();
      const results = [];
      for (const item of list) {
        if (!item || (!item.subject && !item.snippet)) continue;
        results.push(classifyAndProcessGmailEvent(item, profile));
      }
      return sendJson(res, 200, { ok: true, processed: results.length, results });
    }

    // API: Sync Real Gmail Inbox Directly using connected OAuth credential in local n8n store
    if (req.method === 'POST' && pathname === '/api/gmail/sync') {
      const syncRes = await runDirectGmailSync();
      return sendJson(res, 200, { ok: true, ...syncRes });
    }

    // API: Trigger Native macOS Desktop Notification + High-Match Digest
    if (req.method === 'POST' && pathname === '/api/notify/test') {
      const topJob = db
        .prepare("SELECT * FROM jobs WHERE stage = 'New' ORDER BY match_score DESC LIMIT 1")
        .get();
      const title = topJob
        ? `Jobflow · Top Match (${topJob.match_score}%): ${topJob.company}`
        : 'Jobflow · Desktop Alerts Active';
      const subtitle = topJob ? topJob.title : '222 feeds + Gmail Auto-Sync running';
      const message = topJob
        ? `${topJob.location} · Click any card in Jobflow for JD Gap & Referral Kit`
        : 'Native macOS notifications are active for 90%+ matches and OA/Interview emails.';
      sendMacDesktopNotification({ title, subtitle, message });
      return sendJson(res, 200, {
        ok: true,
        message: `Sent macOS notification: "${title} — ${subtitle}"`
      });
    }

    // WEBHOOK CONTRACT 3: n8n <- Local App Live Filter Config
    if (req.method === 'GET' && pathname === '/api/webhooks/n8n/filter-config') {
      const profile = getProfile();
      return sendJson(res, 200, {
        ok: true,
        targetRoles: profile.targetRoles,
        excludedKeywords: profile.excludedKeywords,
        preferredLocations: profile.preferredLocations,
        maxPostingAgeDays: profile.maxPostingAgeDays,
        yearsOfExperience: profile.yearsOfExperience
      });
    }

    // Static files (PWA)
    const staticMap = {
      '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
      '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
      '/manifest.webmanifest': { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8' },
      '/sw.js': { file: 'sw.js', type: 'application/javascript; charset=utf-8' },
      '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml' }
    };

    if (req.method === 'GET' && staticMap[pathname]) {
      const entry = staticMap[pathname];
      const fullPath = path.join(ROOT_DIR, entry.file);
      if (fs.existsSync(fullPath)) {
        const content = fs.readFileSync(fullPath);
        res.writeHead(200, {
          'Content-Type': entry.type,
          'Cache-Control': 'no-cache'
        });
        return res.end(content);
      }
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    console.error('Server error:', err);
    sendJson(res, 500, { ok: false, error: err.message || 'Internal server error' });
  }
});

function decryptN8nCredential(encryptedBase64, password) {
  const buf = Buffer.from(encryptedBase64, 'base64');
  const salt = buf.subarray(8, 16);
  const ciphertext = buf.subarray(16);
  let keyIv = Buffer.alloc(0);
  let prev = Buffer.alloc(0);
  const passBuf = Buffer.from(password, 'utf8');
  while (keyIv.length < 48) {
    prev = crypto.createHash('md5').update(Buffer.concat([prev, passBuf, salt])).digest();
    keyIv = Buffer.concat([keyIv, prev]);
  }
  const decipher = crypto.createDecipheriv('aes-256-cbc', keyIv.subarray(0, 32), keyIv.subarray(32, 48));
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function extractPlainBodyFromPayload(payload) {
  if (!payload) return '';
  if (payload.body?.data) {
    try {
      return Buffer.from(payload.body.data, 'base64url')
        .toString('utf8')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    } catch {}
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data) {
        try {
          return Buffer.from(part.body.data, 'base64url').toString('utf8').replace(/\s+/g, ' ').trim();
        } catch {}
      }
    }
    for (const part of payload.parts) {
      const sub = extractPlainBodyFromPayload(part);
      if (sub) return sub;
    }
  }
  return '';
}

async function runDirectGmailSync() {
  try {
    const n8nConfigPath = path.join(path.dirname(N8N_SQLITE_PATH), 'config');
    if (!fs.existsSync(N8N_SQLITE_PATH) || !fs.existsSync(n8nConfigPath)) {
      return { synced: false, reason: 'n8n credential store not found' };
    }
    const config = JSON.parse(fs.readFileSync(n8nConfigPath, 'utf8'));
    const n8nDb = new DatabaseSync(N8N_SQLITE_PATH, { readOnly: true });
    const row = n8nDb
      .prepare("SELECT data FROM credentials_entity WHERE type = 'gmailOAuth2' ORDER BY updatedAt DESC LIMIT 1")
      .get();
    n8nDb.close();
    if (!row || !row.data) {
      return { synced: false, reason: 'No Gmail OAuth credential found' };
    }

    const dec = JSON.parse(decryptN8nCredential(row.data, config.encryptionKey));
    const refreshToken = dec.oauthTokenData?.refresh_token;
    if (!refreshToken) {
      return { synced: false, reason: 'Gmail OAuth credential has no refresh_token yet' };
    }

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: dec.clientId,
        client_secret: dec.clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token'
      })
    });
    const tokenData = await tokenRes.json();
    const accessToken = tokenData.access_token || dec.oauthTokenData?.access_token;
    if (!accessToken) {
      return { synced: false, reason: 'Could not refresh Gmail access token' };
    }

    const q = encodeURIComponent(
      'newer_than:14d (subject:(application OR applied OR interview OR assessment OR offer OR candidate OR "job alert" OR "new jobs") OR from:(greenhouse.io OR greenhouse-mail.io OR lever.co OR ashbyhq.com OR myworkday.com OR myworkdayjobs.com OR linkedin.com OR naukri.com OR amazon.com OR microsoft.com OR google.com OR zscaler.com))'
    );
    const listRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=25&q=${q}`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!listRes.ok) {
      return { synced: false, reason: `Gmail API HTTP ${listRes.status}` };
    }
    const listData = await listRes.json();
    const messages = listData.messages || [];
    const profile = getProfile();
    const results = [];

    for (const m of messages) {
      const existing = db.prepare('SELECT id FROM gmail_events WHERE message_id = ?').get(m.id);
      if (existing) continue;
      const msgRes = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=full`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!msgRes.ok) continue;
      const msg = await msgRes.json();
      const headers = Object.fromEntries((msg.payload?.headers || []).map((h) => [h.name.toLowerCase(), h.value]));
      const fullBody = extractPlainBodyFromPayload(msg.payload).slice(0, 1500);
      const r = classifyAndProcessGmailEvent(
        {
          messageId: m.id,
          from: headers.from || '',
          subject: headers.subject || '',
          snippet: `${msg.snippet || ''} ${fullBody}`.trim(),
          receivedAt: headers.date ? new Date(headers.date).toISOString() : new Date().toISOString()
        },
        profile
      );
      if (!r.skipped) results.push(r);
    }

    return { synced: true, scannedMessages: messages.length, processedCount: results.length, results };
  } catch (err) {
    return { synced: false, reason: err.message };
  }
}

function recalculateAllJobMatchScores() {
  try {
    db.exec('ALTER TABLE jobs ADD COLUMN jd_text TEXT');
  } catch {}
  // Ensure n8n workflows are marked active now that full mailbox reading & alerts are authorized
  if (fs.existsSync(N8N_SQLITE_PATH)) {
    try {
      const n8nWriteDb = new DatabaseSync(N8N_SQLITE_PATH);
      n8nWriteDb.prepare("UPDATE workflow_entity SET active = 1 WHERE id IN ('JvBcRh9FfmMxMHLl', 'GmTrk99JobFlw001')").run();
      n8nWriteDb.close();
    } catch {}
  }
  const profile = getProfile();
  const all = db.prepare('SELECT * FROM jobs').all();
  const now = new Date().toISOString();
  for (const j of all) {
    const ev = evaluateJobAgainstProfile(
      {
        title: j.title,
        company: j.company,
        location: j.location,
        link: j.application_link,
        publishedAt: j.posting_date,
        description: j.jd_text || ''
      },
      profile
    );
    if (ev.matched) {
      db.prepare('UPDATE jobs SET match_score = ?, match_reason = ? WHERE id = ?').run(ev.score, ev.matchReason, j.id);
    } else if (/excluded|requires|senior|principal/i.test(ev.reason || '')) {
      const hasGmailConf = db.prepare('SELECT id FROM gmail_events WHERE matched_job_id = ?').get(j.id);
      if (j.stage === 'New' || !hasGmailConf) {
        db.prepare(
          "UPDATE jobs SET stage = 'Archived', match_score = 42, match_reason = ?, archive_reason = ?, updated_at = ? WHERE id = ?"
        ).run(`Excluded: ${ev.reason}`, ev.reason, now, j.id);
      } else {
        db.prepare('UPDATE jobs SET match_score = 55, match_reason = ? WHERE id = ?').run(`⚠️ ${ev.reason}`, j.id);
      }
    }
  }
}

async function scheduledSync() {
  if (SYNC_STATE.running) return;
  SYNC_STATE.running = true;
  try {
    SYNC_STATE.lastResult = await runFeedSync({ establishBaselineIfEmpty: true });
    const gmailSync = await runDirectGmailSync();
    SYNC_STATE.lastGmailSync = gmailSync;
    SYNC_STATE.lastSyncAt = new Date().toISOString();
    console.log(
      `[sync] ${SYNC_STATE.lastSyncAt} scanned=${SYNC_STATE.lastResult.totalScanned} new=${SYNC_STATE.lastResult.newlyAdded} gmailProcessed=${gmailSync.processedCount || 0}`
    );
  } catch (e) {
    console.error('[sync] failed:', e.message);
  } finally {
    SYNC_STATE.running = false;
    SYNC_STATE.nextSyncAt = new Date(Date.now() + SYNC_STATE.intervalMinutes * 60000).toISOString();
  }
}

ensureInitialSeed().then(() => {
  recalculateAllJobMatchScores();
  const HOST = process.env.HOST || '127.0.0.1';
  server.listen(PORT, HOST, () => {
    console.log(`Jobflow local-first server running at http://${HOST}:${PORT}`);
    const mins = Number(getProfile().syncIntervalMinutes || 15);
    SYNC_STATE.intervalMinutes = Math.max(5, mins);
    scheduledSync();
    setInterval(scheduledSync, SYNC_STATE.intervalMinutes * 60000);
    // Also poll Gmail every 5 minutes in the background automatically
    setInterval(() => {
      runDirectGmailSync().catch(() => {});
    }, 5 * 60000);
  });
});
