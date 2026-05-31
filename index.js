const admin = require('firebase-admin');
const fetch = require('node-fetch');

// Initialize Firebase Admin
admin.initializeApp({
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
  })
});
const db = admin.firestore();

const CRYPTO_PAIRS = [
  { id: 'bitcoin',      symbol: 'BTC' },
  { id: 'ethereum',     symbol: 'ETH' },
  { id: 'solana',       symbol: 'SOL' },
  { id: 'ripple',       symbol: 'XRP' },
  { id: 'binancecoin',  symbol: 'BNB' },
];

// ── Fetch live prices from CoinGecko ──
async function fetchPrices() {
  const ids = CRYPTO_PAIRS.map(p => p.id).join(',');
  const res = await fetch(
    `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`
  );
  return await res.json();
}

// ── Create new 15-min market for a pair ──
async function createMarket(pair, price) {
  const now = new Date();
  const deadline = new Date(now.getTime() + 15 * 60 * 1000);
  const targetPrice = parseFloat(price.toFixed(2));

  const closesAt = deadline.toLocaleTimeString('en-US', {
    hour: '2-digit', minute: '2-digit', hour12: true
  });

  const question = `Will ${pair.symbol} be above $${Number(targetPrice).toLocaleString('en-US', {
    minimumFractionDigits: 2, maximumFractionDigits: 2
  })} in the next 15 minutes? (closes ${closesAt})`;

  await db.collection('cryptoMarkets').add({
    symbol: pair.symbol,
    coinId: pair.id,
    question,
    targetPrice,
    startPrice: targetPrice,
    yesPool: 0,
    noPool: 0,
    status: 'active',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    deadline: admin.firestore.Timestamp.fromDate(deadline),
  });

  console.log(`Created ${pair.symbol} market — target $${targetPrice}, closes ${closesAt}`);
}

// ── Resolve an expired market ──
async function resolveMarket(market, prices) {
  const pair = CRYPTO_PAIRS.find(p => p.symbol === market.symbol);
  if (!pair) return;

  const currentPrice = prices[pair.id]?.usd;
  if (!currentPrice) {
    console.log(`No price found for ${market.symbol}, skipping`);
    return;
  }

  const winner = currentPrice > market.targetPrice ? 'YES' : 'NO';
  const yesPool = market.yesPool || 0;
  const noPool  = market.noPool  || 0;
  const totalPool = yesPool + noPool;
  const winningSidePool = winner === 'YES' ? yesPool : noPool;

  console.log(`Resolving ${market.symbol}: target $${market.targetPrice}, current $${currentPrice} → ${winner} wins`);

  // Get all pending bets for this market
  const betsSnap = await db.collection('bets')
    .where('marketId', '==', market.id)
    .where('status', '==', 'pending')
    .get();

  const batch = db.batch();

  betsSnap.forEach(betDoc => {
    const b = betDoc.data();
    const betRef = db.collection('bets').doc(betDoc.id);
    const userRef = db.collection('users').doc(b.uid);

    if (b.side === winner) {
      const winAmt = winningSidePool > 0
        ? Math.floor((totalPool / winningSidePool) * Number(b.amount || 0))
        : Number(b.amount || 0);

      batch.update(betRef, { status: 'won', winAmount: winAmt });
      batch.update(userRef, {
        balance: admin.firestore.FieldValue.increment(winAmt),
        wins:    admin.firestore.FieldValue.increment(1),
        profit:  admin.firestore.FieldValue.increment(winAmt - Number(b.amount || 0))
      });

      // transaction log
      const txRef = db.collection('transactions').doc();
      batch.set(txRef, {
        uid: b.uid,
        type: 'win_payout',
        amount: winAmt,
        note: `Won crypto market: ${market.symbol} ${winner}`,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

    } else {
      batch.update(betRef, { status: 'lost' });
      batch.update(userRef, {
        losses: admin.firestore.FieldValue.increment(1),
        profit: admin.firestore.FieldValue.increment(-Number(b.amount || 0))
      });
    }
  });

  // Mark market as resolved
  const mktRef = db.collection('cryptoMarkets').doc(market.id);
  batch.update(mktRef, {
    status: 'resolved',
    result: winner,
    finalPrice: currentPrice,
    resolvedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  await batch.commit();
  console.log(`${market.symbol} resolved → ${winner} | ${betsSnap.size} bets settled`);
}

// ── Main job: runs every minute ──
async function runJob() {
  console.log(`\n[${new Date().toISOString()}] Running job...`);

  let prices;
  try {
    prices = await fetchPrices();
  } catch (e) {
    console.log('Failed to fetch prices:', e.message);
    return;
  }

  for (const pair of CRYPTO_PAIRS) {
    try {
      // 1. Check for expired active markets and resolve them
      const expiredSnap = await db.collection('cryptoMarkets')
        .where('symbol', '==', pair.symbol)
        .where('status', '==', 'active')
        .get();

      for (const doc of expiredSnap.docs) {
        const market = { id: doc.id, ...doc.data() };
        const deadline = market.deadline.toDate();

        if (new Date() >= deadline) {
          await resolveMarket(market, prices);
        }
      }

      // 2. Create new market if none active
      const activeSnap = await db.collection('cryptoMarkets')
        .where('symbol', '==', pair.symbol)
        .where('status', '==', 'active')
        .get();

      const stillActive = activeSnap.docs.filter(d => {
        const deadline = d.data().deadline.toDate();
        return new Date() < deadline;
      });

      if (stillActive.length === 0) {
        const price = prices[pair.id]?.usd;
        if (price) await createMarket(pair, price);
      }

    } catch (e) {
      console.log(`Error processing ${pair.symbol}:`, e.message);
    }
  }
}

// ── Start ──
console.log('Crediplex Crypto Scheduler starting...');
runJob(); // run immediately on start
setInterval(runJob, 60 * 1000); // then every 60 seconds

// Keep process alive
process.on('uncaughtException', err => console.log('Uncaught:', err.message));
process.on('unhandledRejection', err => console.log('Rejection:', err?.message));
