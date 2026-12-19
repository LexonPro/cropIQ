/**
 * CropIQ — auth.js (v3 — Real Backend Auth, CSP-clean, Remember Me support)
 *
 * Calls FastAPI /auth/register, /auth/login, and /auth/me endpoints.
 * Stores JWT in sessionStorage by default, or localStorage only if "Remember me" is checked.
 * Password never persists in browser storage.
 */

const API_URL = (typeof window !== 'undefined' && window.CROPIQ_API_URL)
  ? window.CROPIQ_API_URL
  : (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'))
    ? (window.location.port === '10000' ? '' : 'http://127.0.0.1:10000')
    : 'https://smart-crop-advisory-system-2.onrender.com';

const SESSION_KEY  = 'cropiq_token';
const NAME_KEY     = 'cropiq_name';
const EMAIL_KEY    = 'cropiq_email';
const ROLE_KEY     = 'cropiq_role';
const IS_ADMIN_KEY = 'cropiq_is_admin';

// =======================
// 🗝️ TOKEN HELPERS
// =======================
function saveSession(token, name, email, role = 'user', remember = false) {
  clearSession();
  const target = remember ? localStorage : sessionStorage;
  try {
    target.setItem(SESSION_KEY, token);
    target.setItem(NAME_KEY, name || '');
    target.setItem(EMAIL_KEY, email || '');
    target.setItem(ROLE_KEY, role === 'admin' ? 'admin' : 'user');
    target.setItem(IS_ADMIN_KEY, role === 'admin' ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
}

function clearSession() {
  [sessionStorage, localStorage].forEach((store) => {
    try {
      store.removeItem(SESSION_KEY);
      store.removeItem(NAME_KEY);
      store.removeItem(EMAIL_KEY);
      store.removeItem(ROLE_KEY);
      store.removeItem(IS_ADMIN_KEY);
    } catch {
      // ignore
    }
  });
}

function getToken() {
  try {
    const tok = sessionStorage.getItem(SESSION_KEY) || localStorage.getItem(SESSION_KEY) || '';
    return tok === 'bypassed-token' ? '' : tok;
  } catch {
    return '';
  }
}

// =======================
// 🔀 TAB SWITCHER
// =======================
function switchTab(tab) {
  const isLogin    = tab === 'login';
  const slider     = document.getElementById('tabSlider');
  const tabLogin   = document.getElementById('tabLogin');
  const tabReg     = document.getElementById('tabRegister');
  const panelLogin = document.getElementById('panelLogin');
  const panelReg   = document.getElementById('panelRegister');

  tabLogin.classList.toggle('active', isLogin);
  tabReg.classList.toggle('active', !isLogin);
  slider.classList.toggle('slide-right', !isLogin);

  panelLogin.style.display = isLogin ? '' : 'none';
  panelReg.style.display   = isLogin ? 'none' : '';

  hideAuthBanner('loginError');
  hideAuthBanner('registerError');
  hideAuthBanner('registerSuccess');
}

// =======================
// 🔔 BANNER HELPERS
// =======================
function showAuthError(bannerId, msgId, msg) {
  const banner = document.getElementById(bannerId);
  const span   = document.getElementById(msgId);
  if (!banner) return;
  if (span) span.textContent = msg;
  banner.classList.add('show');
}

function hideAuthBanner(id) {
  const el = document.getElementById(id);
  if (el) el.classList.remove('show');
}

function showAuthSuccess(bannerId, msgId, msg) {
  const banner = document.getElementById(bannerId);
  const span   = document.getElementById(msgId);
  if (!banner) return;
  if (span && msg) span.textContent = msg;
  banner.classList.add('show');
}

// =======================
// ⏳ BUTTON LOADING
// =======================
function setBtnLoading(btnId, isLoading) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  btn.disabled = isLoading;
  btn.classList.toggle('loading', isLoading);
}

// =======================
// 👁️ TOGGLE PASSWORD
// =======================
function togglePassword(inputId, btn) {
  const input   = document.getElementById(inputId);
  if (!input || !btn) return;
  const eyeShow = btn.querySelector('.eye-show');
  const eyeHide = btn.querySelector('.eye-hide');
  const hidden  = input.type === 'password';
  input.type = hidden ? 'text' : 'password';
  if (eyeShow) eyeShow.style.display = hidden ? 'none' : '';
  if (eyeHide) eyeHide.style.display = hidden ? '' : 'none';
}

// =======================
// 🔐 PASSWORD STRENGTH (aligned with backend policy)
// =======================
function getUtf8ByteLength(str) {
  return new TextEncoder().encode(str).length;
}

function validatePasswordPolicy(pw) {
  if (!pw) return 'Please enter a password.';
  if (getUtf8ByteLength(pw) > 72) return 'Password must not exceed 72 characters.';
  if (pw.length < 8) return 'Password must be at least 8 characters long.';
  if (pw.length >= 12) return null;
  if (!/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/[0-9]/.test(pw)) {
    return 'Password must contain uppercase, lowercase, and a number (or be 12+ characters).';
  }
  return null;
}

function checkPasswordStrength(pw) {
  const wrap  = document.getElementById('pwStrengthWrap');
  const fill  = document.getElementById('pwStrengthFill');
  const label = document.getElementById('pwStrengthLabel');
  if (!wrap) return;

  if (!pw) { wrap.style.display = 'none'; return; }
  wrap.style.display = 'flex';

  let score = 0;
  if (pw.length >= 8)            score++;
  if (pw.length >= 12)           score++;
  if (/[A-Z]/.test(pw))          score++;
  if (/[0-9]/.test(pw))          score++;
  if (/[^A-Za-z0-9]/.test(pw))   score++;

  const level = score <= 2 ? 'weak' : score <= 3 ? 'medium' : 'strong';
  const text  = { weak: 'Weak', medium: 'Medium', strong: 'Strong' }[level];

  fill.className = `pw-strength-fill ${level}`;
  label.className = `pw-strength-label ${level}`;
  label.textContent = text;
}

// =======================
// 🃏 SHAKE ON BAD LOGIN
// =======================
function shakeCard() {
  const card = document.getElementById('authCard');
  if (!card) return;
  card.style.animation = 'none';
  card.offsetHeight;
  card.style.animation = 'authShake 0.4s ease';
  setTimeout(() => { card.style.animation = ''; }, 450);
}

// =======================
// ✅ VALIDATION HELPERS
// =======================
function isValidEmail(email) {
  return email.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// =======================
// 🚪 HANDLE LOGIN
// =======================
async function handleLogin() {
  hideAuthBanner('loginError');

  const emailEl  = document.getElementById('loginEmail');
  const pwEl     = document.getElementById('loginPassword');
  const remember = Boolean(document.getElementById('rememberMe')?.checked);
  const email    = emailEl.value.trim().toLowerCase();
  const password = pwEl.value;

  if (!email) {
    showAuthError('loginError', 'loginErrorMsg', 'Please enter your email address.');
    return;
  }
  if (!isValidEmail(email)) {
    showAuthError('loginError', 'loginErrorMsg', 'Please enter a valid email address.');
    return;
  }
  if (!password) {
    showAuthError('loginError', 'loginErrorMsg', 'Please enter your password.');
    return;
  }

  setBtnLoading('loginBtn', true);

  try {
    const res = await fetch(`${API_URL}/auth/login`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ email, password })
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      if (res.status === 429) {
        showAuthError('loginError', 'loginErrorMsg',
          data.detail || 'Too many attempts. Please wait and try again.');
      } else {
        showAuthError('loginError', 'loginErrorMsg',
          data.detail || 'Invalid email or password.');
      }
      shakeCard();
      return;
    }

    pwEl.value = '';
    saveSession(data.token, data.name, data.email, data.role || 'user', remember);

    // Only redirect to admin panel if backend explicitly provides a safe relative path
    if (data.is_admin && typeof data.admin_panel_url === 'string' &&
        data.admin_panel_url.startsWith('/') && !data.admin_panel_url.startsWith('//')) {
      window.location.href = `${API_URL}${data.admin_panel_url}`;
      return;
    }

    window.location.href = 'index.html';

  } catch (err) {
    if (err && String(err.message).includes('Failed to fetch')) {
      showAuthError('loginError', 'loginErrorMsg',
        '⏳ Server is waking up, please wait ~30s and try again.');
    } else {
      showAuthError('loginError', 'loginErrorMsg',
        'Connection error. Please try again.');
    }
  } finally {
    setBtnLoading('loginBtn', false);
  }
}

// =======================
// 📝 HANDLE REGISTER
// =======================
async function handleRegister() {
  hideAuthBanner('registerError');
  hideAuthBanner('registerSuccess');

  const nameEl   = document.getElementById('regName');
  const emailEl  = document.getElementById('regEmail');
  const pwEl     = document.getElementById('regPassword');
  const confEl   = document.getElementById('regConfirm');

  const name     = nameEl.value.trim();
  const email    = emailEl.value.trim().toLowerCase();
  const password = pwEl.value;
  const confirm  = confEl.value;

  if (!name || name.length < 2 || name.length > 80 || /[<>`]/.test(name)) {
    showAuthError('registerError', 'registerErrorMsg',
      'Please enter a valid full name (2–80 characters).');
    return;
  }
  if (!email || !isValidEmail(email)) {
    showAuthError('registerError', 'registerErrorMsg',
      'Please enter a valid email address.');
    return;
  }
  const pwErr = validatePasswordPolicy(password);
  if (pwErr) {
    showAuthError('registerError', 'registerErrorMsg', pwErr);
    return;
  }
  if (password !== confirm) {
    showAuthError('registerError', 'registerErrorMsg',
      'Passwords do not match.');
    return;
  }

  setBtnLoading('registerBtn', true);

  try {
    const res = await fetch(`${API_URL}/auth/register`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ name, email, password })
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      showAuthError('registerError', 'registerErrorMsg',
        data.detail || 'Registration failed. Please try again.');
      return;
    }

    pwEl.value = '';
    confEl.value = '';
    saveSession(data.token, data.name, data.email, 'user', false);

    const firstName = String(data.name || 'Farmer').split(' ')[0];
    showAuthSuccess('registerSuccess', 'registerSuccessMsg',
      `Welcome, ${firstName}! Signing you in...`);

    await sleep(1000);
    window.location.href = 'index.html';

  } catch (err) {
    if (err && String(err.message).includes('Failed to fetch')) {
      showAuthError('registerError', 'registerErrorMsg',
        '⏳ Server is waking up, please wait ~30s and try again.');
    } else {
      showAuthError('registerError', 'registerErrorMsg',
        'Connection error. Please try again.');
    }
  } finally {
    setBtnLoading('registerBtn', false);
  }
}

// =======================
// 🔓 FORGOT PASSWORD MODAL (truthful status — no fake email confirmation)
// =======================
function showForgotModal() {
  document.getElementById('forgotModal').classList.add('open');
  setTimeout(() => document.getElementById('forgotEmail')?.focus(), 100);
}

function closeForgotModal() {
  document.getElementById('forgotModal').classList.remove('open');
  hideAuthBanner('forgotError');
  hideAuthBanner('forgotSuccess');
  const inp = document.getElementById('forgotEmail');
  if (inp) inp.value = '';
}

function closeForgotOnOverlay(e) {
  if (e.target === document.getElementById('forgotModal')) closeForgotModal();
}

function handleForgot() {
  hideAuthBanner('forgotError');
  hideAuthBanner('forgotSuccess');

  const email = document.getElementById('forgotEmail').value.trim().toLowerCase();
  if (!email || !isValidEmail(email)) {
    showAuthError('forgotError', 'forgotErrorMsg',
      'Please enter a valid email address.');
    return;
  }

  showAuthError(
    'forgotError',
    'forgotErrorMsg',
    'Self-service email reset is not configured yet. Please contact support@cropiq.com.'
  );
}

// =======================
// 🚀 INIT & EVENT BINDINGS (CSP-safe — no inline handlers)
// =======================
document.addEventListener('DOMContentLoaded', async () => {
  // Bind tab buttons
  document.getElementById('tabLogin')?.addEventListener('click', () => switchTab('login'));
  document.getElementById('tabRegister')?.addEventListener('click', () => switchTab('register'));
  document.getElementById('switchToRegisterBtn')?.addEventListener('click', () => switchTab('register'));
  document.getElementById('switchToLoginBtn')?.addEventListener('click', () => switchTab('login'));

  // Login bindings
  document.getElementById('loginBtn')?.addEventListener('click', handleLogin);
  document.getElementById('loginEmail')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); handleLogin(); }
  });
  document.getElementById('loginPassword')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); handleLogin(); }
  });
  document.getElementById('toggleLoginPw')?.addEventListener('click', function () {
    togglePassword('loginPassword', this);
  });

  // Register bindings
  document.getElementById('registerBtn')?.addEventListener('click', handleRegister);
  document.getElementById('regPassword')?.addEventListener('input', (e) => {
    checkPasswordStrength(e.target.value);
  });
  ['regName', 'regEmail', 'regPassword', 'regConfirm'].forEach((id) => {
    document.getElementById(id)?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); handleRegister(); }
    });
  });
  document.getElementById('toggleRegPw')?.addEventListener('click', function () {
    togglePassword('regPassword', this);
  });

  // Forgot modal bindings
  document.getElementById('forgotLinkBtn')?.addEventListener('click', showForgotModal);
  document.getElementById('closeForgotBtn')?.addEventListener('click', closeForgotModal);
  document.getElementById('forgotModal')?.addEventListener('click', closeForgotOnOverlay);
  document.getElementById('forgotBtn')?.addEventListener('click', handleForgot);
  document.getElementById('forgotEmail')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); handleForgot(); }
  });

  // Verify existing token with backend before skipping login screen
  const existing = getToken();
  if (existing) {
    try {
      const res = await fetch(`${API_URL}/auth/me`, {
        headers: { Authorization: `Bearer ${existing}` }
      });
      if (res.ok) {
        window.location.href = 'index.html';
        return;
      }
      clearSession();
    } catch {
      // Backend offline/waking — keep user on login page rather than blind redirect
    }
  }
});

// Pre-emptive backend wake-up ping
(function wakeBackend() {
  fetch(`${API_URL}/health`).catch(() => {});
})();
