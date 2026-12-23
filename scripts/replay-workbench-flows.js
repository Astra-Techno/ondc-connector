'use strict';
// Plays the Workbench flows through an app folder with the network faked and saves every callback and
// reply. Run it on the QA-approved code and on the new code, then compare: each difference needs a reason.
//   git worktree add ../ondc-qa ondc-qa-approved-2026-12
//   node scripts/replay-workbench-flows.js ../ondc-qa old.json      (about 80 seconds)
//   node scripts/replay-workbench-flows.js . new.json
//   node scripts/replay-workbench-flows.js --compare old.json new.json
// Set TEST_DB_NAME, DB_HOST and DB_USER as for npm test. That database is emptied.
const fs = require('fs');
const path = require('path');
const [folder, outFile, secondFile] = process.argv.slice(2);

if (folder === '--compare') {
  const [a, b] = [outFile, secondFile].map(f => JSON.parse(fs.readFileSync(f)));
  const out={};const d=(x,y,p,k)=>{if(x&&y&&typeof x==='object'&&typeof y==='object'){for(const i of new Set([...Object.keys(x),...Object.keys(y)]))d(x[i],y[i],p+'.'+i,k)}else if(x!==y)(out[k]??=[]).push(`${p}: ${JSON.stringify(x)?.slice(0,160)} -> ${JSON.stringify(y)?.slice(0,160)}`)};
  let msgs=0;for(const t of new Set([...Object.keys(a.sent),...Object.keys(b.sent)])){const A=a.sent[t]||[],B=b.sent[t]||[];msgs+=A.length;for(let i=0;i<Math.max(A.length,B.length);i++)d(A[i],B[i],'',`${t}#${i} ${A[i]?.p.context.action}`)}
  for(const t of Object.keys(a.replies))d(a.replies[t],b.replies[t],'',`reply ${t}`);
  console.log('messages compared',msgs,'| with differences',Object.keys(out).length);
  for(const[k,v]of Object.entries(out)){console.log('\n'+k,v.length);v.slice(0,14).forEach(l=>console.log('  '+l))}
  process.exit(Object.keys(out).length ? 1 : 0);
}

if (!process.env.TEST_DB_NAME) throw new Error('set TEST_DB_NAME');
const root = path.resolve(folder);
process.env.NODE_PATH = path.join(__dirname, '..', 'node_modules'); // the other folder has none of its own
require('module').Module._initPaths();
const { seed, pool: seedPool } = require('../tests/helpers/ondcApp');
const req = p => require(path.join(root, p));
const axios = require('axios');
Math.random = () => 0; // the certified code picks the out-of-stock demo by chance
const sent = {};
axios.post = async (url, p) => {
  const txn = p?.context?.transaction_id;
  if (txn && String(url).startsWith('https://wb.example')) (sent[txn] ??= []).push({ to: url, p: structuredClone(p) });
  return { status: 200, data: { message: { ack: { status: 'ACK' } } } };
};
const oldClient = path.join(root, 'src/services/cloudkart/order.service.js'); // only in older code
if (fs.existsSync(oldClient)) require(oldClient).pushOrder = async () => ({});
const wait = ms => new Promise(r => setTimeout(r, ms));
const replies = {};

