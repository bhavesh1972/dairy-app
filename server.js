'use strict';
require('dotenv').config();

const express  = require('express');
const mongoose = require('mongoose');
const path     = require('path');
const fs       = require('fs');
const PDFDoc   = require('pdfkit');

const app  = express();
const PORT = process.env.PORT || 3001;

/* ═══════════════════════════════════
   MONGODB  CONNECTION
═══════════════════════════════════ */
const MONGO_URI = process.env.MONGODB_URI || '';
if (!MONGO_URI) {
  console.error('❌  MONGODB_URI not set in .env file');
  process.exit(1);
}

mongoose.connect(MONGO_URI)
  .then(() => console.log('✅  MongoDB connected'))
  .catch(e => { console.error('❌  MongoDB error:', e.message); process.exit(1); });

/* ═══════════════════════════════════
   SCHEMAS
═══════════════════════════════════ */
const CustomerSchema = new mongoose.Schema({
  customerId:  { type: Number, unique: true },
  name:        { type: String, required: true, trim: true },
  phone:       { type: String, default: '' },
  address:     { type: String, default: '' },
  contact:     { type: String, default: '' },
  email:       { type: String, default: '' },
  gst:         { type: String, default: '' },
  cowRate:     { type: Number, default: 0 },
  bufRate:     { type: Number, default: 0 },
  active:      { type: Boolean, default: true },
}, { timestamps: true });

const DailyEntrySchema = new mongoose.Schema({
  customerId:  { type: Number, required: true },
  date:        { type: String, required: true },   // "YYYY-MM-DD"
  cowQty:      { type: Number, default: 0 },
  bufQty:      { type: Number, default: 0 },
  notes:       { type: String, default: '' },
}, { timestamps: true });
DailyEntrySchema.index({ customerId: 1, date: 1 }, { unique: true });

const InvoiceSchema = new mongoose.Schema({
  num:              { type: Number, unique: true },
  customerId:       { type: Number, required: true },
  customerSnapshot: { type: Object },
  date:             { type: String },
  billingMonth:     { type: String },
  billingYear:      { type: String },
  cowRate:          { type: Number, default: 0 },
  bufRate:          { type: Number, default: 0 },
  cowTotal:         { type: Number, default: 0 },
  bufTotal:         { type: Number, default: 0 },
  dailyEntries:     { type: Array, default: [] },
  products:         { type: Array, default: [] },
  notes:            { type: String, default: '' },
  total:            { type: Number, default: 0 },
  status:           { type: String, default: 'unpaid' },
}, { timestamps: true });

const Customer   = mongoose.model('Customer',   CustomerSchema);
const DailyEntry = mongoose.model('DailyEntry', DailyEntrySchema);
const Invoice    = mongoose.model('Invoice',    InvoiceSchema);

/* ═══════════════════════════════════
   HELPERS
═══════════════════════════════════ */
async function nextCustomerId() {
  const last = await Customer.findOne().sort({ customerId: -1 });
  return last ? last.customerId + 1 : 1000;
}
async function nextInvoiceNum() {
  const last = await Invoice.findOne().sort({ num: -1 });
  return last ? last.num + 1 : 1423;
}

/* ═══════════════════════════════════
   MIDDLEWARE
═══════════════════════════════════ */
app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* ═══════════════════════════════════
   AUTH
═══════════════════════════════════ */
app.post('/api/auth', async (req, res) => {
  const num = parseInt(req.body.id, 10);
  if (isNaN(num)) return res.status(401).json({ error: 'Invalid ID.' });
  if (num === 9999) return res.json({ role: 'owner' });
  const cust = await Customer.findOne({ customerId: num, active: true });
  if (cust) return res.json({ role: 'customer', customer: cust });
  return res.status(401).json({ error: 'ID not found. Please contact Shri Ganesh Dudh Dairy.' });
});

/* ═══════════════════════════════════
   CUSTOMERS
═══════════════════════════════════ */
app.get('/api/customers', async (_req, res) => {
  const custs = await Customer.find({ active: true }).sort({ customerId: 1 });
  res.json(custs);
});

