const $ = (selector, root = document) => root.querySelector(selector);
const app = { user: null, requests: [], activeChat: null, refreshTimer: null };
const todayLocal = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtDate = value => { const d = new Date(`${value}T12:00:00`); return Number.isNaN(d.valueOf()) ? value : new Intl.DateTimeFormat(undefined,{weekday:'short',month:'short',day:'numeric'}).format(d); };
const fmtTime = value => ({morning:'Morning',afternoon:'Afternoon',evening:'Early evening'}[value] || value);

async function api(path, options = {}) {
  const response = await fetch(path, { credentials:'same-origin', headers:{'Content-Type':'application/json', ...(options.headers || {})}, ...options });
  let data = {};
  try { data = await response.json(); } catch { data = {}; }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}
function toast(message) {
  const box = $('#toast'); box.textContent = message; box.classList.remove('hidden');
  clearTimeout(toast.timer); toast.timer = setTimeout(() => box.classList.add('hidden'), 4800);
}
function setSignedIn(user) {
  app.user = user;
  $('#auth-panel').classList.toggle('hidden', Boolean(user));
  $('#dashboard').classList.toggle('hidden', !user);
  $('#nav-account').textContent = user ? user.name : 'Sign in';
  $('#hero-join').textContent = user ? 'Go to my plan ↗' : 'Join your neighborhood ↗';
  if (user) {
    $('#hello-title').textContent = `Hello, ${user.name}.`;
    $('#area-label').textContent = `Your area: ${user.area}`;
    $('#post-form').elements.date.min = todayLocal();
    const max = new Date(); max.setDate(max.getDate()+14);
    $('#post-form').elements.date.max = `${max.getFullYear()}-${String(max.getMonth()+1).padStart(2,'0')}-${String(max.getDate()).padStart(2,'0')}`;
    refreshDashboard();
    clearInterval(app.refreshTimer); app.refreshTimer = setInterval(refreshDashboard, 15000);
  } else {
    clearInterval(app.refreshTimer); app.refreshTimer = null; app.requests = []; app.activeChat = null;
  }
}

async function refreshDashboard() {
  if (!app.user) return;
  try {
    const [mine, matches, requests] = await Promise.all([api('/api/my-post'), api('/api/posts'), api('/api/requests')]);
    renderMyPost(mine.post);
    renderMatches(matches.posts);
    app.requests = requests.requests;
    renderRequests(app.requests);
    if (app.activeChat) await refreshChat();
  } catch (error) { if (error.message.includes('sign in')) setSignedIn(null); else toast(error.message); }
}

function renderMyPost(post) {
  const box = $('#my-plan'), form = $('#post-form');
  if (!post) { box.innerHTML = ''; form.classList.remove('hidden'); return; }
  form.classList.add('hidden');
  box.innerHTML = `<div class="current-plan"><strong>${esc(post.title)}</strong><span>${post.intent === 'need' ? 'Looking for company' : 'Offering company'} · ${esc(fmtDate(post.date))} · ${esc(fmtTime(post.time))}</span><p>${esc(post.details)}</p><span>${esc(post.venue)} · ${esc(post.area)}</span><br><button class="text-button" id="close-plan" type="button">Close this plan</button></div>`;
  $('#close-plan').addEventListener('click', async () => {
    if (!confirm('Close your plan? You can post a new one afterward.')) return;
    try { await api('/api/posts/close',{method:'POST',body:'{}'}); toast('Your plan is closed.'); await refreshDashboard(); }
    catch (error) { toast(error.message); }
  });
}

