import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const htmlUrl = new URL("../../../apps/recondition-house/public/index.html", import.meta.url);

test("Recondition House preview exposes payroll draft workflow", async () => {
  const html = await readFile(htmlUrl, "utf8");
  assert.match(html, /data-view="payroll"/);
  assert.match(html, /id="payrollForm"/);
  assert.match(html, /id="payrollRows"/);
  assert.match(html, /Payroll draft already exists/);
  assert.match(html, /Deduction cannot exceed base salary plus bonus/);
});

test("Recondition House preview clearly warns against real data", async () => {
  const html = await readFile(htmlUrl, "utf8");
  assert.match(html, /no login, server database, encryption, backup or multi-user access/i);
  assert.match(html, /Do not enter real customer or employee information/i);
});

test("Recondition House preview includes persistent Nepali and English localization", async () => {
  const html = await readFile(htmlUrl, "utf8");
  assert.match(html, /id="languageToggle"/);
  assert.match(html, /localStorage\.getItem\("recondition-house-language"\)/);
  assert.match(html, /localStorage\.setItem\("recondition-house-language"/);
  assert.match(html, /"Dashboard":"ड्यासबोर्ड"/);
  assert.match(html, /"Vehicle type":"सवारीको प्रकार"/);
  assert.match(html, /createTreeWalker/);
  assert.match(html, /toLocaleString\("ne-NP"\)/);
  assert.match(html, /कृपया तलबसम्बन्धी सही विवरण राख्नुहोस्।/);
  assert.match(html, /document.title=ne\?/);
});
