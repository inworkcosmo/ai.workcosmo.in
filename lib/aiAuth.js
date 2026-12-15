const admin = require('firebase-admin');

if (!admin.apps.length) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();

const ACTIVE_STATUSES = new Set(['trialing', 'active', 'grace']);

function normalizeClientId(value = '') {
  return String(value).toLowerCase().trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w-]+/g, '')
    .replace(/--+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
}

function companyAiCreditsRemaining(company = {}) {
  if (company.aiCreditsRemaining !== undefined && company.aiCreditsRemaining !== null) {
    return Number(company.aiCreditsRemaining || 0);
  }
  return Number(company.aiCredits || 0);
}

function isAiModuleEnabled(company = {}) {
  const modulesEnabled = company.modulesEnabled || {};
  if (Object.prototype.hasOwnProperty.call(modulesEnabled, 'ai')) {
    return modulesEnabled.ai === true;
  }
  const features = Array.isArray(company.features) ? company.features : [];
  return features.includes('aiModule');
}

function isSubscriptionUsable(subscription, company) {
  if (!subscription) return company?.status === 'active';
  if (!ACTIVE_STATUSES.has(subscription.status)) return false;

  const expiry = subscription.currentPeriodEnd || subscription.trialEndsAt || subscription.expiresAt;
  if (!expiry) return true;

  const expiryDate = expiry.toDate ? expiry.toDate() : new Date(expiry.seconds ? expiry.seconds * 1000 : expiry);
  if (Number.isNaN(expiryDate.getTime())) return true;

  const accessUntil = new Date(expiryDate);
  accessUntil.setDate(accessUntil.getDate() + Number(subscription.gracePeriodDays || 0));
  return accessUntil >= new Date();
}

async function getAuthedContext(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!token) {
    const err = new Error('Missing Firebase ID token.');
    err.statusCode = 401;
    throw err;
  }

  const decoded = await admin.auth().verifyIdToken(token);
  const userSnap = await db.collection('users').doc(decoded.uid).get();
  if (!userSnap.exists || userSnap.data().status !== 'active') {
    const err = new Error('User is inactive or not provisioned.');
    err.statusCode = 403;
    throw err;
  }

  const user = { id: userSnap.id, ...userSnap.data() };
  const requestedCompanyId = normalizeClientId(
    req.body?.companyId || req.query?.companyId || req.body?.clientId || user.companyId
  );
  const userCompanyId = normalizeClientId(user.companyId || user.clientId || user.subdomain);
  if (!requestedCompanyId || requestedCompanyId !== userCompanyId) {
    const err = new Error('This login does not belong to the requested workspace.');
    err.statusCode = 403;
    throw err;
  }

  const companySnap = await db.collection('companies').doc(userCompanyId).get();
  if (!companySnap.exists) {
    const err = new Error('Workspace not found.');
    err.statusCode = 404;
    throw err;
  }

  const company = { id: companySnap.id, ...companySnap.data() };
  if (company.status !== 'active') {
    const err = new Error('Workspace is inactive.');
    err.statusCode = 403;
    throw err;
  }
  if (!isAiModuleEnabled(company)) {
    const err = new Error('The AI module is not enabled for this workspace.');
    err.statusCode = 403;
    throw err;
  }

  return { decoded, user, company, subscription: null };
}