function renderMatches(posts) {
  const box = $('#matches');
  if (!posts.length) { box.innerHTML = '<p class="empty-state">No complementary plans are posted in your area yet. Check back later, or share your plan with someone you trust.</p>'; return; }
  box.innerHTML = posts.map(post => `<article class="match-card"><div class="match-meta"><span>${esc(post.person.name)} · ${esc(post.person.area)}</span><span>${esc(fmtDate(post.date))}</span></div><h4>${esc(post.title)}</h4><p>${esc(post.details)}</p><div class="match-meta"><span>${esc(fmtTime(post.time))}</span><span class="match-place">${esc(post.venue)} · public place</span></div><div class="match-actions"><button class="button button-small say-hello" data-post="${esc(post.id)}" data-title="${esc(post.title)}" type="button">Say hello</button><button class="text-button report-member" data-user="${esc(post.person.id)}" data-name="${esc(post.person.name)}" type="button">Report</button></div></article>`).join('');
  box.querySelectorAll('.say-hello').forEach(button => button.addEventListener('click', () => {
    $('#hello-form').elements.postId.value = button.dataset.post;
    $('#hello-post-title').textContent = button.dataset.title;
    $('#hello-form').elements.message.value = '';
    $('#hello-dialog').showModal();
  }));
  box.querySelectorAll('.report-member').forEach(button => button.addEventListener('click', () => reportMember(button.dataset.user, button.dataset.name)));
}

function renderRequests(requests) {
  const box = $('#requests');
  if (!requests.length) { box.innerHTML = '<p class="empty-state">No requests yet. When someone replies to your plan, you’ll see it here.</p>'; return; }
  box.innerHTML = requests.map(request => {
    const direction = request.side === 'sent' ? 'You said hello to' : 'Hello from';
    const pendingActions = request.status === 'pending' && request.side === 'received' ? `<div class="request-actions"><button class="button button-small respond" data-id="${esc(request.id)}" data-status="accepted">Accept</button><button class="text-button respond" data-id="${esc(request.id)}" data-status="declined">Decline</button><button class="text-button report-member" data-user="${esc(request.other?.id)}" data-name="${esc(request.other?.name)}">Report</button></div>` : '';
    const chatButton = request.status === 'accepted' ? `<div class="request-actions"><button class="button button-small open-chat" data-id="${esc(request.id)}" data-user="${esc(request.other.id)}" data-name="${esc(request.other.name)}">Open private conversation</button></div>` : '';
    return `<article class="request-card"><div class="request-card-head"><h4>${esc(direction)} ${esc(request.other?.name || 'a neighbor')}</h4><span class="status">${esc(request.status)}</span></div><p><strong>${esc(request.post?.title || 'Plan')}</strong> · ${esc(request.post ? fmtDate(request.post.date) : '')}<br>${esc(request.message)}</p>${pendingActions}${chatButton}</article>`;
  }).join('');
  box.querySelectorAll('.respond').forEach(button => button.addEventListener('click', async () => {
    try { await api(`/api/requests/${button.dataset.id}/respond`,{method:'POST',body:JSON.stringify({status:button.dataset.status})}); toast(button.dataset.status === 'accepted' ? 'You’re connected. You can now talk here.' : 'Request declined.'); await refreshDashboard(); }
    catch (error) { toast(error.message); }
  }));
  box.querySelectorAll('.open-chat').forEach(button => button.addEventListener('click', () => openChat(button.dataset.id, button.dataset.user, button.dataset.name)));
  box.querySelectorAll('.report-member').forEach(button => button.addEventListener('click', () => reportMember(button.dataset.user, button.dataset.name)));
}

async function reportMember(userId, name) {
  if (!userId) return;
  const reason = prompt(`Tell us what happened with ${name || 'this member'}. Your report will block them from contacting you again.`);
  if (!reason) return;
  try { await api('/api/report',{method:'POST',body:JSON.stringify({userId,reason})}); toast('Report saved and this member blocked.'); await refreshDashboard(); }
  catch (error) { toast(error.message); }
}

async function openChat(requestId, userId, name) {
  app.activeChat = { requestId, userId, name };
  $('#chat-title').textContent = `A note to ${name}`;
  $('#chat-form').elements.requestId.value = requestId;
  $('#chat-text').value = '';
  $('#chat-dialog').showModal();
  await refreshChat();
}
async function refreshChat() {
  if (!app.activeChat || !$('#chat-dialog').open) return;
  try {
    const result = await api(`/api/messages?requestId=${encodeURIComponent(app.activeChat.requestId)}`);
    const box = $('#chat-messages');
    box.innerHTML = result.messages.length ? result.messages.map(m => `<div class="chat-bubble ${m.mine?'mine':''}">${esc(m.text)}<small>${esc(new Date(m.createdAt).toLocaleString())}</small></div>`).join('') : '<p class="empty-state">You’re connected. Send a friendly hello to work out the details.</p>';
    box.scrollTop = box.scrollHeight;
  } catch (error) { toast(error.message); $('#chat-dialog').close(); app.activeChat = null; }
}

