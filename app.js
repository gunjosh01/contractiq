const $ = s => document.querySelector(s), esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms)), E = window.CIQ, H = { 'X-Requested-With': 'ContractIQ' };
let docs = [], sel = new Set(), tab = 'ov', B = null, flashKey = null;

// ---------- intro video ----------
(function () {
  const intro = $('#intro'), v = $('#vid'); let fin = false; const done = () => { if (fin) return; fin = true; intro.classList.add('out'); setTimeout(() => intro.remove(), 700); try { sessionStorage.setItem('ciq_intro', '1') } catch (e) {} v.pause(); };
  if (sessionStorage.getItem('ciq_intro') || /nointro/.test(location.search)) { intro.remove(); return; }
  $('#skip').onclick = $('#enter').onclick = done; document.addEventListener('keydown', e => { if (e.key === 'Escape') done() });
  $('#mute').onclick = () => { v.muted = !v.muted; $('#mute').textContent = v.muted ? 'Sound on' : 'Sound off'; if (!v.muted) v.play() };
  v.onended = () => { const e = $('#enter'); e && e.classList.add('show'); setTimeout(done, 2500) }; setTimeout(() => { const e = $('#enter'); e && e.classList.add('show') }, 3000);
  v.onerror = done; v.play && v.play().catch(() => { const e = $('#enter'); e && e.classList.add('show') });
})();

// ---------- backends: same interface, in-browser or Python server ----------
const KEY = 'ciq_v1';
const store = { load() { try { return JSON.parse(localStorage.getItem(KEY)) || { docs: [], chunks: {} } } catch (e) { return { docs: [], chunks: {} } } }, save(d) { localStorage.setItem(KEY, JSON.stringify(d)) } };
const withVec = c => (c.vec || (c.vec = E.hashVec(c.heading + ' ' + c.text)), c);
function localChunks(ids) { const d = store.load(); return (ids && ids.length ? ids : d.docs.map(x => x.id)).flatMap(id => (d.chunks[id] || []).map(c => withVec({ ...c, doc_id: id }))); }
const browserB = {
  name: 'in-browser', async docs() { return store.load().docs },
  async add(name, pages) { const cl = E.parseClauses(pages, name); if (!cl.length) throw new Error('No readable clauses found. Scanned PDFs need OCR first.');
    const d = store.load(), id = Math.random().toString(16).slice(2, 12); d.docs.unshift({ id, name, pages: pages.length, n: cl.length }); d.chunks[id] = cl.map(({ contract, number, heading, page, text }) => ({ contract, number, heading, page, text }));
    try { store.save(d) } catch (e) { throw new Error('Browser storage is full. Delete a contract and retry.') } return { id, clauses: cl.length } },
  async del(id) { const d = store.load(); d.docs = d.docs.filter(x => x.id !== id); delete d.chunks[id]; store.save(d) },
  async wipe() { localStorage.removeItem(KEY) },
  async ask(q, ids) { return { ...E.answer(q, E.search(localChunks(ids), q)), disclaimer: E.DISCLAIMER } },
  async risks(id) { return { risks: E.riskScan(localChunks([id])), disclaimer: E.DISCLAIMER } },
  async summary(id) { return { summary: E.summarize(localChunks([id])), disclaimer: E.DISCLAIMER } },
  async clauses(id) { return localChunks([id]).map(c => ({ number: c.number, heading: c.heading, page: c.page, text: c.text })) },
  async compare(ids) { const by = {}; docs.filter(d => ids.includes(d.id)).forEach(d => by[d.name] = localChunks([d.id])); return { rows: E.compare(by), commentary: null, disclaimer: E.DISCLAIMER } }
};
async function sapi(u, o = {}) { const r = await fetch(u, { credentials: 'same-origin', ...o, headers: { 'Content-Type': 'application/json', ...H, ...(o.headers || {}) } }); const d = await r.json(); if (!r.ok) throw new Error(d.detail || 'Request failed'); return d }
const serverB = {
  name: 'server', docs: () => sapi('/api/docs'),
  async add(name, pages, file) { const fd = new FormData(); fd.append('files', file); const r = await (await fetch('/api/upload', { method: 'POST', body: fd, credentials: 'same-origin', headers: H })).json(); const x = Array.isArray(r) ? r[0] : { error: r.detail }; if (x.error) throw new Error(x.error); return x },
  del: id => sapi('/api/docs/' + id, { method: 'DELETE' }), async wipe() { for (const d of docs) await sapi('/api/docs/' + d.id, { method: 'DELETE' }) },
  ask: (q, ids) => sapi('/api/ask', { method: 'POST', body: JSON.stringify({ question: q, doc_ids: ids }) }), risks: id => sapi('/api/risks/' + id), summary: id => sapi('/api/summary/' + id), clauses: id => sapi('/api/clauses/' + id),
  compare: ids => sapi('/api/compare', { method: 'POST', body: JSON.stringify({ doc_ids: ids }) })
};
async function pickBackend() { try { const r = await fetch('/api/health', { credentials: 'same-origin' }); if (r.ok && (await r.json()).ok) return serverB } catch (e) {} return browserB }

