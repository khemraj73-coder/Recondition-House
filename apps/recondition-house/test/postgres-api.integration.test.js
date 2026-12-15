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
    const customerText = await customerResponse.text();
    assert.equal(customerResponse.status,201,customerText);
    const customerId = JSON.parse(customerText).customer.id;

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
      body:JSON.stringify({salePriceMinor:150000,buyerName:"Test Buyer",customerId,initialPaymentMinor:20000,paymentMethod:"CASH",idempotencyKey:"api-sale-"+randomUUID()})
    });
    const soldText = await sold.text();
    assert.equal(sold.status,200,soldText);
    const saleBody = JSON.parse(soldText);
    assert.equal(Number(saleBody.sale.profitMinor),25550);
    assert.equal(saleBody.sale.sale_number,"RH-MAIN-000001");
    assert.equal(Number(saleBody.sale.due_minor),130000);

    const saleId = saleBody.sale.id;
    const paymentKey = "sale-payment-" + randomUUID();
    const paymentResponse = await fetch(base + "/api/finance/sales/" + saleId + "/payments", {
      method:"POST", headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({amountMinor:50000,paymentMethod:"CASH",idempotencyKey:paymentKey})
    });
    const paymentText = await paymentResponse.text();
    assert.equal(paymentResponse.status,201,paymentText);
    assert.equal(Number(JSON.parse(paymentText).payment.due_minor),80000);
    const paymentReplay = await fetch(base + "/api/finance/sales/" + saleId + "/payments", {
      method:"POST", headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({amountMinor:50000,paymentMethod:"CASH",idempotencyKey:paymentKey})
    });
    assert.equal(paymentReplay.status,201);
    assert.equal((await paymentReplay.json()).payment.replayed,true);
    const overpayment = await fetch(base + "/api/finance/sales/" + saleId + "/payments", {
      method:"POST", headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({amountMinor:100001,paymentMethod:"CASH",idempotencyKey:"overpay-"+randomUUID()})
    });
    assert.equal(overpayment.status,409);
    const refundKey = "sale-refund-" + randomUUID();
    const refundResponse = await fetch(base + "/api/finance/sales/" + saleId + "/refunds", {
      method:"POST", headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({amountMinor:10000,paymentMethod:"CASH",reason:"Integration refund",idempotencyKey:refundKey})
    });
    const refundText = await refundResponse.text();
    assert.equal(refundResponse.status,201,refundText);
    assert.equal(Number(JSON.parse(refundText).refund.refunded_minor),10000);
    const refundReplay = await fetch(base + "/api/finance/sales/" + saleId + "/refunds", {
      method:"POST", headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({amountMinor:10000,paymentMethod:"CASH",reason:"Integration refund",idempotencyKey:refundKey})
    });
    assert.equal(refundReplay.status,201);
    assert.equal((await refundReplay.json()).refund.replayed,true);
    const invoiceDocument = await fetch(base + "/api/finance/sales/" + saleId + "/invoice", {headers:{cookie}});
    assert.equal(invoiceDocument.status,200);
    const invoiceBody = await invoiceDocument.json();
    assert.equal(invoiceBody.documentType,"invoice");
    assert.equal(invoiceBody.sale.sale_number,"RH-MAIN-000001");
    assert.equal(invoiceBody.sale.business_name,"API Integration Tenant");
    assert.equal(invoiceBody.sale.customer_name,"Finance Test Customer");
    assert.equal(invoiceBody.lines.length,1);
    assert.equal(invoiceBody.lines[0].description,"Integration Honda");
    assert.equal(invoiceBody.payments.length,2);
    assert.equal(invoiceBody.refunds.length,1);
    const receiptDocument = await fetch(base + "/api/finance/sales/" + saleId + "/receipt", {headers:{cookie}});
    assert.equal(receiptDocument.status,200);
    const receiptBody = await receiptDocument.json();
    assert.equal(receiptBody.documentType,"receipt");
    assert.equal(receiptBody.payments.length,2);
    const otherBranchInvoice = await fetch(base + "/api/finance/sales/" + saleId + "/invoice", {headers:{cookie}});
    assert.equal(otherBranchInvoice.status,200);
    const branchSwitchForDocument = await fetch(base+"/api/auth/context",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({tenantId,branchId:otherBranchId})
    });
    assert.equal(branchSwitchForDocument.status,200);
    const hiddenInvoice = await fetch(base + "/api/finance/sales/" + saleId + "/invoice", {headers:{cookie}});
    assert.equal(hiddenInvoice.status,404);
    const switchBackForDocument = await fetch(base+"/api/auth/context",{
      method:"POST",headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({tenantId,branchId})
    });
    assert.equal(switchBackForDocument.status,200);
    const excessRefund = await fetch(base + "/api/finance/sales/" + saleId + "/refunds", {
      method:"POST", headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({amountMinor:60001,paymentMethod:"CASH",reason:"Too much",idempotencyKey:"excess-refund-"+randomUUID()})
    });
    assert.equal(excessRefund.status,409);
    const financeSales = await fetch(base + "/api/finance/sales",{headers:{cookie}});
    assert.equal(financeSales.status,200);
    const financeSaleRows = (await financeSales.json()).sales;
    assert.equal(Number(financeSaleRows[0].due_minor),80000);
    assert.equal(Number(financeSaleRows[0].refunded_minor),10000);
    assert.equal(financeSaleRows[0].customer_name,"Finance Test Customer");
    const customerBalances = await fetch(base+"/api/finance/customers",{headers:{cookie}});
    assert.equal(customerBalances.status,200);
    const customerBalanceRow=(await customerBalances.json()).customers[0];
    assert.equal(Number(customerBalanceRow.due_minor),80000);
    assert.equal(Number(customerBalanceRow.billed_minor),140000);
    assert.equal(Number(customerBalanceRow.paid_minor),60000);
    assert.equal(Number(customerBalanceRow.refunded_minor),10000);
    const expenseResponse = await fetch(base + "/api/finance/expenses", {
      method:"POST", headers:{"content-type":"application/json",cookie},
      body:JSON.stringify({category:"SHOP_RENT",amountMinor:25000,currency:"NPR",paymentMethod:"CASH",notes:"Test rent"})
    });
    assert.equal(expenseResponse.status,201,await expenseResponse.text());
    const cashbookResponse = await fetch(base + "/api/finance/cashbook",{headers:{cookie}});
    assert.equal(cashbookResponse.status,200);
    const cashbookEntries = (await cashbookResponse.json()).entries;
    assert.equal(cashbookEntries.length,4);
    assert.deepEqual(cashbookEntries.map(x=>x.entry_type).sort(),["EXPENSE","EXPENSE","INCOME","INCOME"]);
    assert.equal(cashbookEntries.filter(x=>x.category==="SALE_REFUND").length,1);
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
    assert.equal(audit.rows[0].count,12);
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