app.post('/api/customers', async (req, res) => {
  try {
    const id = await nextCustomerId();
    const { name, phone, address, contact, email, gst, cowRate, bufRate } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'Name required.' });
    const c = await Customer.create({
      customerId: id, name: name.trim(),
      phone: phone||'', address: address||'', contact: contact||'',
      email: email||'', gst: gst||'',
      cowRate: +cowRate||0, bufRate: +bufRate||0,
    });
    res.json(c);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/customers/:id', async (req, res) => {
  try {
    const { name, phone, address, contact, email, gst, cowRate, bufRate } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'Name required.' });
    const c = await Customer.findOneAndUpdate(
      { customerId: parseInt(req.params.id) },
      { name: name.trim(), phone: phone||'', address: address||'', contact: contact||'',
        email: email||'', gst: gst||'', cowRate: +cowRate||0, bufRate: +bufRate||0 },
      { new: true }
    );
    res.json(c);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/customers/:id', async (req, res) => {
  await Customer.findOneAndUpdate({ customerId: parseInt(req.params.id) }, { active: false });
  res.json({ ok: true });
});

/* ═══════════════════════════════════
   DAILY ENTRIES
═══════════════════════════════════ */

// Get all entries for a specific date (default today)
app.get('/api/daily', async (req, res) => {
  const date = req.query.date || todayStr();
  const entries = await DailyEntry.find({ date });
  res.json(entries);
});

// Get entries for a customer over a date range (for monthly bill)
app.get('/api/daily/range', async (req, res) => {
  const { customerId, from, to } = req.query;
  const entries = await DailyEntry.find({
    customerId: parseInt(customerId),
    date: { $gte: from, $lte: to }
  }).sort({ date: 1 });
  res.json(entries);
});