// ---------- file reading ----------
async function pdfPages(file) {
  if (!window.pdfjsLib) throw new Error('PDF reader failed to load. Check that static/vendor/pdf.min.js exists.');
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise; if (pdf.numPages > 300) throw new Error('More than 300 pages.');
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) { const tc = await (await pdf.getPage(i)).getTextContent(); let lines = [], cur = '', y0 = null;
    for (const it of tc.items) { const y = Math.round(it.transform[5]); if (y0 !== null && Math.abs(y - y0) > 3) { lines.push(cur); cur = '' } cur += (cur && !cur.endsWith(' ') && !it.str.startsWith(' ') ? ' ' : '') + it.str; y0 = y } lines.push(cur); pages.push(lines.join('\n')) }
  if (pages.join('').trim().length < 40) throw new Error('No text found. This looks like a scanned PDF and needs OCR first.'); return pages;
}
const SAMPLES = {
  'Employment_Agreement_A.txt': `EMPLOYMENT AGREEMENT\nThis Agreement is made between Northwind Labs Inc. and Jane Doe, effective January 1, 2026.\n1. Term\nThis Agreement shall continue for a term of 24 months and renews automatically for successive 12 month periods unless cancelled.\n2. Compensation\nThe Company shall pay the Employee a salary of $90,000 per year, payable monthly within 5 days of month end.\n3. Confidentiality\nThe Employee shall keep all Confidential Information secret during and after employment.\n4. Termination\nThe Company may terminate this Agreement at any time at its sole discretion. The Employee must give 90 days written notice.\n5. Non-Compete\nThe Employee shall not work for any competitor for 24 months after termination.\n6. Liability\nThe Employee shall indemnify the Company against all losses, with unlimited liability.`,
  'Employment_Agreement_B.txt': `EMPLOYMENT AGREEMENT\nThis Agreement is made between Contoso Ltd. and Jane Doe, effective January 1, 2026.\n1. Term\nThis Agreement shall continue for a term of 12 months.\n2. Compensation\nThe Company shall pay the Employee a salary of $105,000 per year, payable monthly within 5 days of month end.\n3. Confidentiality\nThe Employee shall keep all Confidential Information secret during and after employment.\n4. Termination\nThe Company may terminate this Agreement. The Employee must give 30 days written notice.\n5. Non-Compete\nThe Employee shall not work for any competitor for 6 months after termination.\n6. Liability\nThe Employee shall indemnify the Company against all losses.` };

