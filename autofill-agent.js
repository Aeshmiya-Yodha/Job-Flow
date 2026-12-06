const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// Keep track of the live assistant browser instance so we reuse a single visible window
let activeBrowser = {
  proc: null,
  debugPort: 9333
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadLocalEnv() {
  const envPath = path.join(__dirname, '.env');
  const out = {};
  if (!fs.existsSync(envPath)) return out;
  try {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (k) out[k] = v;
    }
  } catch {}
  return out;
}

function getAiConfig() {
  const fileEnv = loadLocalEnv();
  const nvidiaKey = process.env.NVIDIA_API_KEY || fileEnv.NVIDIA_API_KEY || '';
  const openrouterKey = process.env.OPENROUTER_API_KEY || fileEnv.OPENROUTER_API_KEY || '';
  if (nvidiaKey) {
    return {
      provider: 'nvidia',
      url: 'https://integrate.api.nvidia.com/v1/chat/completions',
      apiKey: nvidiaKey,
      model: process.env.NVIDIA_MODEL || fileEnv.NVIDIA_MODEL || 'z-ai/glm-5.3-flash'
    };
  }
  if (openrouterKey) {
    return {
      provider: 'openrouter',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: openrouterKey,
      model: process.env.OPENROUTER_MODEL || fileEnv.OPENROUTER_MODEL || 'nvidia/nemotron-3-ultra:free'
    };
  }
  return null;
}

async function askAiForFormAnswers({ aiCfg, job, profile, fields }) {
  if (!aiCfg || !fields.length) return {};
  const candidateSummary = {
    name: profile.candidateName || 'Manyat Jindal',
    email: profile.email || 'mnytworks@gmail.com',
    phone: profile.phone || '',
    location: profile.currentLocation || 'Noida, India',
    currentCompany: profile.currentCompany || 'MAQ Software',
    currentTitle: 'Software Engineer I',
    education: 'B.E. Computer Science & Engineering, Thapar University (8.36 CGPA)',
    yearsOfExperience: profile.yearsOfExperience ?? 2,
    skills: profile.candidateSkills || ['Python', 'C++', 'C# / .NET', 'FastAPI', 'SQL', 'PostgreSQL', 'Azure', 'Docker', 'REST APIs', 'LLM / AI Agents'],
    linkedinUrl: profile.linkedinUrl || '',
    githubUrl: profile.githubUrl || '',
    portfolioUrl: profile.portfolioUrl || '',
    reusableAnswers: profile.reusableAnswers || {}
  };

  const prompt = `You are filling out a job application form for the candidate below.
Job: ${job.title} at ${job.company} (${job.location || 'India'})
Candidate: ${JSON.stringify(candidateSummary)}

Return ONLY a valid JSON object mapping each field's "key" to the exact string value to fill.
Rules:
- For select/radio fields with "options", you MUST choose one of the exact option texts provided.
- For "How did you hear about us?" pick "Company Website", "LinkedIn", or "Job Board" (whichever matches options).
- For legal/work authorization in India, answer "Yes" for authorized to work in India and "No" for requiring sponsorship in India (unless US role).
- For "Why do you want to work here?" or open textareas, write a concise 2-3 sentence tailored answer grounded strictly in the candidate's real skills & experience. Never fabricate experience.
- If a field is sensitive/unknown (like SSN, Aadhaar, or password), omit it from the JSON.

Fields to answer:
${JSON.stringify(fields.slice(0, 25))}`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    const res = await fetch(aiCfg.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aiCfg.apiKey}`
      },
      body: JSON.stringify({
        model: aiCfg.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: 'Output strictly valid JSON only. No markdown fences, no commentary.' },
          { role: 'user', content: prompt }
        ]
      }),
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) return {};
    const data = await res.json();
    let content = data?.choices?.[0]?.message?.content || '';
    content = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const start = content.indexOf('{');
    const end = content.lastIndexOf('}');
    if (start === -1 || end === -1) return {};
    const parsed = JSON.parse(content.slice(start, end + 1));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function ensureVisibleChrome(debugPort = 9333, userDataDir) {
  try {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    if (res.ok) {
      return await res.json();
    }
  } catch {}

  if (!fs.existsSync(CHROME_BIN)) {
    throw new Error(`Google Chrome not found at ${CHROME_BIN}`);
  }

  const profileDir = userDataDir || path.join(__dirname, 'data', 'chrome-autofill-profile');
  fs.mkdirSync(profileDir, { recursive: true });

  const proc = spawn(
    CHROME_BIN,
    [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1280,900',
      'about:blank'
    ],
    {
      detached: true,
      stdio: 'ignore'
    }
  );
  proc.unref();
  activeBrowser.proc = proc;

  for (let i = 0; i < 30; i++) {
    await sleep(250);
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      if (res.ok) {
        return await res.json();
      }
    } catch {}
  }
  throw new Error('Timed out waiting for visible Chrome window to start');
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 1;
    this.pending = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (err) => reject(err));
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
          if (msg.id && this.pending.has(msg.id)) {
            const { resolve: res, reject: rej } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
            else res(msg.result);
          }
        } catch {}
      });
    });
  }

  send(method, params = {}) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout calling ${method}`));
        }
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      if (this.ws) this.ws.close();
    } catch {}
  }
}

