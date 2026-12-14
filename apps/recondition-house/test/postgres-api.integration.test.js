import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID, randomBytes, scryptSync } from "node:crypto";
import { Pool } from "pg";
import { createApiHandler } from "../api.js";

const adminPool = new Pool({
  host: process.env.PGHOST || "127.0.0.1",
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || "postgres",
  password: process.env.PGPASSWORD || "postgres",
  database: process.env.PGDATABASE || "recondition_test"
});
const appPool = new Pool({
  host: process.env.PGHOST || "127.0.0.1",
  port: Number(process.env.PGPORT || 5432),
  user: "recondition_app",
  password: "ci-only-password",
  database: process.env.PGDATABASE || "recondition_test"
});

test("authenticated API persists and sells a vehicle through non-owner RLS role", async t => {
  const tenantId = randomUUID();
  const branchId = randomUUID();
  const userId = randomUUID();
  const slug = "api-" + randomUUID().slice(0, 8);
  const email = slug + "@example.test";
  const password = "correct-horse-battery-staple";
  const salt = randomBytes(16);
  const passwordHash = "scrypt:" + salt.toString("hex") + ":" +
    scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString("hex");

  await adminPool.query("INSERT INTO tenants (id,legal_name,slug) VALUES ($1,$2,$3)", [tenantId,"API Integration Tenant",slug]);
  await adminPool.query("INSERT INTO branches (id,tenant_id,code,name) VALUES ($1,$2,'MAIN','Main Branch')", [branchId,tenantId]);
  await adminPool.query("INSERT INTO users (id,email,password_hash,display_name) VALUES ($1,$2,$3,'Integration Owner')", [userId,email,passwordHash]);
  await adminPool.query("INSERT INTO memberships (tenant_id,user_id,branch_id,role) VALUES ($1,$2,NULL,'OWNER')", [tenantId,userId]);

  const handler = createApiHandler({ pool: appPool, secureCookies: false });
  const server = createServer(async (req,res) => {
    const handled = await handler(req,res);
    if (!handled) { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    const login = await fetch(base + "/api/auth/login", {
      method:"POST", headers:{"content-type":"application/json"},
      body:JSON.stringify({email,password})
    });
    assert.equal(login.status,200);
    const cookie = login.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);

    const branchResponse = await fetch(base+"/api/branches",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({code:"SECOND",name:"Second Branch"})
    });
    const branchText = await branchResponse.text();
    assert.equal(branchResponse.status,201,branchText);
    const otherBranchId = JSON.parse(branchText).branch.id;

    const contextsResponse = await fetch(base+"/api/auth/contexts",{headers:{cookie}});
    assert.equal(contextsResponse.status,200);
    const contexts = (await contextsResponse.json()).contexts;
    assert.equal(contexts.length,2);
    const switchResponse = await fetch(base+"/api/auth/context",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({tenantId,branchId:otherBranchId})
    });
    assert.equal(switchResponse.status,200);
    const isolatedBranchInventory = await fetch(base+"/api/assets",{headers:{cookie}});
    assert.equal((await isolatedBranchInventory.json()).assets.length,0);
    const deniedSwitch = await fetch(base+"/api/auth/context",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({tenantId,branchId:randomUUID()})
    });
    assert.equal(deniedSwitch.status,403);
    const switchBack = await fetch(base+"/api/auth/context",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({tenantId,branchId})
    });
    assert.equal(switchBack.status,200);

    const customerResponse = await fetch(base+"/api/customers",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({fullName:"Finance Test Customer",phone:"9800000000"})
    });
    const customerText=await customerResponse.text();
    assert.equal(customerResponse.status,201,customerText);
    const customerId=JSON.parse(customerText).customer.id;

    const created = await fetch(base + "/api/assets", {
      method:"POST", headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({type:"MOTORCYCLE",title:"Integration Honda",make:"Honda",model:"Shine",purchaseCostMinor:123450,currency:"NPR"})
    });
    const createdText = await created.text();
    assert.equal(created.status,201,createdText);
    const createdBody = JSON.parse(createdText);
    const assetId = createdBody.asset.id;
    assert.ok(assetId);

    const listed = await fetch(base + "/api/assets",{headers:{cookie}});
    assert.equal(listed.status,200);
    assert.equal((await listed.json()).assets.length,1);

    const repair = await fetch(base + "/api/assets/"+assetId+"/repairs",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({amountMinor:1000,note:"Integration service"})
    });
    assert.equal(repair.status,201,await repair.text());

    const sold = await fetch(base + "/api/assets/"+assetId+"/sell",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({salePriceMinor:150000,buyerName:"Test Buyer",customerId,initialPaymentMinor:50000,paymentMethod:"CASH",idempotencyKey:"api-sale-"+randomUUID()})
    });
    const soldText = await sold.text();
    assert.equal(sold.status,200,soldText);
    const saleBody = JSON.parse(soldText);
    assert.equal(Number(saleBody.sale.profitMinor),25550);
    assert.match(saleBody.sale.sale_number,/^RH-MAIN-000001$/);
    assert.equal(Number(saleBody.sale.dueMinor),100000);

    const collected=await fetch(base+"/api/sale-payments",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({saleId:saleBody.sale.id,amountMinor:25000,method:"CASH",idempotencyKey:"collect-"+randomUUID()})
    });
    const collectedText=await collected.text();
    assert.equal(collected.status,201,collectedText);
    assert.equal(Number(JSON.parse(collectedText).payment.dueMinor),75000);

    const expense=await fetch(base+"/api/cashbook",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({entryType:"EXPENSE",category:"SHOP_RENT",description:"Test shop rent",amountMinor:10000,paymentMethod:"CASH",currency:"NPR"})
    });
    assert.equal(expense.status,201,await expense.text());

    const financeResponse=await fetch(base+"/api/finance",{headers:{cookie}});
    assert.equal(financeResponse.status,200);
    const finance=await financeResponse.json();
    assert.equal(Number(finance.sales[0].due_minor),75000);
    assert.equal(Number(finance.customers[0].due_minor),75000);
    assert.equal(Number(finance.totals.income_minor),75000);
    assert.equal(Number(finance.totals.expense_minor),10000);

    const finalList = await fetch(base + "/api/assets",{headers:{cookie}});
    const finalAssets = (await finalList.json()).assets;
    assert.equal(finalAssets[0].status,"SOLD");

    const helmetReceipt = await fetch(base+"/api/helmets",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({sku:"HELMET-TEST",name:"Test Helmet",quantity:5,unitCostMinor:2000,unitPriceMinor:3500,currency:"NPR"})
    });
    assert.equal(helmetReceipt.status,201,await helmetReceipt.text());
    const helmetSale = await fetch(base+"/api/helmets/HELMET-TEST/sell",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({quantity:2,idempotencyKey:"helmet-sale-"+randomUUID()})
    });
    assert.equal(helmetSale.status,200,await helmetSale.text());
    const helmetStock = await fetch(base+"/api/helmets",{headers:{cookie}});
    assert.equal(Number((await helmetStock.json()).helmets[0].quantity),3);

    const staffResponse = await fetch(base+"/api/staff",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({employeeCode:"EMP-API-1",fullName:"Integration Staff",roleTitle:"SALES",salaryMinor:4000000,currency:"NPR"})
    });
    const staffText = await staffResponse.text();
    assert.equal(staffResponse.status,201,staffText);
    const staffBody = JSON.parse(staffText);
    const attendanceResponse = await fetch(base+"/api/attendance",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({staffId:staffBody.staff.id,date:"2026-12-14",status:"PRESENT"})
    });
    assert.equal(attendanceResponse.status,201,await attendanceResponse.text());
    const payrollResponse = await fetch(base+"/api/payroll",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({staffId:staffBody.staff.id,period:"2026-12",bonusMinor:50000,deductionMinor:10000})
    });
    const payrollText = await payrollResponse.text();
    assert.equal(payrollResponse.status,201,payrollText);
    const payrollBody = JSON.parse(payrollText);
    assert.equal(Number(payrollBody.payroll.net_minor),4040000);

    const audit = await adminPool.query("SELECT count(*)::int AS count FROM audit_log WHERE tenant_id=$1", [tenantId]);
    const movements = await adminPool.query("SELECT count(*)::int AS count FROM inventory_movements WHERE tenant_id=$1", [tenantId]);
    assert.equal(audit.rows[0].count,11);
    assert.equal(movements.rows[0].count,4);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await adminPool.query("DELETE FROM payroll_drafts WHERE tenant_id=$1",[tenantId]);
    await adminPool.query("DELETE FROM sale_lines WHERE tenant_id=$1",[tenantId]);
    await adminPool.query("DELETE FROM inventory_movements WHERE tenant_id=$1",[tenantId]);
    await adminPool.query("DELETE FROM tenants WHERE id=$1",[tenantId]);
    await adminPool.query("DELETE FROM users WHERE id=$1",[userId]);
  }
});

test.after(async () => {
  await appPool.end();
  await adminPool.end();
});