// ---------- upload flow ----------
const upmsg = (t, err) => { const m = $('#upmsg'); m.textContent = t; m.className = err ? 'err' : '' };
const step = (s, st) => { const e = document.querySelector(`#steps [data-s=${s}]`); e.className = st };
async function ingest(items) { // items: [{name, file?, text?}]
  const steps = $('#steps'); steps.classList.add('on'); const ok = [], bad = []; upmsg('');
  for (const it of items) {
    try {
      ['read', 'find', 'index', 'scan'].forEach(s => step(s, ''));
      step('read', 'do'); let pages, name = it.name.replace(/[^A-Za-z0-9._ \-()]/g, '_').slice(0, 100);
      if (!/\.(pdf|txt)$/i.test(name)) throw new Error('Only PDF or TXT files are supported.');
      if (it.file && it.file.size > 20 * 1024 * 1024) throw new Error('File is over 20 MB.');
      if (it.text != null) pages = it.text.split('\f'); else if (/\.pdf$/i.test(name)) pages = await pdfPages(it.file); else pages = (await it.file.text()).split('\f');
      await sleep(250); step('read', 'ok'); step('find', 'do'); await sleep(250);
      const r = await B.add(name, pages, it.file); step('find', 'ok'); step('index', 'do'); await sleep(250); step('index', 'ok'); step('scan', 'do'); await sleep(250); step('scan', 'ok');
      ok.push(r.id);
    } catch (e) { bad.push(`${it.name}: ${e.message}`) }
  }
  setTimeout(() => steps.classList.remove('on'), 900);
  ok.forEach(id => sel.add(id)); upmsg((ok.length ? `Added ${ok.length} contract${ok.length > 1 ? 's' : ''}. ` : '') + bad.join(' '), bad.length && !ok.length);
  if (ok.length) { sel = new Set(items.length > 1 ? ok : [ok[0]]); tab = 'ov' } await load();
}
$('#file').onchange = e => { ingest([...e.target.files].map(f => ({ name: f.name, file: f }))); e.target.value = '' };
['dragover', 'dragleave', 'drop'].forEach(ev => $('#drop').addEventListener(ev, e => { e.preventDefault(); $('#drop').classList.toggle('over', ev === 'dragover'); if (ev === 'drop') ingest([...e.dataTransfer.files].map(f => ({ name: f.name, file: f }))) }));
$('#sample').onclick = () => ingest(Object.entries(SAMPLES).map(([name, text]) => ({ name, text, file: new File([text], name, { type: 'text/plain' }) })));
$('#wipe').onclick = async () => { if (!docs.length || !confirm('Delete all contracts from this browser?')) return; await B.wipe(); sel.clear(); await load() };

// ---------- library + tabs ----------
const TABS = { ov: 'Overview', qa: 'Ask', risk: 'Risks', cl: 'Clauses', cmp: 'Compare' };
$('#tabs').innerHTML = Object.entries(TABS).map(([k, v]) => `<button class="tab" data-t="${k}">${v}</button>`).join('');
$('#tabs').onclick = e => { if (e.target.dataset.t) { tab = e.target.dataset.t; render() } };
async function load() { docs = await B.docs(); sel = new Set([...sel].filter(i => docs.some(d => d.id == i))); if (!sel.size && docs[0]) sel.add(docs[0].id); drawDocs(); render() }
function drawDocs() { $('#docs').innerHTML = docs.map(d => `<div class="doc ${sel.has(d.id) ? 'sel' : ''}" data-id="${d.id}"><input type="checkbox" ${sel.has(d.id) ? 'checked' : ''}><span title="${esc(d.name)}">${esc(d.name)}</span><em>${d.n} clauses</em><button class="x" data-del="${d.id}" title="Delete" aria-label="Delete">×</button></div>`).join('') }
$('#docs').onclick = async e => { const del = e.target.dataset.del; try { if (del) { await B.del(del); sel.delete(del); return load() } const row = e.target.closest('.doc'); if (!row) return; const id = row.dataset.id; sel.has(id) ? sel.delete(id) : sel.add(id); drawDocs(); render() } catch (err) { upmsg(err.message, 1) } };
const ids = () => [...sel], one = () => ids()[0], selName = () => (docs.find(d => d.id === one()) || {}).name;
const emptyMsg = '<p class="empty">Upload a contract with the box on the left, or press <b>Try sample contracts</b>.</p>';
const note = r => `<p class="note">${esc(r.disclaimer)}</p>`, loc = x => `clause ${esc(x.clause)}, page ${x.page}`;
const lvl = s => s < 25 ? ['Low', '#2e7d32'] : s < 55 ? ['Moderate', '#b07a00'] : ['High', '#b1321a'];
function gotoClause(num, page) { flashKey = num + '|' + page; tab = 'cl'; render() }
document.addEventListener('click', e => { const s = e.target.closest('[data-goto]'); if (s && !e.target.closest('.src p')) { const [n, p] = s.dataset.goto.split('|'); gotoClause(n, p) } });