async function reserveAiCredit(companyId, userId, action, credits = 1) {
  const companyRef = db.collection('companies').doc(companyId);
  const ledgerRef = db.collection('aiCreditLedger').doc();

  await db.runTransaction(async (transaction) => {
    const companySnap = await transaction.get(companyRef);
    const remaining = companyAiCreditsRemaining(companySnap.data() || {});
    if (remaining < credits) {
      const err = new Error('No AI credits remaining. Add credits in the Access Portal.');
      err.statusCode = 402;
      throw err;
    }

    transaction.update(companyRef, {
      aiCreditsRemaining: remaining - credits,
      'usageCounters.aiCalls': admin.firestore.FieldValue.increment(1),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    transaction.set(ledgerRef, {
      companyId,
      userId,
      action,
      credits,
      status: 'reserved',
      source: 'ai.workcosmo.in',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
  });

  return ledgerRef.id;
}

async function completeAiCredit(ledgerId, status, metadata = {}) {
  await db.collection('aiCreditLedger').doc(ledgerId).set({
    status,
    ...metadata,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
}

async function refundAiCredit(companyId, ledgerId, credits = 1, reason = '') {
  const companyRef = db.collection('companies').doc(companyId);
  const ledgerRef = db.collection('aiCreditLedger').doc(ledgerId);
  await db.runTransaction(async (transaction) => {
    const companySnap = await transaction.get(companyRef);
    const remaining = companyAiCreditsRemaining(companySnap.data() || {});
    transaction.update(companyRef, {
      aiCreditsRemaining: remaining + credits,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    transaction.set(ledgerRef, {
      status: 'failed',
      failureReason: reason,
      refundedCredits: credits,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  });
}

async function callHuggingFaceChat({ model, messages, temperature = 0.5, stream = false }) {
  if (!process.env.HF_API_TOKEN) {
    const err = new Error('HF_API_TOKEN is not configured.');
    err.statusCode = 500;
    throw err;
  }

  const hfToken = String(process.env.HF_API_TOKEN || '').trim().replace(/^["']|["']$/g, '');
  if (!hfToken) {
    const err = new Error('HF_API_TOKEN is missing on the server.');
    err.statusCode = 500;
    throw err;
  }

  const response = await fetch('https://router.huggingface.co/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${hfToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model,
      messages,
      temperature,
      stream
    })
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const rawMsg = payload.error?.message || payload.error || 'Hugging Face request failed.';
    let msg = rawMsg;
    if (response.status === 401) {
      msg = `Hugging Face rejected HF_API_TOKEN (${rawMsg}). Update HF_API_TOKEN in Vercel and redeploy.`;
    } else if (response.status === 402) {
      msg = `Hugging Face Inference quota exceeded (${rawMsg}). Check your Hugging Face account/billing.`;
    }
    const err = new Error(msg);
    err.statusCode = response.status === 402 ? 502 : response.status;
    throw err;
  }

  if (stream) {
    return response;
  }

  const payload = await response.json().catch(() => ({}));
  return payload.choices?.[0]?.message?.content?.trim() || "I couldn't generate a response.";
}

// In-memory rate limiter (per-user, resets each minute)
const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW_MS = 60000;
const RATE_LIMIT_MAX_REQUESTS = 15;

function checkRateLimit(userId) {
  const now = Date.now();
  const entry = rateLimitMap.get(userId);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitMap.set(userId, { windowStart: now, count: 1 });
    return { allowed: true, remaining: RATE_LIMIT_MAX_REQUESTS - 1 };
  }

  entry.count++;
  if (entry.count > RATE_LIMIT_MAX_REQUESTS) {
    const retryAfter = Math.ceil((entry.windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000);
    return { allowed: false, remaining: 0, retryAfter };
  }

  return { allowed: true, remaining: RATE_LIMIT_MAX_REQUESTS - entry.count };
}

// Periodic cleanup (every 5 minutes)
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitMap) {
    if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS * 2) {
      rateLimitMap.delete(key);
    }
  }
}, 300000);

function setCors(req, res) {
  const origin = req.headers.origin || '';
  const allowed = [/^https:\/\/.*\.workcosmo\.in$/, /^http:\/\/localhost(:\d+)?$/];
  if (allowed.some((regex) => regex.test(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function sendError(res, error) {
  const status = error.statusCode || 500;
  res.status(status).json({ error: error.message || 'Unexpected server error.' });
}

module.exports = {
  admin,
  db,
  getAuthedContext,
  reserveAiCredit,
  completeAiCredit,
  refundAiCredit,
  callHuggingFaceChat,
  companyAiCreditsRemaining,
  isAiModuleEnabled,
  checkRateLimit,
  setCors,
  sendError
};