async function openAndAutofillJob({ job, profile, dataDir }) {
  const debugPort = 9333;
  await ensureVisibleChrome(debugPort, path.join(dataDir, 'chrome-autofill-profile'));

  // Reuse an already-open tab for this job/host if present (so we keep your active Workday step & login session!)
  let target = null;
  let reusedTab = false;
  try {
    const listRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const list = await listRes.json();
    const jobHost = new URL(job.application_link).hostname;
    const existing = list.find((t) => t.type === 'page' && t.url && (t.url === job.application_link || t.url.includes(jobHost)));
    if (existing && existing.webSocketDebuggerUrl) {
      target = existing;
      reusedTab = true;
    }
  } catch {}

  if (!target) {
    const newTabRes = await fetch(
      `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(job.application_link)}`,
      { method: 'PUT' }
    ).catch(() => null);
    if (newTabRes && newTabRes.ok) {
      target = await newTabRes.json();
    } else {
      const listRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const list = await listRes.json();
      target = list.find((t) => t.type === 'page') || list[0];
    }
  }

  if (!target || !target.webSocketDebuggerUrl) {
    throw new Error('Could not attach to Chrome tab via DevTools protocol');
  }

  const cdp = new CDPClient(target.webSocketDebuggerUrl);
  await cdp.connect();

  const aiCfg = getAiConfig();
  const totalFilled = [];
  const allUnknown = [];
  let resumeAttached = false;
  let waitedForLogin = false;
  let hasCaptcha = false;
  let stepsCompleted = 0;

  async function setBanner(title, subtitle, color = '#46a77e') {
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const existing = document.getElementById('jobflow-autofill-banner');
        if (existing) existing.remove();
        const b = document.createElement('div');
        b.id = 'jobflow-autofill-banner';
        b.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;background:#18191d;color:#eceef2;border:1px solid #383b44;border-left:4px solid ${color};padding:12px 15px;border-radius:9px;font:12.5px/1.45 -apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 12px 32px rgba(0,0,0,.45);max-width:360px;';
        b.innerHTML = '<strong style="display:block;margin-bottom:3px;color:#fff">' + ${JSON.stringify(title)} + '</strong>' +
          '<div style="color:#949aa6;font-size:11.5px">' + ${JSON.stringify(subtitle)} + '</div>';
        document.body.appendChild(b);
      })()`,
      returnByValue: true
    }).catch(() => {});
  }

  async function tryAttachResume() {
    const resumePath = (profile.resumeFilePath || '').trim();
    if (!resumePath || !fs.existsSync(resumePath)) return false;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const doc = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
        const selectors = [
          'input[data-automation-id="file-upload-input-ref"]',
          'input[type="file"]'
        ];
        for (const sel of selectors) {
          const qRes = await cdp.send('DOM.querySelector', {
            nodeId: doc.root.nodeId,
            selector: sel
          }).catch(() => null);
          if (qRes && qRes.nodeId) {
            await cdp.send('DOM.setFileInputFiles', {
              nodeId: qRes.nodeId,
              files: [resumePath]
            });
            await cdp.send('Runtime.evaluate', {
              expression: `(() => {
                const f = document.querySelector('${sel}');
                if (f) {
                  f.dispatchEvent(new Event('input', { bubbles: true }));
                  f.dispatchEvent(new Event('change', { bubbles: true }));
                }
              })()`,
              returnByValue: true
            }).catch(() => {});
            await sleep(4000); // wait for Workday / ATS to parse upload
            return true;
          }
        }
      } catch {}
      await sleep(1000);
    }
    return false;
  }

  try {
    await cdp.send('Page.enable');
    await cdp.send('DOM.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.bringToFront');

    if (!reusedTab && target.url !== job.application_link) {
      await cdp.send('Page.navigate', { url: job.application_link });
    }

    await sleep(reusedTab ? 1200 : 4200);

    // Click initial Apply button on job posting landing page if present
    const clickedApply = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const applyTriggers = Array.from(document.querySelectorAll('a, button')).filter(el => {
          const t = (el.innerText || el.textContent || '').trim().toLowerCase();
          return t === 'apply' || t === 'apply for this job' || t === 'apply now' || t === 'apply for this position';
        });
        if (applyTriggers.length > 0 && !document.querySelector('input[type="file"], input[name*="first_name"], input[name*="name"]')) {
          applyTriggers[0].click();
          return true;
        }
        return false;
      })()`,
      returnByValue: true
    });
    if (clickedApply?.result?.value) await sleep(2500);

    // Build deterministic profile payload
    const fullName = (profile.candidateName || 'Manyat Jindal').trim();
    const parts = fullName.split(/\s+/);
    const firstName = parts[0] || 'Manyat';
    const lastName = parts.slice(1).join(' ') || 'Jindal';
    const ans = profile.reusableAnswers || {};
    const isIndia = /\b(india|noida|ncr|gurugram|gurgaon|delhi|hyderabad|bengaluru|bangalore|pune|mumbai|chennai)\b/i.test(
      job.location
    );
    const payload = {
      fullName,
      firstName,
      lastName,
      email: profile.email || 'mnytworks@gmail.com',
      phone: profile.phone || '',
      location: profile.currentLocation || 'Noida, India',
      linkedinUrl: profile.linkedinUrl || '',
      githubUrl: profile.githubUrl || '',
      portfolioUrl: profile.portfolioUrl || '',
      currentCompany: profile.currentCompany || '',
      yearsOfExperience: String(profile.yearsOfExperience ?? 2),
      workAuth: isIndia
        ? ans.workAuthorizationIndia?.approvedForAutoUse ? ans.workAuthorizationIndia.value : 'Yes'
        : ans.workAuthorizationUS?.approvedForAutoUse ? ans.workAuthorizationUS.value : '',
      noticePeriod: ans.noticePeriod?.approvedForAutoUse ? ans.noticePeriod.value : '',
      salaryExpectation: ans.salaryExpectation?.approvedForAutoUse ? ans.salaryExpectation.value : '',
      legalAttestation: ans.legalAttestation?.approvedForAutoUse ? ans.legalAttestation.value : ''
    };

    // Multi-step loop (up to 6 steps: Autofill with Resume -> My Info -> My Experience -> Questions -> Disclosures -> Review)
    for (let step = 1; step <= 6; step++) {
      stepsCompleted = step;

      // 1. Click Workday 3-option "Autofill with Resume" modal if shown
      const clickedWorkdayOpt = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const opts = Array.from(document.querySelectorAll('a, button')).filter(el => {
            const t = (el.innerText || el.textContent || '').trim().toLowerCase();
            return t === 'autofill with resume' || t === 'apply with resume';
          });
          if (opts.length > 0 && !document.querySelector('input[type="file"]')) {
            opts[0].click();
            return true;
          }
          return false;
        })()`,
        returnByValue: true
      }).catch(() => null);
      if (clickedWorkdayOpt?.result?.value) await sleep(3000);

      // 2. Wait for Login / Create Account Wall if present (up to 3 mins)
      const loginCheck = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const pw = document.querySelector('input[type="password"]');
          const heading = (document.querySelector('h1, h2')?.innerText || '').toLowerCase();
          return Boolean(pw || /sign in|create account|log in/.test(heading));
        })()`,
        returnByValue: true
      }).catch(() => null);
      if (loginCheck?.result?.value) {
        waitedForLogin = true;
        await setBanner(
          'Jobflow Assistant — Waiting for Sign In',
          'Sign in or create your account. Jobflow will automatically resume and upload your résumé once you log in!',
          '#f59e0b'
        );
        for (let w = 0; w < 90; w++) {
          await sleep(2000);
          const stillLogin = await cdp.send('Runtime.evaluate', {
            expression: `(() => {
              const pw = document.querySelector('input[type="password"]');
              const heading = (document.querySelector('h1, h2')?.innerText || '').toLowerCase();
              return Boolean(pw || /sign in|create account|log in/.test(heading));
            })()`,
            returnByValue: true
          }).catch(() => null);
          if (!stillLogin?.result?.value) {
            await sleep(3200);
            break;
          }
        }
      }

      // 3. Check for CAPTCHA (never bypass — pause immediately)
      const capCheck = await cdp.send('Runtime.evaluate', {
        expression: `Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, .h-captcha, [data-sitekey]'))`,
        returnByValue: true
      }).catch(() => null);
      if (capCheck?.result?.value) {
        hasCaptcha = true;
        await setBanner('Jobflow Assistant — CAPTCHA Detected', 'Please solve the CAPTCHA manually and continue.', '#f59e0b');
        break;
      }

      await setBanner(
        `Jobflow Assistant — Step ${step} (${aiCfg ? `AI: ${aiCfg.model}` : 'Deterministic'})`,
        'Scanning page, uploading résumé & filling fields...',
        '#3b82f6'
      );

      // 4. Upload resume if file input exists on this step
      if (!resumeAttached) {
        const uploaded = await tryAttachResume();
        if (uploaded) {
          resumeAttached = true;
          totalFilled.push(`Résumé (${path.basename(profile.resumeFilePath)})`);
        }
      }

      // 5. Deterministic fill + collect remaining unanswered fields for AI Brain
      const stepRes = await cdp.send('Runtime.evaluate', {
        expression: `((data) => {
          const filled = [];
          const unanswered = [];

          function setNativeValue(el, val) {
            if (!el || val === undefined || val === null || val === '') return false;
            const proto = el.tagName === 'TEXTAREA'
              ? window.HTMLTextAreaElement.prototype
              : el.tagName === 'SELECT'
              ? window.HTMLSelectElement.prototype
              : window.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
            return true;
          }

          function getFieldLabel(el) {
            if (el.labels && el.labels.length > 0) {
              return Array.from(el.labels).map(l => l.innerText || l.textContent).join(' ').trim();
            }
            if (el.id) {
              const byFor = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
              if (byFor) return (byFor.innerText || byFor.textContent || '').trim();
            }
            const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.name || '';
            const wrapper = el.closest('label, .field, .form-group, .application-question, [data-qa], [data-automation-id], [class*="field"], [class*="Question"]');
            if (wrapper) {
              const lbl = wrapper.querySelector('label, .label, [class*="label"], [class*="Label"], legend');
              if (lbl) return (lbl.innerText || lbl.textContent || '').trim();
            }
            return aria.trim();
          }

          const controls = Array.from(document.querySelectorAll('input:not([type="hidden"]):not([type="file"]):not([type="password"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea, select'));
          controls.forEach((el, idx) => {
            if (el.disabled || el.readOnly || el.offsetParent === null) return;
            if (el.value && el.value.trim().length > 0 && el.tagName !== 'SELECT') return;

            const label = getFieldLabel(el);
            const meta = (label + ' ' + (el.name || '') + ' ' + (el.id || '') + ' ' + (el.placeholder || '') + ' ' + (el.getAttribute('autocomplete') || '')).toLowerCase();
            let matchedVal = null;

            if (el.tagName !== 'SELECT') {
              if (/\\b(first[\\s_-]*name|given[\\s_-]*name|fname)\\b/.test(meta)) matchedVal = data.firstName;
              else if (/\\b(last[\\s_-]*name|family[\\s_-]*name|surname|lname)\\b/.test(meta)) matchedVal = data.lastName;
              else if (/\\b(full[\\s_-]*name|your[\\s_-]*name|candidate[\\s_-]*name|^name$)\\b/.test(meta)) matchedVal = data.fullName;
              else if (/\\b(e-?mail)\\b/.test(meta)) matchedVal = data.email;
              else if (/\\b(phone|mobile|tel|contact[\\s_-]*number)\\b/.test(meta)) matchedVal = data.phone;
              else if (/\\b(linkedin)\\b/.test(meta)) matchedVal = data.linkedinUrl;
              else if (/\\b(github)\\b/.test(meta)) matchedVal = data.githubUrl;
              else if (/\\b(portfolio|website|personal[\\s_-]*site|blog)\\b/.test(meta)) matchedVal = data.portfolioUrl;
              else if (/\\b(current[\\s_-]*company|current[\\s_-]*employer|organization|employer)\\b/.test(meta)) matchedVal = data.currentCompany;
              else if (/\\b(location|city|address|where are you based|current location)\\b/.test(meta)) matchedVal = data.location;
              else if (/\\b(years[\\s_-]*of[\\s_-]*experience|total[\\s_-]*experience|how many years)\\b/.test(meta)) matchedVal = data.yearsOfExperience;
              else if (/\\b(notice[\\s_-]*period|when can you start|earliest[\\s_-]*start|join[\\s_-]*date)\\b/.test(meta)) matchedVal = data.noticePeriod;
              else if (/\\b(salary|compensation|ctc|expected[\\s_-]*pay|remuneration)\\b/.test(meta)) matchedVal = data.salaryExpectation;
            }

            if (matchedVal) {
              setNativeValue(el, matchedVal);
              filled.push((label || el.name || 'Field').slice(0, 60));
            } else {
              const key = 'jf_' + idx;
              el.setAttribute('data-jf-key', key);
              const item = {
                key,
                tag: el.tagName.toLowerCase(),
                label: (label || el.name || el.placeholder || 'Question').replace(/\\s+/g, ' ').trim().slice(0, 140),
                required: Boolean(el.required || el.getAttribute('aria-required') === 'true' || /\\*/.test(label))
              };
              if (el.tagName === 'SELECT') {
                item.options = Array.from(el.options).map(o => (o.text || '').trim()).filter(Boolean).slice(0, 25);
              }
              unanswered.push(item);
            }
          });

          // Also collect unanswered radio button groups (e.g. Workday Yes/No questions)
          const radioGroups = new Map();
          Array.from(document.querySelectorAll('input[type="radio"]')).forEach((r) => {
            if (r.disabled || r.offsetParent === null) return;
            const gKey = r.name || ('rg_' + (r.closest('fieldset, [role="radiogroup"], [data-automation-id]')?.getAttribute('data-automation-id') || 'default'));
            if (!radioGroups.has(gKey)) radioGroups.set(gKey, []);
            radioGroups.get(gKey).push(r);
          });
          let rgIdx = 0;
          for (const [, radios] of radioGroups.entries()) {
            if (radios.some(r => r.checked)) continue;
            const container = radios[0].closest('fieldset, [role="radiogroup"], [data-automation-id], .form-group') || radios[0].parentElement?.parentElement;
            const qLabel = (container?.querySelector('legend, label, [class*="label"]')?.innerText || container?.innerText || 'Radio question').split('\\n')[0].trim().slice(0, 140);
            const key = 'jf_radio_' + (rgIdx++);
            const options = [];
            radios.forEach((r, ri) => {
              r.setAttribute('data-jf-radio-group', key);
              const rLbl = (r.labels?.[0]?.innerText || document.querySelector('label[for="' + CSS.escape(r.id || '') + '"]')?.innerText || r.value || ('Option ' + ri)).trim();
              r.setAttribute('data-jf-radio-label', rLbl);
              options.push(rLbl);
            });
            unanswered.push({ key, tag: 'radio', label: qLabel, options, required: true });
          }

          return { filled, unanswered };
        })(${JSON.stringify(payload)})`,
        returnByValue: true
      }).catch(() => null);

      const sVal = stepRes?.result?.value || { filled: [], unanswered: [] };
      totalFilled.push(...(sVal.filled || []));

      // 6. Ask AI Brain to fill remaining unanswered fields!
      if (aiCfg && sVal.unanswered && sVal.unanswered.length > 0) {
        const aiAnswers = await askAiForFormAnswers({ aiCfg, job, profile, fields: sVal.unanswered });
        const keys = Object.keys(aiAnswers || {});
        if (keys.length > 0) {
          const applied = await cdp.send('Runtime.evaluate', {
            expression: `((answers) => {
              const done = [];
              function setNativeValue(el, val) {
                const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
                const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                if (setter) setter.call(el, val);
                else el.value = val;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                el.dispatchEvent(new Event('blur', { bubbles: true }));
              }
              for (const [k, rawVal] of Object.entries(answers)) {
                const val = String(rawVal || '').trim();
                if (!val) continue;
                if (k.startsWith('jf_radio_')) {
                  const radios = Array.from(document.querySelectorAll('[data-jf-radio-group="' + k + '"]'));
                  const match = radios.find(r => (r.getAttribute('data-jf-radio-label') || '').toLowerCase() === val.toLowerCase())
                    || radios.find(r => (r.getAttribute('data-jf-radio-label') || '').toLowerCase().includes(val.toLowerCase()));
                  if (match) {
                    match.click();
                    done.push(k);
                  }
                  continue;
                }
                const el = document.querySelector('[data-jf-key="' + k + '"]');
                if (!el) continue;
                if (el.tagName === 'SELECT') {
                  const opt = Array.from(el.options).find(o => o.text.trim().toLowerCase() === val.toLowerCase() || o.text.trim().toLowerCase().includes(val.toLowerCase()));
                  if (opt) {
                    el.value = opt.value;
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                    done.push(k);
                  }
                } else {
                  setNativeValue(el, val);
                  done.push(k);
                }
              }
              return done;
            })(${JSON.stringify(aiAnswers)})`,
            returnByValue: true
          }).catch(() => null);
          const appliedCount = applied?.result?.value?.length || 0;
          if (appliedCount > 0) totalFilled.push(`AI filled ${appliedCount} field(s)`);
        }
      } else if (sVal.unanswered?.length) {
        allUnknown.push(...sVal.unanswered.filter((u) => u.required).map((u) => u.label));
      }

      // 6b. Handle Workday "How Did You Hear About Us?" searchable prompt if empty
      const handledWorkdaySource = await cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          const srcInput = document.querySelector('[data-automation-id="sourceSection"] input, input[data-automation-id="searchBox"]');
          if (!srcInput || srcInput.offsetParent === null) return false;
          const container = srcInput.closest('[data-automation-id="sourceSection"]') || srcInput.parentElement?.parentElement;
          if (container && container.querySelector('[data-automation-id="selectedItem"]')) return false;
          srcInput.click();
          srcInput.focus();
          await new Promise(r => setTimeout(r, 800));
          const opts = Array.from(document.querySelectorAll('[data-automation-id="promptOption"], [role="option"]')).filter(o => o.offsetParent !== null);
          const pick = opts.find(o => /linkedin|job board|website|career/i.test(o.innerText || '')) || opts[0];
          if (pick) {
            pick.click();
            await new Promise(r => setTimeout(r, 500));
            const subOpts = Array.from(document.querySelectorAll('[data-automation-id="promptOption"], [role="option"]')).filter(o => o.offsetParent !== null);
            if (subOpts.length > 0 && subOpts[0] !== pick) {
              (subOpts.find(o => /linkedin|website|direct/i.test(o.innerText || '')) || subOpts[0]).click();
            }
            return true;
          }
          return false;
        })()`,
        awaitPromise: true,
        returnByValue: true
      }).catch(() => null);
      if (handledWorkdaySource?.result?.value) totalFilled.push('How Did You Hear About Us');

      // 7. Check if we should advance ("Continue" / "Save and Continue" / "Next") or STOP before final "Submit"
      const navRes = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const btns = Array.from(document.querySelectorAll('button, input[type="submit"]')).filter(b => b.offsetParent !== null && !b.disabled);
          const submitBtn = btns.find(b => {
            const t = (b.innerText || b.value || '').trim().toLowerCase();
            return t === 'submit' || t === 'submit application' || t === 'send application';
          });
          if (submitBtn) {
            submitBtn.style.outline = '3px solid #46a77e';
            submitBtn.style.boxShadow = '0 0 0 6px rgba(70,167,126,0.28)';
            submitBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
            return { action: 'stop_submit' };
          }
          const nextBtn = document.querySelector('button[data-automation-id="bottom-navigation-next-button"]') || btns.find(b => {
            const t = (b.innerText || b.value || '').trim().toLowerCase();
            return t === 'continue' || t === 'save and continue' || t === 'next';
          });
          if (nextBtn && !nextBtn.disabled) {
            nextBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
            nextBtn.click();
            return { action: 'clicked_continue', label: (nextBtn.innerText || nextBtn.value || '').trim() };
          }
          return { action: 'done' };
        })()`,
        returnByValue: true
      }).catch(() => null);

      const navAction = navRes?.result?.value?.action || 'done';
      if (navAction === 'clicked_continue') {
        await sleep(3800); // wait for next Workday/ATS step to render
        continue;
      }
      break;
    }

    if (!hasCaptcha) {
      const aiNote = aiCfg ? `AI Brain (${aiCfg.model}) active.` : 'Add NVIDIA_API_KEY in .env to enable AI answers for custom questions.';
      await setBanner(
        'Jobflow Assistant — Ready for Review',
        `Completed ${stepsCompleted} step(s) · ${totalFilled.length} action(s). ${aiNote} Review and click Submit!`,
        '#46a77e'
      );
    }

    return {
      ok: true,
      resumeAttached,
      waitedForLogin,
      hasCaptcha,
      stepsCompleted,
      aiActive: Boolean(aiCfg),
      filled: totalFilled,
      unknownQuestions: allUnknown
    };
  } finally {
    cdp.close();
  }
}

module.exports = {
  openAndAutofillJob
};