async function render() {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t.dataset.t === tab)); const v = $('#view');
  if (tab === 'qa') { if (!v.querySelector('.msg')) v.innerHTML = (docs.length ? '<p class="empty">Ask anything about the ticked contracts. Every answer cites the clause and page it came from.</p>' : emptyMsg) + chips(); return }
  if (!docs.length) { v.innerHTML = emptyMsg; return } if (!sel.size) { v.innerHTML = '<p class="empty">Tick a contract in the library.</p>'; return }
  try {
    if (tab === 'ov') { v.innerHTML = '<p class="empty">Analyzing…</p>'; const [r, s] = await Promise.all([B.risks(one()), B.summary(one())]); const score = E.riskScore(r.risks), [lab, col] = lvl(score), counts = { high: 0, med: 0, low: 0 }; r.risks.forEach(x => counts[x.severity]++);
      v.innerHTML = `<div class="gauge pop"><div class="meta">${esc(selName())}</div><div class="big" style="color:${col}">${lab} risk <small style="font:13px var(--sans);color:var(--mute)">score ${score}/100</small></div><div class="meter"><i id="needle"></i></div><div class="meta">${counts.high} high · ${counts.med} medium · ${counts.low} low flags &nbsp; <button class="btn sm" data-t="risk" id="seerisk">See risks</button> <button class="btn ghost sm" id="dl">Download report</button></div></div><div class="grid">`
        + Object.entries(s.summary).filter(([k]) => k !== 'Potential risks').map(([k, a], i) => `<div class="card pop" style="animation-delay:${i * 60}ms"><b>${esc(k)}</b>${a.map(x => `<p>${esc(x.value)} <span class="meta" data-goto="${esc(x.clause)}|${x.page}" style="cursor:pointer;text-decoration:underline dotted">${loc(x)}</span></p>`).join('') || '<p class="meta">Not found in this contract.</p>'}</div>`).join('') + `</div>` + note(r);
      requestAnimationFrame(() => setTimeout(() => $('#needle') && ($('#needle').style.left = `calc(${score}% - 3px)`), 50)); $('#seerisk').onclick = () => { tab = 'risk'; render() }; $('#dl').onclick = () => report(r, s, score, lab) }
    else if (tab === 'risk') { v.innerHTML = '<p class="empty">Scanning…</p>'; const r = await B.risks(one()), f = window._rf || 'all', shown = r.risks.filter(x => f === 'all' || x.severity === f);
      v.innerHTML = `<div class="chips">${['all', 'high', 'med', 'low'].map(k => `<button class="chip ${f === k ? 'on' : ''}" data-f="${k}">${k === 'all' ? `All (${r.risks.length})` : `${k} (${r.risks.filter(x => x.severity === k).length})`}</button>`).join('')}</div>`
        + (shown.map((x, i) => `<div class="card pop" style="animation-delay:${i * 40}ms"><span class="sev ${x.severity}">${x.severity}</span><b>${esc(x.risk)}</b><div class="meta">${esc(x.contract)} · ${loc(x)} ${esc(x.heading)} · <a href="#" data-goto="${esc(x.clause)}|${x.page}">view clause</a></div><p>${esc(x.why)}</p><p class="meta">${esc(x.text).replace(esc(x.match), m => '<mark>' + m + '</mark>')}</p></div>`).join('') || '<p class="empty">No risky patterns detected.</p>') + note(r);
      v.querySelectorAll('[data-f]').forEach(b => b.onclick = () => { window._rf = b.dataset.f; render() }) }
    else if (tab === 'cl') { const cls = await B.clauses(one()); v.innerHTML = `<div class="row"><input id="cf" placeholder="Filter ${cls.length} clauses…"><span class="meta">${esc(selName())}</span></div><div id="cls"></div>`;
      const draw = q => { $('#cls').innerHTML = cls.filter(c => !q || (c.number + c.heading + c.text).toLowerCase().includes(q)).map(c => `<div class="cl" data-k="${esc(c.number)}|${c.page}"><b>${esc(c.number)} ${esc(c.heading)}</b> <span class="meta">page ${c.page}</span><p>${esc(c.text)}</p></div>`).join('') }; draw(''); $('#cf').oninput = e => draw(e.target.value.toLowerCase());
      if (flashKey) { const el = [...document.querySelectorAll('.cl')].find(x => x.dataset.k === flashKey); flashKey = null; if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 2200) } } }
    else if (tab === 'cmp') { if (sel.size < 2) { v.innerHTML = '<p class="empty">Tick two or more contracts to compare them.</p>'; return } v.innerHTML = '<p class="empty">Comparing…</p>'; const r = await B.compare(ids()), names = Object.keys((r.rows[0] || {}).docs || {});
      v.innerHTML = `<div class="tw"><table><tr><th>Topic</th>${names.map(n => `<th>${esc(n)}</th>`).join('')}<th>Status</th></tr>` + r.rows.map(x => `<tr><td><b>${esc(x.topic)}</b></td>${names.map(n => { const d = x.docs[n]; return `<td>${d ? `${esc(d.text)}<div class="meta">${loc(d)}${d.values.length ? ' · ' + esc(d.values.join(', ')) : ''}</div>` : '<span class="meta">Not present</span>'}</td>` }).join('')}<td class="st-${x.status.split(' ')[0]}">${esc(x.status)}</td></tr>`).join('') + '</table></div>' + (r.commentary ? `<div class="card" style="margin-top:14px"><b>Who it favours</b><p>${esc(r.commentary)}</p></div>` : '') + note(r) }
  } catch (e) { v.innerHTML = `<p class="empty">${esc(e.message)}</p>` }
}
document.addEventListener('click', e => { if (e.target.matches('a[data-goto]')) e.preventDefault() });
function report(r, s, score, lab) { const L = [`# ContractIQ report: ${selName()}`, '', `Overall risk: ${lab} (${score}/100)`, '', '## Key terms']; Object.entries(s.summary).filter(([k]) => k !== 'Potential risks').forEach(([k, a]) => { L.push(`- **${k}**: ` + (a.map(x => `${x.value} (clause ${x.clause}, page ${x.page})`).join('; ') || 'not found')) });
  L.push('', '## Risk flags'); r.risks.forEach(x => L.push(`- [${x.severity.toUpperCase()}] ${x.risk}: ${x.why} (clause ${x.clause}, page ${x.page})`)); L.push('', '_' + E.DISCLAIMER + '_');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([L.join('\n')], { type: 'text/markdown' })); a.download = 'contractiq-report.md'; a.click(); URL.revokeObjectURL(a.href) }