// Save/update a daily entry
app.post('/api/daily', async (req, res) => {
  try {
    const { customerId, date, cowQty, bufQty, notes } = req.body;
    const entry = await DailyEntry.findOneAndUpdate(
      { customerId: parseInt(customerId), date },
      { cowQty: +cowQty||0, bufQty: +bufQty||0, notes: notes||'' },
      { upsert: true, new: true }
    );
    res.json(entry);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Today's summary stats
app.get('/api/daily/stats', async (req, res) => {
  const date = req.query.date || todayStr();
  const [entries, totalCusts] = await Promise.all([
    DailyEntry.find({ date }),
    Customer.countDocuments({ active: true })
  ]);
  const done   = entries.filter(e => e.cowQty > 0 || e.bufQty > 0).length;
  const cowTotal = entries.reduce((s,e) => s + e.cowQty, 0);
  const bufTotal = entries.reduce((s,e) => s + e.bufQty, 0);
  res.json({ date, done, total: totalCusts, cowTotal, bufTotal });
});

/* ═══════════════════════════════════
   INVOICES
═══════════════════════════════════ */
app.get('/api/invoices', async (req, res) => {
  const filter = {};
  if (req.query.customerId) filter.customerId = parseInt(req.query.customerId);
  const invs = await Invoice.find(filter).sort({ num: -1 });
  res.json(invs);
});

app.get('/api/invoices/nextnum', async (_req, res) => {
  res.json({ num: await nextInvoiceNum() });
});

app.post('/api/invoices', async (req, res) => {
  try {
    const num = await nextInvoiceNum();
    const inv = await Invoice.create({ num, ...req.body, status: 'unpaid' });
    res.json(inv);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/invoices/:id/status', async (req, res) => {
  const inv = await Invoice.findByIdAndUpdate(req.params.id, { status: req.body.status }, { new: true });
  res.json(inv);
});

/* ═══════════════════════════════════
   PDF GENERATION
═══════════════════════════════════ */
app.post('/api/invoice/pdf', (req, res) => {
  try { buildPDF(req.body, res); }
  catch(e) { console.error('PDF error:', e); res.status(500).json({ error: 'PDF failed.' }); }
});

/* ═══════════════════════════════════
   UTILITY
═══════════════════════════════════ */
function todayStr() {
  return new Date().toISOString().split('T')[0];
}

/* ═══════════════════════════════════════════════════════
   PDF  BUILDER  —  compact A4 single page
═══════════════════════════════════════════════════════ */
function buildPDF(inv, res) {
  const rupee = n => (+n||0).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
  const fmtD  = s => { try { return new Date(s+'T00:00:00').toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'}); } catch { return s||'—'; } };

  const PW=595.28, PH=841.89, ML=28, MR=28, RX=PW-MR, CW=RX-ML;
  const C = {
    teal:'#0b6e72', teal2:'#0f9b8e', tealBg:'#e8f6f5',
    ink:'#111827',  ink2:'#1a2e44',  white:'#ffffff',
    lgray:'#f2f6f8', rule:'#d5dce6', muted:'#64748b',
    red:'#dc2626',  green:'#166534', alt:'#f8fafc',
  };

  const doc = new PDFDoc({ size:'A4', margins:{top:0,bottom:0,left:0,right:0}, autoFirstPage:true, compress:true });
  const cust = inv.customerSnapshot || {};
  const custName = (cust.name||'').replace(/[^a-z0-9]/gi,'_').slice(0,18);
  const fname = `Invoice_${inv.num}_${custName}_${(inv.billingMonth||'').slice(0,3)}${inv.billingYear||''}.pdf`;
  res.setHeader('Content-Type','application/pdf');
  res.setHeader('Content-Disposition',`attachment; filename="${fname}"`);
  doc.pipe(res);

  function fillRect(x,y,w,h,color){ doc.save().rect(x,y,w,h).fillColor(color).fill().restore(); }
  function fillRound(x,y,w,h,r,color,sc,sw){ doc.save().roundedRect(x,y,w,h,r).fillColor(color).fill(); if(sc){doc.roundedRect(x,y,w,h,r).strokeColor(sc).lineWidth(sw||0.5).stroke();} doc.restore(); }
  function txt(str,x,y,o={}){
    doc.save().font(o.bold?'Helvetica-Bold':'Helvetica').fontSize(o.size||9).fillColor(o.color||C.ink);
    const w=o.width||200, align=o.align||'left';
    if(align==='right') doc.text(String(str),x-w,y,{width:w,align:'right',lineBreak:false});
    else if(align==='center') doc.text(String(str),x,y,{width:w,align:'center',lineBreak:false});
    else doc.text(String(str),x,y,{width:w,align:'left',lineBreak:false});
    doc.restore();
  }
  function rule(y,x1,x2,color,w){ doc.save().moveTo(x1,y).lineTo(x2,y).strokeColor(color||C.rule).lineWidth(w||0.4).stroke().restore(); }

  function drawLogo(lx,ly,size){
    const s=size/40;
    doc.save();
    doc.circle(lx+size/2,ly+size/2,size/2).fillColor(C.teal).fill();
    doc.save().roundedRect(lx+10*s,ly+20*s,20*s,14*s,3*s).fillColor('#fff').fill().restore();
    doc.save().roundedRect(lx+12*s,ly+12*s,16*s,10*s,2*s).fillColor('#fff').fill().restore();
    doc.save().roundedRect(lx+9*s,ly+9*s,22*s,5*s,2*s).fillColor('#fff').fill().restore();
    doc.save().circle(lx+20*s,ly+7*s,3*s).fillColor('#fff').fill().restore();
    doc.save().lineWidth(3*s).strokeColor('#fff').moveTo(lx+30*s,ly+22*s).bezierCurveTo(lx+37*s,ly+22*s,lx+37*s,ly+32*s,lx+30*s,ly+32*s).stroke().restore();
    doc.save().circle(lx+20*s,ly+29*s,2.5*s).fillColor(C.teal2).opacity(0.5).fill().restore();
    doc.restore();
  }

  let curY=0;
  // Top bar
  fillRect(0,0,PW,5,C.teal); curY=5;
  fillRect(0,curY,PW,68,'#f8fbfb');
  rule(curY+68,0,PW,C.rule,0.6);
  drawLogo(ML,curY+8,44);
  txt('Shri Ganesh Dudh Dairy',ML+52,curY+11,{bold:true,size:15,color:C.ink2});
  txt('Fresh Dairy Products  |  Est. Bhuj, Gujarat',ML+52,curY+28,{size:7.5,color:C.muted});
  txt('Shop No. 7, Nilkanth Square, Gandhi Circle, Junavas Pase, Madhapur, Bhuj – 370020',ML+52,curY+38,{size:7,color:C.muted,width:280});
  txt('Phone: +91 99797 52888  |  UPI: hitu45521@oksbi',ML+52,curY+48,{size:7,color:C.muted});
  txt('INVOICE',RX,curY+14,{bold:true,size:26,color:C.teal,align:'right',width:120});
  txt(`# ${inv.num}`,RX,curY+44,{size:9.5,color:C.muted,align:'right',width:120});
  curY+=74;

  // Bill To + Meta
  const billW=CW*0.50, metaX=ML+billW+10, metaW=CW-billW-10;
  txt('BILL TO',ML,curY+4,{bold:true,size:7,color:C.teal});
  txt(cust.name||'—',ML,curY+14,{bold:true,size:12,color:C.ink2,width:billW});
  let byOff=curY+28;
  [cust.contact,cust.phone,cust.email,cust.address,cust.gst?'GSTIN: '+cust.gst:''].filter(Boolean).forEach(l=>{
    txt(l,ML,byOff,{size:7.5,color:C.muted,width:billW-4}); byOff+=9.5;
  });
  fillRound(metaX,curY,metaW,70,4,C.lgray,C.rule,0.4);
  const metaRows=[['Invoice No.',`#${inv.num}`],['Invoice Date',fmtD(inv.date)],['Billing Period',`${inv.billingMonth} ${inv.billingYear}`],['Customer ID',String(cust.customerId||cust.id||'—')],['Status',inv.status==='paid'?'PAID':'UNPAID']];
  let ry=curY+9;
  metaRows.forEach(([lbl,val])=>{
    txt(lbl+':',metaX+6,ry,{size:7.5,color:C.muted});
    txt(val,RX,ry,{bold:true,size:8,color:lbl==='Status'?(inv.status==='paid'?C.green:C.red):C.ink2,align:'right',width:metaW-8});
    ry+=11.5;
  });
  curY=Math.max(byOff,curY+70)+10;

  // Daily milk table
  const entries=inv.dailyEntries||[];
  const cowRate=+inv.cowRate||0, bufRate=+inv.bufRate||0;
  const cowTotal=+inv.cowTotal||0, bufTotal=+inv.bufTotal||0;
  if(entries.length>0){
    txt('DAILY MILK CONSUMPTION',ML,curY,{bold:true,size:7,color:C.teal}); curY+=6;
    const half=Math.ceil(entries.length/2), left=entries.slice(0,half), right=entries.slice(half), rows=Math.max(left.length,right.length);
    const GAP=10, colW=(CW-GAP)/2, dW=18, cW=(colW-dW)/2, bW=(colW-dW)/2;
    const lx1=ML, rx1=ML+colW+GAP, rowH=11.5, tableH=rowH*rows+18;
    fillRound(ML,curY,CW,tableH,3,C.white,C.rule,0.4);
    doc.save().roundedRect(ML,curY,colW,16,3).fillColor(C.ink2).fill().restore();
    doc.save().roundedRect(rx1,curY,colW,16,3).fillColor(C.ink2).fill().restore();
    fillRect(ML,curY+8,colW,8,C.ink2); fillRect(rx1,curY+8,colW,8,C.ink2);
    const hO={bold:true,size:7,color:C.white};
    txt('Day',lx1+dW/2,curY+5,{...hO,align:'center',width:dW});
    txt('Cow (L)',lx1+dW+cW/2,curY+5,{...hO,align:'center',width:cW});
    txt('Buf (L)',lx1+dW+cW+bW/2,curY+5,{...hO,align:'center',width:bW});
    txt('Day',rx1+dW/2,curY+5,{...hO,align:'center',width:dW});
    txt('Cow (L)',rx1+dW+cW/2,curY+5,{...hO,align:'center',width:cW});
    txt('Buf (L)',rx1+dW+cW+bW/2,curY+5,{...hO,align:'center',width:bW});
    curY+=16;
    for(let ri=0;ri<rows;ri++){
      const le=left[ri],re=right[ri];
      fillRect(ML,curY,colW,rowH,ri%2===0?C.white:C.alt);
      fillRect(rx1,curY,colW,rowH,ri%2===0?C.white:C.alt);
      const rM=curY+3;
      if(le){
        txt(String(le.day),lx1+dW/2,rM,{size:7.5,color:C.muted,bold:true,align:'center',width:dW});
        txt(le.cow>0?le.cow.toFixed(2):'—',lx1+dW+cW/2,rM,{size:7.5,color:le.cow>0?'#0f6b3a':C.muted,align:'center',width:cW});
        txt(le.buf>0?le.buf.toFixed(2):'—',lx1+dW+cW+bW/2,rM,{size:7.5,color:le.buf>0?'#0f6b3a':C.muted,align:'center',width:bW});
      }
      if(re){
        txt(String(re.day),rx1+dW/2,rM,{size:7.5,color:C.muted,bold:true,align:'center',width:dW});
        txt(re.cow>0?re.cow.toFixed(2):'—',rx1+dW+cW/2,rM,{size:7.5,color:re.cow>0?'#0f6b3a':C.muted,align:'center',width:cW});
        txt(re.buf>0?re.buf.toFixed(2):'—',rx1+dW+cW+bW/2,rM,{size:7.5,color:re.buf>0?'#0f6b3a':C.muted,align:'center',width:bW});
      }
      if(ri<rows-1){rule(curY+rowH,ML,ML+colW,C.rule,0.25);rule(curY+rowH,rx1,rx1+colW,C.rule,0.25);}
      curY+=rowH;
    }
    curY+=2;
    fillRound(ML,curY,CW,16,3,C.tealBg,'#b3dbd8',0.4);
    txt(`Cow Milk: ${cowTotal.toFixed(2)} L × Rs.${cowRate}/L = Rs.${rupee(cowTotal*cowRate)}`,ML+8,curY+5,{bold:true,size:7.5,color:C.teal,width:CW/2-10});
    if(bufTotal>0||bufRate>0) txt(`Buffalo Milk: ${bufTotal.toFixed(2)} L × Rs.${bufRate}/L = Rs.${rupee(bufTotal*bufRate)}`,ML+CW/2+4,curY+5,{bold:true,size:7.5,color:C.teal,width:CW/2-10});
    curY+=20;
  }

  // Products table
  const products=inv.products||[];
  if(products.length>0){
    txt('OTHER PRODUCTS',ML,curY,{bold:true,size:7,color:C.teal}); curY+=6;
    const cols=[{label:'#',w:18,align:'center'},{label:'Product',w:180,align:'left'},{label:'Qty',w:55,align:'center'},{label:'Rate',w:65,align:'right'},{label:'Amount',w:0,align:'right'}];
    const fixedW=cols.slice(0,-1).reduce((s,c)=>s+c.w,0); cols[4].w=CW-fixedW;
    const pHdr=16,pRow=13,tH2=pHdr+pRow*products.length;
    fillRound(ML,curY,CW,tH2,3,C.white,C.rule,0.4);
    doc.save().roundedRect(ML,curY,CW,pHdr,3).fillColor(C.ink2).fill().restore();
    fillRect(ML,curY+8,CW,8,C.ink2);
    let cx2=ML;
    cols.forEach(col=>{txt(col.label,cx2+col.w/2,curY+5,{bold:true,size:7,color:C.white,align:'center',width:col.w});cx2+=col.w;});
    curY+=pHdr;
    products.forEach((p,pi)=>{
      fillRect(ML,curY,CW,pRow,pi%2===0?C.white:C.alt);
      let cx3=ML;
      [String(pi+1),p.name,`${p.qty} ${p.unit}`,`Rs. ${rupee(p.rate)}`,`Rs. ${rupee(p.amount)}`].forEach((v,vi)=>{
        const col=cols[vi];
        txt(v,cx3+(col.align==='right'?col.w:col.align==='center'?col.w/2:4),curY+3,{bold:vi===1||vi===4,size:8,color:vi===4?C.ink2:C.ink,align:col.align,width:col.w});
        cx3+=col.w;
      });
      if(pi<products.length-1)rule(curY+pRow,ML,RX,C.rule,0.25);
      curY+=pRow;
    });
    curY+=4;
  }

  // Totals
  const milkAmt=cowTotal*cowRate+bufTotal*bufRate, othAmt=products.reduce((s,p)=>s+p.amount,0);
  curY+=4;
  const totX=ML+CW*0.52, totW=CW*0.48;
  [[`Milk Sub-Total`,`Rs. ${rupee(milkAmt)}`],...(products.length?[['Other Products',`Rs. ${rupee(othAmt)}`]]:[]),['Tax (0%)','Rs. 0.00']].forEach(([lbl,val])=>{
    txt(lbl,totX,curY,{size:8.5,color:C.muted});
    txt(val,RX,curY,{bold:true,size:9,color:C.ink,align:'right',width:totW});
    rule(curY+11,totX,RX,C.rule,0.25); curY+=13;
  });
  curY+=2;
  fillRound(totX-4,curY,totW+8,22,4,C.ink2);
  txt('TOTAL PAYABLE',totX+4,curY+7,{bold:true,size:8,color:'#c8d8e8'});
  txt(`Rs. ${rupee(inv.total)}`,RX-2,curY+6,{bold:true,size:14,color:C.white,align:'right',width:totW-4});
  curY+=28;

  // Payment + QR
  const payH=44;
  fillRound(ML,curY,CW*0.60,payH,4,C.tealBg,'#b3dbd8',0.4);
  doc.save().roundedRect(ML,curY,3,payH,1.5).fillColor(C.teal).fill().restore();
  txt('Payment Instructions',ML+10,curY+7,{bold:true,size:8,color:C.teal});
  txt('Pay via UPI / Google Pay / PhonePe / Paytm:',ML+10,curY+18,{size:7.5,color:C.ink});
  txt('+91 99797 52888',ML+10,curY+28,{bold:true,size:9.5,color:C.ink2});
  txt(`UPI ID: hitu45521@oksbi  |  Ref: Invoice #${inv.num}`,ML+10,curY+39,{size:7,color:C.muted});
  const qrPath=path.join(__dirname,'public','qr.jpeg');
  if(fs.existsSync(qrPath)){
    try{
      const qrX=ML+CW*0.60+8, qrS=payH+6;
      fillRound(qrX-2,curY-3,qrS+4,qrS+4,4,C.white,C.rule,0.4);
      doc.image(qrPath,qrX,curY-1,{width:qrS,height:qrS});
      txt('Scan to Pay',qrX+qrS/2,curY+qrS+2,{size:6.5,color:C.muted,align:'center',width:qrS});
    }catch(e){}
  }
  if(inv.notes?.trim()){
    const nX=ML+CW*0.60+payH+24, nW=RX-nX-2;
    if(nW>40){txt('Notes:',nX,curY+6,{bold:true,size:7.5,color:C.teal});txt(inv.notes,nX,curY+16,{size:7.5,color:C.ink,width:nW});}
  }
  curY+=payH+14;

  // Footer
  const footY=PH-26;
  fillRect(0,footY-2,PW,2,C.teal);
  fillRect(0,footY,PW,26,C.ink2);
  txt('Thank You for Your Business!',PW/2,footY+5,{bold:true,size:9,color:C.white,align:'center',width:PW});
  txt('Shri Ganesh Dudh Dairy  ·  Nilkanth Square, Madhapur, Bhuj, Gujarat – 370020  ·  +91 99797 52888',PW/2,footY+16,{size:6.5,color:'#7898b8',align:'center',width:PW});
  doc.save().rect(3,3,PW-6,PH-6).strokeColor(C.rule).lineWidth(0.5).stroke().restore();
  doc.end();
}

/* ═══════════════════════════════════
   START
═══════════════════════════════════ */
app.listen(PORT, () => {
  console.log('');
  console.log('╔══════════════════════════════════════════╗');
  console.log('║  🥛  Shri Ganesh Dudh Dairy  v3.0        ║');
  console.log('╠══════════════════════════════════════════╣');
  console.log(`║  Running → http://localhost:${PORT}          ║`);
  console.log('║  Owner ID  → 9999                        ║');
  console.log('║  Customer  → 1000 to 9998                ║');
  console.log('╚══════════════════════════════════════════╝');
});
