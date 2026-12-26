import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const pageSrc = readFileSync(new URL("../app/app/page.tsx", import.meta.url), "utf8");

/* Dec 26, 2026 interactive GST/PST ticks UAT (390px + desktop):
   the invoice line row's fixed 5/2/2/3 grid truncated the rate
   value, the Taxable select and clipped the remove button at
   390px. The row now stacks on phones (description/ticks full
   width, qty/rate/tax sharing the next row) and keeps the
   original proportions from md up. */

test("invoice line row stacks at phone width, original split from md", () => {
  assert.match(pageSrc, /className="col-12 col-md-5"/); // description + ticks
  assert.match(pageSrc, /className="col-3 col-md-2"/); // qty
  assert.match(pageSrc, /className="col-4 col-md-2"/); // rate
  assert.match(pageSrc, /className="col-5 col-md-3 d-flex flex-column gap-1"/); // tax + amount
});

test("per-line GST/PST tick wiring stays in the invoice form", () => {
  assert.match(pageSrc, /id=\{`inv-line-fed-\$\{i\}`\}/);
  assert.match(pageSrc, /id=\{`inv-line-prov-\$\{i\}`\}/);
  assert.match(pageSrc, /federalTaxable: e\.target\.checked/);
  assert.match(pageSrc, /provincialTaxable: e\.target\.checked/);
});

test("bill and expense reverse-split ticks stay wired", () => {
  for (const id of ["bill-fed-applies", "bill-prov-applies", "exp-fed-applies", "exp-prov-applies"]) {
    assert.ok(pageSrc.includes(`id="${id}"`), id);
  }
});
