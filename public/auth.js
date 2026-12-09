(() => {
  const form = document.querySelector('#auth-form');
  const error = document.querySelector('#auth-error');
  const button = form.querySelector('button[type=submit]');
  const mode = document.body.dataset.authMode;
  const nextUrl = () => {
    const candidate = new URLSearchParams(location.search).get('next');
    if (!candidate) return '/#listings';
    try {
      const parsed = new URL(candidate, location.origin);
      if (parsed.origin === location.origin && parsed.pathname !== '/login.html' && parsed.pathname !== '/signup.html') return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {}
    return '/#listings';
  };
  async function hasSession() {
    try { await fetch('/api/me', { cache: 'no-store' }).then(async r => { if (!r.ok) throw new Error(); return r.json(); }); location.replace(nextUrl()); }
    catch {}
  }
  hasSession();
  form.addEventListener('submit', async event => {
    event.preventDefault(); error.hidden = true;
    const data = Object.fromEntries(new FormData(form).entries());
    if (mode === 'signup' && data.password !== data.confirmPassword) { error.textContent = 'Those passwords do not match.'; error.hidden = false; return; }
    delete data.confirmPassword;
    button.disabled = true; button.textContent = mode === 'signup' ? 'Creating account…' : 'Logging in…';
    try {
      const response = await fetch(`/api/auth/${mode}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data), cache: 'no-store' });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Please try again.');
      location.assign(nextUrl());
    } catch (e) { error.textContent = e.message; error.hidden = false; }
    finally { button.disabled = false; button.innerHTML = `${mode === 'signup' ? 'Create account' : 'Log in'} <span>↗</span>`; }
  });
})();
