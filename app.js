(() => {
  'use strict';

  /* The data file sits next to this script on GitHub Pages. publish-github.mjs rebuilds it after
     every work session and seals the private sections into privateVault before committing,
     because the repository is public. */
  const DATA_URL = './worklog.json';

  /* Access log endpoint: a Google Apps Script web app in front of a Sheet in TASHA's Drive,
     deliberately not anything on noah@dragonauto.net's GCP project, where the dashboard's data
     used to be served and where he could read or delete the record of his own visits.

     Writes are unauthenticated because his browser has to be able to post a row without
     holding a credential worth stealing. Reading needs `auditKey`, which travels only inside
     the encrypted privateVault, so knowing this URL tells him nothing.

     The dashboard only writes here; Tasha reads the rows in the Sheet itself. Empty string
     means "not connected": every beacon becomes a no-op. Paste the /exec URL from
     Deploy -> New deployment -> Web app. */
  const AUDIT_URL = 'https://script.google.com/macros/s/AKfycbxSKl6dpE5Oxv1Fe-iE-TsJz4ch1RtAPhqjIrZaHqMDiTNxv9f4g41g2rUw5Kxz_-Ff/exec';
  const CACHE_KEY = 'wvd-lastgood-v1';
  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
  const icons = {
    shipped: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6 9 17l-5-5"/></svg>',
    fixed: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m14.7 6.3 3-3a5 5 0 0 1-6.4 6.4l-6.6 6.6a2.1 2.1 0 0 0 3 3l6.6-6.6a5 5 0 0 0 6.4-6.4l-3 3-3-3Z"/></svg>',
    note: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3h8l4 4v13a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"/><path d="M9 12h6M9 16h6M9 8h3"/></svg>',
    info: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/></svg>'
  };

  function lsGet(key) { try { return window.localStorage.getItem(key); } catch (error) { return null; } }
  function lsSet(key, value) { try { window.localStorage.setItem(key, value); } catch (error) { /* Private mode can block storage. */ } }
  function fmtDate(value) {
    if (!value) return '';
    const date = new Date(value.length === 10 ? value + 'T12:00:00' : value);
    if (isNaN(date)) return esc(value);
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  function fmtWeekday(value) {
    if (!value) return '';
    const date = new Date(value.length === 10 ? value + 'T12:00:00' : value);
    if (isNaN(date)) return '';
    return date.toLocaleDateString('en-US', { weekday: 'short' });
  }
  function fmtDateTime(value) {
    const date = new Date(value);
    if (isNaN(date)) return esc(value);
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ', ' + date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
  function daysSince(value) {
    if (!value) return null;
    const date = new Date(value.length === 10 ? value + 'T12:00:00' : value);
    if (isNaN(date)) return null;
    const day = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
    return Math.max(0, Math.round((day(new Date()) - day(date)) / 86400000));
  }
  function agoLabel(value) {
    const days = daysSince(value);
    if (days === null) return '';
    if (days === 0) return 'today';
    if (days === 1) return '1 day ago';
    return days + ' days ago';
  }
  function toast(message, kind) {
    const element = document.createElement('div');
    element.className = 'wvd-toast' + (kind ? ' wvd-' + kind : '');
    element.textContent = message;
    $('wvdToastWrap').appendChild(element);
    setTimeout(() => element.remove(), 5000);
  }
  /* A waiting card's `commands` is meant to be [{label, code}], but a hand-written entry can
     arrive as a bare command string or a list of strings. The old renderer took the strict
     Array.isArray path and dropped anything else to [], so on 2026-07-29 a card whose step read
     "run the block below" showed no block at all — the one failure mode a paste-block handoff
     cannot survive. Normalise instead of discarding; a wrong shape now renders, it never vanishes. */
  function normaliseCommands(value) {
    if (!value) return [];
    const list = Array.isArray(value) ? value : [value];
    return list.map((entry) => {
      if (typeof entry === 'string') return { label: 'Copy and paste', code: entry };
      if (entry && typeof entry === 'object') return { label: entry.label || 'Copy and paste', code: String(entry.code || '') };
      return null;
    }).filter((entry) => entry && entry.code);
  }

  let data = null;
  let projectFilter = 'all';
  /* The page every visit opens on, and where a sign-out lands. */
  const HOME_PAGE = 'latest';
  let currentPage = HOME_PAGE;
  let sessionsPage = 1;
  let nlogDayMode = 'default';
  const SESSIONS_PER_PAGE = 10;
  const commandRegistry = [];
  /* ==================== SIGN-IN + PRIVATE VAULT ====================
     Growth Path and Noah's Log never travel as plaintext. They ride inside `privateVault`,
     AES-256-GCM ciphertext whose key is derived from Tasha's passphrase, because the file
     serving this data lives in a public GitHub repository (before 2026-09-27 it was a Cloud
     Function on noah@dragonauto.net's GCP project). Hiding the pages in the UI alone would
     leave the content readable in the raw file.

     Noah's password guards no secret (his view has nothing private in it), so a SHA-256
     compare is enough. Set permanently by Tasha on 2026-07-26. To rotate it, replace the
     constant below with the output of:
       node -e "console.log(require('crypto').createHash('sha256').update('NEWPASS').digest('hex'))" */
  const NOAH_PASS_HASH = 'b9851f7d66b13dfed3662eb555c2afe78c99131bcf2932be7e7d9dfd7cce9932';

  const ROLE_SESSION = 'wvd-role';
  const VAULT_KEY_SESSION = 'wvd-vault-key';
  const VAULT_SALT_SESSION = 'wvd-vault-salt';
  const PRIVATE_FIELDS = ['growthPath', 'noahLog', 'auditKey'];
  const TASHA_ONLY_PAGES = { noahlog: true };

  let role = null;          // 'noah' | 'tasha' | null before sign-in
  let vaultRawKey = null;   // Uint8Array, only ever set for Tasha
  let privateData = null;   // decrypted { growthPath, noahLog }
  let pendingRole = null;   // which tile is selected on the sign-in screen
  let createMode = false;   // first-time (or start-fresh) passphrase creation
  let vaultSalt = null;     // b64 salt matching vaultRawKey

  let dataReadyResolve = null;
  const dataReady = new Promise((resolve) => { dataReadyResolve = resolve; });

/* VAULT-CRYPTO-BEGIN
   Mirrored from scripts/lib/vault-crypto.mjs. Both copies must agree or Tasha's passphrase
   stops opening her own data. scripts/verify-vault-roundtrip.mjs extracts this exact block
   and round-trips it against the Node library to prove they still match. */
  function bytesToB64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
    }
    return btoa(binary);
  }
  function b64ToBytes(text) {
    const binary = atob(String(text));
    const out = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
    return out;
  }
  function normalizePassphrase(passphrase) {
    return String(passphrase == null ? '' : passphrase).normalize('NFKC').trim();
  }
  async function vaultDeriveRawKey(passphrase, saltBytes, iterations) {
    const encoded = new TextEncoder().encode(normalizePassphrase(passphrase));
    const base = await crypto.subtle.importKey('raw', encoded, 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: saltBytes, iterations: iterations, hash: 'SHA-256' }, base, 256);
    return new Uint8Array(bits);
  }
  async function vaultImportKey(rawKeyBytes) {
    return crypto.subtle.importKey('raw', rawKeyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }
  async function vaultDecrypt(rawKeyBytes, vault) {
    if (!vault || typeof vault !== 'object') throw new Error('no vault');
    if (vault.v !== 1) throw new Error('unsupported vault version');
    const key = await vaultImportKey(rawKeyBytes);
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(vault.iv) }, key, b64ToBytes(vault.data));
    return JSON.parse(new TextDecoder().decode(plaintext));
  }
  async function vaultDecryptWithPassphrase(passphrase, vault) {
    const rawKey = await vaultDeriveRawKey(passphrase, b64ToBytes(vault.salt), vault.iter || 600000);
    return vaultDecrypt(rawKey, vault);
  }
  async function vaultEncrypt(rawKeyBytes, saltB64, iterations, plainObject) {
    const key = await vaultImportKey(rawKeyBytes);
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const plaintext = new TextEncoder().encode(JSON.stringify(plainObject));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, plaintext);
    return { v: 1, kdf: 'PBKDF2-SHA256', iter: iterations, salt: saltB64, iv: bytesToB64(iv), data: bytesToB64(new Uint8Array(ciphertext)) };
  }
