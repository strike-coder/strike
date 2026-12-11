// Fetches the wallet list and each wallet's official logo from the Reown (WalletConnect) registry and stores
// them in the app, so the dialog shows real logos without loading third-party images at runtime.
// Usage: node scripts/wallets.mjs <reown-project-id>
import { mkdir, writeFile } from "node:fs/promises";

const projectId = process.argv[2];
if (!projectId) throw new Error("usage: node scripts/wallets.mjs <reown-project-id>");
// Registry IDs, in display order.
const IDS = [
  "c57ca95b47569778a828d19178114f4db188b89b763c899ba0be274e97267d96", // MetaMask
  "4622a2b2d6af1c9844944291e5e7351a6aa24cd7b23099efac1b2fd875da31a0", // Trust Wallet
  "18388be9ac2d02726dbac9777c96efaac06d744b2f6d580fccdd4127a6d01fd1", // Rabby
  "fd20dc426fb37566d803205b19bbc1d4096b248ac04548e3cfb6b3a38bd033aa", // Coinbase Wallet
  "1ae92b26df02f0abca6304df07debccd18262fdf5fe82daa81593582dac9a369", // Rainbow
  "971e689d0a5be527bac79629b4ee9b925e82208e5168b733496a09c0faed0709", // OKX Wallet
  "38f5d18bd8522c244bdd70cb4a68e0e718865155811c043f052fb9f1c51de662", // Bitget Wallet
  "ecc4036f814562b41a5268adc86270fba1365471402006302e70169465b7ac18", // Zerion
  "a797aa35c0fadbfc1a53e7f675162ed5226968b44a19ee3d24385c64d1d3c393", // Phantom
  "c03dfee351b6fcc421b4494ea33b9d4b92a984f87aa76d1663bb28705e95034a", // Uniswap Wallet
  "0b415a746fb9ee99cce155c2ceca0c6f6061b1dbca2d722b3ba16381d0562150", // SafePal
  "19177a98252e07ddfc9af2083ba8e07ef627cb6103467ffebb3f8f4205fd7927", // Ledger Live
];
const base = "https://explorer-api.walletconnect.com/v3";
const r = await fetch(`${base}/wallets?projectId=${projectId}&ids=${IDS.join(",")}&entries=${IDS.length}&page=1`);
if (!r.ok) throw new Error(`registry ${r.status}`);
const { listings } = await r.json();
await mkdir("public/wallets", { recursive: true });
const out = [];
for (const id of IDS) {
  const w = listings[id];
  if (!w) {
    console.warn("missing", id);
    continue;
  }
  const img = await fetch(`${base}/logo/md/${w.image_id}?projectId=${projectId}`);
  if (!img.ok) throw new Error(`logo ${w.name} ${img.status}`);
  const type = img.headers.get("content-type") ?? "image/png";
  const ext = type.includes("svg") ? "svg" : type.includes("webp") ? "webp" : type.includes("jpeg") ? "jpg" : "png";
  const file = `${w.slug}.${ext}`;
  await writeFile(`public/wallets/${file}`, Buffer.from(await img.arrayBuffer()));
  out.push({
    id,
    name: w.name,
    logo: `/wallets/${file}`,
    native: w.mobile?.native || null,
    universal: w.mobile?.universal || null,
    rdns: w.rdns || null,
    ios: w.app?.ios || null,
    android: w.app?.android || null,
  });
  console.log(w.name, file, w.mobile?.native, w.mobile?.universal, w.rdns);
}
await writeFile("src/lib/wallets.json", JSON.stringify(out, null, 2) + "\n");
