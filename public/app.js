(() => {
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const api = async (url, options = {}) => {
    const isForm = options.body instanceof FormData;
    const res = await fetch(url, { ...options, headers: { ...(options.body && !isForm ? { 'content-type': 'application/json' } : {}), ...options.headers } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
    return data;
  };
  const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtDate = (s) => { const d = new Date(`${s}T12:00:00`); return Number.isNaN(+d) ? s : new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(d); };
  const fmtTime = (s) => { const d = new Date(s); return Number.isNaN(+d) ? '' : new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(d); };
  let reports = [], filter = 'all', query = '', locationQuery = '', currentLocation = null, currentLocationLabel = '', counts = { all: 0, lost: 0, found: 0 }, activeThread = null, currentUser = null, dashboardCount = 0, toastTimer, searchTimer, reportsRequestId = 0, locationRequestId = 0;
  const reportDialog = $('#report-dialog'), claimDialog = $('#claim-dialog'), threadDialog = $('#thread-dialog');
  const toast = (msg) => { const el = $('#toast'); el.textContent = msg; el.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2800); };
  const iconFor = (r) => {
    const t = `${r.title} ${r.category}`.toLowerCase();
    if (/key|card/.test(t)) return '<span class="photo-placeholder key" aria-hidden="true">⚿</span>';
    if (/bag|backpack|purse/.test(t)) return '<span class="photo-placeholder bag" aria-hidden="true">▣</span>';
    if (/plant|pet/.test(t)) return '<span class="photo-placeholder plant" aria-hidden="true">✳</span>';
    return '<span class="photo-placeholder" aria-hidden="true">✳</span>';
  };
  const listingCard = (r) => {
    const top = r.matches?.[0];
    const image = r.image ? `<img src="${escapeHtml(r.image)}" alt="Photo of ${escapeHtml(r.title)}" loading="lazy">` : iconFor(r);
    return `<article class="report-card"><div class="card-photo">${image}<span class="card-badge ${r.type}">${r.type}</span>${top ? `<span class="match-pill">${top.score}% match</span>` : ''}</div><div class="card-body"><span class="card-category">${escapeHtml(r.category)}</span><h3 class="card-title">${escapeHtml(r.title)}</h3><p class="card-desc">${escapeHtml(r.description)}</p><div class="card-meta"><span>⌖ ${escapeHtml(r.location)}</span><span>◷ ${escapeHtml(fmtDate(r.date))}</span>${r.distanceKm !== null && r.distanceKm !== undefined ? `<span>≈ ${r.distanceKm} km away</span>` : ''}</div>${top ? `<div class="match-row"><span>✳ Could be a match</span><button class="match-open" type="button" data-match="${escapeHtml(top.report.id)}">${escapeHtml(top.report.title)} · ${top.score}% ↗</button></div>` : ''}<div class="card-bottom"><button class="card-action" type="button" data-details="${escapeHtml(r.id)}">View details</button><button class="card-action" type="button" data-claim="${escapeHtml(r.id)}">${r.type === 'lost' ? 'I found this ↗' : 'It’s mine ↗'}</button></div></div></article>`;
  };
  function render() {
    const term = query.toLocaleLowerCase();
    const shown = reports.filter(r => (filter === 'all' || filter === 'nearby' || r.type === filter) && (!term || `${r.title} ${r.description} ${r.location} ${r.category}`.toLocaleLowerCase().includes(term)));
    $('#report-grid').innerHTML = shown.map(listingCard).join('');
    $('#report-grid').setAttribute('aria-busy', 'false');
    $('#all-count').textContent = counts.all;
    $('#lost-count').textContent = counts.lost;
    $('#found-count').textContent = counts.found;
    $('#community-count').textContent = `${counts.all ? counts.all + ' listing' + (counts.all === 1 ? '' : 's') : 'Your neighbors'}`;
    $('#my-count').textContent = String(Math.min(99, dashboardCount));
    const empty = !shown.length;
    $('#empty-state').hidden = !empty;
    $('#report-grid').hidden = empty;
    if (empty && counts.all) { $('#empty-title').textContent = 'No matches just yet.'; $('#empty-text').textContent = 'Try a different search or filter to see more of the board.'; }
    else if (empty) { $('#empty-title').textContent = 'A fresh start.'; $('#empty-text').textContent = 'No listings yet. Be the first to help something find its way home.'; }
  }
  async function loadReports() {
    const requestId = ++reportsRequestId;
    $('#load-error').hidden = true; $('#report-grid').setAttribute('aria-busy', 'true');
    try {
      const params = new URLSearchParams(); if (filter === 'lost' || filter === 'found') params.set('type', filter); if (query.trim()) params.set('q', query.trim()); if (locationQuery.trim()) params.set('location', locationQuery.trim());
      if (currentLocation) { params.set('lat', currentLocation.latitude); params.set('lon', currentLocation.longitude); params.set('radius', $('#nearby-radius').value); if (filter === 'nearby') params.set('nearby', 'true'); }
      const result = await api(`/api/reports?${params}`); if (requestId !== reportsRequestId) return;
      reports = result.reports; counts = result.counts; render();
      if (filter === 'nearby' && currentLocation) $('#nearby-status').textContent = reports.length
        ? `${reports.length} item${reports.length === 1 ? '' : 's'} within ${$('#nearby-radius').value} km of ${currentLocationLabel || 'your approximate location'}.`
        : `No lost or found items within ${$('#nearby-radius').value} km of ${currentLocationLabel || 'this location'}. Try a larger radius or another place.`;
    }
    catch (e) { if (requestId !== reportsRequestId) return; $('#report-grid').setAttribute('aria-busy', 'false'); $('#load-error').hidden = false; if (filter === 'nearby') $('#nearby-status').textContent = e.message; toast(e.message); }
  }
  function showDashboard() {
    if (!currentUser) { window.location.assign('/login.html?next=%2F%23dashboard'); return; }
    const section = $('#dashboard'); section.hidden = false; section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    loadDashboard();
  }
  async function loadDashboard() {
    const root = $('#dashboard-content'); root.innerHTML = '<p>Loading your reports…</p>';
    let dash;
    try { dash = await api('/api/dashboard'); }
    catch (error) { root.innerHTML = `<p class="form-error" role="alert">${escapeHtml(error.message)}</p>`; toast(error.message); return; }
    const myReports = dash.reports || [];
    const ownHtml = myReports.map(r => `<section class="dashboard-report"><h3>${escapeHtml(r.title)} <span class="card-badge ${r.type}">${r.type}</span>${r.status === 'recovered' ? ' <span class="card-badge recovered">handed off</span>' : ''}</h3><p>⌖ ${escapeHtml(r.location)} · ${escapeHtml(fmtDate(r.date))} · ${r.claims.length} verified conversation${r.claims.length === 1 ? '' : 's'}</p></section>`).join('');
    const conversations = dash.conversations || [];
    const conversationHtml = conversations.map(c => `<section class="dashboard-report conversation-report"><h3>${escapeHtml(c.itemTitle)} <span class="card-badge found">${c.status === 'completed' ? 'complete' : 'verified'}</span></h3><p>${c.role === 'owner' ? `Your listing · Owner check by ${escapeHtml(c.finderName)}` : 'You passed the Owner Check for this listing.'}</p><div class="owner-thread"><div class="owner-thread-head"><strong>${c.status === 'completed' ? 'Handoff complete' : 'Recovery conversation'}</strong><button type="button" data-open-thread="${escapeHtml(c.id)}" data-role="${escapeHtml(c.role)}">Open conversation ↗</button></div><small>Last message ${escapeHtml(fmtTime(c.messages.at(-1)?.at || c.createdAt))}</small></div></section>`).join('');
    dashboardCount = myReports.length + conversations.length; $('#my-count').textContent = String(Math.min(99, dashboardCount));
    $('#profile-summary').textContent = `${currentUser.name} · ${currentUser.email}`;
    const activity = `${ownHtml ? `<h3 class="dashboard-section-title">Your listings</h3>${ownHtml}` : ''}${conversationHtml ? `<h3 class="dashboard-section-title">Messages &amp; recovery</h3>${conversationHtml}` : ''}`;
    root.innerHTML = activity || "<div class=\"empty-state\"><span>✳</span><h3>Your reports will live here.</h3><p>Verified recovery conversations and reports you've posted show up here.</p><button class=\"button button-dark\" data-open-report type=\"button\">Post an item ↗</button></div>";
  }
  function openThread(id, role) {
    activeThread = { id, role };
    $('#thread-contact').textContent = role === 'finder' ? 'You passed the owner check. Use this private thread to agree on a safe public handoff.' : 'Someone passed your private owner check. Coordinate a safe handoff in this private thread.';
    $('#thread-heading').innerHTML = 'Let’s bring it <em>home.</em>';
    refreshThread(); threadDialog.showModal();
  }
  async function refreshThread() {
    const thread = activeThread;
    if (!thread || !currentUser) return;
    const userId = currentUser.id;
    try {
      const { claim } = await api(`/api/claims/${encodeURIComponent(thread.id)}`);
      if (activeThread !== thread || !currentUser || Number(currentUser.id) !== Number(userId)) return;
      $('#thread-heading').innerHTML = `${escapeHtml(claim.itemTitle)} <em>handoff.</em>`;
      $('#message-list').innerHTML = claim.messages.map(m => {
        const mine = m.senderId != null && Number(m.senderId) === Number(currentUser?.id);
        return `<div class="message-bubble ${m.from === 'system' ? 'system' : (mine ? 'mine' : '')}">${escapeHtml(m.text)}<span class="message-time">${escapeHtml(fmtTime(m.at))}</span></div>`;
      }).join('');
      $('#message-list').scrollTop = $('#message-list').scrollHeight;
      if (thread.role === 'finder') $('#thread-contact').textContent = `Owner contact: ${claim.contact || 'Use this private conversation to arrange a handoff.'}`;
      $('#complete-button').hidden = claim.status === 'completed';
      $('#message-text').disabled = claim.status === 'completed';
      $('#message-form button[type=submit]').disabled = claim.status === 'completed';
      $('#complete-note').hidden = claim.status !== 'completed';
    } catch (e) { if (activeThread === thread && currentUser) toast(e.message); }
  }
  async function openClaim(report) {
    if (!currentUser) { window.location.assign('/login.html?next=%2F%23listings'); return; }
    $('#details-dialog').close();
    $('#claim-form').reset(); $('#claim-error').hidden = true;
    const verifyButton = $('#claim-form .submit-button'); verifyButton.disabled = false;
    $('#claim-form [name=reportId]').value = report.id;
    $('#claim-context').textContent = `The details for “${report.title}” stay private until your answer checks out.`;
    claimDialog.showModal();
    $('#private-question span').textContent = 'Loading the owner’s private question…';
    try {
      const result = await api(`/api/questions?reportId=${encodeURIComponent(report.id)}`);
      if (result.verified && result.claimId) {
        claimDialog.close(); showDashboard(); openThread(result.claimId, 'finder');
        toast('Owner Check already verified. Your recovery conversation is here.');
        return;
      }
      const { question } = result;
      $('#private-question span').textContent = question;
      $('#private-question input[name=answer]').focus();
    } catch (e) { $('#private-question span').textContent = e.message; $('#claim-error').textContent = e.message; $('#claim-error').hidden = false; verifyButton.disabled = true; }
  }

  $('#report-grid').addEventListener('click', (e) => {
    const claim = e.target.closest('[data-claim]');
    if (claim) { const r = reports.find(x => x.id === claim.dataset.claim); if (r) openClaim(r); return; }
    const details = e.target.closest('[data-details]');
    if (details) { loadDetails(details.dataset.details); return; }
    const match = e.target.closest('[data-match]');
    if (match) { loadDetails(match.dataset.match); }
  });
  $('#search').addEventListener('input', e => { query = e.target.value; clearTimeout(searchTimer); searchTimer = setTimeout(loadReports, 220); });
  $('#search').addEventListener('keydown', e => { if (e.key === 'Escape') { e.target.value = ''; query = ''; loadReports(); } });
  document.addEventListener('keydown', e => { if (e.key === '/' && !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName) && !reportDialog.open && !claimDialog.open && !threadDialog.open) { e.preventDefault(); $('#search').focus(); } });
  $('#retry').addEventListener('click', loadReports);
  $('#my-items').addEventListener('click', showDashboard);
  document.addEventListener('click', e => {
    const details = e.target.closest('#details-content [data-details]'); if (details) { loadDetails(details.dataset.details); return; }
    const detailsClaim = e.target.closest('#details-content [data-claim]'); if (detailsClaim) { const r = reports.find(x => x.id === detailsClaim.dataset.claim); if (r) openClaim(r); return; }
    const opener = e.target.closest('[data-open-report]'); if (opener) { if (!currentUser) { window.location.assign('/login.html?next=%2F%23listings'); return; } $('#report-error').hidden = true; reportDialog.showModal(); }
    const closer = e.target.closest('[data-close]'); if (closer) closer.closest('dialog').close();
    if (e.target.matches('dialog.modal')) e.target.close();
    const thread = e.target.closest('[data-open-thread]'); if (thread) openThread(thread.dataset.openThread, thread.dataset.role);
  });
  $$('.type-choice').forEach(b => b.addEventListener('click', () => { $$('.type-choice').forEach(x => x.classList.toggle('selected', x === b)); $('#report-form [name=type]').value = b.dataset.type; }));
  const dateInput = $('#report-form [name=date]'); dateInput.valueAsDate = new Date(); dateInput.max = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  let photoData = '', imageSignature = '', photoFile = null;
  $('#report-form [name=photo]').addEventListener('change', async (e) => {
    const f = e.target.files[0]; photoData = ''; imageSignature = ''; photoFile = null; $('#photo-preview').hidden = true; $('#photo-preview').textContent = '';
    if (!f) return;
    if (!/^image\/(jpeg|png|webp)$/.test(f.type)) { e.target.value = ''; toast('Choose a JPEG, PNG, or WebP photo.'); return; }
    try {
      const bitmap = await createImageBitmap(f); const scale = Math.min(1, 600 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas'); canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height); bitmap.close();
      const blob = await new Promise((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('Image conversion failed.')), 'image/jpeg', .74));
      photoFile = new File([blob], 'item.jpg', { type: 'image/jpeg' });
      photoData = canvas.toDataURL('image/jpeg', .74);
      const thumb = document.createElement('canvas'); thumb.width = 8; thumb.height = 8;
      const thumbContext = thumb.getContext('2d', { willReadFrequently: true }); thumbContext.drawImage(canvas, 0, 0, 8, 8);
      imageSignature = [...thumbContext.getImageData(0, 0, 8, 8).data].filter((_, i) => i % 4 !== 3).map(n => n.toString(16).padStart(2, '0')).join('');
      const img = document.createElement('img'); img.src = photoData; img.alt = 'Selected item photo preview'; $('#photo-preview').append(img); $('#photo-preview').hidden = false;
    } catch { e.target.value = ''; toast('That image could not be opened. Try another photo.'); }
  });
  $('#report-form').addEventListener('submit', async (e) => {
    e.preventDefault(); const form = e.currentTarget, button = $('.submit-button', form), err = $('#report-error');
    err.hidden = true; button.disabled = true; button.textContent = 'Posting…';
    const data = new FormData(form); data.delete('photo'); if (photoFile) { data.append('photo', photoFile); data.set('imageSignature', imageSignature); }
    try {
      const out = await api('/api/reports', { method: 'POST', body: data });
      form.reset(); photoData = ''; imageSignature = ''; photoFile = null; $('#photo-preview').hidden = true; $$('.type-choice').forEach((x, i) => x.classList.toggle('selected', i === 0)); form.elements.namedItem('type').value = 'lost'; dateInput.valueAsDate = new Date();
      reportDialog.close(); toast('Your listing is on the board. Fingers crossed ✳'); await loadReports(); await loadDashboard();
    } catch (error) { err.textContent = error.message; err.hidden = false; }
    finally { button.disabled = false; button.innerHTML = 'Post to the board <span>↗</span>'; }
  });
  $('#claim-form').addEventListener('submit', async (e) => {
    e.preventDefault(); const form = e.currentTarget, button = $('.submit-button', form), err = $('#claim-error');
    err.hidden = true; button.disabled = true; button.textContent = 'Checking privately…';
    const data = Object.fromEntries(new FormData(form).entries());
    try {
      const out = await api('/api/claims', { method: 'POST', body: JSON.stringify(data) });
      claimDialog.close(); showDashboard(); openThread(out.claimId, 'finder'); toast('Owner check passed. Use the private thread to arrange a handoff.');
    } catch (error) { err.textContent = error.message; err.hidden = false; }
    finally { button.disabled = false; button.innerHTML = 'Verify and see recovery details <span>↗</span>'; }
  });
  $('#message-form').addEventListener('submit', async (e) => {
    e.preventDefault(); if (!activeThread) return;
    const input = $('#message-text'), button = $('button', e.currentTarget), text = input.value.trim(); if (!text) return;
    button.disabled = true;
    try {
      await api(`/api/claims/${encodeURIComponent(activeThread.id)}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
      input.value = ''; await refreshThread(); await loadDashboard();
    } catch (error) { toast(error.message); }
    finally { button.disabled = false; input.focus(); }
  });
  $('#complete-button').addEventListener('click', async () => {
    if (!activeThread || !confirm('Mark this item handoff as complete? The conversation will become read-only.')) return;
    const button = $('#complete-button'); button.disabled = true; button.textContent = 'Saving…';
    try {
      await api(`/api/claims/${encodeURIComponent(activeThread.id)}/complete`, { method: 'POST', body: JSON.stringify({}) });
      await refreshThread(); await loadDashboard(); await loadReports(); toast('Handoff marked complete. Thank you!');
    } catch (e) { toast(e.message); }
    finally { button.disabled = false; button.textContent = 'Mark handoff complete'; }
  });

  async function loadDetails(id) {
    const target = $('#details-content'); target.innerHTML = '<p>Loading report…</p>'; if (!$('#details-dialog').open) $('#details-dialog').showModal();
    try {
      const { report } = await api(`/api/reports/${encodeURIComponent(id)}`);
      const image = report.image ? `<img class="detail-image" src="${escapeHtml(report.image)}" alt="Photo of ${escapeHtml(report.title)}">` : '';
      const matches = report.matches.length ? `<div class="detail-matches"><h3>Possible matches</h3>${report.matches.map(m => `<button class="detail-match" data-details="${escapeHtml(m.report.id)}" type="button"><span>${escapeHtml(m.report.title)}</span><strong>${m.score}%</strong></button>`).join('')}</div>` : '';
      const recoveryStatus = report.status === 'recovered' ? '<p class="form-footnote">This item has already been handed off and is kept in report history.</p>' : `<button class="button button-dark detail-claim" data-claim="${escapeHtml(report.id)}" type="button">${report.type === 'lost' ? 'I found this ↗' : 'It’s mine ↗'}</button>`;
      target.innerHTML = `${image}<span class="card-badge ${report.type}">${escapeHtml(report.type)}</span>${report.status === 'recovered' ? ' <span class="card-badge recovered">handed off</span>' : ''}<p class="card-category">${escapeHtml(report.category)}</p><h2 id="details-heading">${escapeHtml(report.title)}</h2><p>${escapeHtml(report.description)}</p><p>⌖ ${escapeHtml(report.location)} · ◷ ${escapeHtml(fmtDate(report.date))}</p>${matches}${recoveryStatus}`;
    } catch (e) { target.innerHTML = `<p class="form-error">${escapeHtml(e.message)}</p>`; }
  }
  function updateAuthNav() {
    $('#logged-out-nav').hidden = Boolean(currentUser);
    $('#logged-in-nav').hidden = !currentUser;
    if (currentUser) $('#profile-name').textContent = currentUser.name;
  }
  async function loadAccount() {
    try { currentUser = (await api('/api/me')).user; }
    catch { currentUser = null; }
    updateAuthNav();
    if (currentUser) {
      try {
        const ownerKeys = JSON.parse(localStorage.getItem('findmateOwnerKeys') || '[]');
        const oldKey = localStorage.getItem('findmateOwnerKey');
        if (oldKey && !ownerKeys.includes(oldKey)) ownerKeys.push(oldKey);
        const claims = JSON.parse(localStorage.getItem('findmateClaims') || '[]');
        if (ownerKeys.length || claims.length) {
          await api('/api/auth/migrate-legacy', { method: 'POST', body: JSON.stringify({ ownerKeys, claims }) });
          localStorage.removeItem('findmateOwnerKeys'); localStorage.removeItem('findmateOwnerKey'); localStorage.removeItem('findmateClaims');
        }
      } catch {}
    }
    if (currentUser && location.hash === '#dashboard') showDashboard();
  }
  $('#logout').addEventListener('click', async () => {
    const button = $('#logout'); button.disabled = true; button.textContent = 'Logging out…';
    try { await api('/api/auth/logout', { method: 'POST', body: JSON.stringify({}) }); currentUser = null; activeThread = null; dashboardCount = 0; $('#dashboard').hidden = true; $('#dashboard-content').replaceChildren(); [reportDialog, claimDialog, threadDialog].forEach(dialog => { if (dialog.open) dialog.close(); }); updateAuthNav(); render(); toast('You are logged out.'); }
    catch (e) { toast(e.message); }
    finally { button.disabled = false; button.textContent = 'Log out'; }
  });
  function useBrowserLocation(onSuccess, onError) {
    if (!navigator.geolocation) { onError('Location permission is not available in this browser. You can search by place or coordinates instead.'); return; }
    navigator.geolocation.getCurrentPosition(position => onSuccess({ latitude: Number(position.coords.latitude.toFixed(2)), longitude: Number(position.coords.longitude.toFixed(2)) }), error => {
      const message = error.code === 1 ? 'Location permission was declined. Search by neighborhood or enter coordinates instead.' : 'Could not get your location. Search by neighborhood or enter coordinates instead.';
      onError(message);
    }, { enableHighAccuracy: false, timeout: 9000, maximumAge: 60_000 });
  }
  function selectFilter(next) {
    filter = next; $$('.filter').forEach(button => button.classList.toggle('active', button.dataset.filter === next));
  }
  $$('.filter').forEach(button => button.addEventListener('click', () => {
    locationRequestId++;
    if (button.dataset.filter !== 'nearby') { selectFilter(button.dataset.filter); loadReports(); return; }
    selectFilter('nearby');
    if (currentLocation) { $('#nearby-status').textContent = `Showing items within ${$('#nearby-radius').value} km. Your approximate location is not saved.`; loadReports(); return; }
    reportsRequestId++; reports = []; render(); $('#report-grid').setAttribute('aria-busy', 'true');
    if (locationQuery) { $('#nearby-status').textContent = 'For distance sorting, enter coordinates or allow approximate browser location.'; selectFilter('all'); $('#report-grid').setAttribute('aria-busy', 'false'); return; }
    $('#nearby-status').textContent = 'Waiting for location permission…';
    const requestId = ++locationRequestId;
    useBrowserLocation(coords => { if (requestId !== locationRequestId || filter !== 'nearby') return; currentLocation = coords; currentLocationLabel = 'your approximate location'; $('#nearby-status').textContent = `Searching within ${$('#nearby-radius').value} km. Location rounded to about 1 km and not saved.`; loadReports(); }, message => { if (requestId !== locationRequestId) return; selectFilter('all'); $('#nearby-status').textContent = message; $('#report-grid').setAttribute('aria-busy', 'false'); toast(message); loadReports(); });
  }));
  $('#location-search').addEventListener('input', () => {
    locationRequestId++;
    currentLocation = null; currentLocationLabel = '';
    if (filter === 'nearby') { reportsRequestId++; selectFilter('all'); $('#report-grid').setAttribute('aria-busy', 'false'); loadReports(); }
    $('#nearby-status').textContent = 'Submit the location to search nearby. Nothing is looked up while you type.';
  });
  $('#nearby-search-form').addEventListener('submit', async event => {
    event.preventDefault();
    const requestId = ++locationRequestId;
    const value = $('#location-search').value.trim(), status = $('#nearby-status'), button = $('#nearby-search-button');
    if (value.length < 3) { status.textContent = 'Enter a place name (at least 3 characters) or a latitude, longitude pair.'; $('#location-search').focus(); return; }
    const pair = value.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (pair && (Number(pair[1]) < -90 || Number(pair[1]) > 90 || Number(pair[2]) < -180 || Number(pair[2]) > 180)) { status.textContent = 'Those coordinates are outside the valid latitude/longitude range.'; return; }
    currentLocation = null; currentLocationLabel = ''; selectFilter('nearby'); reportsRequestId++; reports = []; render(); $('#report-grid').setAttribute('aria-busy', 'true');
    button.disabled = true; button.textContent = pair ? 'Searching…' : 'Finding place…'; status.textContent = pair ? 'Searching near the coordinates you entered…' : 'Looking up this place with OpenStreetMap…';
    try {
      let coords, placeName = '';
      if (pair) coords = { latitude: Number(Number(pair[1]).toFixed(2)), longitude: Number(Number(pair[2]).toFixed(2)) };
      else { const result = await api('/api/geocode', { method: 'POST', body: JSON.stringify({ place: value }) }); coords = { latitude: result.latitude, longitude: result.longitude }; placeName = result.displayName; }
      if (requestId !== locationRequestId) return;
      currentLocation = coords; currentLocationLabel = placeName || `${coords.latitude}, ${coords.longitude}`; locationQuery = ''; selectFilter('nearby');
      status.textContent = `Searching within ${$('#nearby-radius').value} km of ${placeName || `${coords.latitude}, ${coords.longitude}`}. Search coordinates are temporary.`;
      await loadReports();
    } catch (error) { if (requestId === locationRequestId) { status.textContent = error.message; $('#report-grid').setAttribute('aria-busy', 'false'); toast(error.message); } }
    finally { button.disabled = false; button.textContent = 'Find nearby'; }
  });
  $('#nearby-radius').addEventListener('change', () => { if (filter === 'nearby') loadReports(); });
  $('#clear-location').addEventListener('click', () => { locationRequestId++; $('#location-search').value = ''; locationQuery = ''; currentLocation = null; currentLocationLabel = ''; $('#nearby-status').textContent = 'Location cleared. Browse all reports or search by item.'; if (filter === 'nearby') selectFilter('all'); loadReports(); });
  $('#report-geo').addEventListener('click', () => {
    const button = $('#report-geo'), status = $('#report-geo-status'); button.disabled = true; button.textContent = 'Getting approximate location…';
    useBrowserLocation(coords => { $('#report-form [name=latitude]').value = coords.latitude; $('#report-form [name=longitude]').value = coords.longitude; status.textContent = 'Approximate point added (rounded to about 1 km).'; }, message => { status.textContent = message; toast(message); });
    setTimeout(() => { button.disabled = false; button.textContent = 'Use approximate device location'; }, 9500);
  });
  loadAccount().then(loadReports);
})();
