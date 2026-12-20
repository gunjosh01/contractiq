from __future__ import annotations
"""Risk flagging, structured summary, multi-contract comparison. Rule-based core, LLM-enriched when available."""
import re
from .llm import chat

RISKS = [
 ("Auto-renewal", "med", r"auto(?:matic(?:ally)?)?[- ]?renew|renews? automatically|automatically (?:extend|renew)", "Renews on its own unless you cancel in time."),
 ("Unlimited liability", "high", r"unlimited liability|without limit|no (?:cap|limit) on liability|liable for all", "Liability has no cap, so exposure could exceed the contract value."),
 ("Indemnification", "high", r"indemnif|hold harmless", "You may have to cover the other side's losses and legal costs."),
 ("Penalty / liquidated damages", "high", r"liquidated damages|penalt(?:y|ies)|forfeit", "Fixed financial penalties apply if terms are breached."),
 ("One-sided termination", "high", r"(?:company|employer|client|provider|either party)[^.]{0,60}terminate[^.]{0,60}(?:at any time|sole discretion|without (?:cause|notice))|terminate[^.]{0,40}at (?:its|their) sole discretion", "Termination right may favour one party or need no cause."),
 ("Long notice period", "med", r"\b(?:90|120|180|ninety|one hundred)\s*(?:\(\d+\)\s*)?days?'?\s*(?:prior |written )?notice|\b(?:[3-9]|six|three)\s*months?'?\s*(?:prior |written )?notice", "Notice period is longer than typical (30 to 60 days)."),
 ("Non-compete / exclusivity", "high", r"non-?compet|exclusiv(?:e|ity)|shall not (?:work|engage|provide services)", "Restricts your ability to work with others."),
 ("Unilateral changes", "med", r"(?:may|reserves? the right to) (?:amend|modify|change|revise)[^.]{0,60}(?:at any time|sole discretion|without)", "One party can change terms without your agreement."),
 ("Broad IP assignment", "med", r"assign[^.]{0,60}(?:all|any)[^.]{0,40}(?:intellectual property|inventions|work product)", "You may give up rights to everything you create."),
 ("Late-payment interest", "low", r"interest[^.]{0,40}(?:per (?:month|annum)|%)|late (?:fee|charge)", "Late payments accrue interest or fees."),
 ("Vague obligation", "low", r"\b(?:reasonable efforts|as (?:deemed )?necessary|from time to time|sole discretion)\b", "Wording is open to interpretation."),
]
DISCLAIMER = "Preliminary AI-assisted observations, not legal advice or a legal determination."


def risk_scan(chunks: list[dict]) -> list[dict]:
    out = []
    for c in chunks:
        for name, sev, pat, why in RISKS:
            m = re.search(pat, c["text"], re.I)
            if m:
                out.append({"risk": name, "severity": sev, "why": why, "contract": c["contract"], "clause": c["number"],
                            "heading": c["heading"], "page": c["page"], "text": c["text"], "match": m.group(0)})
    order = {"high": 0, "med": 1, "low": 2}
    return sorted(out, key=lambda r: (order[r["severity"]], r["page"]))


FIELDS = {
 "Parties": r"between\s+(.{5,140}?)(?:\.|\(|;|,\s*effective)|by and between\s+(.{5,140}?)(?:\.|\()",
 "Duration": r"(?:(?:initial )?term (?:is|of)|period of|for a term|shall (?:continue|remain in effect)[^.]{0,40}(?:for|until))\s+([^.;]{3,100})",
 "Payment": r"((?:[$€£₹]|USD|INR|EUR)\s?[\d,]+(?:\.\d+)?[^.;]{0,100}|(?:salary|fees?|payment|invoice)[^.;]{0,120}(?:within|per|monthly|annually)[^.;]{0,60})",
 "Termination": r"(terminat[^.;]{0,200}(?:notice|days|breach|cause)[^.;]{0,80}|(?:gives?|upon)\s+\d+\s*days?\s*(?:written )?notice[^.;]{0,60})",
 "Confidentiality": r"(confidential[^.;]{0,200})",
 "Deadlines": r"((?:within|no later than|not later than|prior to|before)\s+[^.;]{0,30}?\b(?:\d+|thirty|sixty|ninety)\b[^.;]{0,80})",
}


def summarize(chunks: list[dict]) -> dict:
    res = {}
    for field, pat in FIELDS.items():
        found = []
        for c in chunks:
            for m in re.finditer(pat, c["text"], re.I):
                val = next((g for g in m.groups() if g), m.group(0)).strip()
                found.append({"value": val, "clause": c["number"], "page": c["page"]})
                if len(found) >= 3: break
            if len(found) >= 3: break
        res[field] = found
    res["Potential risks"] = [{"value": f"{r['risk']}: {r['why']}", "clause": r["clause"], "page": r["page"]} for r in risk_scan(chunks)[:5]]
    return {"summary": res, "disclaimer": DISCLAIMER}


TOPICS = {"Termination": r"terminat", "Notice period": r"notice", "Payment": r"payment|fees?|salary|compensation", "Liability": r"liab|indemn",
          "Confidentiality": r"confidential", "Non-compete": r"non-?compet|exclusiv", "Renewal": r"renew|extend", "Governing law": r"governing law|jurisdiction"}
NUM = re.compile(r"(?:[$€£₹]\s?[\d,]+(?:\.\d+)?|\b\d+\s*(?:days?|months?|years?|%))", re.I)


def compare(chunks_by_doc: dict[str, list[dict]]) -> list[dict]:
    rows = []
    for topic, pat in TOPICS.items():
        row = {"topic": topic, "docs": {}}
        for name, chunks in chunks_by_doc.items():
            hits = [c for c in chunks if re.search(pat, c["heading"] + " " + c["text"], re.I)]
            best = max(hits, key=lambda c: (bool(re.search(pat, c["heading"], re.I)), len(NUM.findall(c["text"]))), default=None)
            row["docs"][name] = None if not best else {"clause": best["number"], "page": best["page"], "text": best["text"][:420], "values": NUM.findall(best["text"])[:6]}
        vals = [tuple(sorted(v["values"])) for v in row["docs"].values() if v]
        present = sum(1 for v in row["docs"].values() if v)
        row["status"] = "missing in some" if present < len(row["docs"]) else ("different" if len(set(vals)) > 1 else "similar")
        if present:
            rows.append(row)
    return rows


def compare_commentary(rows: list[dict]) -> str | None:
    diff = [r for r in rows if r["status"] != "similar"]
    if not diff: return None
    body = "\n".join(f"{r['topic']}: " + " || ".join(f"{n}: {v['text'] if v else 'ABSENT'}" for n, v in r["docs"].items()) for r in diff)
    return chat("Compare contract clauses. For each topic say what differs and which party it favours. Be brief. Preliminary observation, not legal advice.", body)
