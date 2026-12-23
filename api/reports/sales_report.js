// Sales report by item, straight from the database (READ-ONLY — writes nothing to the DB).
//
// For every item sold in the period: unit cost, selling price before VAT,
// selling price incl. VAT, quantity, revenue — plus a totals row and a
// split between VAT-exempt sales (fruit & vegetables) and taxable sales.
// Prices are the ones actually charged on each order (no retroactive repricing).
//
// Run from the api/ folder:
//   MONGODB_URI="mongodb+srv://..." node reports/sales_report.js --from 2026-11-01 --to 2026-11-30
// Options:
//   --from / --to     date range, inclusive (default: previous calendar month)
//   --dateField       createdAt (default) | paidAt
//   --pickupPoint     only orders of one pickup point
//   --out             output file (default: sales-report_<from>_<to>.csv)
//   --uri             Mongo connection string (instead of MONGODB_URI)

const VAT_RATE = 18;
const COUNTED_STATUSES = ['paid', 'collected', 'handled', 'confirmed', 'ready'];
const FRUIT_VEG_KEYWORDS = [
  'חסה','מלפפון','עגבניה','עגבני','גזר','בצל','פלפל','קישוא','חציל','כרובית','כרוב','תות',
  'מלון','אבטיח','אננס','ארטישוק','פומלה','תפוז','לימון','אפרסק','נקטרינה','שסק','תירס',
  'בטטה','דלעת','שום','פטרוזיליה','כוסברה','כרפס','נענע','שמיר','סלק','מנגו','אבוקדו',
  'בננה','ענבים','אגס','אפרסמון','רימון','גויאבה','תפוח אדמה','תפוח עץ','תפוח','אגוז',
  'ירקות','פירות','שרי','לובלו','שזיף','דובדבן','חבוש','ליצ׳י','ליצ\'י','מנדרינה'
];

const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;

function isExemptInv(inv) {
  if (inv.vatType === 'exempt') return true;
  const cat = String(inv.category || '');
  return cat.includes('פירות') || cat.includes('ירקות');
}
function looksLikeFruitVeg(name) {
  const n = String(name || '');
  return FRUIT_VEG_KEYWORDS.some(k => n.indexOf(k) >= 0);
}

// Pure aggregation — same matching rules as /admin/sales-analytics.
function buildReport(orders, inventory) {
  const invByShopId = {}, invByName = {};
  inventory.forEach(inv => {
    if (inv.shopProductId) invByShopId[String(inv.shopProductId)] = inv;
    if (inv.name) invByName[String(inv.name).trim()] = inv;
  });

  const rows = {};
  let ordersTotal = 0, creditsTotal = 0;

  orders.forEach(order => {
    ordersTotal += Number(order.totalAmount) || 0;
    creditsTotal += Number(order.creditAmount) || 0;
    (order.items || []).forEach(it => {
      const qty = Number(it.qty) || 0;
      if (qty <= 0) return;
      const price = Number(it.price) || 0; // price actually charged, VAT included
      const name = String(it.name || '(ללא שם)').trim();
      const pid = it.productId || it.id;
      const inv = (pid && invByShopId[String(pid)]) || invByName[name] || null;

      // Cost: snapshot taken at order time; if missing or 0, today's inventory cost.
      const snap = Number(it.purchasePriceAtOrder) || 0;
      const invCost = inv ? Number(inv.purchasePrice) || 0 : 0;
      const cost = snap > 0 ? snap : invCost;
      const exempt = inv ? isExemptInv(inv) : looksLikeFruitVeg(name);

      // One row per item + price + cost, so every row shows exact figures.
      const label = (inv ? inv.name : name) + (it.variant ? ' (' + it.variant + ')' : '');
      const key = [inv ? inv._id : 'x:' + name, it.variant || '', price, cost].join('|');
      if (!rows[key]) {
        rows[key] = {
          name: label, category: inv ? (inv.category || 'כללי') : 'לא במלאי',
          exempt, inInventory: !!inv, cost, priceGross: price, qty: 0
        };
      }
      rows[key].qty += qty;
    });
  });

  const list = Object.values(rows).map(r => {
    const priceNet = r.exempt ? r.priceGross : r.priceGross / (1 + VAT_RATE / 100);
    const gross = r.qty * r.priceGross;
    const net = r.qty * priceNet;
    const totalCost = r.qty * r.cost;
    const notes = [];
    if (r.cost === 0) notes.push('עלות קנייה 0');
    if (r.priceGross === 0) notes.push('מחיר מכירה 0');
    if (!r.inInventory) notes.push('לא נמצא במלאי - סיווג מע"מ לפי שם');
    return { ...r, priceNet, gross, net, vat: gross - net, totalCost, profit: net - totalCost, notes: notes.join('; ') };
  }).sort((a, b) => (a.exempt === b.exempt ? a.name.localeCompare(b.name, 'he') : (a.exempt ? -1 : 1)));

  const sum = (arr, f) => arr.reduce((s, r) => s + r[f], 0);
  const ex = list.filter(r => r.exempt), tx = list.filter(r => !r.exempt);
  const totals = {
    orders: orders.length,
    qty: sum(list, 'qty'), cost: sum(list, 'totalCost'), profit: sum(list, 'profit'),
    exemptGross: sum(ex, 'gross'),
    taxableNet: sum(tx, 'net'), taxableVat: sum(tx, 'vat'), taxableGross: sum(tx, 'gross'),
    net: sum(list, 'net'), gross: sum(list, 'gross'),
    // VAT a blanket 18% calculation (Grow) attributes to the exempt sales
    vatOnExemptByGrow: sum(ex, 'gross') * VAT_RATE / (100 + VAT_RATE),
    ordersTotal, creditsTotal,
    zeroCostRows: list.filter(r => r.cost === 0).length,
    zeroPriceRows: list.filter(r => r.priceGross === 0).length
  };
  return { rows: list, totals };
}

