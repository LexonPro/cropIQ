/**
 * CropIQ — auth-gate.js (v3 — Real JWT session management, XSS-safe)
 *
 * Manages CropIQ user sessions across sessionStorage (default) and
 * localStorage (only when "Remember me" is enabled at login).
 * Validates stored tokens against the backend /auth/me endpoint.
 */

const CROPIQ_API_URL = (typeof window !== 'undefined' && window.CROPIQ_API_URL)
  ? window.CROPIQ_API_URL
  : (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'))
    ? (window.location.port === '10000' ? '' : 'http://127.0.0.1:10000')
    : 'https://smart-crop-advisory-system-2.onrender.com';

const SESSION_KEY  = 'cropiq_token';
const NAME_KEY     = 'cropiq_name';
const EMAIL_KEY    = 'cropiq_email';
const ROLE_KEY     = 'cropiq_role';
const IS_ADMIN_KEY = 'cropiq_is_admin';

function _getStorageValue(key) {
  try {
    return sessionStorage.getItem(key) || localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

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
    // Storage unavailable (private mode restrictions)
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

// =======================
// 🔍 GETTERS
// =======================
function getToken() {
  const tok = _getStorageValue(SESSION_KEY);
  if (!tok || tok === 'bypassed-token') return '';
  return tok;
}
function getName()    { return _getStorageValue(NAME_KEY); }
function getEmail()   { return _getStorageValue(EMAIL_KEY); }
function getRole()    { return _getStorageValue(ROLE_KEY) || 'user'; }
function isLoggedIn() { return Boolean(getToken()); }

// =======================
// 🚪 LOGOUT (revokes JWT on server)
// =======================
async function handleLogout() {
  const token = getToken();
  if (token) {
    try {
      await fetch(`${CROPIQ_API_URL}/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      });
    } catch {
      // Still clear local session even if server is unreachable
    }
  }
  clearSession();
  window.location.href = 'login.html';
}

// =======================
// 🔑 NAVBAR AUTH UI (XSS-safe DOM creation)
// =======================
function showSignInBtnInNavbar() {
  const navLinks = document.querySelector('.nav-links');
  if (navLinks) {
    const cta = navLinks.querySelector('.nav-cta');
    if (cta) {
      cta.textContent = 'Sign In';
      cta.href = 'login.html';
      cta.removeAttribute('target');
      cta.removeAttribute('rel');
    }
  }

  const mobileMenu = document.getElementById('mobileMenu');
  if (mobileMenu) {
    const gh = mobileMenu.querySelector('a[target="_blank"]');
    if (gh) {
      gh.textContent = 'Sign In';
      gh.href = 'login.html';
      gh.removeAttribute('target');
      gh.removeAttribute('rel');
    }
  }
}

function showUserInNavbar() {
  const name = getName() || getEmail() || 'Farmer';
  const navLinks = document.querySelector('.nav-links');
  if (!navLinks) return;

  // Avoid duplicate pills
  if (navLinks.querySelector('.nav-user-pill')) return;

  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  const initials = parts.map((w) => w[0]).join('').substring(0, 2).toUpperCase() || 'U';
  const firstName = parts[0] || 'User';

  const cta = navLinks.querySelector('.nav-cta');
  if (cta) cta.remove();

  // Safe DOM construction (prevents XSS via malicious display names)
  const pill = document.createElement('div');
  pill.className = 'nav-user-pill';

  const avatar = document.createElement('div');
  avatar.className = 'nav-user-avatar';
  avatar.textContent = initials;

  const label = document.createElement('span');
  label.textContent = firstName;

  pill.appendChild(avatar);
  pill.appendChild(label);

  const logoutBtn = document.createElement('button');
  logoutBtn.type = 'button';
  logoutBtn.className = 'nav-logout-btn';
  logoutBtn.textContent = 'Logout';
  logoutBtn.addEventListener('click', handleLogout);

  navLinks.appendChild(pill);
  navLinks.appendChild(logoutBtn);

  updateMobileMenu(firstName);
}

function updateMobileMenu(firstName) {
  const mobileMenu = document.getElementById('mobileMenu');
  if (!mobileMenu || mobileMenu.querySelector('.mobile-auth-entry')) return;

  const gh = mobileMenu.querySelector('a[target="_blank"]');
  if (gh) gh.remove();

  const userEntry = document.createElement('div');
  userEntry.className = 'mobile-auth-entry';
  userEntry.style.cssText =
    'font-size:.82rem;font-weight:700;color:var(--green-700);' +
    'padding:10px 0;border-bottom:1px solid var(--gray-100);';
  userEntry.textContent = `Signed in as ${firstName}`;
  mobileMenu.appendChild(userEntry);

  const logoutLink = document.createElement('button');
  logoutLink.type = 'button';
  logoutLink.textContent = 'Logout';
  logoutLink.style.cssText =
    'background:none;border:none;text-align:left;width:100%;' +
    'font-family:var(--font-body);font-size:.95rem;font-weight:600;' +
    'color:#b91c1c;padding:10px 0;cursor:pointer;';
  logoutLink.addEventListener('click', handleLogout);
  mobileMenu.appendChild(logoutLink);
}

// =======================
// 🔒 AUTH VALIDATION ON LOAD
// =======================
document.addEventListener('DOMContentLoaded', async function () {
  const token = getToken();
  if (!token) {
    clearSession();
    showSignInBtnInNavbar();
    return;
  }

  try {
    const res = await fetch(`${CROPIQ_API_URL}/auth/me`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        clearSession();
        showSignInBtnInNavbar();
        return;
      }
      // Transient backend error: keep UI usable until next protected call
      showUserInNavbar();
      return;
    }

    const user = await res.json();
    const remembered = Boolean((() => {
      try { return localStorage.getItem(SESSION_KEY); } catch { return false; }
    })());
    saveSession(token, user.name, user.email, user.role || 'user', remembered);
    showUserInNavbar();
  } catch {
    // Offline / cold start — do not silently discard a real token
    showUserInNavbar();
  }
});

// =======================
// ⏳ PRE-EMPTIVE WAKE UP PING
// =======================
(function wakeBackend() {
  fetch(`${CROPIQ_API_URL}/health`).catch(() => {});
})();