$('#signup-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget, data = new FormData(form);
  try {
    const result = await api('/api/signup',{method:'POST',body:JSON.stringify({name:data.get('name'),email:data.get('email'),area:data.get('area'),password:data.get('password'),adult:data.has('adult'),agree:data.has('agree')})});
    form.reset(); setSignedIn(result.user); document.querySelector('#join').scrollIntoView({behavior:'smooth'}); toast('Welcome. Add your first plan when you’re ready.');
  } catch (error) { toast(error.message); }
});
$('#login-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget, data = new FormData(form);
  try { const result = await api('/api/login',{method:'POST',body:JSON.stringify({email:data.get('email'),password:data.get('password')})}); form.reset(); setSignedIn(result.user); document.querySelector('#join').scrollIntoView({behavior:'smooth'}); toast(`Welcome back, ${result.user.name}.`); }
  catch (error) { toast(error.message); }
});
$('#post-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget, data = new FormData(form);
  try { await api('/api/posts',{method:'POST',body:JSON.stringify({intent:data.get('intent'),title:data.get('title'),details:data.get('details'),date:data.get('date'),time:data.get('time'),venue:data.get('venue')})}); form.reset(); form.elements.date.min = todayLocal(); toast('Your plan is up for neighbors in your area.'); await refreshDashboard(); }
  catch (error) { toast(error.message); }
});
$('#hello-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget, data = new FormData(form);
  try { await api('/api/requests',{method:'POST',body:JSON.stringify({postId:data.get('postId'),message:data.get('message')})}); $('#hello-dialog').close(); toast('Your hello was sent privately.'); await refreshDashboard(); }
  catch (error) { toast(error.message); }
});
$('#chat-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget, data = new FormData(form);
  try { await api('/api/messages',{method:'POST',body:JSON.stringify({requestId:data.get('requestId'),text:data.get('text')})}); form.elements.text.value = ''; await refreshChat(); }
  catch (error) { toast(error.message); }
});
$('#nav-account').addEventListener('click', () => { document.querySelector('#join').scrollIntoView({behavior:'smooth'}); if (!app.user) setTimeout(() => $('#login-form').elements.email.focus(), 450); });
$('#hero-join').addEventListener('click', () => { if (app.user) document.querySelector('#join').scrollIntoView({behavior:'smooth'}); });
$('#logout-button').addEventListener('click', async () => { try { await api('/api/logout',{method:'POST',body:'{}'}); setSignedIn(null); toast('You’re signed out.'); } catch (error) { toast(error.message); } });
$('#delete-account-button').addEventListener('click', async () => {
  if (!confirm('Delete your account, plan, introduction requests, and conversations permanently?')) return;
  const password = prompt('Enter your password to confirm account deletion.');
  if (password === null) return;
  try { await api('/api/account',{method:'DELETE',body:JSON.stringify({password})}); setSignedIn(null); toast('Your account and connected data were deleted.'); }
  catch (error) { toast(error.message); }
});
$('#report-button').addEventListener('click', async () => {
  if (!app.activeChat) return;
  const {userId,name} = app.activeChat;
  await reportMember(userId,name); $('#chat-dialog').close(); app.activeChat = null;
});
$('#block-button').addEventListener('click', async () => {
  if (!app.activeChat || !confirm(`Block ${app.activeChat.name}? You won’t see each other’s plans or messages.`)) return;
  try { await api('/api/block',{method:'POST',body:JSON.stringify({userId:app.activeChat.userId})}); $('#chat-dialog').close(); app.activeChat = null; toast('Member blocked.'); await refreshDashboard(); }
  catch (error) { toast(error.message); }
});
$('#chat-dialog').addEventListener('close', () => { app.activeChat = null; });

api('/api/me').then(result => { if (result.user) setSignedIn(result.user); }).catch(error => toast(error.message));