function toCsv(report, meta) {
  const q = v => {
    const s = typeof v === 'number' ? String(r2(v)) : String(v == null ? '' : v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const t = report.totals, L = [];
  L.push(['פריט', 'קטגוריה', 'מע"מ', 'כמות', 'עלות ליחידה', 'מחיר מכירה לפני מע"מ', 'מחיר מכירה כולל מע"מ',
    'סה"כ עלות', 'סה"כ הכנסות לפני מע"מ', 'מע"מ', 'סה"כ הכנסות כולל מע"מ', 'רווח', 'הערות']);
  report.rows.forEach(r => L.push([r.name, r.category, r.exempt ? 'פטור' : VAT_RATE + '%', r.qty, r.cost,
    r.priceNet, r.priceGross, r.totalCost, r.net, r.vat, r.gross, r.profit, r.notes]));
  L.push(['סה"כ כללי', '', '', t.qty, '', '', '', t.cost, t.net, t.taxableVat, t.gross, t.profit, '']);
  L.push([]);
  L.push(['סיכום', meta.from + ' עד ' + meta.to + ' (' + meta.dateField + ')']);
  L.push(['מספר הזמנות', t.orders]);
  L.push(['סה"כ ללא מע"מ - פירות וירקות (פטור)', t.exemptGross]);
  L.push(['סה"כ חייב במע"מ - לפני מע"מ', t.taxableNet]);
  L.push(['מע"מ ' + VAT_RATE + '% על החייב', t.taxableVat]);
  L.push(['סה"כ חייב במע"מ - כולל מע"מ', t.taxableGross]);
  L.push(['סה"כ הכנסות (פטור + חייב כולל מע"מ)', t.gross]);
  L.push(['סה"כ לפי סכומי ההזמנות (להשוואה מול גרו)', t.ordersTotal]);
  L.push(['הפרש בין פריטים לסכומי ההזמנות', t.gross - t.ordersTotal]);
  L.push(['זיכויים שנרשמו על הזמנות', t.creditsTotal]);
  L.push(['מע"מ שגרו חישב על פירות וירקות (בטעות)', t.vatOnExemptByGrow]);
  L.push(['שורות עם עלות קנייה 0', t.zeroCostRows]);
  L.push(['שורות עם מחיר מכירה 0', t.zeroPriceRows]);
  return '\uFEFF' + L.map(l => l.map(q).join(',')).join('\r\n') + '\r\n'; // BOM so Excel reads Hebrew
}

function parseArgs(argv) {
  const a = {};
  for (let i = 2; i < argv.length; i++) if (argv[i].startsWith('--')) a[argv[i].slice(2)] = argv[++i];
  return a;
}

async function main() {
  try { require('dotenv').config(); } catch (e) { /* dotenv optional */ }
  const args = parseArgs(process.argv);
  const uri = args.uri || process.env.MONGODB_URI;
  if (!uri) { console.error('Missing MONGODB_URI (env) or --uri'); process.exit(1); }

  const pad = n => String(n).padStart(2, '0');
  const now = new Date();
  const lastOfPrev = new Date(now.getFullYear(), now.getMonth(), 0);
  const from = args.from || `${lastOfPrev.getFullYear()}-${pad(lastOfPrev.getMonth() + 1)}-01`;
  const to = args.to || `${lastOfPrev.getFullYear()}-${pad(lastOfPrev.getMonth() + 1)}-${pad(lastOfPrev.getDate())}`;
  const dateField = args.dateField === 'paidAt' ? 'paidAt' : 'createdAt';

  const { MongoClient } = require('mongodb');
  const client = new MongoClient(uri);
  await client.connect();
  try {
    const db = client.db(process.env.SHOP_DB_NAME || 'shop_prod');
    const filter = {
      [dateField]: { $gte: new Date(from + 'T00:00:00'), $lte: new Date(to + 'T23:59:59.999') },
      status: { $in: COUNTED_STATUSES }
    };
    if (args.pickupPoint) filter.pickupLocation = args.pickupPoint;
    const [orders, inventory] = await Promise.all([
      db.collection('shop_orders').find(filter, { projection: { 'items.imageUrl': 0 } }).toArray(),
      db.collection('shop_inventory').find({}, { projection: { imageUrl: 0, imageUrls: 0 } }).toArray()
    ]);
    const report = buildReport(orders, inventory);
    const out = args.out || `sales-report_${from}_${to}.csv`;
    require('fs').writeFileSync(out, toCsv(report, { from, to, dateField }));

    const t = report.totals, f = n => r2(n).toLocaleString('he-IL', { minimumFractionDigits: 2 });
    console.log(`Period ${from} .. ${to} (${dateField}) | orders: ${t.orders} | rows: ${report.rows.length}`);
    console.log(`Exempt (fruit & veg), no VAT : ${f(t.exemptGross)}`);
    console.log(`Taxable before VAT           : ${f(t.taxableNet)}`);
    console.log(`VAT ${VAT_RATE}%                      : ${f(t.taxableVat)}`);
    console.log(`Taxable incl. VAT            : ${f(t.taxableGross)}`);
    console.log(`TOTAL revenue                : ${f(t.gross)}`);
    console.log(`Sum of order amounts (Grow)  : ${f(t.ordersTotal)}  (diff ${f(t.gross - t.ordersTotal)})`);
    console.log(`Rows with 0 cost: ${t.zeroCostRows} | rows with 0 price: ${t.zeroPriceRows}`);
    console.log('Saved: ' + require('path').resolve(out));
  } finally {
    await client.close();
  }
}

if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
module.exports = { buildReport, toCsv };
