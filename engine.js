/* ContractIQ in-browser engine: clause parsing, hybrid retrieval (BM25 + vector, RRF, rerank),
   grounded answers, risk flags, summary, comparison. Documents never leave the browser. */
(function (g) {
  const STOP = new Set("a an the of to in on for and or is are be by with as at from that this it its what which who how when if any shall will may can do does under my i we you your much many whom terms".split(" "));
  const stem = w => { if (w.endsWith("ations") && w.length > 8) w = w.slice(0, -6) + "at"; else if (w.endsWith("ation") && w.length > 7) w = w.slice(0, -5) + "at";
    else for (const s of ["ings", "ing", "ed", "es", "s"]) if (w.endsWith(s) && w.length - s.length >= 4) { w = w.slice(0, -s.length); break; }
    return w.length > 4 && w.endsWith("e") ? w.slice(0, -1) : w; };
  const tok = s => (String(s).toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => !STOP.has(w)).map(stem);
  const GROUPS = { pay: "payment paid payable fee salary invoice compensation wage remuneration price cost", terminate: "termination end cancel cancellation resign expire dismiss", notice: "notify written days prior", renew: "renewal extend extension automatic successive", liable: "liability indemnify damages loss responsible cap", confidential: "secret nondisclosure disclose proprietary", compete: "competition competitor exclusive restrict", law: "governing jurisdiction governed court", long: "term duration period year month", duration: "term period year month", own: "ownership assign intellectual property work product", change: "modify amend amendment revise unilateral", penalty: "liquidated damages forfeit fine", late: "interest overdue fee", cap: "limit limitation maximum exceed", work: "services deliver perform duties" };
  const SYN = {};
  for (const [k, v] of Object.entries(GROUPS)) { const grp = [k, ...v.split(" ")].map(stem); grp.forEach(w => { (SYN[w] = SYN[w] || new Set()); grp.forEach(x => SYN[w].add(x)); }); }
  const expand = q => q + " " + [...new Set(tok(q).flatMap(w => [...(SYN[w] || [])]))].join(" ");
  function coverage(q, text) { const qw = [...new Set(tok(q))], tw = new Set(tok(text)); return qw.length ? qw.filter(w => tw.has(w) || [...(SYN[w] || [])].some(x => tw.has(x))).length / qw.length : 0; }

  function wscore(q, text) { const qw = [...new Set(tok(q))], tw = new Set(tok(text)); return qw.length ? qw.reduce((a, w) => a + (tw.has(w) ? 1 : [...(SYN[w] || [])].some(x => tw.has(x)) ? 0.4 : 0), 0) / qw.length : 0; }
  // ---------- clause parsing ----------
  const KEYWORD = /^\s*((?:ARTICLE|Article|SECTION|Section|CLAUSE|Clause)\s+(?:[IVXLC]+|\d+(?:\.\d+)*))\s*[.:–—-]?\s*(.*)$/;
  const NUMBERED = /^\s*(\d+(?:\.\d+){0,3})[.)]?\s+(\S.*)$/;
  const heading = r => { r = r.trim(); return r && r.length <= 70 && !/[.;,]$/.test(r) ? r : ""; };
  function parseClauses(pages, contract) {
    const out = []; let cur = null;
    const flush = () => { if (cur && cur.text.trim()) split(cur).forEach(t => out.push({ contract, number: cur.number, heading: cur.heading, page: cur.page, text: t })); cur = null; };
    pages.forEach((pg, i) => pg.split(/\r?\n/).forEach(line => {
      if (!line.trim()) return;
      let num = null, head = "", m = line.match(KEYWORD), n;
      if (m) { num = m[1]; head = heading(m[2]); }
      else if ((n = line.match(NUMBERED)) && !/^\d{4}\b/.test(line.trim())) { num = n[1]; head = heading(n[2]); }
      if (num) { flush(); cur = { number: num, heading: head, page: i + 1, text: line.trim() }; }
      else { if (!cur) cur = { number: "Preamble", heading: "Preamble", page: i + 1, text: "" }; cur.text += " " + line.trim(); }
    }));
    flush(); return out;
  }
  function split(c) {
    const text = c.text.replace(/\s+/g, " ").trim(), parts = []; let buf = "";
    for (const s of text.split(/(?<=[.;:])\s+/)) { if (buf.length + s.length > 1400 && buf) { parts.push(buf); buf = ""; } buf += (buf ? " " : "") + s; }
    if (buf) parts.push(buf); return parts;
  }

  // ---------- retrieval ----------
  const DIM = 384;
  function hashVec(text) {
    const v = new Float32Array(DIM);
    for (const w of tok(text)) { let h = 2166136261; for (let i = 0; i < w.length; i++) { h ^= w.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } v[h % DIM] += 1; }
    let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return v.map(x => x / n);
  }
  function bm25(query, docs, k1 = 1.5, b = 0.75) {
    const N = docs.length, avg = docs.reduce((a, d) => a + d.length, 0) / (N || 1), df = {};
    docs.forEach(d => new Set(d).forEach(w => df[w] = (df[w] || 0) + 1));
    return docs.map(d => { const tf = {}; d.forEach(w => tf[w] = (tf[w] || 0) + 1); let s = 0;
      for (const w of tok(query)) if (tf[w]) s += Math.log(1 + (N - df[w] + .5) / (df[w] + .5)) * tf[w] * (k1 + 1) / (tf[w] + k1 * (1 - b + b * d.length / avg)); return s; });
  }
  function search(chunks, query, candidates = 10, top = 3) {
    if (!chunks.length) return [];
    const xq = expand(query), qv = hashVec(xq);
    const vs = chunks.map(c => { let s = 0; const v = c.vec; for (let i = 0; i < DIM; i++) s += v[i] * qv[i]; return s; });
    const bs = bm25(xq, chunks.map(c => tok(c.heading + " " + c.text)));
    const rrf = {};
    [vs, bs].forEach(sc => sc.map((s, i) => [s, i]).sort((a, b) => b[0] - a[0]).slice(0, candidates).forEach(([, i], r) => rrf[i] = (rrf[i] || 0) + 1 / (60 + r)));
    return Object.keys(rrf).map(Number).sort((a, b) => rrf[b] - rrf[a]).slice(0, candidates)
      .map(i => ({ ...chunks[i], rerank: wscore(query, chunks[i].heading + " " + chunks[i].text), coverage: coverage(query, chunks[i].heading + " " + chunks[i].text) }))
      .sort((a, b) => b.rerank - a.rerank).slice(0, top);
  }
  const NO_EVIDENCE = "I can't find sufficient evidence in the uploaded contract(s) to answer that.";
  function answer(q, hits, minCov = 0.5) {
    if (!hits.length || Math.max(...hits.map(h => h.coverage)) < minCov) return { answer: NO_EVIDENCE, grounded: false, citations: [] };
    let cites = hits.map((h, i) => ({ n: i + 1, contract: h.contract, clause: h.number, heading: h.heading, page: h.page, text: h.text, doc_id: h.doc_id }));
    const scored = [];
    cites.forEach(c => c.text.split(/(?<=[.;])\s+/).forEach(s => scored.push([wscore(q, s) + 0.5 * wscore(q, c.heading), s.trim(), c.n])));
    scored.sort((a, b) => b[0] - a[0]); const best = scored[0][0];
    const out = scored.slice(0, 2).filter(x => x[0] >= Math.max(best * .6, .01)).map(x => `${x[1]} [${x[2]}]`).join(" ");
    cites = [...cites].sort((a, b) => (a.n !== scored[0][2]) - (b.n !== scored[0][2]));
    return { answer: out, grounded: true, citations: cites };
  }

  // ---------- risks / summary / compare ----------
  const RISKS = [
    ["Auto-renewal", "med", /auto(?:matic(?:ally)?)?[- ]?renew|renews? automatically|automatically (?:extend|renew)/i, "Renews on its own unless you cancel in time."],
    ["Unlimited liability", "high", /unlimited liability|without limit|no (?:cap|limit) on liability|liable for all/i, "Liability has no cap, so exposure could exceed the contract value."],
    ["Indemnification", "high", /indemnif|hold harmless/i, "You may have to cover the other side's losses and legal costs."],
    ["Penalty / liquidated damages", "high", /liquidated damages|penalt(?:y|ies)|forfeit/i, "Fixed financial penalties apply if terms are breached."],
    ["One-sided termination", "high", /(?:company|employer|client|provider|either party)[^.]{0,60}terminate[^.]{0,60}(?:at any time|sole discretion|without (?:cause|notice))|terminate[^.]{0,40}at (?:its|their) sole discretion/i, "Termination right may favour one party or need no cause."],
    ["Long notice period", "med", /\b(?:90|120|180|ninety|one hundred)\s*(?:\(\d+\)\s*)?days?'?\s*(?:prior |written )?notice|\b(?:[3-9]|six|three)\s*months?'?\s*(?:prior |written )?notice/i, "Notice period is longer than typical (30 to 60 days)."],
    ["Non-compete / exclusivity", "high", /non-?compet|exclusiv(?:e|ity)|shall not (?:work|engage|provide services)/i, "Restricts your ability to work with others."],
    ["Unilateral changes", "med", /(?:may|reserves? the right to) (?:amend|modify|change|revise)[^.]{0,60}(?:at any time|sole discretion|without)/i, "One party can change terms without your agreement."],
    ["Broad IP assignment", "med", /assign[^.]{0,60}(?:all|any)[^.]{0,40}(?:intellectual property|inventions|work product)/i, "You may give up rights to everything you create."],
    ["Late-payment interest", "low", /interest[^.]{0,40}(?:per (?:month|annum)|%)|late (?:fee|charge)/i, "Late payments accrue interest or fees."],
    ["Vague obligation", "low", /\b(?:reasonable efforts|as (?:deemed )?necessary|from time to time|sole discretion)\b/i, "Wording is open to interpretation."]];
  const DISCLAIMER = "Preliminary AI-assisted observations, not legal advice or a legal determination.";
  function riskScan(chunks) {
    const out = [];
    chunks.forEach(c => RISKS.forEach(([risk, severity, re, why]) => { const m = c.text.match(re); if (m) out.push({ risk, severity, why, contract: c.contract, clause: c.number, heading: c.heading, page: c.page, text: c.text, match: m[0] }); }));
    const o = { high: 0, med: 1, low: 2 }; return out.sort((a, b) => o[a.severity] - o[b.severity] || a.page - b.page);
  }
  const riskScore = rs => Math.min(100, rs.reduce((a, r) => a + ({ high: 18, med: 9, low: 3 })[r.severity], 0));
  const FIELDS = {
    "Parties": /between\s+(.{5,140}?)(?:\.|\(|;|,\s*effective)|by and between\s+(.{5,140}?)(?:\.|\()/i,
    "Duration": /(?:(?:initial )?term (?:is|of)|period of|for a term|shall (?:continue|remain in effect)[^.]{0,40}(?:for|until))\s+([^.;]{3,100})/i,
    "Payment": /((?:[$€£₹]|USD|INR|EUR)\s?[\d,]+(?:\.\d+)?[^.;]{0,100}|(?:salary|fees?|payment|invoice)[^.;]{0,120}(?:within|per|monthly|annually)[^.;]{0,60})/i,
    "Termination": /(terminat[^.;]{0,200}(?:notice|days|breach|cause)[^.;]{0,80}|(?:gives?|upon)\s+\d+\s*days?\s*(?:written )?notice[^.;]{0,60})/i,
    "Confidentiality": /(confidential[^.;]{0,200})/i,
    "Deadlines": /((?:within|no later than|not later than|prior to|before)\s+[^.;]{0,30}?\b(?:\d+|thirty|sixty|ninety)\b[^.;]{0,80})/i };
  function summarize(chunks) {
    const res = {};
    for (const [f, re] of Object.entries(FIELDS)) { const found = [];
      for (const c of chunks) { const m = c.text.match(re); if (m) { found.push({ value: (m.slice(1).find(Boolean) || m[0]).trim(), clause: c.number, page: c.page }); if (found.length >= 3) break; } }
      res[f] = found; }
    res["Potential risks"] = riskScan(chunks).slice(0, 5).map(r => ({ value: `${r.risk}: ${r.why}`, clause: r.clause, page: r.page }));
    return res;
  }
  const TOPICS = { "Termination": /terminat/i, "Notice period": /notice/i, "Payment": /payment|fees?|salary|compensation/i, "Liability": /liab|indemn/i, "Confidentiality": /confidential/i, "Non-compete": /non-?compet|exclusiv/i, "Renewal": /renew|extend/i, "Governing law": /governing law|jurisdiction/i };
  const NUM = /(?:[$€£₹]\s?[\d,]+(?:\.\d+)?|\b\d+\s*(?:days?|months?|years?|%))/gi;
  function compare(byDoc) {
    const rows = [];
    for (const [topic, re] of Object.entries(TOPICS)) {
      const row = { topic, docs: {} };
      for (const [name, chunks] of Object.entries(byDoc)) {
        const hits = chunks.filter(c => re.test(c.heading + " " + c.text));
        const sc = c => (re.test(c.heading) ? 1000 : 0) + (c.text.match(NUM) || []).length;
        const best = hits.sort((a, b) => sc(b) - sc(a))[0];
        row.docs[name] = best ? { clause: best.number, page: best.page, text: best.text.slice(0, 420), values: (best.text.match(NUM) || []).slice(0, 6) } : null;
      }
      const vals = Object.values(row.docs).filter(Boolean).map(v => [...v.values].sort().join("|")), present = vals.length;
      row.status = present < Object.keys(row.docs).length ? "missing in some" : new Set(vals).size > 1 ? "different" : "similar";
      if (present) rows.push(row);
    }
    return rows;
  }
  g.CIQ = { parseClauses, hashVec, search, answer, riskScan, riskScore, summarize, compare, DISCLAIMER, NO_EVIDENCE };
})(window);