/* VAULT-CRYPTO-END */

  function sessionGet(key) {
    try { return window.sessionStorage.getItem(key); } catch (error) { return null; }
  }
  function sessionSet(key, value) {
    try { window.sessionStorage.setItem(key, value); } catch (error) { /* Private mode can block storage. */ }
  }
  function sessionDrop(key) {
    try { window.sessionStorage.removeItem(key); } catch (error) { /* Private mode can block storage. */ }
  }
  function isTasha() { return role === 'tasha'; }

  // Any browser that opened this dashboard before the sections were encrypted still holds a
  // plaintext copy in localStorage. Drop it on sight so old data cannot outlive the change.
  function purgeLegacyPlaintextCache() {
    const cached = lsGet(CACHE_KEY);
    if (!cached) return;
    try {
      const parsed = JSON.parse(cached);
      if (PRIVATE_FIELDS.some((field) => parsed && parsed[field] !== undefined)) {
        try { window.localStorage.removeItem(CACHE_KEY); } catch (error) { /* nothing else to do */ }
      }
    } catch (error) { /* an unparseable cache gets replaced by the next load anyway */ }
  }

  // Called after every fetch: the vault may have been republished since sign-in, so Noah's
  // Log stays current for Tasha without her retyping anything.
  async function refreshPrivateData() {
    if (!isTasha() || !vaultRawKey || !data || !data.privateVault) return;
    try {
      privateData = await vaultDecrypt(vaultRawKey, data.privateVault);
    } catch (error) {
      privateData = null;
      toast('Your private sections could not be opened. The passphrase may have changed since they were published.', 'err');
    }
  }

  // Single place that decides whether `data` carries the private sections. Deleting first
  // means a stale section can never survive a sign-out or a role switch.
  function mergePrivateIntoData() {
    if (!data) return;
    PRIVATE_FIELDS.forEach((field) => { delete data[field]; });
    if (!isTasha() || !privateData) return;
    PRIVATE_FIELDS.forEach((field) => {
      if (privateData[field] !== undefined) data[field] = privateData[field];
    });
  }

  function applyRoleVisibility() {
    const tasha = isTasha();
    document.querySelectorAll('[data-wvd-tasha-only]').forEach((element) => {
      element.style.display = tasha ? '' : 'none';
    });

    const chip = $('wvdUserChip');
    if (chip) {
      const nameEl = $('wvdUserName');
      const roleEl = $('wvdUserRole');
      const avatarEl = $('wvdUserAvatar');
      if (nameEl) nameEl.textContent = tasha ? 'Tasha' : 'Noah';
      // Noah's chip carries his name only: Tasha cut the role line under it, same call she
      // made on the sign-in tiles. Hidden as well as blanked so the chip keeps its vertical
      // centre instead of leaving an empty 12.5px row.
      if (roleEl) {
        roleEl.textContent = tasha ? 'Operations' : '';
        roleEl.style.display = tasha ? '' : 'none';
      }
      if (avatarEl) avatarEl.textContent = tasha ? 'TN' : 'NS';
      chip.setAttribute('aria-label', 'Signed in as ' + (tasha ? 'Tasha' : 'Noah'));
    }

    const signOutBtn = $('wvdSignOut');
    if (signOutBtn) signOutBtn.hidden = !role;

    if (!tasha && TASHA_ONLY_PAGES[currentPage]) goToPage(HOME_PAGE);
  }

  function showLoginOverlay() {
    const overlay = $('wvdLoginOverlay');
    if (!overlay) return;
    pendingRole = null;
    createMode = false;
    const resetLink = $('wvdLoginReset');
    if (resetLink) resetLink.hidden = true;
    const copyEl = document.querySelector('.wvd-login-copy');
    if (copyEl) copyEl.textContent = 'Pick your name, then enter your password.';
    ['wvdLoginAsNoah', 'wvdLoginAsTasha'].forEach((id) => {
      const button = $(id);
      if (button) button.setAttribute('aria-pressed', 'false');
    });
    const passInput = $('wvdLoginPass');
    if (passInput) { passInput.value = ''; passInput.disabled = true; passInput.placeholder = 'Pick a name first'; }
    const submit = $('wvdLoginSubmit');
    if (submit) { submit.disabled = true; submit.textContent = 'Sign in'; }
    const errorEl = $('wvdLoginError');
    if (errorEl) errorEl.textContent = '';
    overlay.hidden = false;
    setLock(true);
  }

  function hideLoginOverlay() {
    const overlay = $('wvdLoginOverlay');
    if (overlay) overlay.hidden = true;
    setLock(false);
  }

  // First time in (no vault published yet, or after "start fresh"), picking Tasha becomes
  // creating the passphrase rather than entering one. Everything else stays one field.
  function enterCreateMode(isRestart) {
    createMode = true;
    const copyEl = document.querySelector('.wvd-login-copy');
    if (copyEl) {
      copyEl.textContent = isRestart
        ? 'This replaces your passphrase in this browser only. Noah’s Log stays empty until the vault is sealed again with it (npm run vault:setup on your Mac).'
        : 'First time set-up: create your passphrase. It becomes the key to your private pages, so make it long. Four unrelated words work well.';
    }
    const submit = $('wvdLoginSubmit');
    if (submit) submit.textContent = 'Create and sign in';
    const resetLink = $('wvdLoginReset');
    if (resetLink) resetLink.hidden = true;
    const passInput = $('wvdLoginPass');
    if (passInput) { passInput.placeholder = 'New passphrase'; passInput.focus(); }
  }

  function setLoginRole(next) {
    pendingRole = next;
    createMode = false;
    const noahBtn = $('wvdLoginAsNoah');
    const tashaBtn = $('wvdLoginAsTasha');
    if (noahBtn) noahBtn.setAttribute('aria-pressed', String(next === 'noah'));
    if (tashaBtn) tashaBtn.setAttribute('aria-pressed', String(next === 'tasha'));
    const errorEl = $('wvdLoginError');
    if (errorEl) errorEl.textContent = '';
    const copyEl = document.querySelector('.wvd-login-copy');
    if (copyEl) copyEl.textContent = 'Pick your name, then enter your password.';
    const submit = $('wvdLoginSubmit');
    if (submit) { submit.disabled = false; submit.textContent = 'Sign in'; }
    const resetLink = $('wvdLoginReset');
    if (resetLink) resetLink.hidden = !(next === 'tasha' && data && data.privateVault);
    const passInput = $('wvdLoginPass');
    if (passInput) {
      passInput.disabled = false;
      passInput.value = '';
      passInput.placeholder = next === 'tasha' ? 'Your passphrase' : 'Password';
      passInput.focus();
    }
    if (next === 'tasha' && data && !data.privateVault) enterCreateMode(false);
  }

  async function finishLogin(nextRole, rawKey, decrypted) {
    role = nextRole;
    vaultRawKey = rawKey;
    privateData = decrypted;
    sessionSet(ROLE_SESSION, nextRole);
    if (rawKey) sessionSet(VAULT_KEY_SESSION, bytesToB64(rawKey));
    else sessionDrop(VAULT_KEY_SESSION);
    if (vaultSalt) sessionSet(VAULT_SALT_SESSION, vaultSalt);
    else sessionDrop(VAULT_SALT_SESSION);
    const passInput = $('wvdLoginPass');
    if (passInput) passInput.value = '';
    hideLoginOverlay();
    applyRoleVisibility();
    mergePrivateIntoData();
    logAccess('signin');
    if (data) render();
  }

  async function handleLoginSubmit() {
    const errorEl = $('wvdLoginError');
    const submit = $('wvdLoginSubmit');
    const passInput = $('wvdLoginPass');
    if (!errorEl || !submit || !passInput) return;
    errorEl.textContent = '';
    if (!pendingRole) { errorEl.textContent = 'Pick Noah or Tasha first.'; return; }
    const entered = passInput.value;
    if (!entered) { errorEl.textContent = 'Enter your password.'; return; }

    submit.disabled = true;
    try {
      if (pendingRole === 'noah') {
        if (!NOAH_PASS_HASH) {
          errorEl.textContent = 'This sign-in is not finished being set up yet. Ask Tasha to run the setup step.';
          return;
        }
        submit.textContent = 'Checking';
        const hash = await sha256Hex(normalizePassphrase(entered));
        if (hash !== NOAH_PASS_HASH) {
          logAccess('wrong-password', { role: 'noah' });
          errorEl.textContent = 'That password does not match. Try again.';
          return;
        }
        await finishLogin('noah', null, null);
        return;
      }

      // Tasha's passphrase IS the decryption key, so a correct password and a successful
      // decrypt are the same event. That needs the payload, which may still be in flight.
      submit.textContent = 'Unlocking';
      if (!data) {
        errorEl.textContent = 'Connecting to the work record, one moment.';
        await Promise.race([dataReady, new Promise((resolve) => setTimeout(resolve, 15000))]);
        errorEl.textContent = '';
      }
      if (!data) {
        errorEl.textContent = 'Could not reach the work record. Check the connection and try again.';
        return;
      }
      if (!data.privateVault && !createMode) { enterCreateMode(false); return; }

      if (createMode) {
        // Creating, not unlocking: mint a fresh salt + key in memory. Nothing is stored
        // anywhere; a vault sealed under it goes live once vault:setup stores the matching key on her Mac.
        const normalized = normalizePassphrase(entered);
        if (normalized.length < 6) {
          errorEl.textContent = 'Use at least 6 characters.';
          return;
        }
        submit.textContent = 'Creating';
        await new Promise((resolve) => setTimeout(resolve, 20));
        const saltBytes = new Uint8Array(16);
        crypto.getRandomValues(saltBytes);
        const rawKey = await vaultDeriveRawKey(normalized, saltBytes, 600000);
        vaultSalt = bytesToB64(saltBytes);
        await finishLogin('tasha', rawKey, null);
        return;
      }

      // Let the "Unlocking" label paint before the key derivation blocks the main thread.
      await new Promise((resolve) => setTimeout(resolve, 20));
      let rawKey = null;
      let decrypted = null;
      try {
        rawKey = await vaultDeriveRawKey(entered, b64ToBytes(data.privateVault.salt), data.privateVault.iter || 600000);
        decrypted = await vaultDecrypt(rawKey, data.privateVault);
      } catch (error) {
        logAccess('wrong-password', { role: 'tasha' });
        errorEl.textContent = 'That passphrase did not open your private sections. Check it and try again.';
        return;
      }
      vaultSalt = data.privateVault.salt;
      await finishLogin('tasha', rawKey, decrypted);
    } finally {
      if (!createMode) submit.textContent = 'Sign in';
      submit.disabled = false;
    }
  }

  function signOut() {
    logAccess('signout');
    role = null;
    vaultRawKey = null;
    privateData = null;
    vaultSalt = null;
    sessionDrop(ROLE_SESSION);
    sessionDrop(VAULT_KEY_SESSION);
    sessionDrop(VAULT_SALT_SESSION);
    mergePrivateIntoData();
    const noahLogTarget = $('wvdNoahLogBody');
    if (noahLogTarget) noahLogTarget.innerHTML = '';
    /* The visit identity has to end with the visit. Left in place, the next sign-in in this tab
       reused the same session id, so the log folded two people into one visit and kept the
       FIRST one's role: Tasha signs out, Noah signs in, and the log calls his visit hers. The
       page-seen map has to go too, or his page opens are silently dropped as already-logged. */
    auditSessionId = '';
    sessionDrop(AUDIT_SESSION_KEY);
    Object.keys(auditPagesSeen).forEach((key) => { delete auditPagesSeen[key]; });
    // Reset to the home page directly: showPage() would early-return when already there.
    currentPage = HOME_PAGE;
    Object.keys(PAGE_IDS).forEach((key) => {
      const page = $(PAGE_IDS[key]);
      if (page) page.hidden = key !== HOME_PAGE;
    });
    markNavActive(HOME_PAGE);
    applyRoleVisibility();
    showLoginOverlay();
  }

  // Synchronous on purpose: the role must be known before load() decides whether to decrypt.
  function initAuth() {
    const storedRole = sessionGet(ROLE_SESSION);
    if (storedRole === 'noah') {
      role = 'noah';
      applyRoleVisibility();
      hideLoginOverlay();
      logAccess('resume');
      return;
    }
    if (storedRole === 'tasha') {
      const storedKey = sessionGet(VAULT_KEY_SESSION);
      if (storedKey) {
        try {
          vaultRawKey = b64ToBytes(storedKey);
          vaultSalt = sessionGet(VAULT_SALT_SESSION);
          role = 'tasha';
          applyRoleVisibility();
          hideLoginOverlay();
          logAccess('resume');
          return;
        } catch (error) { /* a corrupt stored key just means signing in again */ }
      }
    }
    applyRoleVisibility();
    showLoginOverlay();
  }

  const PAGE_IDS = {
    latest: 'wvdLatestPage',
    waiting: 'wvdWaitingPage',
    systems: 'wvdSystemsPage',
    sessions: 'wvdSessionsPage',
    noahlog: 'wvdNoahLogPage'
  };

  function showPage(name) {
    if (!(name in PAGE_IDS) || name === currentPage) return;
    // Hard stop: a private page must never open for Noah, whatever calls this.
    if (TASHA_ONLY_PAGES[name] && !isTasha()) return;
    currentPage = name;
    if (!auditPagesSeen[name]) {
      auditPagesSeen[name] = true;
      logAccess('page', { page: name });
    }
    Object.keys(PAGE_IDS).forEach((key) => {
      const page = $(PAGE_IDS[key]);
      if (page) page.hidden = key !== name;
    });
    window.scrollTo(0, 0);
    const contentEl = $('wvdContent');
    if (contentEl) contentEl.scrollTop = 0;
  }

  function copyCommand(button) {
    const code = commandRegistry[Number(button.getAttribute('data-wvd-copy'))];
    if (code == null) return;
    const done = () => {
      button.classList.add('wvd-copied');
      button.textContent = 'Copied';
      setTimeout(() => { button.classList.remove('wvd-copied'); button.textContent = 'Copy'; }, 2000);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code).then(done).catch(() => fallbackCopy(code, done));
    } else {
      fallbackCopy(code, done);
    }
  }
  function fallbackCopy(text, done) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'absolute';
    area.style.left = '-9999px';
    document.getElementById('wvd-root').appendChild(area);
    area.select();
    try { document.execCommand('copy'); done(); } catch (error) { toast('Copy failed. Select the text manually.', 'err'); }
    area.remove();
  }

  function latestGroup(className, label, items) {
    const list = items && items.length ? '<ul>' + items.map((item) => '<li>' + esc(item) + '</li>').join('') + '</ul>' : '<p class="wvd-none">Nothing logged in this category.</p>';
    return '<div class="wvd-latest-group ' + className + '"><div class="wvd-group-label">' + label + '</div>' + list + '</div>';
  }
  function sessionCount(session) {
    return (session.shipped || []).length + (session.fixed || []).length;
  }
  function groupSessionsByDate(sessionList) {
    const groups = [];
    const byDate = new Map();
    sessionList.forEach((session) => {
      const key = String(session.date);
      if (!byDate.has(key)) {
        const group = { date: key, sessions: [] };
        byDate.set(key, group);
        groups.push(group);
      }
      byDate.get(key).sessions.push(session);
    });
    return groups;
  }
  function outcomeCards(className, iconSvg, items) {
    if (!items || !items.length) return '';
    return items.map((item) => '<div class="wvd-outcome-card ' + className + '"><span class="wvd-outcome-icon">' + iconSvg + '</span><p class="wvd-outcome-text">' + esc(item) + '</p></div>').join('');
  }
  function noteText(session) { return [].concat(session.notes || []).filter(Boolean).join(' '); }
  function dayEntryHtml(session) {
    const shippedItems = session.shipped || [];
    const fixedItems = session.fixed || [];
    const progressItems = session.inProgress || [];
    const hasNotes = Boolean(noteText(session));
    const completedCount = shippedItems.length + fixedItems.length;

    const chips = [];
    if (shippedItems.length) chips.push('<span class="wvd-breakdown-chip"><span class="wvd-chip-dot wvd-shipped-dot"></span>' + shippedItems.length + ' shipped</span>');
    if (fixedItems.length) chips.push('<span class="wvd-breakdown-chip"><span class="wvd-chip-dot wvd-fixed-dot"></span>' + fixedItems.length + ' fixed</span>');
    if (progressItems.length) chips.push('<span class="wvd-breakdown-chip"><span class="wvd-chip-dot wvd-progress-dot"></span>' + progressItems.length + ' in progress</span>');
    if (hasNotes) chips.push('<span class="wvd-breakdown-chip wvd-context-chip">' + icons.note + 'Context</span>');

    let completedLabel = '';
    if (shippedItems.length && fixedItems.length) completedLabel = 'Shipped &amp; fixed (' + completedCount + ')';
    else if (fixedItems.length) completedLabel = 'Fixed (' + fixedItems.length + ')';
    else if (shippedItems.length) completedLabel = 'Shipped (' + shippedItems.length + ')';

    const rightHeaderLabel = progressItems.length ? 'In progress (' + progressItems.length + ')' : (hasNotes ? 'Context' : '');
    const leftHtml = outcomeCards('wvd-shipped', icons.shipped, shippedItems) + outcomeCards('wvd-fixed', icons.fixed, fixedItems);
    const rightHtml = outcomeCards('wvd-progress', '<span class="wvd-outcome-dot"></span>', progressItems) +
      (hasNotes ? '<div class="wvd-context-card"><div class="wvd-context-label">' + icons.note + 'Context</div><p class="wvd-context-text">' + esc(noteText(session)) + '</p></div>' : '');

    const hasLeft = Boolean(completedLabel);
    const hasRight = Boolean(rightHeaderLabel);
    const soloColumn = (hasLeft && !hasRight) || (hasRight && !hasLeft) ? ' wvd-breakdown-col-full' : '';

    return '<article class="wvd-day-entry"><h4 class="wvd-day-entry-title">' + esc(session.title) + '</h4>' +
      (chips.length ? '<div class="wvd-breakdown-head"><span class="wvd-breakdown-label">Session breakdown</span><div class="wvd-breakdown-chips">' + chips.join('') + '</div></div>' : '') +
      (hasLeft || hasRight
        ? '<div class="wvd-breakdown-grid">' +
          (hasLeft ? '<div class="wvd-breakdown-col' + soloColumn + '"><div class="wvd-breakdown-col-head wvd-t-green">' + completedLabel + '</div>' + leftHtml + '</div>' : '') +
          (hasRight ? '<div class="wvd-breakdown-col' + soloColumn + '"><div class="wvd-breakdown-col-head wvd-t-blue">' + rightHeaderLabel + '</div>' + rightHtml + '</div>' : '') +
          '</div>'
        : '<p class="wvd-none" style="padding:0 16px 16px;">Nothing logged in this session.</p>') +
      '</article>';
  }

  function paginationHtml(current, total) {
    if (total <= 1) return '';
    const numbers = [];
    for (let p = 1; p <= total; p += 1) {
      numbers.push('<button type="button" class="wvd-page-btn' + (p === current ? ' wvd-active' : '') + '" data-wvd-page-num="' + p + '"' + (p === current ? ' aria-current="page"' : '') + '>' + p + '</button>');
    }
    return '<div class="wvd-pagination">' +
      '<button type="button" class="wvd-page-nav" data-wvd-page-nav="prev"' + (current <= 1 ? ' disabled' : '') + '>Previous</button>' +
      '<div class="wvd-page-numbers">' + numbers.join('') + '</div>' +
      '<button type="button" class="wvd-page-nav" data-wvd-page-nav="next"' + (current >= total ? ' disabled' : '') + '>Next</button>' +
      '</div>';
  }

  // ---- Noah's Log page (mockup redesign 2026-07-21) ----
  // The Recent Highlights card grid was removed 2026-08-04 per Tasha: the Full
  // Daily Log timeline is the whole page now. noahLog.highlights still travels
  // in the worklog (the builder preserves it verbatim) but nothing renders it.
  // Renders from real data only: days [{date,count,entries:[{title,headline}]}]
  // pulled from Noah's Obsidian notes. No fabricated per-line timestamps or tags.
  // The feed carries a rolling 3-day window (build-noah-log.mjs DEFAULT_MAX_DAYS), so there is
  // no range control: every filter it could offer would return the same three days.

  // Display-only cleanup of Noah's verbatim markdown (escape first, then de-noise links/bold/code).
  function nlogPretty(raw) {
    return esc(String(raw == null ? '' : raw))
      .replace(/\[\[[^\]|]*\|([^\]]+)\]\]/g, '$1')
      .replace(/\[\[([^\]]+)\]\]/g, function (m, p) { return String(p).split('/').pop(); })
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1');
  }
  function nlogNum(n) { return Number(n || 0).toLocaleString('en-US'); }
  function nlogEntryCount(day) { return typeof day.count === 'number' ? day.count : (Array.isArray(day.entries) ? day.entries.length : 0); }
  function nlogDate(dateStr) {
    if (!dateStr) return null;
    const d = new Date(String(dateStr).length === 10 ? dateStr + 'T12:00:00' : dateStr);
    return isNaN(d) ? null : d;
  }
  function nlogInThisMonth(dateStr) {
    const d = nlogDate(dateStr);
    if (!d) return false;
    const now = new Date();
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
  }

  /* note.kind -> the pill it earns. The kinds come from Noah's own callout rule, which
     build-noah-log.mjs maps in CALLOUT_KIND: important = decision, tip/success = win,
     warning/danger/bug = blocker, question = open item, todo = next. Anything unrecognised
     renders as a plain note rather than disappearing. */
  const NLOG_KINDS = {
    blocker: 'Blocker', open: 'Needs a call', decision: 'Decision',
    win: 'Shipped', next: 'Next', note: 'Note'
  };
  function nlogNoteHtml(note) {
    const n = note && typeof note === 'object' ? note : {};
    const label = String(n.label == null ? '' : n.label).trim();
    const text = String(n.text == null ? '' : n.text).trim();
    if (!label && !text) return '';
    const kind = NLOG_KINDS[n.kind] ? n.kind : 'note';
    return '<li class="wvd-nlog-note wvd-nlog-note-' + kind + '">' +
      '<span class="wvd-nlog-pill">' + esc(NLOG_KINDS[kind]) + '</span>' +
      '<span class="wvd-nlog-note-body">' +
      (label ? '<strong class="wvd-nlog-note-label">' + nlogPretty(label) + '</strong>' : '') +
      (text ? '<span class="wvd-nlog-note-text">' + nlogPretty(text) + '</span>' : '') +
      '</span></li>';
  }
  /* One session. Renders everything the builder extracted, not just the title: a title-only
     render is how a whole day of Noah's writing came out as the single word "Work log" for six
     days running (2026-08-20 to 2026-08-26). If the feed ever collapses again, the headline,
     the callout items, and the sub-titles are all still on screen to say so. */
  function nlogLineHtml(entry) {
    const e = typeof entry === 'string' ? { title: entry } : (entry && typeof entry === 'object' ? entry : {});
    if (!e.title) return '';
    const notes = (Array.isArray(e.notes) ? e.notes.map(nlogNoteHtml).join('') : '');
    const subs = (Array.isArray(e.subsections) ? e.subsections : [])
      .map(function (sub) { return nlogPretty(typeof sub === 'string' ? sub : (sub && sub.title) || ''); })
      .filter(function (sub) { return !!sub; });
    // The builder caps notes per session and counts what it dropped; say the number rather
    // than letting a trimmed session read as a complete one.
    const more = Number(e.notesMore || 0);
    return '<div class="wvd-nlog-line wvd-nlog-sess">' +
      '<span class="wvd-nlog-line-dot"></span>' +
      '<div class="wvd-nlog-line-text">' +
      '<div class="wvd-nlog-sess-title">' + nlogPretty(e.title) + '</div>' +
      (e.headline ? '<p class="wvd-nlog-sess-headline">' + nlogPretty(e.headline) + '</p>' : '') +
      (notes ? '<ul class="wvd-nlog-notes">' + notes + '</ul>' : '') +
      (more > 0 ? '<p class="wvd-nlog-more">+' + more + ' more ' + (more === 1 ? 'item' : 'items') + ' in Noah\'s note</p>' : '') +
      (subs.length ? '<div class="wvd-nlog-subs"><span class="wvd-nlog-subs-label">Also under this</span><ul><li>' +
        subs.join('</li><li>') + '</li></ul></div>' : '') +
      '</div></div>';
  }
  function nlogReflectionHtml(reflection) {
    const r = reflection && typeof reflection === 'object' ? reflection : null;
    if (!r) return '';
    const sections = (Array.isArray(r.sections) ? r.sections : []).filter(function (sec) {
      return sec && (sec.heading || sec.text);
    });
    const hasEnergy = typeof r.energy === 'number';
    if (!sections.length && !hasEnergy) return '';
    return '<div class="wvd-nlog-refl">' +
      '<div class="wvd-nlog-refl-top">' + icons.note +
      '<span class="wvd-nlog-refl-title">Evening reflection</span>' +
      (hasEnergy ? '<span class="wvd-nlog-refl-energy">Energy ' + r.energy + ' / 10</span>' : '') +
      '</div>' +
      sections.map(function (sec) {
        return '<div class="wvd-nlog-refl-sec">' +
          (sec.heading ? '<div class="wvd-nlog-refl-head">' + nlogPretty(sec.heading) + '</div>' : '') +
          (sec.text ? '<div class="wvd-nlog-refl-text">' + nlogPretty(sec.text) + '</div>' : '') +
          '</div>';
      }).join('') +
      '</div>';
  }
  function nlogTimelineDay(day, isOpen) {
    const entries = Array.isArray(day.entries) ? day.entries : [];
    const count = nlogEntryCount(day);
    const isToday = daysSince(day.date) === 0;
    const first = entries.length ? entries[0] : null;
    const teaser = first ? (typeof first === 'string' ? first : (first.title || '')) : '';
    const badge = isToday ? '<span class="wvd-nlog-today-badge">Today</span>' : '';
    const lines = entries.map(nlogLineHtml).join('') + nlogReflectionHtml(day.reflection);
    return '<details class="wvd-session"' + (isOpen ? ' open' : '') + '><summary>' +
      '<span class="wvd-session-node' + (isToday ? ' wvd-today' : '') + '"></span>' +
      '<span class="wvd-session-date"><span class="wvd-session-weekday">' + esc(fmtWeekday(day.date)) + '</span>' + esc(fmtDate(day.date)) + '</span>' +
      '<span class="wvd-session-title">' + nlogPretty(teaser) + '</span>' +
      '<span class="wvd-session-meta">' + badge + '<span class="wvd-outcomes">' + count + ' ' + (count === 1 ? 'outcome' : 'outcomes') + '</span><span class="wvd-when">' + esc(agoLabel(day.date)) + '</span></span>' +
      '<svg class="wvd-session-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 18 6-6-6-6"/></svg>' +
      '</summary><div class="wvd-session-day-body"><div class="wvd-nlog-day-lines">' + lines + '</div></div></details>';
  }
  function buildNoahLogHtml(noahLog) {
    const nl = noahLog && typeof noahLog === 'object' ? noahLog : {};
    const allDays = Array.isArray(nl.days) ? nl.days.filter(function (d) { return d && d.date && Array.isArray(d.entries) && d.entries.length; }) : [];
    const caption = nl.caption || "Data is pulled from Noah's daily docs.";

    if (!allDays.length) {
      return '<section class="wvd-section wvd-anchor" id="wvd-noahlog-panel"><p class="wvd-none" style="padding:22px 2px;">No daily-note activity has been published yet. Run <strong>node scripts/build-noah-log.mjs</strong>, then publish the worklog.</p></section>';
    }

    const daysSorted = allDays.slice().sort(function (a, b) { return String(b.date || '').localeCompare(String(a.date || '')); });
    const openFor = function (i) { return nlogDayMode === 'expanded' ? true : (nlogDayMode === 'collapsed' ? false : i === 0); };
    const collapseLabel = nlogDayMode === 'collapsed' ? 'Expand all' : 'Collapse all';
    const feedAction = daysSorted.length
      ? '<button type="button" class="wvd-nlog-sec-action" data-nlog="collapse">' + esc(collapseLabel) + '</button>'
      : '';
    const feed = '<div class="wvd-nlog-sec"><div class="wvd-nlog-sec-titles"><div class="wvd-nlog-sec-title">Full Daily Log</div><div class="wvd-nlog-sec-sub">Chronological record of daily work and outcomes.</div></div>' + feedAction + '</div>' +
      '<div class="wvd-session-list wvd-nlog-timeline">' + daysSorted.map(function (d, i) { return nlogTimelineDay(d, openFor(i)); }).join('') + '</div>';

    return '<section class="wvd-section wvd-anchor" id="wvd-noahlog-panel">' +
      feed +
      '<p class="wvd-kpi-caption">' + icons.info + '<span>' + esc(caption) + '</span></p></section>';
  }
  /* ==================== ACCESS LOG (write-only) ====================
     One row per visit, posted to Tasha's endpoint. The write is fire-and-forget in `no-cors`
     mode: Apps Script answers a POST with a redirect a cross-origin reader cannot follow, and
     more importantly a sign-in must never wait on, or fail because of, a logging call. */
  let auditSessionId = '';
  const auditPagesSeen = {};

  /* One id per TAB, which has to mean surviving a reload: the id lives in sessionStorage, not
     just in this closure. Held only in a module variable it was reborn on every page load, so a
     refresh became a separate visit and inflated the count the page exists to report. Cleared on
     sign-out, so the next person in the same tab is never folded into the previous visit. */
  const AUDIT_SESSION_KEY = 'wvd-audit-session';
  function auditSession() {
    if (!auditSessionId) auditSessionId = sessionGet(AUDIT_SESSION_KEY) || '';
    if (!auditSessionId) {
      try {
        const bytes = new Uint8Array(6);
        crypto.getRandomValues(bytes);
        auditSessionId = Array.prototype.map.call(bytes, (byte) => ('0' + byte.toString(16)).slice(-2)).join('');
      } catch (error) {
        // No WebCrypto is not a reason to stop logging; uniqueness per tab is all this needs.
        auditSessionId = 'x' + Date.now().toString(16) + Math.floor(Math.random() * 1e6).toString(16);
      }
      sessionSet(AUDIT_SESSION_KEY, auditSessionId);
    }
    return auditSessionId;
  }

  function auditDevice() {
    const ua = (navigator && navigator.userAgent) || '';
    let name = 'Computer';
    if (/iPhone/i.test(ua)) name = 'iPhone';
    else if (/iPad/i.test(ua)) name = 'iPad';
    else if (/Android/i.test(ua)) name = /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet';
    else if (/Macintosh|Mac OS X/i.test(ua)) name = 'Mac';
    else if (/Windows/i.test(ua)) name = 'Windows PC';
    const screenSize = (window.screen && window.screen.width) ? window.screen.width + 'x' + window.screen.height : '';
    return screenSize ? name + ' ' + screenSize : name;
  }

  function auditBrowser() {
    const ua = (navigator && navigator.userAgent) || '';
    if (/Edg\//.test(ua)) return 'Edge';
    if (/OPR\//.test(ua)) return 'Opera';
    if (/Chrome\//.test(ua)) return 'Chrome';
    if (/Firefox\//.test(ua)) return 'Firefox';
    if (/Safari\//.test(ua)) return 'Safari';
    return 'Browser';
  }

  // Never throws, never awaited. A logging failure must not change anything the user sees.
  function logAccess(event, opts) {
    try {
      if (!AUDIT_URL) return;
      const options = opts || {};
      const who = options.role || role || 'unknown';
      /* Tasha's own activity is never recorded (her call, 2026-08-02). This page exists to answer
         one question, whether NOAH opens the dashboard, and her own sign-ins were most of the rows
         and none of the answer. The suppression sits at the WRITE, not at the render: a row that is
         only filtered out of the view still exists in the Sheet, and "I don't need logs of mine"
         means the row is never created. It also drops a wrong-passphrase attempt on her own login,
         chosen knowingly over labelling those rows as an unidentified guess. */
      if (who === 'tasha') return;
      let zone = '';
      try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (error) { zone = ''; }
      const payload = {
        role: who,
        event: event,
        page: options.page || '',
        device: auditDevice(),
        browser: auditBrowser(),
        session: auditSession(),
        tz: zone
      };
      fetch(AUDIT_URL, {
        method: 'POST',
        mode: 'no-cors',
        cache: 'no-store',
        keepalive: true,
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload)
      }).catch(() => { /* a dropped beacon is a missing row, never a broken page */ });
    } catch (error) { /* same */ }
  }

  function renderNoahLog() {
    const el = $('wvdNoahLogBody');
    if (!el) return;
    // Noah never gets this markup in his DOM at all, not merely hidden by CSS.
    if (!isTasha()) { el.innerHTML = ''; return; }
    if (data) el.innerHTML = buildNoahLogHtml(data.noahLog);
  }

  function healthMeta(band) {
    const map = {
      healthy: { label: 'HEALTHY', cls: 'wvd-good', filled: 3, meaning: 'Working and fully verified. No known issue needs attention.' },
      watch: { label: 'WATCH', cls: 'wvd-watch', filled: 2, meaning: 'Working now. A known limitation, verification step, or follow-up is being monitored. This is a heads-up, not a failure.' },
      'at-risk': { label: 'AT RISK', cls: 'wvd-bad', filled: 1, meaning: 'An active failure or high-risk condition needs action.' }
    };
    return map[band] || null;
  }
  function stageMeta(stage) {
    const map = {
      early: { label: 'EARLY', cls: 'wvd-early', filled: 1 },
      underway: { label: 'UNDERWAY', cls: 'wvd-watch', filled: 2 },
      'nearly-done': { label: 'NEARLY DONE', cls: 'wvd-good', filled: 3 }
    };
    return map[stage] || null;
  }
  function scoreRow(meta, reason) {
    if (!meta) return '';
    const steps = [1, 2, 3].map((n) => '<span class="wvd-step' + (n <= meta.filled ? ' wvd-filled ' + meta.cls : '') + '"></span>').join('');
    return '<div class="wvd-score-row"><span class="wvd-score-badge ' + meta.cls + '">' + meta.label + '</span><span class="wvd-step-bar">' + steps + '</span></div>' +
      (reason ? '<p class="wvd-score-reason">' + esc(reason) + '</p>' : '') +
      (meta.meaning ? '<p class="wvd-score-meaning"><strong>What this means:</strong> ' + esc(meta.meaning) + '</p>' : '');
  }
  function healthLegendHtml() {
    const bands = ['healthy', 'watch', 'at-risk'];
    return '<div class="wvd-health-key" aria-label="Health label meanings"><span class="wvd-health-key-title">Health key</span>' +
      bands.map((band) => {
        const meta = healthMeta(band);
        return '<div class="wvd-health-key-item"><span class="wvd-score-badge ' + meta.cls + '">' + meta.label + '</span><span class="wvd-health-key-copy">' + esc(meta.meaning) + '</span></div>';
      }).join('') + '</div>';
  }

  // ---- Systems page card helpers (redesigned card face) ----
  const SYS_ICONS = {
    'call-sheet': '<path d="M9 5h6M9 9h6M9 13h4"/><path d="M7 3h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/>',
    'health-watchdog': '<path d="M3 12h4l2-7 4 14 2-7h6"/>',
    'kpi-report': '<path d="M4 20V10M10 20V4M16 20v-8M22 20H2"/>',
    'drafter': '<path d="M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2Z"/>',
    'vehicle-lookup': '<path d="M5 13l1.5-4.5A2 2 0 0 1 8.4 7h7.2a2 2 0 0 1 1.9 1.5L19 13m-14 0h14m-14 0v4h2v-2m10 2h2v-4m-2 4v-2m-8 2v-2"/><circle cx="7.5" cy="15" r="0.6"/><circle cx="16.5" cy="15" r="0.6"/>',
    'orchestrator': '<rect x="3" y="3" width="6" height="6" rx="1.5"/><rect x="15" y="15" width="6" height="6" rx="1.5"/><rect x="15" y="3" width="6" height="6" rx="1.5"/><path d="M6 9v6a3 3 0 0 0 3 3h6M18 9v3"/>',
    'coverage-ledger': '<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6l7-3Z"/>',
    'reengage': '<path d="M20 11a8 8 0 1 0-2.3 5.6M20 4v7h-7"/>',
    'work-dashboard': '<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M3 9h18M8 13h5"/>'
  };
  function sysIcon(id) {
    const inner = SYS_ICONS[id] || '<rect x="4" y="4" width="16" height="16" rx="3"/>';
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + inner + '</svg>';
  }
  function isAtRisk(project) {
    return Boolean(project.health && project.health.band === 'at-risk');
  }
  /* Systems that need attention come first: at risk, then blocked, then on watch. Everything else
     keeps the order it has in the log. */
  function sysUrgency(project) {
    if (isAtRisk(project)) return 0;
    if (String(project.status || '').toLowerCase() === 'blocked') return 1;
    return project.health && project.health.band === 'watch' ? 2 : 3;
  }
  function sysStatus(project) {
    const status = String(project.status || '').toLowerCase();
    if (status === 'live') return { label: 'LIVE', tone: 'green' };
    if (status === 'in_progress') return { label: 'IN PROGRESS', tone: 'gold' };
    if (status === 'observation') return { label: 'OBSERVATION', tone: 'blue' };
    if (status === 'blocked') return { label: 'BLOCKED', tone: 'red' };
    return { label: String(project.status || '').toUpperCase(), tone: 'green' };
  }
  // Distinct background motif per system, keyed by id -- the "css design at the back".
  // Each is a different shape so the grid never reads as one template stamped nine times.
  function decoDots(cols, rows, sx, sy, gapX, gapY, r) {
    let out = '';
    for (let y = 0; y < rows; y += 1) for (let x = 0; x < cols; x += 1) out += '<circle cx="' + (sx + x * gapX) + '" cy="' + (sy + y * gapY) + '" r="' + r + '"/>';
    return out;
  }
  function decoWave() {
    let out = '';
    for (let x = 0; x < 18; x += 1) {
      const px = 5 + x * 9;
      const h = 1 + Math.round((x / 17) * 5);
      for (let y = 0; y < h; y += 1) out += '<circle cx="' + px + '" cy="' + (78 - y * 11) + '" r="1.5"/>';
    }
    return out;
  }
  const SYS_DECO = {
    'call-sheet': '<svg viewBox="0 0 188 84" fill="none" stroke="currentColor" stroke-width="1.4" preserveAspectRatio="xMidYMax meet"><path d="M0 50q24-26 47 0t47 0 47 0 47 0"/></svg>',
    'health-watchdog': '<svg viewBox="0 0 188 84" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" preserveAspectRatio="xMidYMax meet"><path d="M0 54h46l9-34 11 50 9-58 9 44 7-14h82"/></svg>',
    'kpi-report': '<svg viewBox="0 0 150 68" fill="currentColor" preserveAspectRatio="xMaxYMax meet">' + decoDots(9, 4, 6, 8, 16, 15, 1.5) + '</svg>',
    'drafter': '<svg viewBox="0 0 118 100" fill="none" stroke="currentColor" stroke-width="1.2" preserveAspectRatio="xMaxYMax meet"><path d="M12 12h78a10 10 0 0 1 10 10v34a10 10 0 0 1-10 10H48L28 82V76h-6a10 10 0 0 1-10-10V22a10 10 0 0 1 10-10Z"/></svg>',
    'vehicle-lookup': '<svg viewBox="0 0 130 74" fill="currentColor" preserveAspectRatio="xMaxYMax meet">' + decoDots(7, 5, 12, 8, 16, 14, 1.5) + '</svg>',
    'orchestrator': '<svg viewBox="0 0 132 96" fill="none" stroke="currentColor" stroke-width="1.2" preserveAspectRatio="xMaxYMax meet"><circle cx="140" cy="100" r="34"/><circle cx="140" cy="100" r="58"/><circle cx="140" cy="100" r="82"/></svg>',
    'coverage-ledger': '<svg viewBox="0 0 190 84" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" preserveAspectRatio="none"><path d="M2 74 20 66 36 70 54 54 72 60 90 40 108 48 128 24 148 32 168 12 188 20"/><circle cx="188" cy="20" r="3.4" fill="currentColor" stroke="none"/></svg>',
    'work-dashboard': '<svg viewBox="0 0 172 84" fill="currentColor" preserveAspectRatio="xMaxYMax meet">' + decoWave() + '</svg>',
    'reengage': ''
  };
  function sysDeco(id) {
    const svg = SYS_DECO[id];
    if (!svg) return '';
    return '<span class="wvd-sys-deco wvd-deco-' + esc(id) + '" aria-hidden="true">' + svg + '</span>';
  }
  function sysInitials(name) {
    const parts = String(name || '').trim().split(/[\s.]+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  function sysWatchers(project) {
    const watchers = Array.isArray(project.watchers) ? project.watchers : [];
    if (!watchers.length) return '';
    const shown = watchers.slice(0, 3);
    const extra = watchers.length - shown.length;
    const chips = shown.map((watcher) => '<span class="wvd-sys-chip" title="' + esc(watcher) + '">' + esc(sysInitials(watcher)) + '</span>').join('') +
      (extra > 0 ? '<span class="wvd-sys-chip wvd-sys-more">+' + extra + '</span>' : '');
    return '<div class="wvd-sys-watch"><span class="wvd-sys-watch-label">Watching</span><span class="wvd-sys-chips">' + chips + '</span></div>';
  }
  function agoShort(value) {
    if (!value) return '';
    const then = new Date(value).getTime();
    if (isNaN(then)) return '';
    const mins = Math.max(0, Math.floor((Date.now() - then) / 60000));
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + 'm ago';
    const hours = Math.floor(mins / 60);
    if (hours < 24) return hours + 'h ago';
    const days = Math.floor(hours / 24);
    return days === 1 ? '1 day ago' : days + ' days ago';
  }
  function sysFooter(updated) {
    const time = agoShort(updated);
    return '<div class="wvd-sys-foot"><span class="wvd-sys-foot-label"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m9 12 2 2 4-4"/></svg>Last update</span>' +
      (time ? '<span class="wvd-sys-foot-time">' + esc(time) + '</span>' : '') + '</div>';
  }

  function checklistPercent(done, left) {
    const doneCount = Array.isArray(done) ? done.length : 0;
    const leftCount = Array.isArray(left) ? left.length : 0;
    if (!leftCount) return null;
    return Math.round((doneCount / (doneCount + leftCount)) * 100);
  }
  function miniProgressHtml(percent, opts) {
    if (percent === null) return '';
    opts = opts || {};
    return '<div class="wvd-mini-progress"><div class="wvd-mini-progress-label"><span>' + esc(opts.label || 'Progress') + '</span><strong>' + percent + '%</strong></div>' +
      '<div class="wvd-mini-progress-track"><div class="wvd-mini-progress-fill" style="width:' + percent + '%"></div></div>' +
      (opts.caption ? '<p class="wvd-mini-progress-caption">' + esc(opts.caption) + '</p>' : '') +
      '</div>';
  }
  function detailList(items, emptyText) {
    if (typeof items === 'string') items = items.trim() ? [items] : [];
    if (items && items.length) return '<ul class="wvd-modal-list">' + items.map((item) => '<li>' + esc(item) + '</li>').join('') + '</ul>';
    return '<p class="wvd-modal-empty-line">' + esc(emptyText) + '</p>';
  }
  function buildProjectModalHtml(project) {
    const status = String(project.status || '').toLowerCase();
    const label = { live: 'LIVE', in_progress: 'IN PROGRESS', observation: 'OBSERVATION', blocked: 'BLOCKED' }[status] || project.status;
    const detail = typeof project.detail === 'string' ? { whatWasDone: project.detail } : (project.detail || {});
    const percent = status !== 'live' ? checklistPercent(detail.whatWasDone, detail.whatsLeft) : null;
    const healthHtml = project.health ? scoreRow(healthMeta(project.health.band), project.health.reason) : '';
    const progressHtml = status === 'live' ? ''
      : (percent !== null
        ? miniProgressHtml(percent, { label: 'Progress', caption: 'Based on checklist items done vs. left, not effort-weighted.' })
        : (project.progress ? scoreRow(stageMeta(project.progress.stage), project.progress.reason) : ''));
    const isUrgent = isAtRisk(project);
    return '<div class="wvd-modal-top"><h2 id="wvdProjectModalTitle">' + esc(project.name) + '</h2><span class="wvd-status-pill">' + esc(label) + '</span></div>' +
      '<p class="wvd-modal-summary">' + esc(project.summary || '') + '</p>' +
      healthHtml +
      progressHtml +
      (detail.goal ? '<div class="wvd-modal-section"><div class="wvd-body-label">Goal</div><p class="wvd-modal-text">' + esc(detail.goal) + '</p></div>' : '') +
      '<div class="wvd-modal-section"><div class="wvd-body-label">What was done</div>' + detailList(detail.whatWasDone, 'Nothing logged yet.') + '</div>' +
      (detail.whatsLeft && detail.whatsLeft.length ? '<div class="wvd-modal-section"><div class="wvd-body-label">What\'s left</div>' + detailList(detail.whatsLeft, '') + '</div>' : '') +
      '<div class="wvd-modal-section' + (isUrgent ? ' wvd-urgent' : '') + '"><div class="wvd-body-label">Needs improvement</div>' + detailList(detail.needsImprovement, 'Nothing outstanding right now.') + '</div>' +
      '<div class="wvd-modal-section"><div class="wvd-body-label">Watch for</div>' + detailList(detail.watchFor, 'Nothing to flag right now.') + '</div>' +
      (project.blockedOn ? '<div class="wvd-modal-section"><div class="wvd-body-label" style="color:var(--wvd-red)">Blocked on</div><p class="wvd-modal-text">' + esc(project.blockedOn) + '</p></div>' : '') +
      (detail.sources && detail.sources.length ? '<div class="wvd-modal-section"><div class="wvd-body-label" style="color:var(--wvd-faint)">Source</div><p class="wvd-modal-text" style="color:var(--wvd-faint)">' + esc(detail.sources.join('; ')) + '</p></div>' : '');
  }
  let currentProjects = [];
  let lastFocusedProjectEl = null;
  function openDetailModal(bodyHtml) {
    if ($('wvdProjectModalOverlay').hidden) lastFocusedProjectEl = document.activeElement;
    $('wvdProjectModalBody').innerHTML = bodyHtml;
    $('wvdProjectModalOverlay').hidden = false;
    document.body.style.overflow = 'hidden';
    $('wvdProjectModalClose').focus();
  }
  function openProjectModal(index) {
    const project = currentProjects[index];
    if (!project) return;
    openDetailModal(buildProjectModalHtml(project));
  }
  function closeProjectModal() {
    $('wvdProjectModalOverlay').hidden = true;
    $('wvdProjectModalBody').innerHTML = '';
    document.body.style.overflow = '';
    if (lastFocusedProjectEl && typeof lastFocusedProjectEl.focus === 'function') lastFocusedProjectEl.focus();
  }

  async function sha256Hex(text) {
    const encoded = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  function render() {
    if (!data) return;
    const allSessions = data.sessions || [];
    const waitingItems = data.waitingOnNoah || [];
    const waiting = waitingItems.length;
    const sessions = allSessions.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const latestDay = groupSessionsByDate(sessions)[0] || null;

    let latestHtml = '';
    if (latestDay) {
      const daySessions = latestDay.sessions;
      const dayIsToday = daysSince(latestDay.date) === 0;
      const dayOutcomes = daySessions.reduce((total, session) => total + sessionCount(session), 0);
      const dayDate = new Date(latestDay.date.length === 10 ? latestDay.date + 'T12:00:00' : latestDay.date);
      const dayTitle = isNaN(dayDate) ? esc(latestDay.date) : dayDate.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
      const dayCountLabel = daySessions.length + ' ' + (daySessions.length === 1 ? 'session' : 'sessions') + ' · ' + dayOutcomes + ' ' + (dayOutcomes === 1 ? 'outcome' : 'outcomes');

      const sessionBlocks = daySessions.map((session, index) => {
        const head = daySessions.length > 1
          ? '<div class="wvd-latest-session-head"><span class="wvd-latest-session-num">' + (index + 1) + '</span><h3>' + esc(session.title) + '</h3></div>'
          : '<h3 class="wvd-latest-session-solo">' + esc(session.title) + '</h3>';
        return '<article class="wvd-latest-session">' + head +
          '<div class="wvd-latest-groups">' +
            latestGroup('wvd-shipped', 'Shipped', session.shipped) +
            latestGroup('wvd-fixed', 'Fixed', session.fixed) +
            latestGroup('wvd-progress', 'In progress', session.inProgress) +
          '</div>' +
          (noteText(session) ? '<div class="wvd-latest-notes">Context: ' + esc(noteText(session)) + '</div>' : '') +
          '</article>';
      }).join('');

      latestHtml = '<section class="wvd-section wvd-panel wvd-latest wvd-anchor" id="wvd-latest-panel">' +
        '<div class="wvd-latest-head"><div class="wvd-latest-icon">' + icons.shipped + '</div>' +
        '<div class="wvd-latest-title"><span class="wvd-panel-title wvd-t-green">' + (dayIsToday ? 'Today’s work' : 'Most recent day') + '</span><h2>' + dayTitle + '</h2></div>' +
        '<span class="wvd-date-badge">' + dayCountLabel + '</span></div>' +
        sessionBlocks +
        '</section>';
    } else {
      latestHtml = '<div class="wvd-empty">No work sessions have been logged yet.</div>';
    }

    let waitingHtml = '<section class="wvd-section wvd-panel wvd-anchor" id="wvd-waiting-panel"><div class="wvd-panel-heading"><div><p class="wvd-eyebrow">Action queue</p><h2>Waiting on Noah</h2></div><span class="wvd-panel-meta">' + waiting + ' open ' + (waiting === 1 ? 'item' : 'items') + '</span></div>';
    if (waiting) {
      commandRegistry.length = 0;
      waitingHtml += '<div class="wvd-waiting-list">' + waitingItems.map((item) => {
        const age = daysSince(item.since);
        const steps = Array.isArray(item.whatToDo) ? item.whatToDo : [];
        const commands = normaliseCommands(item.commands);
        const hasBody = Boolean(item.impact) || steps.length > 0 || commands.length > 0;
        let card = '<details class="wvd-waiting-card"><summary><div class="wvd-waiting-copy"><h3>' + esc(item.item) + '</h3>' +
          (item.project ? '<div class="wvd-project-tag">' + esc(item.project) + '</div>' : '') +
          '</div><div class="wvd-waiting-side">' + (age !== null ? '<span class="wvd-age">' + age + 'd waiting</span>' : '') +
          (hasBody ? '<span class="wvd-open-hint">What to do</span>' : '') +
          '<svg class="wvd-waiting-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 18 6-6-6-6"/></svg></div></summary>';
        if (hasBody) {
          card += '<div class="wvd-waiting-body">';
          if (item.impact) card += '<p class="wvd-impact">Why it matters: ' + esc(item.impact) + '</p>';
          if (steps.length) card += '<div><div class="wvd-body-label">What to do</div><ol class="wvd-steps">' + steps.map((step) => '<li>' + esc(step) + '</li>').join('') + '</ol></div>';
          card += commands.map((command) => {
            const registryIndex = commandRegistry.push(String(command.code || '')) - 1;
            return '<div class="wvd-cmd"><div class="wvd-cmd-head"><span>' + esc(command.label || 'Copy and paste') + '</span><button type="button" class="wvd-copy" data-wvd-copy="' + registryIndex + '">Copy</button></div><pre>' + esc(command.code || '') + '</pre></div>';
          }).join('');
          card += '</div>';
        }
        return card + '</details>';
      }).join('') + '</div>';
    } else {
      waitingHtml += '<div class="wvd-waiting-list"><div class="wvd-none">Nothing is waiting on Noah right now.</div></div>';
    }
    waitingHtml += '</section>';

    const systemFilters = [
      { key: 'all', label: 'All' },
      { key: 'live', label: 'Live' },
      { key: 'active', label: 'In flight', dot: 'var(--wvd-gold)' },
      { key: 'blocked', label: 'Blocked', dot: 'var(--wvd-red)' }
    ];
    let systemsHtml = '<section class="wvd-section wvd-panel wvd-anchor" id="wvd-systems-panel"><div class="wvd-panel-heading"><div><p class="wvd-eyebrow">Operating layer</p><h2>The automations</h2></div><div class="wvd-filter-tabs" aria-label="Filter systems">' +
      systemFilters.map((filter) => '<button type="button" data-wvd-filter="' + filter.key + '" class="' + (projectFilter === filter.key ? 'wvd-selected' : '') + '">' + (filter.dot ? '<span class="wvd-filter-dot" style="--wvd-filter-dot-color:' + filter.dot + '"></span>' : '') + filter.label + '</button>').join('') +
      '</div></div>' + healthLegendHtml() + '<div class="wvd-projects">';
    currentProjects = data.projects || [];
    /* The index stays the log's own, because the pop-up looks the system up by it. */
    systemsHtml += currentProjects.map((project, index) => ({ project, index })).sort((a, b) => sysUrgency(a.project) - sysUrgency(b.project) || a.index - b.index).map(({ project, index }) => {
      const status = String(project.status || '').toLowerCase();
      const filterGroup = status === 'live' ? 'live' : status === 'blocked' ? 'blocked' : 'active';
      const hidden = projectFilter !== 'all' && projectFilter !== filterGroup;
      const st = sysStatus(project);
      const health = project.health ? healthMeta(project.health.band) : null;
      const atRisk = isAtRisk(project);
      const projectDetail = project.detail || {};
      const percent = status !== 'live' ? checklistPercent(projectDetail.whatWasDone, projectDetail.whatsLeft) : null;
      const whatsLeft = Array.isArray(projectDetail.whatsLeft) ? projectDetail.whatsLeft : [];
      const whatWasDone = Array.isArray(projectDetail.whatWasDone) ? projectDetail.whatWasDone : [];

      let bodyHtml = '';
      if (atRisk && project.health.reason) {
        bodyHtml = '<div class="wvd-sys-block"><div class="wvd-sys-block-label">Risk</div><p class="wvd-sys-block-text">' + esc(project.health.reason) + '</p></div>';
      } else if (status !== 'live' && percent !== null) {
        const next = project.blockedOn || whatsLeft[0] || '';
        bodyHtml = miniProgressHtml(percent, { label: 'Progress' }) +
          (next ? '<div class="wvd-sys-block"><div class="wvd-sys-block-label">Next up</div><p class="wvd-sys-block-text">' + esc(next) + '</p></div>' : '');
      } else if (status !== 'live' && project.progress) {
        const stageLabel = { early: 'EARLY', underway: 'UNDERWAY', 'nearly-done': 'NEARLY DONE' }[project.progress.stage] || 'IN PROGRESS';
        const latest = whatWasDone[whatWasDone.length - 1] || '';
        bodyHtml = '<span class="wvd-sys-stage">' + esc(stageLabel) + '</span>' +
          (latest ? '<div class="wvd-sys-block"><div class="wvd-sys-block-label">Latest</div><p class="wvd-sys-block-text">' + esc(latest) + '</p></div>' : '');
      }

      const cardClass = 'wvd-project wvd-' + status + (atRisk ? ' wvd-atrisk' : '') + (hidden ? ' wvd-hidden' : '');
      return '<article class="' + cardClass + '" data-wvd-project-group="' + filterGroup + '" data-wvd-project-index="' + index + '" role="button" tabindex="0" aria-haspopup="dialog" aria-label="Open details for ' + esc(project.name) + '. Status: ' + esc(st.label.toLowerCase()) + (health ? '. Health: ' + health.label.toLowerCase() : '') + '">' +
        '<div class="wvd-sys-head"><span class="wvd-sys-icon">' + sysIcon(project.id) + '</span><div class="wvd-sys-headtext"><div class="wvd-sys-state"><span class="wvd-sys-pill"><span class="wvd-sys-dot"></span>' + esc(st.label) + '</span>' + (health ? '<span class="wvd-score-badge ' + health.cls + '">' + health.label + '</span>' : '') + '</div><h3 class="wvd-sys-title">' + esc(project.name) + '</h3></div></div>' +
        '<p class="wvd-project-summary">' + esc(project.summary || '') + '</p>' +
        bodyHtml +
        sysWatchers(project) +
        '<div class="wvd-sys-decoband">' + sysDeco(project.id) + '</div>' +
        sysFooter(data.updated) +
        '</article>';
    }).join('');
    systemsHtml += '</div></section>';

    let sessionsHtml = '<section class="wvd-section wvd-panel wvd-anchor"><div class="wvd-panel-heading"><span class="wvd-panel-title wvd-t-green">Tasha\'s Log</span><span class="wvd-panel-meta">Newest first · JST</span></div><div class="wvd-session-list">';
    if (!sessions.length) {
      sessionsHtml += '<div class="wvd-log-watermark"><strong>Fix in progress</strong>' +
        '<p>The log was cleared to free up storage space. The update has a problem and Tasha is fixing it now. ' +
        'Every past session is backed up, and new ones land here again once it is sorted.</p></div>';
      sessionsHtml += '</div></section>';
    } else {
      const dayGroups = groupSessionsByDate(sessions);
      const totalSessionPages = Math.max(1, Math.ceil(dayGroups.length / SESSIONS_PER_PAGE));
      if (sessionsPage > totalSessionPages) sessionsPage = totalSessionPages;
      const pageStart = (sessionsPage - 1) * SESSIONS_PER_PAGE;
      const pageGroups = dayGroups.slice(pageStart, pageStart + SESSIONS_PER_PAGE);
      sessionsHtml += pageGroups.map((group, index) => {
        const totalOutcomes = group.sessions.reduce((total, session) => total + sessionCount(session), 0);
        const count = group.sessions.length;
        const label = count === 1 ? esc(group.sessions[0].title) : count + ' sessions logged';
        return '<details class="wvd-session"' + (index < 1 && sessionsPage === 1 ? ' open' : '') + '><summary><span class="wvd-session-dot"></span><span class="wvd-session-date"><span class="wvd-session-weekday">' + esc(fmtWeekday(group.date)) + '</span>' + fmtDate(group.date) + '</span><span class="wvd-session-title">' + label + '</span><span class="wvd-session-meta"><span class="wvd-outcomes">' + totalOutcomes + ' ' + (totalOutcomes === 1 ? 'outcome' : 'outcomes') + '</span><span class="wvd-when">' + agoLabel(group.date) + '</span></span><svg class="wvd-session-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 18 6-6-6-6"/></svg></summary><div class="wvd-session-day-body">' +
          group.sessions.map(dayEntryHtml).join('') +
          '</div></details>';
      }).join('');
      sessionsHtml += '</div>' + paginationHtml(sessionsPage, totalSessionPages) + '</section>';
    }

    $('wvdLatestBody').innerHTML = latestHtml;
    $('wvdWaitingBody').innerHTML = waitingHtml;
    $('wvdSessionsBody').innerHTML = sessionsHtml;
    $('wvdSystemsBody').innerHTML = systemsHtml;
    renderNoahLog();
    /* Relative first, exact time in the tooltip. "Updated 6:20 PM" cannot tell you whether that is
       ten minutes or ten hours old without doing the arithmetic yourself, which is exactly how a
       two-hour-stale stamp went unnoticed. "Updated 2h ago" answers the only question this line is
       here to answer. The absolute time stays one hover away. */
    const updatedEl = $('wvdUpdated');
    if (updatedEl) {
      const ago = agoShort(data.updated);
      updatedEl.innerHTML = 'Updated <strong>' + esc(ago || fmtDateTime(data.updated)) + '</strong>';
      updatedEl.title = 'Published ' + fmtDateTime(data.updated);
    }
    $('wvdSourceCount').textContent = (data.projects || []).length + ' systems tracked';
    $('wvdFooter').innerHTML = '<span>' + icons.shipped + ' Dragon Auto internal record, maintained by Tasha</span><span>Published automatically at the end of each work session</span>';
  }

  async function load(manual, silent) {
    const refresh = $('wvdRefresh');
    const banner = $('wvdBanner');
    refresh.classList.add('wvd-spin');
    try {
      const response = await fetch(DATA_URL, { cache: 'no-cache' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const nextData = await response.json();
      if (!nextData || nextData.version !== 1) throw new Error('unexpected data version');
      data = nextData;
      lsSet(CACHE_KEY, JSON.stringify(nextData));
      await refreshPrivateData();
      mergePrivateIntoData();
      banner.classList.remove('wvd-show');
      render();
      if (manual) toast('Work record refreshed.', 'ok');
    } catch (error) {
      const cached = lsGet(CACHE_KEY);
      if (cached && !data) {
        try {
          data = JSON.parse(cached);
          await refreshPrivateData();
          mergePrivateIntoData();
          render();
          banner.textContent = 'Live data is unreachable. Showing the last copy from ' + fmtDateTime(data.updated) + '.';
          banner.classList.add('wvd-show');
        } catch (cacheError) { showLoadError(); }
      } else if (!data) {
        showLoadError();
      } else if (!silent) {
        toast('Could not refresh. The current screen still shows ' + fmtDateTime(data.updated) + '.', 'err');
      }
    } finally {
      refresh.classList.remove('wvd-spin');
      // Release anyone waiting to sign in, whether the fetch succeeded or failed.
      if (dataReadyResolve) { dataReadyResolve(); dataReadyResolve = null; }
    }
  }

  function showLoadError() {
    $('wvdLatestBody').innerHTML = '<div class="wvd-empty"><div>The work record could not be loaded.<br><button type="button" id="wvdRetry">Try again</button></div></div>';
    $('wvdUpdated').textContent = 'Offline';
    const retry = $('wvdRetry');
    if (retry) retry.addEventListener('click', () => load(true));
  }

  function setSidebar(open) {
    $('wvdSidebar').classList.toggle('wvd-sidebar-open', open);
    $('wvdScrim').classList.toggle('wvd-show', open);
  }

  function setLock(on) {
    [document.documentElement, document.body].forEach((node) => {
      if (!node) return;
      node.style.setProperty('height', on ? '100vh' : 'auto', 'important');
      if (on && window.CSS && CSS.supports && CSS.supports('height', '100dvh')) node.style.setProperty('height', '100dvh', 'important');
      node.style.setProperty('overflow', on ? 'hidden' : 'visible', 'important');
    });
  }

  function handleGridClick(event) {
    const copyButton = event.target.closest('[data-wvd-copy]');
    if (copyButton) { copyCommand(copyButton); return; }
    const filterButton = event.target.closest('[data-wvd-filter]');
    if (filterButton) {
      projectFilter = filterButton.getAttribute('data-wvd-filter') || 'all';
      render();
      return;
    }
    const projectCard = event.target.closest('[data-wvd-project-index]');
    if (projectCard) openProjectModal(Number(projectCard.getAttribute('data-wvd-project-index')));
  }
  function handleGridKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const projectCard = event.target.closest('[data-wvd-project-index]');
    if (projectCard) { event.preventDefault(); openProjectModal(Number(projectCard.getAttribute('data-wvd-project-index'))); }
  }
  function handleSessionsPageClick(event) {
    const navButton = event.target.closest('[data-wvd-page-nav]');
    if (navButton) {
      if (navButton.disabled) return;
      sessionsPage += navButton.getAttribute('data-wvd-page-nav') === 'prev' ? -1 : 1;
      render();
      return;
    }
    const numButton = event.target.closest('[data-wvd-page-num]');
    if (numButton) {
      sessionsPage = Number(numButton.getAttribute('data-wvd-page-num'));
      render();
    }
  }
  const sessionsBodyEl = $('wvdSessionsBody');
  if (sessionsBodyEl) sessionsBodyEl.addEventListener('click', handleSessionsPageClick);
  const waitingBodyEl = $('wvdWaitingBody');
  if (waitingBodyEl) waitingBodyEl.addEventListener('click', handleGridClick);
  const systemsBodyEl = $('wvdSystemsBody');
  if (systemsBodyEl) {
    systemsBodyEl.addEventListener('click', handleGridClick);
    systemsBodyEl.addEventListener('keydown', handleGridKeydown);
  }
  const projectModalOverlay = $('wvdProjectModalOverlay');
  const projectModalClose = $('wvdProjectModalClose');
  if (projectModalClose) projectModalClose.addEventListener('click', closeProjectModal);
  if (projectModalOverlay) {
    projectModalOverlay.addEventListener('click', (event) => {
      if (event.target === projectModalOverlay) closeProjectModal();
    });
  }

  function markNavActive(name) {
    document.querySelectorAll('[data-wvd-nav]').forEach((item) => {
      item.classList.toggle('wvd-active', item.getAttribute('data-wvd-page') === name);
    });
  }
  function goToPage(name) {
    markNavActive(name);
    showPage(name);
  }

  document.querySelectorAll('[data-wvd-nav]').forEach((link) => {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      goToPage(link.getAttribute('data-wvd-page'));
      setSidebar(false);
    });
  });
  const menuSessions = $('wvdMenuSessions');
  if (menuSessions) menuSessions.addEventListener('click', () => setSidebar(true));
  const menuSystems = $('wvdMenuSystems');
  if (menuSystems) menuSystems.addEventListener('click', () => setSidebar(true));
  const menuLatest = $('wvdMenuLatest');
  if (menuLatest) menuLatest.addEventListener('click', () => setSidebar(true));
  const menuWaiting = $('wvdMenuWaiting');
  if (menuWaiting) menuWaiting.addEventListener('click', () => setSidebar(true));
  const menuNoahLog = $('wvdMenuNoahLog');
  if (menuNoahLog) menuNoahLog.addEventListener('click', () => setSidebar(true));
  const noahLogBodyEl = $('wvdNoahLogBody');
  if (noahLogBodyEl) {
    noahLogBodyEl.addEventListener('click', function (event) {
      if (!event.target.closest) return;
      if (event.target.closest('[data-nlog="collapse"]')) { nlogDayMode = nlogDayMode === 'collapsed' ? 'expanded' : (nlogDayMode === 'expanded' ? 'collapsed' : 'collapsed'); renderNoahLog(); return; }
    });
  }

  // Sign-in wiring. Enter must never bubble as an implicit submit: inside GHL this markup
  // sits inside GHL's own <form>, and a stray submit reloads the page mid-sign-in.
  const loginNoahBtn = $('wvdLoginAsNoah');
  if (loginNoahBtn) loginNoahBtn.addEventListener('click', () => setLoginRole('noah'));
  const loginTashaBtn = $('wvdLoginAsTasha');
  if (loginTashaBtn) loginTashaBtn.addEventListener('click', () => setLoginRole('tasha'));
  const loginSubmitBtn = $('wvdLoginSubmit');
  if (loginSubmitBtn) loginSubmitBtn.addEventListener('click', handleLoginSubmit);
  const loginPassInput = $('wvdLoginPass');
  if (loginPassInput) {
    loginPassInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); handleLoginSubmit(); }
    });
  }
  const loginResetLink = $('wvdLoginReset');
  if (loginResetLink) loginResetLink.addEventListener('click', () => enterCreateMode(true));
  const signOutControl = $('wvdSignOut');
  if (signOutControl) signOutControl.addEventListener('click', signOut);
  $('wvdSidebarClose').addEventListener('click', () => setSidebar(false));
  $('wvdScrim').addEventListener('click', () => setSidebar(false));
  $('wvdRefresh').addEventListener('click', () => load(true));
  window.addEventListener('beforeprint', () => setLock(false));
  window.addEventListener('afterprint', () => setLock(false));

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      setSidebar(false);
      const overlay = $('wvdProjectModalOverlay');
      if (overlay && !overlay.hidden) closeProjectModal();
    }
  });

  // Casual deterrent only: stops the right-click menu and the common DevTools/
  // view-source shortcuts. Anyone using the browser's own menu (⋮ > More tools >
  // Developer tools) still gets in -- there is no way to block that from the page.
  document.addEventListener('contextmenu', (event) => event.preventDefault());
  document.addEventListener('keydown', (event) => {
    const combo = event.metaKey || event.ctrlKey;
    if (event.key === 'F12') { event.preventDefault(); return; }
    if (combo && event.shiftKey && ['i', 'j', 'c'].includes(event.key.toLowerCase())) { event.preventDefault(); return; }
    if (combo && event.key.toLowerCase() === 'u') { event.preventDefault(); return; }
  });

  // Fully responsive: the layout reflows via CSS breakpoints, so there is no zoom
  // scaling to apply here anymore.
  purgeLegacyPlaintextCache();
  initAuth();
  load(false);
})();