(async()=>{
 await seed();
 await seedPool.query("INSERT INTO vendors (id, tenant_id, external_vendor_id, business_name, status, city, pincode, std_city_code) VALUES (10, 1, 'V001', 'Test Vendor', 'active', 'Chennai', '600001', 'std:044')");
 await seedPool.query("INSERT INTO products (tenant_id, vendor_id, external_product_id, name, price, mrp, stock, is_active) VALUES (1, 10, 'P001', 'Organic Honey', 299, 349, 50, 1), (1, 10, 'P002', 'Cashew Nuts', 450, 500, 30, 1)");
 const c=req('src/controllers/ondc.controller');
 const ctx=(t,m)=>({domain:'ONDC:RET10',core_version:'1.2.0',country:'IND',city:'std:044',bap_id:'workbench.ondc.tech',bap_uri:'https://wb.example',bpp_id:'seller.example',bpp_uri:'https://seller.example',transaction_id:t,message_id:m,timestamp:'2026-12-15T00:00:00.000Z',ttl:'PT30S'});
 const n={};const call=async(h,t,message,action)=>{const res={locals:{},status(s){this.s=s;return this},json(b){(replies[t]??=[]).push([h,this.s||200,b]);return this}};await c[h]({body:{context:{...ctx(t,'m'+(n[t]=(n[t]||0)+1)+t),action},message}},res)};
 const q={price:{currency:'INR',value:'290.40'},breakup:[]};
 const order=(id,o={})=>({id,state:'Created',provider:{id:'V001',locations:[{id:'l1'}]},items:[{id:'P001',fulfillment_id:'f1',quantity:{count:2}},{id:'P002',fulfillment_id:'f1',quantity:{count:1}}],billing:{name:'B',phone:'9',address:{name:'x'}},fulfillments:[{id:'f1',type:'Delivery',end:{location:{gps:'13.0,80.2',address:{area_code:'600001'}},contact:{phone:'9'}}}],quote:q,payment:{type:'ON-ORDER',status:'PAID'},created_at:'2026-12-15T00:00:00.000Z',updated_at:'2026-12-15T00:00:00.000Z',...o});
 const one={items:[{id:'P001',fulfillment_id:'f1',quantity:{count:1}}]};
 const ret=id=>({update_target:'item',order:{id,fulfillments:[{id:'ret1',type:'Return',tags:[{code:'return_request',list:[{code:'id',value:'ret1'},{code:'item_id',value:'P001'},{code:'item_quantity',value:'1'},{code:'reason_id',value:'001'}]}]}]}});
 const issue=(id,o,extra)=>({issue:{id,status:'OPEN',category:'ITEM',sub_category:'ITM02',order_details:{id:o},description:{short_desc:'x'},created_at:'2026-12-15T00:00:00.000Z',...extra}});
 await Promise.all([
  call('handleSearch','search',{intent:{}}),call('handleSearch','inc',{intent:{tags:[{code:'catalog_inc',list:[]}]}}),
  (async()=>{await call('handleSelect','buy',{order:order(undefined,one)});await wait(300);await call('handleInit','buy',{order:order(undefined,one)});await wait(300);await call('handleConfirm','buy',{order:order('o-buy',one)});await wait(1000);await call('handleTrack','buy',{order_id:'o-buy'});await wait(55000);await call('handleCancel','buy',{order_id:'o-buy',cancellation_reason_id:'001'});await wait(300);await call('handleUpdate','buy',ret('o-buy'));await wait(6000);await call('handleUpdate','buy',{update_target:'payment',order:{id:'o-buy',payment:{status:'PAID'}}})})(),
  (async()=>{await call('handleSelect','oos',{order:order(undefined,{items:[{id:'P001',parent_item_id:'V1',quantity:{count:1}}]})});await wait(300);await call('handleSelect','oos',{order:order(undefined,one)})})(),
  call('handleSelect','unknown',{order:order(undefined,{provider:{id:'P1'},items:[{id:'I9',quantity:{count:1}}]})}),
  (async()=>{await call('handleConfirm','cancel',{order:order('o-can',one)});await wait(1000);await call('handleCancel','cancel',{order_id:'o-can',cancellation_reason_id:'001'});await wait(500);await call('handleCancel','cancel',{order_id:'o-can',cancellation_reason_id:'001'});await call('handleStatus','cancel',{order_id:'o-can'})})(),
  (async()=>{await call('handleConfirm','part',{order:order('o-part')})})(),
  (async()=>{await call('handleConfirm','rto',{order:order('o-rto')});await wait(500);c.setWorkflowProfile({tenant:{id:1},params:{order_id:'o-rto'},body:{flow:'merchant-rto'}},{status(){return this},json(){}})})(),
  (async()=>{await call('handleConfirm','p1',{order:order('o-p1',{provider:{id:'P1'}})})})(),
  (async()=>{await call('handleConfirm','dup',{order:order('o-dup',one)});await wait(500);await call('handleConfirm','dup',{order:order('o-dup',one)})})(),
  (async()=>{await call('handleIssue','igm1',issue('i1','o-buy'));await wait(4000);await call('handleIssueStatus','igm1',{issue_id:'i1'})})(),
  (async()=>{await call('handleIssue','igm1e',issue('i1e','o-buy'));await wait(4000);await call('handleIssue','igm1e',issue('i1e','o-buy',{status:'ESCALATED'}))})(),
  (async()=>{await call('handleConfirm','igm2',{order:order('o-igm',one)});await wait(500);const ex=(a,s='OPEN')=>({status:s,refs:[{ref_type:'ORDER',ref_id:'o-igm'},{ref_type:'ITEM',ref_id:'P001'}],actors:[{id:'NP2',type:'COUNTERPARTY_NP'}],actions:a,last_action_id:a.at(-1).id});
   const A=c=>({id:'a-'+c,descriptor:{code:c}});await call('handleIssue','igm2',issue('i2','o-igm',ex([A('OPEN')])));await wait(3000);await call('handleIssue','igm2',issue('i2','o-igm',ex([A('OPEN'),A('INFO_PROVIDED')],'PROCESSING')));await wait(3000);await call('handleIssue','igm2',issue('i2','o-igm',ex([A('OPEN'),A('INFO_PROVIDED'),A('RESOLUTION_ACCEPTED')],'PROCESSING')));await wait(500);await call('handleIssue','igm2',issue('i2','o-igm',ex([A('OPEN'),A('INFO_PROVIDED'),A('RESOLUTION_ACCEPTED'),A('CLOSED')],'CLOSED')))})(),
 ]);
 await wait(12000);
 await call('handleStatus','buy',{order_id:'o-buy'});await wait(1000);
 const norm=s=>JSON.parse(JSON.stringify(s).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g,m=>m==='2026-12-15T00:00:00.000Z'?'GIVEN':'TIME').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g,'UUID').replace(/(R_[A-Z_]+_)[0-9a-f]{8}/g,'$1X'));
 fs.writeFileSync(outFile,JSON.stringify(norm({sent,replies}),null,1));
 console.log(Object.entries(sent).map(([k,v])=>k+':'+v.map(x=>x.p.context.action).join(',')).join('\n'));process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