// ---------- ask ----------
const SUGG = ['What notice is needed to terminate?', 'What are the payment terms?', 'Does it renew automatically?', 'Who is liable for losses?', 'Is there a non-compete?', 'How long does confidentiality last?'];
const chips = () => docs.length ? `<div class="chips">${SUGG.map(s => `<button class="chip" data-q="${esc(s)}">${esc(s)}</button>`).join('')}</div>` : '';
$('#view').addEventListener('click', e => { const c = e.target.closest('[data-q]'); if (c) { $('#q').value = c.dataset.q; ask() } const s = e.target.closest('.src'); if (s && !e.target.closest('[data-goto]')) s.classList.toggle('open') });
async function ask() {
  const q = $('#q').value.trim(); if (!q) return; const v = $('#view');
  if (!docs.length || !sel.size) { tab = 'qa'; render(); v.insertAdjacentHTML('afterbegin', `<p class="empty" style="color:var(--red)">${docs.length ? 'Tick a contract in the library first.' : 'Upload a contract first.'}</p>`); return }
  tab = 'qa'; document.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t.dataset.t === 'qa')); $('#q').value = ''; if (!v.querySelector('.msg')) v.innerHTML = '';
  const box = document.createElement('div'); box.className = 'msg pop'; box.innerHTML = `<div class="q">${esc(q)}</div><div class="a">Searching clauses…</div>`; v.append(box); v.scrollTop = v.scrollHeight; $('#go').disabled = true;
  try { const r = await B.ask(q, ids()), a = box.querySelector('.a'); a.className = 'a ' + (r.grounded ? '' : 'no'); a.textContent = '';
    for (let i = 0; i <= r.answer.length; i += 3) { a.textContent = r.answer.slice(0, i); v.scrollTop = v.scrollHeight; await sleep(10) } a.textContent = r.answer;
    box.insertAdjacentHTML('beforeend', r.citations.map(c => `<div class="src"><b>[${c.n}] ${esc(c.contract)}</b> · clause ${esc(c.clause)} ${esc(c.heading)} · page ${c.page} · <u data-goto="${esc(c.clause)}|${c.page}">open in Clauses</u><p>${esc(c.text)}</p></div>`).join('') + (r.grounded ? '' : '<p class="note">Try rewording, or tick the right contract.</p>') + note(r)); }
  catch (e) { box.querySelector('.a').className = 'a no'; box.querySelector('.a').textContent = e.message }
  $('#go').disabled = false; v.scrollTop = v.scrollHeight; $('#q').focus()
}
$('#go').onclick = ask; $('#q').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); ask() } });

(async () => { B = await pickBackend(); $('#mode').textContent = B === browserB ? 'runs in your browser' : 'server mode'; $('#status').textContent = B === browserB ? 'files never leave this device' : ''; render(); try { await load() } catch (e) { upmsg(e.message, 1) } })();
